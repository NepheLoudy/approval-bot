/**
 * 报销批次服务：财务三件套自动化（对接口径：重庆大学智能财务系统 + 小翼Plus，人工扫码录入）。
 *
 * 三件套映射：
 *   ① 选批+扫码 → 自动拟批（票池按项目聚合）+ 批次锁定（回写采集表「批次」、审批表「报销单」栏），
 *      附逐张查验要素清单（财务照单依次扫小翼Plus）；
 *   ② 打印文件 → 全自动：按录入顺序（=采集时间序）生成 A4 竖版一页两票 PDF，落批次表附件；
 *   ③ BOM 表 → 全自动：批次内审批记录（物资/型号/金额/发起人）生成 xlsx，落批次表附件。
 *
 * 交付包扩展（2026-09-25，照财务《物料清单》模板）：
 *   ④ 物料清单（校格式）→ xlsx：序号/项目=开票内容/金额/用途/采购类型 + 总金额 + 制单人，
 *      缺开票内容的行「项目」列标黄（纯 QR 通道的票票面无该信息，录入小翼Plus 时现场补）；
 *   （投递底单已于 2026-10-12 曼波定移除——实际投递单由财务在学校智能财务服务大厅生成，
 *    机器人的预填稿与实做流程不符）
 *   锁定成功后向审批群发「交付卡」（人工触发的直接回路，即时发送不接静默闸门），
 *   财务 @机器人 回复「接取」领取批次（登记接取人/时间）。
 *
 * 状态机（曼波拍板）：拟批 → 已锁定 → 已提交 → 已到账 / 已退回。
 * 锁定后顺序不可变（打印件顺序=录入顺序=扫码顺序）；迟到票只能进下一批。
 */
const { PDFDocument, StandardFonts } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const fs = require('fs');
const sharp = require('sharp');
const ExcelJS = require('exceljs');
const { Document, Packer, Paragraph, TextRun, ImageRun, ExternalHyperlink, Table, TableRow, TableCell, WidthType } = require('docx');
const QRCode = require('qrcode');
const config = require('../config');
const client = require('../feishu/client');
const bitableApi = require('../feishu/bitable');
const collectStore = require('./collectStore');
const invoiceParser = require('./invoiceParser');
const approvalService = require('./approvalService');
const { numToCnOrdinal } = require('../utils/cny');
const { fieldText } = require('../utils/fields');

const A4 = { width: 595.28, height: 841.89 };
const SLOT = { width: A4.width - 40, height: (A4.height - 60) / 2 }; // 半页票位（上下两票，边距 20/30）

// 按批次号互斥（lock 与 regen 并发防护——复查 P1-6）。
// settle 后清理 entry（对抗审查 P3：Map 只增不删长期运行内存缓慢爬升）——
// 仅当没有更晚的排队者接链（map 里还是自己的 wrapped）才删，不影响等待中的调用
const locks = new Map();
async function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const wrapped = run.catch(() => {});
  locks.set(key, wrapped);
  try {
    return await run;
  } finally {
    if (locks.get(key) === wrapped) locks.delete(key);
  }
}

// ---------- 票池与拟批 ----------

/** 审批表记录 → 申请编号字段索引（票池与 regen 共用，防两处口径漂移） */
async function approvalFieldsByApplyNo() {
  const approvals = await bitableApi.listAllRecords(config.bitable.approvalTableId);
  const byApplyNo = new Map();
  for (const r of approvals) {
    const f = r.fields || {};
    const applyNo = f['申请编号'] ? (f['申请编号'].text || String(f['申请编号'])) : '';
    if (applyNo) byApplyNo.set(applyNo, f);
  }
  return byApplyNo;
}

/**
 * 采集记录 → 票池 item（getPoolWithRecords 与 regenerateBatchFiles 共用的唯一映射——
 * 复查 P1-8：此前 regen 侧复制了一份映射且漏带 collectedAt，排序恒 0 打印件顺序漂移）。
 */
function collectToItem(r, byApplyNo) {
  const f = r.fields;
  const applyNo = String(f['关联申请编号'] || '');
  const af = byApplyNo.get(applyNo) || {};
  // 金额解析：parseFloat 前先去千分位逗号（复查 P2：'1,234.56' 直接 parseFloat 会截断成 1）；
  // 解析后非数或 <=0 标 amountInvalid（计入 warningCount——复查 P2，
  // 此前静默归零无任何警示，财务容易按 0 元漏录）
  const rawAmount = f['价税合计'];
  const totalAmount = typeof rawAmount === 'number'
    ? rawAmount
    : (parseFloat(String(rawAmount ?? '').replace(/,/g, '')) || 0);
  return {
    record_id: r.record_id,
    invoiceNo: String(f['发票号码'] || ''),
    totalAmount,
    amountInvalid: !(totalAmount > 0),
    collectedAt: Number(f['采集时间']) || 0,
    applyNo,
    // 审批「总金额」（多票求和制锁定聚合对账用，v103；千分位容错同上）
    applyAmount: (() => {
      const raw = af['总金额'];
      if (typeof raw === 'number') return raw;
      const v = parseFloat(String(raw ?? '').replace(/,/g, ''));
      return Number.isFinite(v) ? v : null;
    })(),
    material: af['购买物资名称'] || '',
    model: af['型号规格参数'] || '',
    // 项目解析走 approvalService.resolveProject（2026-10-27 教师垫付=人名项目口径同源）
    project: approvalService.resolveProject(af),
    applicant: Array.isArray(af['发起人']) ? af['发起人'].map(u => u.name).join(',') : '',
    fileTokens: Array.isArray(f['发票图片']) ? f['发票图片'].map(a => a.file_token).filter(Boolean) : [],
    // 预鉴权下载 url（token → url）：高级权限 base 的附件下载接口要求带 extra 参数鉴权
    // （2026-11-06 鄢政批次实案——裸 token 下载全体 400，官方口径见素材概述-extra 参数说明），
    // 记录接口对附件字段自带烤好 extra 的 url；无高级权限的 base 无该字段，回落裸 token 下载
    fileUrls: Array.isArray(f['发票图片'])
      ? Object.fromEntries(f['发票图片'].filter(a => a && a.file_token && a.url).map(a => [a.file_token, a.url]))
      : {},
    verifyStatus: f['校验状态'] || '',
    invoiceCode: String(f['发票代码'] || ''),
    invoiceType: String(f['票种'] || ''),
    sellerName: String(f['销售方名称'] || ''),
    issueDateMs: Number(f['开票日期']) || 0,
    invoiceContent: String(f['开票内容'] || ''),
    qrPayload: String(f['二维码内容'] || ''),
    // 审批实例链接（审批表「申请编号」Url 字段 {text, link}）——异常票明细卡直跳审批页
    applyLink: af['申请编号'] && typeof af['申请编号'] === 'object' ? String(af['申请编号'].link || '') : '',
    remark: String(f['备注'] || ''),
    // 特殊事项触发源（2026-09-27 曼波反馈：公私属性不分明/大额票要单独排纸——
    // 表单字段名自带触发规则，非空即命中；值为审批管理员预览链接 {link,text}。
    // 2026-11-03 实查：表单列已改名「支付记录（大于500元或公私属性不分明及宣传材料需要）」，
    // 旧名「大于800元…」恒 undefined → 支付记录触发失效；新名优先、旧名兜底）
    payRecord: af['支付记录（大于500元或公私属性不分明及宣传材料需要）']
      || af['支付记录（大于800元或宣传材料需要）']
      || null,
    evidencePhoto: af['实物佐证照片（公私属性不分明或宣传材料需要）-副本'] || null,
    // 审批「说明购买理由和用途」原文（2026-11-03 曼波定：宣运物资批次的物料清单
    // 用途列 = 该栏文本一一对应；实查该列 206 条全有值）
    usage: fieldText(af['说明购买理由和用途']),
    // 人机制单去重标记（2026-09-29 曼波定）：审批表「是否打印=是」= 财务自行制单打印，
    // 该票不进票池/不参与机器人制单；regen 侧不受此过滤（已归批票照常重生成附件）
    printed: fieldText(af['是否打印']) === '是',
    // 申请状态（对抗审查 P2-5：已撤回/已拒绝申请的票不得自动锁进可付款批次——
    // 人工拟批有肉眼兜底，自动锁定没有。未归类票（无关联申请）状态空，不过滤）
    approvalStatus: fieldText(af['申请状态']),
    // 关联审批记录已制单（报销单非空，含历史人工单如「27对抗30步兵10」）——
    // 2026-10-19 实案（申请 202609220001 被财务补标历史单号，其票仍在采集池）：
    // 此类票再进池会被锁进新批次 → 学校系统扫码时重复入库。已制单的票不进池。
    // 2026-10-20：formNo 同时用于区分「人工历史标签」（出池）与「机器人批次标签」
    // （迟到票可进池/归属批次，见 getPoolWithRecords 与 backfill 落表映射）
    formNo: fieldText(af['报销单']),
    hasForm: fieldText(af['报销单']) !== '',
  };
}

/** 票池：已采集未归批，关联审批记录（物资/项目/型号），按采集时间升序（录入序）。
 *  「是否打印=是」的票不进池（财务已自行制单，与机器人制单能力去重）；
 *  关联审批记录「报销单」非空（含历史人工单）的票不进池（已制单，防重复报销）；
 *  关联申请状态非「已通过」的票不进池（撤回/拒绝申请的票自动锁定会误入付款批次） */
async function getPoolWithRecords() {
  const collects = await collectStore.listCollect();
  const byApplyNo = await approvalFieldsByApplyNo();
  // 机器人批次的「报销单号」集合：审批记录带机器人批次标签的票仍可进池（迟到票进下一批）；
  // 人工历史标签（不在集合内）→ 出池防重复报销（2026-10-19/20 实案）
  let robotFormNos = new Set();
  try {
    const batches = await collectStore.listBatches();
    robotFormNos = new Set(batches.map(b => String(b.fields['报销单号'] || '')).filter(Boolean));
  } catch (err) {
    console.warn('[批次] 批次表报销单号读取失败（票池按无机器人标签处理）:', err.message);
  }

  return collects
    .filter(r => !r.fields['批次'])
    .map((r) => collectToItem(r, byApplyNo))
    .filter(p => !p.printed)
    .filter(p => !p.formNo || robotFormNos.has(p.formNo))
    .filter(p => !p.approvalStatus || p.approvalStatus === config.approvalStatus.APPROVED)
    .sort((a, b) => a.collectedAt - b.collectedAt);
}

/** 拟批建议：票池按项目分组（张数多的在前） */
async function previewBatch() {
  const pool = await getPoolWithRecords();
  const groups = new Map();
  for (const p of pool) {
    if (!groups.has(p.project)) groups.set(p.project, []);
    groups.get(p.project).push(p);
  }
  const suggestions = [...groups.entries()]
    .map(([project, items]) => ({
      project,
      count: items.length,
      amount: Math.round(items.reduce((s, i) => s + i.totalAmount, 0) * 100) / 100,
      range: items.length ? `尾号 ${items[0].invoiceNo.slice(-6)}~${items[items.length - 1].invoiceNo.slice(-6)}` : '',
      warningCount: items.filter(i => i.verifyStatus !== '通过' || i.amountInvalid).length,
    }))
    .sort((a, b) => b.count - a.count);
  return { poolSize: pool.length, suggestions };
}

/** 异常票明细（详情卡/交付卡共用，2026-09-29 曼波反馈：异常要带审批号超链接）：
 *  校验状态非「通过」或金额无效的票，带批内序号（对齐扫码清单）/金额/尾号/状态/审批链接 */
function collectAbnormalItems(items) {
  return items
    .map((item, idx) => ({ ...item, seq: idx + 1 }))
    .filter(i => i.verifyStatus !== '通过' || i.amountInvalid)
    .map(i => ({
      seq: i.seq,
      amountText: `¥${(i.totalAmount || 0).toFixed(2)}`,
      tail: i.invoiceNo ? i.invoiceNo.slice(-6) : '??????',
      verifyStatus: i.verifyStatus || '未校验',
      remark: String(i.remark || '').slice(0, 60),
      applyNo: String(i.applyNo || ''),
      applyLink: String(i.applyLink || ''),
    }));
}

/**
 * 「已开发票且未制单」票池外补充（2026-09-29 曼波定口径：审批表「发票」与「补交发票」列
 * 地位等效——前者是审批提交时附的票，后者是机器人采集/人工补的票）。
 * 票池=采集表，只覆盖走了补交通道的票；审批时直接附票、没走采集的记录只出现在「发票」列，
 * 票池看不到 → 金额线只看票池会漏算这类项目。本函数按审批表补算：
 *   已通过 + 活跃流程 + 两列任一有票（hasInvoiceSubmitted 等效口径）+ 报销单空
 *   + 是否打印≠是 + 申请编号不在采集台账（已有采集票的归票池计，不重复）。
 * 金额用审批「总金额」近似（无采集票面价税合计；backfill 回溯进采集表后自动切回精确口径）。
 * @returns {Map<project, {count, amount}>}
 */
async function getUnbatchedInvoicedByProject() {
  const all = await approvalService.getAllApprovals();
  // 多票求和制（v103）：排除「收齐」、金额计剩余额度——与 ByPerson 同口径（防金额线低估）
  const collectedSumMap = await approvalService.getCollectedSumMap();
  const byProject = new Map();
  for (const record of all) {
    const f = record.fields || {};
    if (f['申请状态'] !== config.approvalStatus.APPROVED) continue;
    if (!approvalService.isActiveProcess(f)) continue;
    const applyNo = f['申请编号'] ? (f['申请编号'].text || String(f['申请编号'])) : '';
    const collected = applyNo ? collectedSumMap.get(applyNo) : null;
    if (!approvalService.hasInvoiceSubmitted(f) && !collected) continue; // 两列+台账都无票
    if (collected && collectStore.isFullyCollected(collected.sum, approvalService.parseTotalAmount(f['总金额']))) continue; // 已收齐
    const form = f['报销单'];
    if (form !== null && form !== undefined && form !== '') continue; // 已制单
    if (fieldText(f['是否打印']) === '是') continue; // 财务人工线
    const raw = f['总金额'];
    const amount = typeof raw === 'number' ? raw : (parseFloat(String(raw ?? '').replace(/,/g, '')) || 0);
    if (!(amount > 0)) continue;
    const counted = collected && Number.isFinite(amount)
      ? Math.round((amount - collected.sum) * 100) / 100
      : amount;
    if (!(counted > 0)) continue; // 剩余额度 ≤0 不重复计
    // 教师垫付类（项目栏空）按人名项目归组——与票池/命名口径同源（2026-10-27）
    const project = approvalService.resolveProject(f);
    const agg = byProject.get(project) || { count: 0, amount: 0 };
    agg.count++;
    agg.amount = Math.round((agg.amount + counted) * 100) / 100;
    byProject.set(project, agg);
  }
  return byProject;
}

/** 「已开发票且未制单」按发起人汇总（2026-10-27 曼波定：制单金额线分组维度从项目改人名
 *  ——个人满 500 锁一批归档）。过滤口径与按项目版完全一致，仅聚合键换成发起人姓名。
 *  例外（2026-11-03 曼波定）：宣运物资组别记录不按人记 500 线，统一并入「宣运物资」
 *  组键，由 formAlertService 按独立警戒线（FORM_ALERT_XUANYUN_AMOUNT）判定。
 * @returns {Map<personName|'宣运物资', {count, amount}>}
 */
async function getUnbatchedInvoicedByPerson() {
  const all = await approvalService.getAllApprovals();
  // 多票求和制（v103）：排除「收齐」的申请（收录≥1 张≠收齐——部分交的申请剩余票仍要
  // 计金额线，旧 1/N 排除会让金额线低估，v96 郭禹澄盲区的新变体）；金额计「剩余额度」
  // （总金额-已收和），已收进票池的部分不重复计。
  const collectedSumMap = await approvalService.getCollectedSumMap();
  const byPerson = new Map();
  for (const record of all) {
    const f = record.fields || {};
    if (f['申请状态'] !== config.approvalStatus.APPROVED) continue;
    if (!approvalService.isActiveProcess(f)) continue;
    const applyNo = f['申请编号'] ? (f['申请编号'].text || String(f['申请编号'])) : '';
    const collected = applyNo ? collectedSumMap.get(applyNo) : null;
    if (!approvalService.hasInvoiceSubmitted(f) && !collected) continue; // 无票（两栏+台账都无）
    if (collected && collectStore.isFullyCollected(collected.sum, approvalService.parseTotalAmount(f['总金额']))) continue; // 已收齐
    const form = f['报销单'];
    if (form !== null && form !== undefined && form !== '') continue; // 已制单
    if (fieldText(f['是否打印']) === '是') continue;
    const raw = f['总金额'];
    const amount = typeof raw === 'number' ? raw : (parseFloat(String(raw ?? '').replace(/,/g, '')) || 0);
    if (!(amount > 0)) continue;
    // 计剩余额度（总金额-已收和）；总金额解析失败时按旧全额口径（保守）
    const counted = collected && Number.isFinite(amount)
      ? Math.round((amount - collected.sum) * 100) / 100
      : amount;
    if (!(counted > 0)) continue; // 剩余额度 ≤0（超交/收齐边缘）不重复计
    const person = (Array.isArray(f['发起人']) && f['发起人'][0]?.name) || '未知发起人';
    // 宣运物资组记录不占发起人名下的 500 线额度，归入组键走独立线
    const group = approvalService.isXuanYunGroup(f) ? approvalService.XUANYUN_GROUP : person;
    const agg = byPerson.get(group) || { count: 0, amount: 0 };
    agg.count++;
    agg.amount = Math.round((agg.amount + counted) * 100) / 100;
    byPerson.set(group, agg);
  }
  return byPerson;
}

// ---------- 批次锁定 ----------

/**
 * 锁定批次：pool 内票（可选按项目过滤）→ 回写采集表「批次」+ 审批表「报销单」栏 →
 * 建批次记录（已锁定，含摘要/用途/笔序）→ 生成 打印 PDF + BOM + 物料清单 + 扫码清单 落附件。
 * 锁定后顺序不可变；迟到票进下一批。
 * @param {object} options {purpose 用途（默认=主项目）, note 备注, operator 操作人（锁定留痕）}
 */
async function lockBatch(batchNo, project, options = {}) {
  if (!batchNo || !batchNo.trim()) throw new Error('批次号不能为空（如 27备赛20步兵5）');
  batchNo = batchNo.trim();

  // 全程按批次号加锁（防并发双锁同一池票——复查 P1-6）；锁内二次查重。
  // batch_ 锁内全程再包 pool 锁（复查 P1：batch_ 锁只互斥同批次号，不同批次号并发 lock
  // 会在互不排斥的情况下各自快照同一票池，同一张票进两批 → 双金额双张数；
  // 嵌套锁顺序恒为 batch_ → pool → proj_，无反向嵌套，安全）。
  // v105：锁内只做锁定本体；未收齐全局聚合与额度预警移到锁外（工位 A#3——两次全表
  // 扫描不占 pool 锁），结果经 result 变量在锁外补充后返回。
  const result = await withLock(`batch_${batchNo}`, () => withLock('pool', async () => {
    const existing = await collectStore.findBatchByName(batchNo);
    if (existing) throw new Error(`批次号已存在：${batchNo}（报销批次表）`);

    let pool = await getPoolWithRecords();
    if (project) pool = pool.filter(p => p.project === project);
    // 按发起人过滤（2026-10-27 曼波定：制单金额线分组维度从项目改人名——个人已开票
    // 未制单满 500 锁一批）。applicant 为多人逗号拼接，任一命中即算
    if (options.person) pool = pool.filter(p => String(p.applicant || '').split(',').map(s => s.trim()).includes(options.person));
    // 多人合并锁定（v113，2026-12-01 曼波令「陈方硕/李妍/陈奕天放一起做一单」）：
    // 任一发起人命中即入批——合并小额零散票省批次数（关账冲刺场景）；摘要主项目取
    // projects[0]（混人批次摘要以首个项目名义，财务按实收核对）
    if (Array.isArray(options.persons) && options.persons.length) {
      const wanted = options.persons.map(s => String(s).trim());
      pool = pool.filter(p => String(p.applicant || '').split(',').map(s => s.trim()).some(n => wanted.includes(n)));
    }
    if (!pool.length) throw new Error('票池中没有可锁定的发票（已全部归批或项目无票）');

    const amount = Math.round(pool.reduce((s, p) => s + p.totalAmount, 0) * 100) / 100;
    const projects = [...new Set(pool.map(p => p.project))];
    const primaryProject = projects[0] || '未归类';
    const purpose = String(options.purpose || '').trim() || config.batch.defaultPurpose;
    const feeItem = String(options.feeItem || '').trim() || config.batch.feeItem;
    const purchaseType = String(options.purchaseType || '').trim() || config.batch.purchaseType;
    const payee = String(options.payee || '').trim() || config.batch.reporterName;
    const payeeAccount = String(options.payeeAccount || '').trim() || config.batch.bankCardNo;
    // 笔序计算与建批包进主项目锁（复查 P1-9）：同项目两笔不同批次号并发锁定时，外层
    // batch_ 锁互不排斥，「数既有批次+1」会撞出同一笔序 → 摘要重复 → 台账按摘要匹配丢账。
    // 嵌套锁顺序恒为 batch_ → proj_（无反向嵌套），安全
    const { ordinal, summary, batchRecord } = await withLock(`proj_${primaryProject}`, async () => {
      const ord = await nextProjectOrdinal(primaryProject);
      const sum = composeSummary({ project: primaryProject, purpose, ordinal: ord });
      // 1. 先建批次记录（已锁定）——锁定主记录先行，后续步骤失败可经 regen/status 自愈，
      //    不会出现「票已出池、批次表无记录」的死局（复查 P1-5）
      const rec = await collectStore.createBatch({
        '批次号': batchNo,
        '项目': projects.join('/'),
        '张数': pool.length,
        '金额合计': amount,
        '状态': collectStore.BATCH_STATUS.LOCKED,
        '锁定时间': Date.now(),
        '摘要': sum,
        '用途': purpose,
        '笔序': ord,
        '费用项': feeItem,
        '采购类型': purchaseType,
        '收款方': payee,
        '收款账号': payeeAccount,
        ...(options.note ? { '备注': options.note } : {}),
        // 操作留痕（复查 P2-4：锁定无操作留痕；有 operator 才写）
        ...(options.operator ? { '最后操作人': options.operator, '最后操作时间': Date.now() } : {}),
      });
      return { ordinal: ord, summary: sum, batchRecord: rec };
    });

    // 2. 采集表回写批次（逐张 catch 收集失败清单——复查 P2-6：中途失败要在回执/备注暴露）
    const markFailed = [];
    for (const p of pool) {
      try {
        await collectStore.updateCollect(p.record_id, { '批次': batchNo });
      } catch (err) {
        console.error(`[批次] 回写采集表批次失败（${p.invoiceNo}）:`, err.message);
        markFailed.push(p.invoiceNo);
      }
    }

    // 3. 审批表「报销单」栏 + 「是否打印」回写（单选，值不存在飞书自动建选项；有申请编号的才回写）。
    //    是否打印=是（2026-09-29 曼波定）：锁定即视为已进打印流程（票已归批不会再进池，附件
    //    生成失败可 regen 自愈，先标无重复制单风险），同时让财务在表格里看到这批已由机器人处理
    let approvalWritten = 0;
    if (pool.some(p => p.applyNo)) {
      const approvals = await bitableApi.listAllRecords(config.bitable.approvalTableId);
      const recordByApplyNo = new Map();
      for (const r of approvals) {
        const f = r.fields || {};
        const no = f['申请编号'] ? (f['申请编号'].text || String(f['申请编号'])) : '';
        if (no) recordByApplyNo.set(no, r);
      }
      // 报销单号按财务手工命名规则（2026-10-19 曼波定）：兵种 27对抗31重装6 / 非兵种 27团队建设4
      const projectSeq = await nextProjectSeq(primaryProject, approvals);
      const reimburseNo = formatReimbursementNo({
        season: config.batch.season, purpose, ordinal, project: primaryProject, projectSeq,
      });
      // 报销单号落批次表（审批表值↔批次号映射：补收迟到票自动归属到未确认批次用，2026-10-20）
      try {
        await collectStore.updateBatch(batchRecord.record_id, { '报销单号': reimburseNo });
      } catch (err) {
        console.warn('[批次] 报销单号落批次表失败（不影响锁定）:', err.message);
      }
      for (const p of pool) {
        if (!p.applyNo) continue;
        const hit = recordByApplyNo.get(p.applyNo);
        if (!hit) continue;
        try {
          await bitableApi.updateRecord(config.bitable.approvalTableId, hit.record_id, { '报销单': reimburseNo, '是否打印': '是' });
          approvalWritten++;
        } catch (err) {
          console.error(`[批次] 回写审批表报销单栏失败（${p.applyNo}）:`, err.message);
          markFailed.push(p.applyNo);
        }
      }
    }

    // 4. 生成全套交付件（失败不阻断锁定，可 /approval-batch regen 重生成——复查 P2-5）。
    //    deferDelivery（2026-09-29 曼波定两阶段流程）：自动锁定只建批+打标+群发详情卡，
    //    财务群里 confirm 后才由 confirmDelivery → regenerateBatchFiles 生成交付件+发二维码卡；
    //    人工 lock 无此环节（人本来就在场）
    const meta = { summary, purpose, ordinal, feeItem, purchaseType };
    let pdfToken = null, docxToken = null, bomToken = null, mlToken = null, specialPdfToken = null, specialDocxToken = null, ssToken = null, scanItems = [];
    const specials = pool.filter(isSpecialItem);
    if (!options.deferDelivery) {
      try { pdfToken = await uploadBatchPdf(batchNo, pool); } catch (err) { console.error('[批次] 打印 PDF 生成失败:', err.message); }
      try { docxToken = await uploadBatchDocx(batchNo, pool); } catch (err) { console.error('[批次] 打印件 docx 生成失败:', err.message); }
      try { bomToken = await uploadBatchBom(batchNo, pool); } catch (err) { console.error('[批次] BOM 生成失败:', err.message); }
      try { mlToken = await uploadBatchMaterialList(batchNo, pool, meta); } catch (err) { console.error('[批次] 物料清单生成失败:', err.message); }
      try { ({ token: ssToken, scanItems } = await uploadBatchScanSheetDocx(batchNo, pool)); } catch (err) { console.error('[批次] 扫码清单生成失败:', err.message); }
      if (specials.length) {
        try { specialPdfToken = await uploadBatchSpecialSheetPdf(batchNo, specials); } catch (err) { console.error('[批次] 特殊事项附页 PDF 生成失败:', err.message); }
        try { specialDocxToken = await uploadBatchSpecialSheetDocx(batchNo, specials); } catch (err) { console.error('[批次] 特殊事项附页 docx 生成失败:', err.message); }
      }
      const attach = {};
      if (pdfToken || docxToken) {
        attach['打印文件'] = [
          ...(pdfToken ? [{ file_token: pdfToken }] : []),
          ...(docxToken ? [{ file_token: docxToken }] : []),
        ];
      }
      if (specialPdfToken || specialDocxToken) {
        attach['特殊事项附页'] = [specialPdfToken, specialDocxToken].filter(Boolean).map((t) => ({ file_token: t }));
      }
      if (bomToken) attach['BOM表'] = [{ file_token: bomToken }];
      if (mlToken) attach['物料清单'] = [{ file_token: mlToken }];
      if (ssToken) attach['扫码清单'] = [{ file_token: ssToken }];
      if (Object.keys(attach).length) await collectStore.updateBatch(batchRecord.record_id, attach);
    }

    // 5. 打标失败暴露（复查 P2-6）：批次备注追加 + 返回给回执，财务可对漏标票人工补
    if (markFailed.length) {
      const markNote = `${markFailed.length} 张打标失败（${markFailed.slice(0, 5).join('、')}${markFailed.length > 5 ? '…' : ''}）`;
      try {
        await collectStore.updateBatch(batchRecord.record_id, {
          '备注': [options.note, markNote].filter(Boolean).join('；'),
        });
      } catch (err) {
        console.error('[批次] 打标失败备注回写失败:', err.message);
      }
    }

    return {
      batchNo, count: pool.length, amount, projects, approvalWritten,
      pdfToken, docxToken, bomToken, mlToken, specialPdfToken, specialDocxToken,
      ssToken, scanItems,
      specialCount: specials.length,
      summary, purpose, ordinal, markFailed,
      primaryProject,
      warningCount: pool.filter(i => i.verifyStatus !== '通过' || i.amountInvalid).length,
      abnormalItems: collectAbnormalItems(pool),
      missingContent: pool.filter(i => !i.invoiceContent).length,
      // 空白票面计数（2026-11-18 检测批）：memo 过的票才有 __blankValue——锁定 deferDelivery
      // 阶段不渲染，此处全为 undefined 恒 0；confirm/regen 渲染后再触发 lock 侧已不在。
      // 空白计数实际经 doRegenerateBatchFiles 侧统计（同 memo 复用）
      blankCount: pool.filter(i => i.__blankValue === true || i.__dataMissing === true).length,
      recordId: batchRecord.record_id, items: pool,
    };
  }));

  // 锁定后聚合 reconcile（v109，吴子建 1127 实案：锁定瞬间按「剩余额度」比单票把 11 张
  // 收齐票全标「金额不符」吓财务 reject——票其实与申请分毫不差。补采收齐后聚合和=总额，
  // 此处逐申请聚合回写翻「通过」，详情卡不再假警报；只覆盖金额类状态，抬头存疑保留）。
  try {
    const bf = require('./backfillService');
    const seenApply = new Set();
    for (const i of result.items) {
      if (!i.applyNo || i.applyAmount === null || seenApply.has(i.applyNo)) continue;
      seenApply.add(i.applyNo);
      await bf.reconcileApplyAmount(i.applyNo, i.applyAmount);
    }
    // 状态回写后重算票池行的校验状态（abnormalItems/warningCount 依赖 verifyStatus）
    const fresh = await collectStore.listCollect();
    const freshMap = new Map(fresh.map(r => [r.record_id, String((r.fields || {})['校验状态'] || '')]));
    for (const i of result.items) i.verifyStatus = freshMap.get(i.record_id) || i.verifyStatus;
    result.warningCount = result.items.filter(i => i.verifyStatus !== '通过' || i.amountInvalid).length;
    result.abnormalItems = collectAbnormalItems(result.items);
  } catch (err) {
    console.warn('[批次] 锁定后聚合校验失败（按锁定时状态展示）:', err.message);
  }

  // 未收齐申请聚合对账 + 项目额度预警（v105 重构，全量审查工位 A#3/B#2）：
  // **移出锁外**（额度查询/notFullyCollected 两次全表扫描不占 pool 锁——预警本不阻断锁定，
  // 旧版在锁内做拉长并发 lock 争抢窗口）；**全局口径**（工位 B#2 真口径分裂修复：v103 用
  // 本批局部聚合 vs 全局总额，跨批申请会误报「还差」——实案：总额 1000=5×200，A 批收 400
  // B 批收 600，B 批会报「已收 600/还差 400」而 400 其实在 A 批。改用 sumByApplyNo 全局
  // 已收和（批次记录已建，本批票已进聚合），「还差」才是真差额）。
  try {
    const collectedSumMap = await collectStore.sumByApplyNo();
    const seen = new Set();
    const notFullyCollected = [];
    for (const i of result.items) {
      if (!i.applyNo || i.applyAmount === null || !(i.applyAmount > 0) || seen.has(i.applyNo)) continue;
      seen.add(i.applyNo);
      const agg = collectedSumMap.get(i.applyNo) || { sum: 0, count: 0 };
      if (agg.sum < i.applyAmount - 0.01) {
        notFullyCollected.push({
          applyNo: i.applyNo,
          count: agg.count,
          collected: Math.round(agg.sum * 100) / 100,
          total: i.applyAmount,
          short: Math.round((i.applyAmount - agg.sum) * 100) / 100,
        });
      }
    }
    notFullyCollected.sort((a, b) => b.short - a.short);
    result.notFullyCollected = notFullyCollected;
  } catch (err) {
    console.warn('[批次] 未收齐聚合对账失败（跳过）:', err.message);
  }

  // 项目额度超支预警（2026-11-21 曼波定额度功能）：本批锁定后主项目剩余 < 0 → 🚨 进回执。
  // 时序：批次记录已建（占用已生效）→ quota.remaining 即 after 值，before=remaining+本批金额（防双重扣）。
  // 预警不阻断锁定（额度是管理信号不是硬闸）；无配置/查询失败静默跳过。
  try {
    const quotaService = require('./quotaService');
    const q = await quotaService.getProjectQuota(result.primaryProject);
    if (q && q.remaining < 0) {
      result.quotaAlert = {
        project: result.primaryProject,
        remainingBefore: Math.round((q.remaining + result.amount) * 100) / 100,
        remainingAfter: q.remaining,
        quota: q.quota,
      };
      console.warn(`[批次] 项目额度预警：${result.primaryProject} 锁定本批 ¥${result.amount.toFixed(2)} 后剩余 ¥${q.remaining.toFixed(2)}（额度 ¥${q.quota.toFixed(2)}）——超支`);
    }
  } catch (err) {
    console.warn('[批次] 项目额度查询失败（预警跳过）:', err.message);
  }

  return result;
}

// ---------- 交付包元数据（摘要/笔序/归档名） ----------

/** 下一笔序（2026-09-29 曼波定改口径）：财务的「第N笔」是**全局**递增（台账历史行不分
 *  项目，实样飞镖第二十四笔/步兵已做三十笔共用一个序列）——从台账摘要列（C 列）解析
 *  历史最大「第X笔」接续（中文/阿拉伯序号都认）；台账不可用回落「本项目机器人批次数
 *  + BATCH_ORDINAL_BASE 基数」（基数留给财务口供进度，如 29 → 下一笔 30）。
 *  此前实现「同项目机器人批次数+1」完全没接财务手工进度，自动批次恒「第一笔」 */
async function nextProjectOrdinal(primaryProject) {
  const { cnOrdinalToNum } = require('../utils/cny');
  try {
    const ledger = require('./ledgerSheetService');
    const { sheetId, rowCount } = await ledger.resolveSheet();
    // 上限对齐 readGrid 的 5000（对抗审查 P2-4：cap 过小 → 台账增长超限后历史笔序读不到，
    // 新批次重用旧序号 → 摘要撞车 → 台账回填改错行）
    const grid = await ledger.readGrid(sheetId, Math.min(rowCount || 5000, 5000));
    let maxSeen = 0;
    for (const row of grid) {
      const summary = String((row && row[2]) ?? ''); // C 列（SUMMARY_COL_INDEX 同源）
      const m = summary.match(/第(.+?)笔/);
      if (m) {
        const n = cnOrdinalToNum(m[1]);
        if (n > maxSeen) maxSeen = n;
      }
    }
    // 2026-10-19 修（笔序撞车实案）：台账只在 submit/paid/reject 时写入——已锁定但未提交的
    // 批次不在台账里，连续两单会算出同一笔序（自动-重装机器人-1017 / 自动-团队建设-1017 /
    // 自动-重装机器人-1018 实案全为「第三十一笔」，将来台账回填按摘要匹配会撞行）。
    // 合并批次表「笔序」列已占用值（含未提交批次）取 max。
    try {
      const batches = await collectStore.listBatches();
      for (const b of batches) {
        const n = Number(b.fields['笔序']);
        if (Number.isFinite(n) && n > maxSeen) maxSeen = n;
      }
    } catch (batchErr) {
      console.warn(`[批次] 批次表笔序读取失败（仅按台账+基数计算，注意撞号风险）: ${batchErr.message}`);
    }
    if (maxSeen > 0 || config.batch.ordinalBase > 0) {
      // 基数=「台账之外的财务进度下限」（台账常滞后于实际制单——曼波口供 30 笔时台账仅录到 25）
      return Math.max(maxSeen, config.batch.ordinalBase || 0) + 1;
    }
    console.warn('[批次] 台账无「第N笔」历史行且未配基数，回落本地批次计数');
  } catch (err) {
    console.warn(`[批次] 台账笔序读取失败（回落本地批次计数）: ${err.message}`);
  }
  // 回落：本项目机器人批次数 + 配置基数（台账未配置/失败时的接续手段）
  const batches = await collectStore.listBatches();
  // 项目名自身含 '/' 时 split('/') 会把它劈成两段、includes 永不命中——
  // 此时改用「项目」字段精确等值计数
  const count = String(primaryProject).includes('/')
    ? batches.filter(b => String(b.fields['项目'] || '') === primaryProject).length
    : batches.filter(b => String(b.fields['项目'] || '').split('/').includes(primaryProject)).length;
  return count + 1 + (config.batch.ordinalBase || 0);
}

// ---------- 报销单号命名（对齐财务手工历史格式，2026-10-19 曼波定） ----------
// 人工历史值规律（33 种值解析）：
//   兵种类：{赛季}{用途简称}{全局笔序}{兵种简称}{项目内笔序}  实样：27对抗23重装4 / 27备赛15步兵4
//   非兵种：{赛季}{项目名}{项目内笔序}                       实样：27团队建设1 / 27实验室建设4 / 27crtc1
// 兵种=项目分组（曼波口径：重装/步兵/工程/英雄/飞镖/无人机/雷达，简称去「机器人」后缀）；
// 项目内笔序 = 审批表该项目报销单历史值（人工值+机器人生成值）末位数字 max+1。

const BINGZHONG_SHORT = {
  '重装机器人': '重装',
  '步兵机器人': '步兵',
  '工程机器人': '工程',
  '英雄机器人': '英雄',
  '飞镖': '飞镖',
  '无人机': '无人机',
  '雷达': '雷达',
};

/** 项目内笔序：解析审批表该项目的报销单历史值末位数字取 max+1。
 *  跳过旧版机器值（自动- 前缀，其尾数 1017/1018 会污染计数）与「无需报销」等非编号值。 */
async function nextProjectSeq(project, approvals) {
  const label = BINGZHONG_SHORT[project] || project;
  let max = 0;
  for (const r of approvals) {
    const v = fieldText(r.fields['报销单']);
    if (!v || /^自动-/.test(String(v)) || !String(v).includes(label)) continue;
    const m = String(v).match(/(\d+)\s*$/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > 0 && n <= 200 && n > max) max = n; // 上限护栏：防历史脏值（年份/批次号尾数）污染
    }
  }
  return max + 1;
}

/** 报销单号拼装（兵种带用途简称；非兵种不带） */
function formatReimbursementNo({ season, purpose, ordinal, project, projectSeq }) {
  // BATCH_SEASON 实配「27赛季」（摘要用全值），命名按人工格式取纯赛季号「27」
  const seasonStr = String(season || '').replace(/赛季$/, '');
  const short = BINGZHONG_SHORT[project];
  if (short) {
    const purposeShort = String(purpose || '').replace(/赛$/, ''); // 对抗赛→对抗 / 备赛→备赛
    return `${seasonStr}${purposeShort}${ordinal}${short}${projectSeq}`;
  }
  return `${seasonStr}${project}${projectSeq}`;
}

/** 摘要拼装（照财务实样段序：机甲大师实验室-27赛季-对抗赛-飞镖机器人-材料费-第二十四笔——
 *  用途段在前、项目段在后，2026-09-29 曼波核对：机器人生成曾把项目名放用途位造成重复段） */
function composeSummary({ project, purpose, ordinal }) {
  const parts = [config.batch.summaryPrefix, config.batch.season, purpose, project, config.batch.feeType]
    .map(s => String(s || '').trim()).filter(Boolean);
  const cn = numToCnOrdinal(ordinal);
  parts.push(cn ? `第${cn}笔` : `第${ordinal}笔`);
  return parts.join('-');
}

/** 归档文件夹名建议（照财务实样：20260920-对抗赛-飞镖-第二十四笔-237.04；非法字符替换）。
 *  ymd 用上海时区（对抗审查 P3-3：此前服务器本地时区，跨日边界日期倒退一天） */
function buildArchiveFolderName({ dateMs, project, purpose, ordinal, amount }) {
  const d = new Date((dateMs || Date.now()) + 8 * 60 * 60 * 1000);
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  const sanitize = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '-').trim();
  const parts = [ymd, sanitize(project), sanitize(purpose || project)];
  if (ordinal) {
    const cn = numToCnOrdinal(ordinal);
    parts.push(cn ? `第${cn}笔` : `第${ordinal}笔`);
  }
  parts.push(Number(amount).toFixed(2));
  return parts.join('-');
}

/** 毫秒时间戳 → 'YYYY-MM-DD'（开票日期展示；上海时区——对抗审查 P3-3）
 *  批次号 → 文件名安全段（P3-6：项目名含 / 等字符会让媒体上传被拒） */
function batchNoFileSafe(batchNo) {
  return String(batchNo || '').replace(/[/:*?"<>|]/g, '-').trim();
}

function fmtDateMs(ms) {
  const d = new Date((ms || Date.now()) + 8 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

// ---------- 批次附件重生成（/approval-batch regen） ----------

/** 重新生成指定批次的交付件（打印件/BOM/物料清单/扫码清单，生成失败自愈入口——复查 P2-5）。
 *  外壳按批次号加锁（对抗审查 P2-1：与 confirm/reject 并发会双份附件互相覆盖+双二维码卡；
 *  confirmDelivery 持同 key 锁调内部无锁版，避免自死锁） */
async function regenerateBatchFiles(batchNo) {
  return withLock(`batch_${batchNo}`, () => doRegenerateBatchFiles(batchNo));
}

async function doRegenerateBatchFiles(batchNo) {
  const batch = await collectStore.findBatchByName(batchNo);
  if (!batch) throw new Error(`批次不存在：${batchNo}`);
  const collects = (await collectStore.listCollect()).filter(r => String(r.fields['批次'] || '') === batchNo);
  if (!collects.length) throw new Error(`批次 ${batchNo} 下没有采集记录`);

  const byApplyNo = await approvalFieldsByApplyNo();
  // 采集记录 → item 映射与票池共用一份（含 collectedAt，打印件顺序=采集时间序——复查 P1-8）
  const items = collects
    .map((r) => collectToItem(r, byApplyNo))
    .sort((a, b) => a.collectedAt - b.collectedAt);

  // 附件下载缓存 + 分批并行预热（2026-10-20，曼波「分批生成延迟发送，保证一次性发送」）：
  // 同一票面此前在 打印PDF/docx/扫码清单 三处各下载一次（16 票=48 次串行下载，confirm 总时长
  // 超 hub 60s 转发超时 → 群里先出「服务暂不可用」兜底错、卡延后到——本次缓存+并行一次下完，
  // 全链压进 60s，回复与交付卡一次性完整发出）
  const dlCache = new Map();
  const urlByToken = Object.assign({}, ...items.map(i => i.fileUrls || {}));
  const allTokens = [...new Set(items.flatMap(i => i.fileTokens))];
  const CHUNK = 5;
  for (let i = 0; i < allTokens.length; i += CHUNK) {
    await Promise.all(allTokens.slice(i, i + CHUNK).map(async (token) => {
      dlCache.set(token, await downloadMediaSafe(token, null, urlByToken));
    }));
  }

  // 元数据（旧批次可能没有摘要/用途/笔序列 → 回落重算，不炸）
  const bf = batch.fields;
  const primaryProject = String(bf['项目'] || '').split('/')[0] || '未归类';
  const purpose = String(bf['用途'] || '') || primaryProject;
  const ordinal = Number(bf['笔序']) || await nextProjectOrdinal(primaryProject);
  const summary = String(bf['摘要'] || '') || composeSummary({ project: primaryProject, purpose, ordinal });
  const meta = {
    summary, purpose, ordinal,
    feeItem: String(bf['费用项'] || ''),
    purchaseType: String(bf['采购类型'] || ''),
  };

  // 金额漂移核对（复查 P1）：regen 用采集表现值重造交付件，若与批次锁定时记录的
  // 「金额合计」对不上（票被挪动/金额被改），如实暴露给回执与批次备注，财务核对台账
  const regenTotal = Math.round(items.reduce((s, i) => s + i.totalAmount, 0) * 100) / 100;
  const recordedTotal = typeof bf['金额合计'] === 'number' ? bf['金额合计'] : (parseFloat(bf['金额合计']) || 0);
  const amountDrift = Math.abs(regenTotal - recordedTotal) > 0.005
    ? { recorded: recordedTotal, current: regenTotal }
    : null;

  let pdfToken = null, docxToken = null, bomToken = null, mlToken = null, specialPdfToken = null, specialDocxToken = null, ssToken = null, scanItems = [];
  try { pdfToken = await uploadBatchPdf(batchNo, items, { dlCache }); } catch (err) { console.error('[批次] 打印 PDF 重生成失败:', err.message); }
  try { docxToken = await uploadBatchDocx(batchNo, items, { dlCache }); } catch (err) { console.error('[批次] 打印件 docx 重生成失败:', err.message); }
  try { bomToken = await uploadBatchBom(batchNo, items); } catch (err) { console.error('[批次] BOM 重生成失败:', err.message); }
  try { mlToken = await uploadBatchMaterialList(batchNo, items, meta); } catch (err) { console.error('[批次] 物料清单重生成失败:', err.message); }
  try { ({ token: ssToken, scanItems } = await uploadBatchScanSheetDocx(batchNo, items, { dlCache })); } catch (err) { console.error('[批次] 扫码清单重生成失败:', err.message); }
  const specials = items.filter(isSpecialItem);
  if (specials.length) {
    try { specialPdfToken = await uploadBatchSpecialSheetPdf(batchNo, specials); } catch (err) { console.error('[批次] 特殊事项附页 PDF 重生成失败:', err.message); }
    try { specialDocxToken = await uploadBatchSpecialSheetDocx(batchNo, specials); } catch (err) { console.error('[批次] 特殊事项附页 docx 重生成失败:', err.message); }
  }
  const attach = {};
  if (pdfToken || docxToken) {
    attach['打印文件'] = [
      ...(pdfToken ? [{ file_token: pdfToken }] : []),
      ...(docxToken ? [{ file_token: docxToken }] : []),
    ];
  }
  if (specialPdfToken || specialDocxToken) {
    attach['特殊事项附页'] = [specialPdfToken, specialDocxToken].filter(Boolean).map((t) => ({ file_token: t }));
  }
  if (bomToken) attach['BOM表'] = [{ file_token: bomToken }];
  if (mlToken) attach['物料清单'] = [{ file_token: mlToken }];
  if (ssToken) attach['扫码清单'] = [{ file_token: ssToken }];
  if (Object.keys(attach).length) await collectStore.updateBatch(batch.record_id, attach);
  if (amountDrift) {
    try {
      const prevNote = String(bf['备注'] || '');
      // v109（补采异步化配套）：漂移=异步补采并入迟到票/票被挪动的痕迹——**顺带刷新
      // 「张数/金额合计」为现值**，批次表与台账统计/额度占用同源不再滞后（备注仍留痕历史值）
      await collectStore.updateBatch(batch.record_id, {
        '张数': items.length,
        '金额合计': regenTotal,
        '备注': `${prevNote ? `${prevNote}；` : ''}⚠️ regen 后金额与锁定值不一致（记录 ¥${recordedTotal.toFixed(2)} / 实际 ¥${regenTotal.toFixed(2)}），已按实际刷新张数/金额（v109），请核对台账`,
      });
    } catch (err) {
      console.error('[批次] 金额漂移备注回写失败:', err.message);
    }
  }
  // 未收齐申请聚合对账（v105 全局口径，与 lockBatch 同款——工位 B#2：局部聚合 vs 全局
  // 总额在跨批申请上误报「还差」，改 sumByApplyNo 全局已收和；quotaAlert 同步补齐——
  // 工位 B#6：confirm/regen 交付卡此前不带额度预警，confirm 前若有新锁批拉低剩余不会刷新）
  let notFullyCollected = [];
  let quotaAlert = null;
  try {
    const collectedSumMap = await collectStore.sumByApplyNo();
    const seen = new Set();
    for (const i of items) {
      if (!i.applyNo || i.applyAmount === null || !(i.applyAmount > 0) || seen.has(i.applyNo)) continue;
      seen.add(i.applyNo);
      const agg = collectedSumMap.get(i.applyNo) || { sum: 0, count: 0 };
      if (agg.sum < i.applyAmount - 0.01) {
        notFullyCollected.push({ applyNo: i.applyNo, count: agg.count, collected: Math.round(agg.sum * 100) / 100, total: i.applyAmount, short: Math.round((i.applyAmount - agg.sum) * 100) / 100 });
      }
    }
    notFullyCollected.sort((a, b) => b.short - a.short);
  } catch (err) {
    console.warn('[批次] 未收齐聚合对账失败（跳过）:', err.message);
  }
  try {
    const quotaService = require('./quotaService');
    const primaryProjectRegen = String(bf['项目'] || '').split('/')[0] || '未归类';
    const q = await quotaService.getProjectQuota(primaryProjectRegen);
    if (q && q.remaining < 0) {
      quotaAlert = { project: primaryProjectRegen, remainingBefore: Math.round((q.remaining + regenTotal) * 100) / 100, remainingAfter: q.remaining, quota: q.quota };
    }
  } catch (err) {
    console.warn('[批次] regen 额度查询失败（预警跳过）:', err.message);
  }

  return { batchNo, count: items.length, project: String(bf['项目'] || ''), summary: String(bf['摘要'] || ''), amount: regenTotal, pdfToken, docxToken, bomToken, mlToken, specialPdfToken, specialDocxToken, ssToken, scanItems, specialCount: specials.length, abnormalItems: collectAbnormalItems(items), notFullyCollected, quotaAlert, amountDrift, blankCount: items.filter(i => i.__blankValue === true || i.__dataMissing === true).length };
}

// ---------- 财务三件套②：打印 PDF（录入序，一页两票，A4 竖版） ----------

async function downloadMediaSafe(fileToken, dlCache = null, urlByToken = null) {
  if (dlCache && dlCache.has(fileToken)) return dlCache.get(fileToken);
  try {
    // 高级权限 base：优先走记录接口的预鉴权 url（含 extra 鉴权参数）；失败回落裸 token
    // （低级权限 base 无 url，裸 token 直下；两类 base 同一入口兼容）
    const url = urlByToken && urlByToken[fileToken];
    const buf = url
      ? await client.downloadMediaByUrl(url).catch(async (err) => {
          console.warn(`[批次] 预鉴权 url 下载失败（${String(fileToken).slice(0, 12)}…）: ${err.message}，回落裸 token`);
          return client.downloadMedia(fileToken);
        })
      : await client.downloadMedia(fileToken);
    if (dlCache) dlCache.set(fileToken, buf);
    return buf;
  } catch (err) {
    console.warn(`[批次] 附件下载失败（${String(fileToken).slice(0, 12)}…）: ${err.message}`);
    if (dlCache) dlCache.set(fileToken, null);
    return null;
  }
}

// ---------- 空白票面检测（2026-11-18 增强批，863426 空白票实案） ----------
// 实案：队员交来的数电票版式文件结构合法但数据层未写入（二维码模板层在、票面全空），
// QR 通道照常识别入账 → 打印件出现整页白纸，财务装订归档时才发现。
// 检测：渲染帧非白像素占比（正常发票文字+表格密度 >2%；空白模板 <0.5%）。
// 结果记 item.blankPage（懒计算 memo 到 item 对象），打印件占位升级+批次 blankCount 计数。

const BLANK_INK_RATIO = 0.005;   // 非白像素占比阈值（低于此=空白票面）
const BLANK_RENDER_WIDTH = 480;  // 检测渲染宽（够分清文字块，省内存）
const BLANK_MIN_PIXELS = 40000;  // 最小统计像素数（~250×160）：过小样本占比无统计意义，
                                 // 且真票面文字块数量也远超此阈值的可分辨下限

/** 渲染帧非白像素占比（0~1）。非图/解码失败返回 null（不作空白判定）。 */
async function inkRatioOf(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
    if (!(buf.slice(0, 4).toString('latin1') === '%PDF' || buf[0] === 0xFF || buf[0] === 0x89)) return null;
    let png;
    if (buf.slice(0, 4).toString('latin1') === '%PDF') {
      const pages = await invoiceParser.renderPdfPages(buf, 1, 1);
      if (!pages || !pages.length) return null;
      png = pages[0];
    } else {
      png = buf;
    }
    const { data, info } = await sharp(png)
      .resize({ width: BLANK_RENDER_WIDTH, withoutEnlargement: true })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const total = info.width * info.height;
    // 样本过小（测试夹具/异常小图）不做空白判定（占比无统计意义，宁可漏判不可误伤真票）
    if (total < BLANK_MIN_PIXELS) return null;
    let ink = 0;
    for (let i = 0; i < total; i++) {
      if (data[i] < 200) ink++; // 灰度 <200 视为笔迹/印刷（白底 255，纸纹噪声 >230）
    }
    return ink / total;
  } catch (err) {
    console.warn(`[批次] 空白票面检测失败（不阻塞，按有内容处理）: ${err.message}`);
    return null;
  }
}

/** item 的「版式数据层缺失」判定（v110，宣运-1130 实案：队员批量交来打印空壳 PDF——
 *  QR 有数据采集通过、票面无明细层，打印必空白；ink 阈值抓不到【模板+税号墨量 5.7%】）。
 *  口径：PDF 票文本层 <600 字符 且 无价税合计数值特征（¥金额/大写金额）→ 数据层缺失。
 *  memo 到 item.__dataMissing（与 blankPageOf 同款懒计算）；并轨计入 blankCount 标注。
 *  对照实测：好票（823306）文本层 2377 字符含明细 15+ 行；空壳（050541）仅 223 字符纯模板标签。 */
async function dataLayerMissingOf(item, buf) {
  if (item.__dataMissingChecked) return item.__dataMissing;
  item.__dataMissingChecked = true;
  item.__dataMissing = false;
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 8) return false;
    if (buf.slice(0, 4).toString('latin1') !== '%PDF') return false; // 仅 PDF（图片票无此问题）
    const { PDFParse } = require('pdf-parse');
    const parser = new PDFParse({ data: new Uint8Array(buf) });
    let text = '';
    try {
      const res = await parser.getText();
      text = String(res.text || '');
    } finally {
      // pdfjs 实例必须 destroy（批量解析不销毁会状态污染后续 getText——v110 批量诊断
      // 实案：无 destroy 的循环把好票误判「无明细」，单票复测还原真身）
      await parser.destroy().catch(() => {});
    }
    // 数据层判定（v110 二版）：**货物明细行**是数电票数据层的本质特征（税收分类简称
    // `*类别*名称`，普票/专票必带）——空壳版式只有模板表头（项目名称/规格型号…）无数据行。
    // （一版曾用「长度<600 且无价税合计数值」——批量诊断实证 pdfjs 无 destroy 会状态污染
    //  产生假阳性/假阴性双坑，且「有票号金额但无明细」的半空壳会漏判，明细行才是本质特征）
    const hasItemList = /\*[^*\n]{1,30}\*/.test(text);
    item.__dataMissing = !hasItemList;
    if (item.__dataMissing) {
      console.warn(`[批次] 版式数据层缺失检出（尾号 ${String(item.invoiceNo || '').slice(-6)}，文本层 ${text.length} 字符无货物明细行）——打印为空白壳，blankCount 标注（队员需重新下载含数据版式或拍照）`);
    }
    return item.__dataMissing;
  } catch (err) {
    console.warn(`[批次] 版式数据层检测失败（不阻塞）: ${err.message.slice(0, 60)}`);
    return false;
  }
}

/** item 的空白判定（memo 到 item 上；PDF 多页票只查首页——首页空白即整票无效） */
async function blankPageOf(item, buf, dlCache) {
  if (item.__blankChecked) return item.__blankValue;
  // 检测用渲染帧与打印用下载帧分开算（同 token 缓存命中时零额外下载）
  let target = buf;
  if (!target && item.fileTokens.length) {
    target = await downloadMediaSafe(item.fileTokens[0], dlCache, item.fileUrls);
  }
  const ratio = target ? await inkRatioOf(target) : null;
  item.__blankChecked = true;
  item.__blankValue = ratio !== null && ratio < BLANK_INK_RATIO;
  if (item.__blankValue) {
    console.warn(`[批次] 空白票面检出（尾号 ${String(item.invoiceNo || '').slice(-6)}，非白占比 ${ratio ? ratio.toFixed(4) : '?'}）——v108 原件直搬不替换，仅 blankCount 标注（交付卡提醒队员核对；若系渲染丢叠加层误报财务会按原件处置）`);
  }
  return item.__blankValue;
}

async function uploadBatchPdf(batchNo, items, opts = {}) {
  const dlCache = opts.dlCache || null;
  const out = await PDFDocument.create();
  let index = 0;
  for (const item of items) {
    if (!item.fileTokens.length) {
      addPlaceholderPage(out, index, item, '票面原件缺失（采集时未成功转存），请财务手工补复印');
      index++;
      continue;
    }
    for (const token of item.fileTokens) {
      const buf = await downloadMediaSafe(token, dlCache, item.fileUrls);
      if (!buf) {
        addPlaceholderPage(out, index, item, '票面原件下载失败，请财务手工补');
        index++;
        continue;
      }
      // 空白票面检测（2026-11-18，863426 实案）——v108 口径修正（曼波定「交付=原件搬运，
      // 识别只管字段」）：检出**不再替换占位页**（识别域判断污染交付域——财务确认原件没
      // 问题而打印件变白纸的实案=pdfjs 渲染丢叠加层中文，我们没资格断定「原件空」），
      // 原件照常排版直搬，检测值降级为标注信号（blankCount 进交付卡/详情卡提醒队员核对；
      // 真空票由打印实纸自然暴露，财务按原件处置）。blankPageOf 仍跑（blankCount 数据源），
      // 仅 uploadBatchPdf 不再消费其结果做替换。
      // v110 新增「数据层缺失」检测（宣运-1130 实案：10 张 PDF 全是无数据层打印空壳——
      // QR 有数据采集通过，票面打印必空白，ink 阈值抓不到【模板线框+税号墨量 5.7%】）：
      // PDF 票文本层 <600 字符且无价税合计数值 → 版式缺数据，并入 blankCount 标注。
      await blankPageOf(item, buf, dlCache).catch(() => {});
      if (!item.__blankValue) await dataLayerMissingOf(item, buf).catch(() => {});
      index = await addInvoiceToPdf(out, buf, index, item);
    }
  }
  if (index === 0) throw new Error('批次内没有任何可排版的票面');

  const bytes = await out.save();
  const uploaded = await client.uploadMediaToBitable(Buffer.from(bytes), `报销单_${batchNoFileSafe(batchNo)}_打印件.pdf`);
  return uploaded;
}

/** 票位底部 y：index 偶=上半页（顶 841.89-30），奇=下半页（顶=上半页底）；内容顶对齐缩放后贴顶 */
function slotBottomY(isTop, contentHeight) {
  const slotTop = isTop ? A4.height - 30 : A4.height - 30 - SLOT.height;
  return slotTop - contentHeight;
}

/** 半页票位排版：两票一页；PDF 原件每页占一个票位（缩放适配） */
async function addInvoiceToPdf(out, buf, index, item) {
  const isPdf = buf.length > 4 && buf.slice(0, 4).toString('latin1') === '%PDF';

  if (isPdf) {
    const src = await PDFDocument.load(buf);
    const pages = await out.copyPages(src, src.getPageIndices());
    for (const p of pages) {
      if (index % 2 === 0) out.addPage([A4.width, A4.height]);
      const target = out.getPage(out.getPageCount() - 1);
      // 2026-10-19 修（1018 实案）：pdf-lib 1.17 的 drawPage 只接受 PDFEmbeddedPage，
      // 直接传复制页（PDFPage）会抛 "embeddedPage must be of type PDFEmbeddedPage, but
      // was actually of type NaN" → 整份打印 PDF 生成失败（此前仅有图片票的批次未暴露）。
      const embedded = await out.embedPage(p);
      const pw = embedded.width, ph = embedded.height;
      const scale = Math.min(SLOT.width / pw, SLOT.height / ph);
      const w = pw * scale, h = ph * scale;
      target.drawPage(embedded, { x: (A4.width - w) / 2, y: slotBottomY(index % 2 === 0, h), width: w, height: h });
      index++;
    }
    return index;
  }

  // 图片（jpg/png）
  let img;
  try {
    img = isPng(buf) ? await out.embedPng(buf) : await out.embedJpg(buf);
  } catch (err) {
    addPlaceholderPage(out, index, item, `票面图片解码失败（${err.message.slice(0, 40)}），请财务手工补`);
    return index + 1;
  }
  if (index % 2 === 0) out.addPage([A4.width, A4.height]);
  const target = out.getPage(out.getPageCount() - 1);
  const scale = Math.min(SLOT.width / img.width, SLOT.height / img.height);
  const w = img.width * scale, h = img.height * scale;
  target.drawImage(img, { x: (A4.width - w) / 2, y: slotBottomY(index % 2 === 0, h), width: w, height: h });
  return index + 1;
}

function isPng(buf) {
  return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}

function addPlaceholderPage(out, index, item, reason) {
  // 占位页：整页说明（不参与两票拼版，避免打印件顺序歧义）。
  // 注意 pdf-lib 内置字体仅 WinAnsi，只能 ASCII（中文说明见批次表 BOM/备注）
  const page = out.addPage([A4.width, A4.height]);
  page.drawText(`Slot ${index + 1} | ${item.applyNo || 'N/A'} | no.${item.invoiceNo.slice(-6)} | CNY ${item.totalAmount.toFixed(2)}`, {
    x: 50, y: A4.height - 120, size: 16,
  });
  page.drawText(`MISSING ORIGINAL - ${String(reason).replace(/[^\x20-\x7e]/g, '?').slice(0, 80)}`, { x: 50, y: A4.height - 160, size: 12 });
}

// ---------- 财务三件套③：BOM xlsx ----------

async function uploadBatchBom(batchNo, items) {
  const wb = new ExcelJS.Workbook();
  // 工作表名对批次号消毒（复查 P2：Excel 工作表名禁用 :\/?*[] 等字符，
  // 批次号照财务命名可能带 /，直接用会在 addWorksheet 抛错）
  const safeSheetName = `BOM-${String(batchNo).replace(/[\\/:*?"<>|[\]]/g, '')}`;
  const ws = wb.addWorksheet(safeSheetName);
  ws.columns = [
    { header: '序号', key: 'idx', width: 6 },
    { header: '申请编号', key: 'applyNo', width: 16 },
    { header: '项目', key: 'project', width: 14 },
    { header: '物资名称', key: 'material', width: 28 },
    { header: '型号规格参数', key: 'model', width: 32 },
    { header: '发起人', key: 'applicant', width: 10 },
    { header: '申请金额', key: 'applyAmount', width: 12 },
    { header: '发票号码', key: 'invoiceNo', width: 24 },
    { header: '发票金额(价税合计)', key: 'invoiceAmount', width: 18 },
    { header: '校验状态', key: 'verifyStatus', width: 10 },
  ];
  ws.getRow(1).font = { bold: true };
  items.forEach((item, i) => {
    ws.addRow({
      idx: i + 1,
      applyNo: item.applyNo || '',
      project: item.project,
      material: item.material,
      model: typeof item.model === 'string' ? item.model : JSON.stringify(item.model),
      applicant: item.applicant,
      // 申请金额对照列（v105 接线修复，工位 B#1：v103 给 collectToItem 加了 applyAmount
      // 本为对账聚合用，BOM 该列却恒空字符串——发票金额 vs 申请金额没法并排核对）
      applyAmount: item.applyAmount !== null && item.applyAmount !== undefined ? item.applyAmount : '',
      invoiceNo: item.invoiceNo,
      invoiceAmount: item.totalAmount,
      // 空校验状态显示「未校验」而非「通过」（复查 P2：纯 QR 通道票票面无校验结果，
      // 写「通过」会让财务误以为已核验；「未校验」与 warningCount 口径一致）
      verifyStatus: item.verifyStatus || '未校验',
    });
  });
  const total = items.reduce((s, i) => s + i.totalAmount, 0);
  const totalRow = ws.addRow({ material: '合计', invoiceAmount: Math.round(total * 100) / 100 });
  totalRow.font = { bold: true };

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return client.uploadMediaToBitable(buffer, `报销单_${batchNoFileSafe(batchNo)}_BOM.xlsx`);
}

// ---------- 交付包④：物料清单（校格式，严格照财务《物料清单》模板排版） ----------

// 缺失项标黄（开票内容缺失/配置缺失 → 录入小翼Plus 时现场补）。
// 注意 fill 必须带 type:'pattern'，否则 ExcelJS 写文件时会静默丢掉填充
const YELLOW_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
const SONG = { name: '宋体', family: 3, charset: 134 };

// ---------- 宣运物资实物图（2026-11-03 曼波定：采购类型列改嵌实物图） ----------
// 实证链路（勿回退到表格「示意图」列）：审批表没有「实物图」附件列；「示意图」列是
// Url 形态，存的是飞书管理端 previewAttachment 链接——服务端裸抓回来是 HTML 登录壳
// （实测 HTTP 200 text/html），不可用。可用链路=审批实例 OpenAPI：
//   APPROVAL_CODE → POST /approval/v4/instances/query（serial_id==申请编号）取 instance code
//   → GET /approval/v4/instances/:code → form 控件「示意图」（type=image）
//   → value = 签名 CDN 直链数组（实测 image/jpg 裸 GET 可达，多图记录一条挂 6 张全 200）。
// 直链带 x-expires（实测约 20h 效期）→ **锁定批次当下即时拉图嵌入**，不能存链接复用；
// instance code / 签名链接都按申请编号做进程内缓存（confirm/regen 重生成时实例查询不重打）。

const physicalPhotoCache = new Map(); // applyNo -> Buffer[]（已下载的实物图）
const instanceCodeCache = new Map();  // applyNo -> 审批实例 code

/** 审批实例 code 查找（serial_id == 申请编号；带缓存，找不到缓存 null 防重复扫全窗） */
async function findInstanceCodeByApplyNo(applyNo) {
  if (instanceCodeCache.has(applyNo)) return instanceCodeCache.get(applyNo);
  const approvalCode = process.env.APPROVAL_CODE || '';
  let result = null;
  if (approvalCode) {
    try {
      const backfillService = require('./backfillService');
      // 30 天分片往回扫（接口硬限，1390001）；宣运物资申请都是近期票，200 天窗足够
      const instances = await backfillService.listInstances(approvalCode, Date.now() - 200 * 24 * 3600 * 1000);
      const hit = instances.find(inst => inst.serialId === String(applyNo));
      result = hit ? hit.code : null;
    } catch (err) {
      console.warn(`[批次] 审批实例查找失败（${applyNo}，实物图列将留空）:`, err.message);
    }
  } else {
    console.warn('[批次] 未配置 APPROVAL_CODE，无法拉取审批实例示意图（实物图列将留空）');
  }
  instanceCodeCache.set(applyNo, result);
  return result;
}

/** 单条申请的实物图 buffers（审批实例「示意图」image 控件的签名 CDN 直链即时下载；
 *  失败返回 [] 不阻断清单生成——缺图行在「采购类型」列如实标注） */
async function fetchPhysicalPhotos(applyNo) {
  if (!applyNo) return [];
  if (physicalPhotoCache.has(applyNo)) return physicalPhotoCache.get(applyNo);
  const photos = [];
  try {
    const instanceCode = await findInstanceCodeByApplyNo(applyNo);
    if (instanceCode) {
      const client = require('../feishu/client');
      const detail = await client.getApprovalInstance(instanceCode);
      if (detail.code === 0) {
        let form = detail.data?.form;
        if (typeof form === 'string') { try { form = JSON.parse(form); } catch { form = []; } }
        const photoCtl = (Array.isArray(form) ? form : []).find(c => String(c.name || '').trim() === '示意图');
        const urls = photoCtl && Array.isArray(photoCtl.value) ? photoCtl.value.filter(u => /^https:\/\//.test(String(u))) : [];
        for (const url of urls.slice(0, 10)) { // 上限护栏：异常大附件列表不全拉
          const resp = await fetch(url, { signal: AbortSignal.timeout(30000) });
          const ct = resp.headers.get('content-type') || '';
          const buf = Buffer.from(await resp.arrayBuffer());
          // 拿回来必须是图（签名过期/受限会 200 返回 HTML 壳——魔数+content-type 双闸；
          // PNG 验完整 8 字节签名，jpeg 验 2 字节 SOI，2026-11-09 交叉复核补强）
          if (resp.ok && /^image\//.test(ct) && buf.length > 100
            && ((buf[0] === 0xFF && buf[1] === 0xD8)
              || (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
                && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A))) {
            photos.push(buf);
          } else {
            console.warn(`[批次] 实物图下载异常（${applyNo}）: HTTP ${resp.status} ${ct} ${buf.length}B（跳过该张）`);
          }
        }
      } else {
        console.warn(`[批次] 审批实例详情读取失败（${applyNo}）: ${detail.msg} (code: ${detail.code})`);
      }
    }
  } catch (err) {
    console.warn(`[批次] 实物图拉取失败（${applyNo}，清单该行采购类型列标注缺图）:`, err.message);
  }
  physicalPhotoCache.set(applyNo, photos);
  return photos;
}

/** 批次级实例预扫（2026-11-09 交叉复核 P2）：一次全窗扫按 serialId 索引预灌缓存——
 *  此前每条不同申请独立扫 200 天窗（30 天分片≈7+ 次 API/条），一批 10 张不同票
 *  = 10 次全窗扫 ≈ 70+ 次 API，撞实例查询配额；预扫后塌缩成每批 1 次扫描 */
async function prefetchInstanceCodes(applyNos) {
  const missing = [...new Set(applyNos.filter(no => no && !instanceCodeCache.has(no)))];
  if (!missing.length) return;
  const approvalCode = process.env.APPROVAL_CODE || '';
  if (!approvalCode) {
    console.warn('[批次] 未配置 APPROVAL_CODE，无法拉取审批实例示意图（实物图列将留空）');
    for (const no of missing) instanceCodeCache.set(no, null);
    return;
  }
  try {
    const backfillService = require('./backfillService');
    const instances = await backfillService.listInstances(approvalCode, Date.now() - 200 * 24 * 3600 * 1000);
    const wanted = new Set(missing);
    let hit = 0;
    for (const inst of instances) {
      if (inst.serialId && wanted.has(inst.serialId)) {
        instanceCodeCache.set(inst.serialId, inst.code || null);
        hit++;
      }
    }
    // 没命中本次需要的（早于 200 天窗/非本流程实例）也记 null，防后续逐条重复扫全窗
    for (const no of missing) if (!instanceCodeCache.has(no)) instanceCodeCache.set(no, null);
    console.log(`[批次] 实例预扫：${missing.length} 条申请一次全窗扫描命中 ${hit} 个实例`);
  } catch (err) {
    console.warn(`[批次] 实例预扫失败（各申请回落独立查找兜底）:`, err.message);
  }
}

/** 批内所有宣运物资票的实物图并行预热（lock/confirm 主链不串行等单张下载）：
 *  先批次级预扫实例码（塌缩 API 放大），再并行拉图 */
async function prefetchPhysicalPhotos(items) {
  const xyItems = items.filter(i => String(i.project || '').trim() === approvalService.XUANYUN_GROUP && i.applyNo);
  await prefetchInstanceCodes(xyItems.map(i => i.applyNo));
  await Promise.all(xyItems.map(i => fetchPhysicalPhotos(i.applyNo)));
}

/** 缓存预算上限（200 实例码 + 200 条申请的图 buffers；超限整体清空——低频路径不精细管理） */
function trimPhysicalPhotoCache() {
  if (instanceCodeCache.size > 200 || physicalPhotoCache.size > 200) {
    instanceCodeCache.clear();
    physicalPhotoCache.clear();
  }
}

async function uploadBatchMaterialList(batchNo, items, meta = {}) {
  const purpose = String(meta.purpose || '').trim();
  // 采购类型（2026-10-19 曼波定恢复为最后一列，取值「机器人零件」/「耗材」——
  // 批次维一值，来自批次表「采购类型」元数据，lock 可 采购类型=耗材 覆盖）
  const purchaseType = String(meta.purchaseType || '').trim() || config.batch.purchaseType;
  const preparer = config.batch.preparer || config.batch.reporterName;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  // 列宽/合并照模板：A 序号、B 项目、C 金额、D 用途、E 采购类型
  ws.columns = [{ width: 6 }, { width: 58 }, { width: 12 }, { width: 20 }, { width: 14 }];

  // 标题行（模板 A1:E1 合中）
  ws.mergeCells('A1:E1');
  const title = ws.getCell('A1');
  title.value = '物料清单';
  title.font = { ...SONG, size: 9 };
  title.alignment = { horizontal: 'center', vertical: 'middle' };

  // 表头行
  const header = ws.getRow(2);
  ['序号', '项目', '金额', '用途', '采购类型'].forEach((h, i) => {
    const c = header.getCell(i + 1);
    c.value = h;
    c.font = { ...SONG, size: 9 };
    c.alignment = { vertical: 'middle' };
  });

  // 实物图预热（2026-11-03 曼波定：宣运物资批次的「采购类型」列=每条记录的实物图
  // 一一对应嵌入。并行预热在写行前完成，签名 CDN 直链即时拉图——链接约 20h 过期，
  // 不能存链接复用；失败行如实标注，不阻断清单生成）
  const isXuanYunBatch = items.some(i => String(i.project || '').trim() === approvalService.XUANYUN_GROUP);
  if (isXuanYunBatch) {
    await prefetchPhysicalPhotos(items);
    trimPhysicalPhotoCache();
  }

  // 数据行：项目列 = 开票内容（票面货物文本，多货品发票取第一个货品——曼波 2026-10-12 口径）；
  // qrcode 通道的票二维码里没有票面文本、开票内容必然为空 → 回落审批表「购买物资名称」
  // （队员申报必填，与货品语义同源）；两者都无才标黄留空现场补。
  // 用途列（2026-10-12 曼波口径）= 该票审批记录的「项目」分类（如「步兵机器人」），
  // 无审批关联才回落批次用途；
  // 例外（2026-11-03 曼波定）：宣运物资组别的票用途列 = 审批「说明购买理由和用途」
  // 栏原文一一对应（该组每条记录的用途就是清单要的用途，不再套项目分类），
  // 该栏为空才回落原口径
  items.forEach((item, i) => {
    const row = ws.getRow(3 + i);
    const isXuanYun = String(item.project || '').trim() === approvalService.XUANYUN_GROUP;
    const purposeFallback = String(item.project || '').trim() || purpose;
    const values = [
      i + 1,
      String(item.invoiceContent || '').trim() || String(item.material || '').trim(),
      item.totalAmount,
      isXuanYun ? (String(item.usage || '').trim() || purposeFallback) : purposeFallback,
      purchaseType,
    ];
    const missingContent = !(values[1]);
    values.forEach((v, col) => {
      const c = row.getCell(col + 1);
      c.value = v;
      c.font = { ...SONG, size: 9 };
      c.alignment = { vertical: 'middle' };
      if (col === 1 && missingContent) c.fill = YELLOW_FILL;
    });

    // 采购类型列例外（2026-11-03 曼波定）：宣运物资批次该列 = 每条记录的实物图
    // 一一对应嵌入（数据源=审批实例「示意图」image 控件签名直链，锁定当下即时拉取）。
    // 首图嵌单元格，多图纵向铺在行内补高行高；拿不到图的行标注「缺实物图」供现场核对
    if (isXuanYun) {
      const cell = row.getCell(5);
      cell.value = null;
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      const photos = item.applyNo ? (physicalPhotoCache.get(String(item.applyNo)) || []) : [];
      if (!photos.length) {
        cell.value = item.applyNo ? '缺实物图' : '无关联申请';
        cell.font = { ...SONG, size: 9 };
        cell.fill = YELLOW_FILL;
      } else {
        const imgRowHeight = Math.max(row.height || 14, photos.length * 84 + 6);
        row.height = imgRowHeight;
        photos.forEach((png, k) => {
          // extn 匹配魔数：jpg = FFD8 / png = 8950（审批示意图实测 image/jpg）
          const isPng = png.length > 1 && png[0] === 0x89 && png[1] === 0x50;
          const imgId = wb.addImage({ buffer: png, extension: isPng ? 'png' : 'jpeg' });
          // 图片浮层锚在 E 列本行，逐张纵向偏移（每张 80px 高、缩放保比例）
          ws.addImage(imgId, {
            tl: { col: 4.05, row: 2 + i + k * (80 / imgRowHeight) },
            ext: { width: 80, height: 80 },
          });
        });
      }
    }
  });

  // 总金额行（模板：B 列标签右对齐 + C 列 SUM 公式）
  const lastDataRow = 2 + items.length;
  const totalRow = ws.getRow(lastDataRow + 1);
  const totalLabel = totalRow.getCell(2);
  totalLabel.value = '总金额：';
  totalLabel.font = { ...SONG, size: 11 };
  totalLabel.alignment = { horizontal: 'right', vertical: 'middle' };
  const totalCell = totalRow.getCell(3);
  totalCell.value = { formula: `SUM(C3:C${lastDataRow})`, result: Math.round(items.reduce((s, i) => s + i.totalAmount, 0) * 100) / 100 };
  totalCell.numFmt = '0.00';

  // 制单人行
  const prepRow = ws.getRow(lastDataRow + 2);
  const prepLabel = prepRow.getCell(2);
  prepLabel.value = '制单人：';
  prepLabel.font = { ...SONG, size: 11 };
  prepLabel.alignment = { horizontal: 'right', vertical: 'middle' };
  const prepCell = prepRow.getCell(3);
  prepCell.value = preparer || '';
  prepCell.font = { ...SONG, size: 11 };
  prepCell.alignment = { vertical: 'middle' };
  if (!preparer) { prepCell.fill = YELLOW_FILL; }

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return client.uploadMediaToBitable(buffer, `报销单_${batchNoFileSafe(batchNo)}_物料清单.xlsx`);
}


// ---------- 交付包⑥：打印件 docx 可编辑版 + 特殊事项附页（2026-09-27 曼波反馈） ----------

const DOCX_CONTENT_WIDTH = 700; // px @96dpi（A4 宽 − 1in 页边距）

/** 特殊事项触发：大额（≥¥BATCH_SPECIAL_AMOUNT，默认 500）/ 有支付记录 / 有实物佐证照片（公私属性不分明） */
function isSpecialItem(item) {
  return item.totalAmount >= config.batch.specialAmount
    || Boolean(item.payRecord)
    || Boolean(item.evidencePhoto);
}

function specialReasons(item) {
  const reasons = [];
  if (item.totalAmount >= config.batch.specialAmount) reasons.push(`大额（≥¥${config.batch.specialAmount}）`);
  if (item.payRecord) reasons.push('有支付记录');
  if (item.evidencePhoto) reasons.push('公私属性不分明/宣传材料（有实物佐证）');
  return reasons;
}

/** 运行时加载系统中文字体（目标机=Windows，simhei/msyh 在位；读不到回退 ASCII 渲染） */
async function loadCjkFont(pdfDoc) {
  const candidates = ['C:/Windows/Fonts/simhei.ttf', 'C:/Windows/Fonts/msyh.ttf'];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      pdfDoc.registerFontkit(fontkit);
      return await pdfDoc.embedFont(fs.readFileSync(p), { subset: true });
    } catch (err) {
      console.warn(`[批次] 中文字体加载失败（${p}）: ${err.message}`);
    }
  }
  return null;
}

/**
 * 特殊事项附页 PDF：每张特殊票一页 A4（触发原因 + 票面要素 + 付款记录/实物佐证链接）。
 * 原件是审批管理员预览链接，机器人抓不到图片本体——链接版：财务有管理员权限，
 * 浏览器点开即原件；APPROVAL_CODE 配置后可升级为实例附件下载直嵌图片。
 */
async function uploadBatchSpecialSheetPdf(batchNo, specials) {
  const out = await PDFDocument.create();
  const cjk = await loadCjkFont(out);
  const ascii = await out.embedFont(StandardFonts.Helvetica);
  const draw = (page, text, y, { size = 11 } = {}) => {
    const hasCJK = /[\u4e00-\u9fff]/.test(text);
    const font = hasCJK ? (cjk || ascii) : ascii;
    page.drawText(hasCJK && !cjk ? text.replace(/[\u4e00-\u9fff]/g, '?') : text, { x: 50, y, size, font });
  };
  specials.forEach((item, i) => {
    const page = out.addPage([A4.width, A4.height]);
    let y = A4.height - 60;
    draw(page, `特殊事项说明（${i + 1}/${specials.length}）· 批次 ${batchNo}`, y, { size: 16 });
    y -= 30;
    draw(page, `物资：${item.material || '—'}`, y); y -= 20;
    draw(page, `申请编号：${item.applyNo || '—'}    金额：¥${item.totalAmount.toFixed(2)}    发票尾号：${item.invoiceNo.slice(-6)}`, y); y -= 20;
    draw(page, `触发原因：${specialReasons(item).join('；') || '—'}`, y); y -= 26;
    if (item.payRecord) {
      draw(page, `支付记录：${item.payRecord.text || '附件'}（浏览器打开链接查看原件）`, y); y -= 16;
      draw(page, item.payRecord.link || '', y, { size: 8 }); y -= 24;
    }
    if (item.evidencePhoto) {
      draw(page, `实物佐证照片：${item.evidencePhoto.text || '附件'}（浏览器打开链接查看原件）`, y); y -= 16;
      draw(page, item.evidencePhoto.link || '', y, { size: 8 }); y -= 24;
    }
    draw(page, 'Note: links require approval-admin permission in browser.', y, { size: 8 });
  });
  const bytes = await out.save();
  return client.uploadMediaToBitable(Buffer.from(bytes), `报销单_${batchNoFileSafe(batchNo)}_特殊事项附页.pdf`);
}

/** 特殊事项附页 docx（Word 原生：中文/超链接全支持，财务可编辑） */
function specialSheetDocxChildren(batchNo, specials) {
  const children = [new Paragraph({ children: [new TextRun({ text: `特殊事项说明 · 批次 ${batchNo}（${specials.length} 张）`, bold: true, size: 28 })] })];
  specials.forEach((item, i) => {
    children.push(new Paragraph({ spacing: { before: 240 }, children: [new TextRun({ text: `第 ${i + 1} 张 · ${item.material || item.applyNo || item.invoiceNo}`, bold: true, size: 24 })] }));
    const line = (text) => children.push(new Paragraph({ children: [new TextRun({ text, size: 20 })] }));
    line(`物资：${item.material || '—'}`);
    line(`申请编号：${item.applyNo || '—'}    金额：¥${item.totalAmount.toFixed(2)}    发票尾号：${item.invoiceNo.slice(-6)}`);
    line(`触发原因：${specialReasons(item).join('；') || '—'}`);
    if (item.payRecord) {
      children.push(new Paragraph({ children: [new TextRun({ text: '支付记录：', size: 20 }), new ExternalHyperlink({ children: [new TextRun({ text: item.payRecord.text || '打开原件', style: 'Hyperlink', size: 20 })], link: item.payRecord.link })] }));
      children.push(new Paragraph({ children: [new ExternalHyperlink({ children: [new TextRun({ text: item.payRecord.link, style: 'Hyperlink', size: 14 })], link: item.payRecord.link })] }));
    }
    if (item.evidencePhoto) {
      children.push(new Paragraph({ children: [new TextRun({ text: '实物佐证照片：', size: 20 }), new ExternalHyperlink({ children: [new TextRun({ text: item.evidencePhoto.text || '打开原件', style: 'Hyperlink', size: 20 })], link: item.evidencePhoto.link })] }));
      children.push(new Paragraph({ children: [new ExternalHyperlink({ children: [new TextRun({ text: item.evidencePhoto.link, style: 'Hyperlink', size: 14 })], link: item.evidencePhoto.link })] }));
    }
    children.push(new Paragraph({ children: [new TextRun({ text: '注：链接需审批管理员权限，浏览器打开查看原件图片。', size: 16, color: '888888' })] }));
  });
  return children;
}

async function uploadBatchSpecialSheetDocx(batchNo, specials) {
  const doc = new Document({
    sections: [{ properties: { page: { size: { width: 11906, height: 16838 } } }, children: specialSheetDocxChildren(batchNo, specials) }],
  });
  const buffer = await Packer.toBuffer(doc);
  return client.uploadMediaToBitable(Buffer.from(buffer), `报销单_${batchNoFileSafe(batchNo)}_特殊事项附页.docx`);
}

/** 打印件 docx 可编辑版：发票图片按录入序纵向排入 Word（财务可调可删后直接打印；PDF 原件票标注见 PDF 版） */
async function uploadBatchDocx(batchNo, items, opts = {}) {
  const dlCache = opts.dlCache || null;
  const children = [new Paragraph({ children: [new TextRun({ text: `报销打印件 · 批次 ${batchNo}（${items.length} 张，按录入顺序）`, bold: true, size: 26 })] })];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    children.push(new Paragraph({ spacing: { before: 240 }, children: [new TextRun({ text: `${i + 1}. ${item.material || item.applyNo || '未标注'} ｜ ¥${item.totalAmount.toFixed(2)} ｜ 发票尾号 ${item.invoiceNo.slice(-6)}`, bold: true })] }));
    if (!item.fileTokens.length) {
      children.push(new Paragraph({ children: [new TextRun({ text: '⚠️ 票面原件缺失（采集时未成功转存），请财务手工补印', color: 'FF0000' })] }));
      continue;
    }
    for (const token of item.fileTokens) {
      let buf = await downloadMediaSafe(token, dlCache, item.fileUrls);
      if (!buf) {
        children.push(new Paragraph({ children: [new TextRun({ text: '⚠️ 票面原件下载失败，请财务手工补', color: 'FF0000' })] }));
        continue;
      }
      // 空白票面检测（与 PDF 版同 memo）——v108 口径同 PDF 版（曼波定「交付=原件搬运」）：
      // 检出**不再跳过嵌图**（识别域判断不污染交付域），原件照常嵌入，检测值只作 blankCount
      // 标注信号（交付卡提醒队员核对）。v110：数据层缺失检测同轨（宣运-1130 实案）。
      await blankPageOf(item, buf, dlCache).catch(() => {});
      if (!item.__blankValue) await dataLayerMissingOf(item, buf).catch(() => {});
      if (buf.length > 4 && buf.slice(0, 4).toString('latin1') === '%PDF') {
        // 2026-10-19（1018 实案）：PDF 票面渲染为图嵌入——此前只写「版面见打印件 PDF 版」，
        // 而 PDF 版生成失败时整份打印件就没内容。渲染失败才回落说明行。
        let rendered = null;
        try {
          const invoiceParser = require('./invoiceParser');
          const pages = await invoiceParser.renderPdfPages(buf, 1);
          rendered = pages[0] || null;
        } catch (renderErr) { /* 回落说明行 */ }
        if (!rendered) {
          children.push(new Paragraph({ children: [new TextRun({ text: '（该票为 PDF 原件，版面见打印件 PDF 版）', color: '888888' })] }));
          continue;
        }
        buf = rendered;
      }
      let width = 1000, height = 700;
      try {
        const meta = await sharp(buf).metadata();
        if (meta.width && meta.height) { width = meta.width; height = meta.height; }
      } catch (err) { /* 尺寸读不到按默认比例 */ }
      const w = DOCX_CONTENT_WIDTH;
      const h = Math.max(1, Math.round(w * height / width));
      children.push(new Paragraph({ children: [new ImageRun({ data: buf, transformation: { width: w, height: h } })] }));
    }
  }
  const doc = new Document({
    sections: [{ properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 720, bottom: 720, left: 720, right: 720 } } }, children }],
  });
  const buffer = await Packer.toBuffer(doc);
  return client.uploadMediaToBitable(buffer, `报销单_${batchNoFileSafe(batchNo)}_打印件.docx`);
}

// ---------- 交付包⑦：扫码清单（2026-09-29 曼波定） ----------
// 财务进重大官网报销的逻辑是扫发票二维码；本清单把批次内所有票的二维码按录入序
// 重新生成并打上序号，财务对屏幕/打印件按序号一次扫完，不用翻原始发票找码。
// 二维码来源优先级：采集时存的「二维码内容」原文重生成（与小翼Plus 扫码同源，100% 可扫）
// → 回退解码「发票图片」原件 → 仍失败 = 无效票（清单标注请扫纸质原件，交付卡不放它的码）。

/** 批次各票二维码图（扫码清单 docx 与交付卡内嵌图共用一份，保证两边顺序/内容一致） */
async function buildBatchQrImages(items, opts = {}) {
  const dlCache = opts.dlCache || null;
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const base = {
      seq: i + 1,
      tail: item.invoiceNo ? item.invoiceNo.slice(-6) : '??????',
      amountText: `¥${(item.totalAmount || 0).toFixed(2)}`,
      valid: false,
      png: null,
      note: '',
    };
    let payload = item.qrPayload || '';
    if (!payload && item.fileTokens.length) {
      for (const token of item.fileTokens) {
        const buf = await downloadMediaSafe(token, dlCache, item.fileUrls);
        if (!buf) continue;
        try {
          if (buf.length > 4 && buf.slice(0, 4).toString('latin1') === '%PDF') {
            // PDF 原件：渲染后解码（2026-10-27 补——此前直接跳过 PDF，缺「二维码内容」的
            // 票在交付卡/清单永远无码；scale 3 起解，2 档对部分票面过小）
            for (const scale of [3, 2]) {
              let pages;
              try { pages = await invoiceParser.renderPdfPages(buf, 1, scale); } catch (err) { continue; }
              let decoded = false;
              for (const png of pages) {
                const { result } = await invoiceParser.tryQrChannel(png);
                if (result && result.ok && result.qrPayload) { payload = result.qrPayload; decoded = true; break; }
              }
              if (decoded) break;
            }
          } else {
            const { result } = await invoiceParser.tryQrChannel(buf);
            if (result && result.ok && result.qrPayload) payload = result.qrPayload;
          }
        } catch (err) { /* 单附件解码失败，试下一张 */ }
        if (payload) break;
      }
    }
    if (!payload) {
      out.push({ ...base, note: !item.fileTokens.length ? '票面原件缺失，请扫纸质原件' : '二维码不可重建（识别时未取得二维码原文），请扫纸质原件' });
      continue;
    }
    // errorCorrectionLevel M + 480px：屏幕/打印两用都够清晰；原文串重生成，内容与小翼Plus 读到的一致。
    // toBuffer 容错（对抗审查 P2-2：超长 payload 超出 QR 容量会抛错——单张失败标 invalid 跳号，
    // 不让一张票打断整批清单）
    let png;
    try {
      png = await QRCode.toBuffer(payload, { type: 'png', width: 480, margin: 1, errorCorrectionLevel: 'M' });
    } catch (err) {
      out.push({ ...base, note: `二维码生成失败（${String(err.message).slice(0, 40)}），请扫纸质原件` });
      continue;
    }
    out.push({ ...base, valid: true, png });
  }
  return out;
}

/** 扫码清单 docx：两列格排（序号+金额+尾号+二维码图），无效票红字标注占位不跳号。
 *  篇幅紧凑（2026-10-12 曼波）：二维码 120px、边距 60——一页可排 6 票（原 150px 约 4 票/页，
 *  多票批次纸张翻倍）；120px @96dpi≈3.2cm 打印件扫码可靠 */
async function uploadBatchScanSheetDocx(batchNo, items, opts = {}) {
  const qrImages = await buildBatchQrImages(items, opts);
  const cellOf = (q) => new TableCell({
    width: { size: 50, type: WidthType.PERCENTAGE },
    margins: { top: 60, bottom: 60, left: 80, right: 80 },
    children: [
      new Paragraph({ children: [new TextRun({ text: `#${q.seq}　${q.amountText}　尾号 ${q.tail}`, bold: true, size: 20 })] }),
      ...(q.valid
        ? [new Paragraph({ spacing: { before: 40 }, children: [new ImageRun({ data: q.png, transformation: { width: 120, height: 120 } })] })]
        : [new Paragraph({ spacing: { before: 40 }, children: [new TextRun({ text: `⚠️ ${q.note || '二维码不可重建，请扫纸质原件'}`, color: 'FF0000', size: 18 })] })]),
    ],
  });
  const rows = [];
  for (let i = 0; i < qrImages.length; i += 2) {
    rows.push(new TableRow({ children: [cellOf(qrImages[i]), qrImages[i + 1] ? cellOf(qrImages[i + 1]) : new TableCell({ children: [new Paragraph({ children: [] })] })] }));
  }
  const doc = new Document({
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 720, bottom: 720, left: 720, right: 720 } } },
      children: [
        new Paragraph({ children: [new TextRun({ text: `发票扫码清单 · 批次 ${batchNo}（${items.length} 张，严格按录入顺序）`, bold: true, size: 24 })] }),
        new Paragraph({ spacing: { after: 80 }, children: [new TextRun({ text: '录入小翼Plus/重大财务系统时按序号逐张扫码（顺序与打印件一致）；标 ⚠️ 的票请扫其纸质原件并对应序号补录。', size: 18, color: '666666' })] }),
        new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }),
      ],
    }],
  });
  const buffer = await Packer.toBuffer(doc);
  const token = await client.uploadMediaToBitable(Buffer.from(buffer), `报销单_${batchNoFileSafe(batchNo)}_扫码清单.docx`);
  return { token, scanItems: qrImages };
}

// ---------- 批次接取（审批群回复「接取」领取） ----------

/**
 * 接取批次：登记「接取人/接取时间」。不带批次号 = 接取最近锁定的未接取批次。
 * 仅【已锁定】可接取；已被他人接取报错（重复接取幂等返回）。
 * 全程全局锁（复查 P2-5）：查候选→写接取人之间有 await 点，两人并发「接取」
 * 会抢到同一批次；接取低频，全局串行化即可。
 */
async function claimBatch(batchNo, claimer = '') {
  return withLock('batch_claim', async () => {
    let batch;
    if (batchNo) {
      batch = await collectStore.findBatchByName(batchNo);
      if (!batch) throw new Error(`批次不存在：${batchNo}`);
    } else {
      const candidates = (await collectStore.listBatches())
        .filter(b => (b.fields['状态'] || collectStore.BATCH_STATUS.LOCKED) === collectStore.BATCH_STATUS.LOCKED && !b.fields['接取人'])
        .sort((a, b) => (Number(b.fields['锁定时间']) || 0) - (Number(a.fields['锁定时间']) || 0));
      if (!candidates.length) throw new Error('当前没有待接取的已锁定批次（锁定后群里回复「接取」即可领取）');
      batch = candidates[0];
    }

    const f = batch.fields;
    const bNo = String(f['批次号'] || '');
    const status = f['状态'] || collectStore.BATCH_STATUS.LOCKED;
    if (status !== collectStore.BATCH_STATUS.LOCKED) throw new Error(`批次 ${bNo} 状态为【${status}】，仅【已锁定】批次可接取`);
    const reClaim = Boolean(f['接取人']);
    if (reClaim && claimer && String(f['接取人']) !== claimer) {
      throw new Error(`批次 ${bNo} 已由 ${f['接取人']} 接取（如需改派请管理员在报销批次表修改）`);
    }
    if (!reClaim) {
      await collectStore.updateBatch(batch.record_id, { '接取人': claimer || '财务', '接取时间': Date.now() });
    }
    return {
      batchNo: bNo,
      project: f['项目'] || '',
      count: f['张数'] || 0,
      amount: typeof f['金额合计'] === 'number' ? f['金额合计'] : (parseFloat(f['金额合计']) || 0),
      summary: String(f['摘要'] || ''),
      taker: String(f['接取人'] || claimer || '财务'),
      reClaim,
    };
  });
}

// ---------- 批次状态流转（已提交/已到账/已退回） ----------

// 合法流转表（复查 P1-3）：已锁定→已提交/已退回、已提交→已到账/已退回；
// 已到账/已退回为终态，拒绝任何再流转（防「已到账」批次再退回票入池造成重复报销）。
// 唯一例外：「已退回→已退回」幂等重入（见 markBatch 内 special-case，仅用于继续回票）
const BATCH_TRANSITIONS = {
  [collectStore.BATCH_STATUS.LOCKED]: [collectStore.BATCH_STATUS.SUBMITTED, collectStore.BATCH_STATUS.REJECTED],
  [collectStore.BATCH_STATUS.SUBMITTED]: [collectStore.BATCH_STATUS.PAID, collectStore.BATCH_STATUS.REJECTED],
  [collectStore.BATCH_STATUS.PAID]: [],
  [collectStore.BATCH_STATUS.REJECTED]: [],
};

/**
 * 批次状态变化通知发起人（2026-09-29 曼波定，队员侧闭环）：
 *   paid → 「你的申请已入账」；reject → 「批次被退回，发票已回池等下一批」。
 * 按申请编号聚合发票张数/金额；发起人取审批表「发起人」人员字段 id（open_id，
 * 与催发票私聊同源）。任何失败只记日志，绝不向状态机抛。
 */
async function notifyApplicantsOfBatch(batchNo, status) {
  const bot = require('../feishu/bot'); // 延迟 require：通知是可选增强，bot 失败不连坐批次
  try {
    const collects = (await collectStore.listCollect()).filter(r => String(r.fields['批次'] || '') === batchNo);
    const byApply = new Map();
    for (const r of collects) {
      const applyNo = String(r.fields['关联申请编号'] || '');
      if (!applyNo) continue;
      const raw = r.fields['价税合计'];
      const amt = typeof raw === 'number' ? raw : (parseFloat(String(raw ?? '').replace(/,/g, '')) || 0);
      const agg = byApply.get(applyNo) || { count: 0, amount: 0 };
      agg.count++;
      agg.amount = Math.round((agg.amount + amt) * 100) / 100;
      byApply.set(applyNo, agg);
    }
    if (!byApply.size) return { notified: 0 };

    const approvals = await bitableApi.listAllRecords(config.bitable.approvalTableId);
    const ownerByApplyNo = new Map();
    for (const rr of approvals) {
      const ff = rr.fields || {};
      const no = ff['申请编号'] ? (ff['申请编号'].text || String(ff['申请编号'])) : '';
      if (no) ownerByApplyNo.set(no, ff);
    }

    const isPaid = status === collectStore.BATCH_STATUS.PAID;
    let notified = 0, failed = 0, lastErr = '';
    for (const [applyNo, agg] of byApply) {
      const ff = ownerByApplyNo.get(applyNo) || {};
      const users = Array.isArray(ff['发起人']) ? ff['发起人'] : [];
      const openId = users[0] && users[0].id;
      if (!openId) continue;
      const amountText = `¥${agg.amount.toFixed(2)}`;
      const text = isPaid
        ? `💰 你的报销申请 ${applyNo}（发票 ${agg.count} 张合计 ${amountText}）已完成报销并入账，请留意到账情况～`
        : `⚠️ 你的报销申请 ${applyNo}（发票 ${agg.count} 张合计 ${amountText}）所在报销批次已被财务退回，发票已自动退回待处理池（无需重交，会随下一批重新生成报销单）。如有疑问请联系财务。`;
      try {
        await bot.sendTextToUser(openId, text);
        notified++;
      } catch (err) {
        failed++;
        lastErr = err.message;
      }
    }
    console.log(`[批次] ${batchNo} 发起人通知（${isPaid ? '到账' : '退回'}）：成功 ${notified} / 失败 ${failed}${lastErr ? `，最后错误: ${lastErr}` : ''}`);
    return { notified, failed };
  } catch (err) {
    console.error(`[批次] ${batchNo} 发起人通知失败（不影响状态流转）:`, err.message);
    return { notified: 0, failed: 0, error: err.message };
  }
}

async function markBatch(batchNo, status, operator = '') {
  // 全程按批次号加锁（复查 P1：校验 findBatchByName 与写入 updateBatch 之间有 await，
  // 并发 paid+reject 会各自通过状态机校验双成功；与 lockBatch 同 key 族互斥，
  // markBatch 内不再嵌套其他锁，无死锁环）
  return withLock(`batch_${batchNo}`, async () => {
    const batch = await collectStore.findBatchByName(batchNo);
    if (!batch) throw new Error(`批次不存在：${batchNo}`);
    // 状态机校验：非法流转直接拒绝（错误信息带当前状态与合法去向）
    const curStatus = batch.fields['状态'] || collectStore.BATCH_STATUS.LOCKED;
    // 「已退回→已退回」幂等重入（复查 P1-3）：仅用于继续回票——前次 reject 中途失败
    // （终态已写、部分票仍挂批次）时，可重发 reject 续回剩余票；已无本批次票则视为完成
    const reentry = curStatus === collectStore.BATCH_STATUS.REJECTED && status === collectStore.BATCH_STATUS.REJECTED;
    if (!reentry) {
      const allowed = BATCH_TRANSITIONS[curStatus];
      if (!allowed || !allowed.length || !allowed.includes(status)) {
        const to = (!allowed || !allowed.length) ? '无（终态，不可再流转）' : allowed.join('/');
        throw new Error(`批次 ${batchNo} 状态流转非法：当前【${curStatus}】，合法去向【${to}】，收到【${status}】`);
      }
    }
    const now = Date.now();
    // 流程闸（对抗审查：两阶段流程的 submit 逃逸口）——自动批次未 confirm 时交付件
    // 未生成（打印件/扫码清单都不存在），直接 submit 会造成「已提交但无打印件」的断链。
    // 人工 lock 立即生成交付件必过此闸；confirm 幂等可补
    if (status === collectStore.BATCH_STATUS.SUBMITTED && !(Array.isArray(batch.fields['打印文件']) && batch.fields['打印文件'].length)) {
      throw new Error(`批次 ${batchNo} 尚未生成交付件（自动批次需先 /approval-batch confirm ${batchNo} 确认明细），不能标记已提交`);
    }
    const fields = { '状态': status };
    if (status === collectStore.BATCH_STATUS.SUBMITTED) fields['提交时间'] = now;
    if (status === collectStore.BATCH_STATUS.PAID) fields['到账时间'] = now;
    // 操作留痕（2026-09-25 安全审查 #2：资金状态变更必须可追责；operator 经 open_id 反查实名）
    if (operator) {
      fields['最后操作人'] = operator;
      fields['最后操作时间'] = now;
    }
    await collectStore.updateBatch(batch.record_id, fields);

    // 已退回 → 该批次票清空「批次」标记自动回票池（与 /approval-batch 帮助文案一致——复查 P2-4）。
    // 逐票 try/catch 收集失败清单（复查 P1-3：此前循环无 catch，单票失败会永久卡死该批——
    // 失败票下次 reject 幂等重入续回）；审批表「报销单」栏一并清（失败不阻断回票）
    let returnedToPool = 0;
    const returnFailed = [];
    if (status === collectStore.BATCH_STATUS.REJECTED) {
      const collects = (await collectStore.listCollect()).filter(r => String(r.fields['批次'] || '') === batchNo);
      for (const r of collects) {
        try {
          await collectStore.updateCollect(r.record_id, { '批次': '' });
          returnedToPool++;
        } catch (err) {
          console.error(`[批次] 退回清批次标记失败（${r.fields['发票号码'] || r.record_id}）:`, err.message);
          returnFailed.push(String(r.fields['发票号码'] || r.record_id));
        }
      }
      const withApplyNo = collects.filter(r => String(r.fields['关联申请编号'] || ''));
      if (withApplyNo.length) {
        const approvals = await bitableApi.listAllRecords(config.bitable.approvalTableId);
        const recordByApplyNo = new Map();
        for (const rr of approvals) {
          const ff = rr.fields || {};
          const no = ff['申请编号'] ? (ff['申请编号'].text || String(ff['申请编号'])) : '';
          if (no) recordByApplyNo.set(no, rr);
        }
        for (const r of withApplyNo) {
          const applyNo = String(r.fields['关联申请编号'] || '');
          const hit = recordByApplyNo.get(applyNo);
          if (!hit) continue;
          try {
            // 是否打印一并清（对抗审查 P1-2：锁定时打的「是」随退票失效——残留会让回池票
            // 被票池过滤/催办跳过/金额线漏算，发票凭空消失直到人工清标记）
            await bitableApi.updateRecord(config.bitable.approvalTableId, hit.record_id, { '报销单': '', '是否打印': '' });
          } catch (err) {
            console.error(`[批次] 退回清审批表报销单栏失败（${applyNo}）:`, err.message);
            returnFailed.push(applyNo);
          }
        }
      }
      // 失败暴露进批次备注（复查 P1-3），幂等重入续回后自然收敛
      if (returnFailed.length) {
        try {
          const prevNote = String(batch.fields['备注'] || '');
          await collectStore.updateBatch(batch.record_id, {
            '备注': `${prevNote ? `${prevNote}；` : ''}${returnFailed.length} 张回票失败（${returnFailed.slice(0, 5).join('、')}${returnFailed.length > 5 ? '…' : ''}），可重发 reject 续回`,
          });
        } catch (err) {
          console.error('[批次] 回票失败备注回写失败:', err.message);
        }
      }
    }

    // 队员侧闭环（2026-09-29 曼波定）：paid 到账/reject 退票时私聊发起人（按申请聚合）；
    // 幂等重入（reject 续回）不重发。通知尽力而为，失败不阻断状态机
    if (!reentry && (status === collectStore.BATCH_STATUS.PAID || status === collectStore.BATCH_STATUS.REJECTED)) {
      await notifyApplicantsOfBatch(batchNo, status);
    }

    const f = batch.fields;
    const paidAt = fields['到账时间'] || f['到账时间'];
    return {
      batchNo,
      status,
      count: f['张数'],
      amount: typeof f['金额合计'] === 'number' ? f['金额合计'] : (parseFloat(f['金额合计']) || 0),
      returnedToPool,
      returnFailed,
      // 已到账 → 归档文件夹名建议（照财务实样 20260920-对抗赛-飞镖-第二十四笔-237.04）
      archiveFolder: status === collectStore.BATCH_STATUS.PAID
        ? buildArchiveFolderName({
            dateMs: Number(paidAt) || Date.now(),
            project: String(f['项目'] || ''),
            purpose: String(f['用途'] || '') || undefined,
            ordinal: Number(f['笔序']) || 0,
            amount: typeof f['金额合计'] === 'number' ? f['金额合计'] : (parseFloat(f['金额合计']) || 0),
          })
        : '',
    };
  });
}

/**
 * 交付确认（2026-09-29 曼波定两阶段流程）：自动批次锁定时只发详情卡，财务群里
 * confirm 后才生成交付件（发票排版/物料清单/扫码清单）——本函数执行「确认后开始工作」。
 * 幂等：已有交付件的批次不重复生成（只回写确认留痕）。
 * @returns {{batchNo, generated: boolean, regen?: object}}
 */
async function confirmDelivery(batchNo, operator = '') {
  // 批次号锁（对抗审查：confirm 与 regen 指令/另一次 confirm 并发会双重生成附件+发两张
  // 二维码卡；与 lockBatch/markBatch 同 key 族互斥）
  return withLock(`batch_${batchNo}`, async () => {
    const batch = await collectStore.findBatchByName(batchNo);
    if (!batch) throw new Error(`批次不存在：${batchNo}`);
    const status = batch.fields['状态'] || collectStore.BATCH_STATUS.LOCKED;
    if (status !== collectStore.BATCH_STATUS.LOCKED) throw new Error(`批次 ${batchNo} 状态【${status}】不可确认交付（仅【已锁定】可确认）`);
    const hasDelivery = Array.isArray(batch.fields['打印文件']) && batch.fields['打印文件'].length > 0;
    // 半截生成补漏（对抗审查 P2-1 附带）：首 confirm 时某件生成失败（如扫码清单缺失），
    // 再 confirm 会因「打印文件已存在」跳过重生成——条件补扫码清单，缺则全量重生成
    //（regen 内核幂等全量重造，重复生成无害）
    const hasScanSheet = Array.isArray(batch.fields['扫码清单']) && batch.fields['扫码清单'].length > 0;

    let regen = null;
    if (!hasDelivery || !hasScanSheet) {
      regen = await doRegenerateBatchFiles(batchNo); // 复用 regen 内核（本函数已持批次锁）
    }
    await collectStore.updateBatch(batch.record_id, {
      '交付确认人': operator || '财务确认',
      '交付确认时间': Date.now(),
    });
    console.log(`[批次] ${batchNo} 交付已确认（${operator || '财务确认'}）${regen ? `，交付件已生成（${regen.count} 张）` : '，交付件此前已生成'}`);
    return { batchNo, generated: !!regen, regen };
  });
}

/** 打印完成标记（12h 询问流程的收尾）：财务回复后更新打印确认留痕 */
async function markPrinted(batchNo, operator = '') {
  // 按批次号加锁（2026-11-03 审查 P3：与 lock/mark/claim/confirm 全锁口径对齐，
  // findBatchByName→updateBatch 之间有 await 点）
  return withLock(`batch_${batchNo}`, async () => {
    const batch = await collectStore.findBatchByName(batchNo);
    if (!batch) throw new Error(`批次不存在：${batchNo}`);
    const status = batch.fields['状态'] || collectStore.BATCH_STATUS.LOCKED;
    if (status !== collectStore.BATCH_STATUS.LOCKED && status !== collectStore.BATCH_STATUS.SUBMITTED) {
      throw new Error(`批次 ${batchNo} 状态【${status}】不可标记打印完成`);
    }
    await collectStore.updateBatch(batch.record_id, {
      '打印确认人': operator || '财务确认',
      '打印确认时间': Date.now(),
    });
    return { batchNo };
  });
}

/**
 * 打印情况询问目标（2026-09-29 曼波定）：确认交付超 PRINT_ASK_DELAY_HOURS（默认 12h）
 * 仍未回复打印完成的批次，每批只自动问一次（打印询问时间为空才算）。
 */
async function getPrintAskTargets() {
  const delayMs = config.batch.printAskDelayHours * 60 * 60 * 1000;
  const cutoff = Date.now() - delayMs;
  return (await collectStore.listBatches())
    .filter(b => (b.fields['状态'] || collectStore.BATCH_STATUS.LOCKED) === collectStore.BATCH_STATUS.LOCKED)
    .filter(b => Number(b.fields['交付确认时间']) > 0 && Number(b.fields['交付确认时间']) <= cutoff)
    .filter(b => !b.fields['打印确认时间'] && !b.fields['打印询问时间'])
    .map(b => ({
      recordId: b.record_id,
      batchNo: String(b.fields['批次号'] || ''),
      project: String(b.fields['项目'] || ''),
      count: b.fields['张数'] || 0,
      amount: typeof b.fields['金额合计'] === 'number' ? b.fields['金额合计'] : (parseFloat(b.fields['金额合计']) || 0),
      taker: String(b.fields['接取人'] || ''),
      confirmedAt: Number(b.fields['交付确认时间']),
    }));
}

/** 询问后打防重标（每批只自动问一次；发送失败不要调用本函数） */
async function markPrintAsked(recordId) {
  await collectStore.updateBatch(recordId, { '打印询问时间': Date.now() });
}

/**
 * 锁定未确认交付提醒目标（2026-10-12 曼波定，0929 首单卡 13 天事故）：自动批次锁定超
 * CONFIRM_REMIND_DAYS（默认 1 天）仍无人 /approval-batch confirm → 群发提醒卡；
 * 每批只提醒一次（确认提醒时间为空才算，markConfirmReminded 防重）。
 * 「无打印文件」过滤：人工 lock 批次交付件即时生成、无 confirm 环节（交付确认时间恒空），
 * 不滤会把全部人工锁定批次误报成「未确认交付」；两阶段卡住的自动批次锁定时
 * deferDelivery 无交付件必命中。边角：人工批次双附件恰好全生成失败时也会命中——但那批
 * 确实缺交付件且 confirm 即自愈路径（confirmDelivery 幂等重造），属良性重叠。
 */
async function getConfirmRemindTargets() {
  const delayMs = config.batch.confirmRemindDays * 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - delayMs;
  return (await collectStore.listBatches())
    .filter(b => (b.fields['状态'] || collectStore.BATCH_STATUS.LOCKED) === collectStore.BATCH_STATUS.LOCKED)
    .filter(b => !Number(b.fields['交付确认时间']))
    .filter(b => !b.fields['打印文件'])
    .filter(b => Number(b.fields['锁定时间']) > 0 && Number(b.fields['锁定时间']) <= cutoff)
    .filter(b => !b.fields['确认提醒时间'])
    .map(b => ({
      recordId: b.record_id,
      batchNo: String(b.fields['批次号'] || ''),
      project: String(b.fields['项目'] || ''),
      count: b.fields['张数'] || 0,
      amount: typeof b.fields['金额合计'] === 'number' ? b.fields['金额合计'] : (parseFloat(b.fields['金额合计']) || 0),
      taker: String(b.fields['接取人'] || ''),
      lockedAt: Number(b.fields['锁定时间']),
    }));
}

/** 提醒后打防重标（每批只自动提醒一次；发送失败不要调用本函数） */
async function markConfirmReminded(recordId) {
  await collectStore.updateBatch(recordId, { '确认提醒时间': Date.now() });
}

/** 批次总览（/approval-batch status 用）：按状态机先后分组（未知的排最后），组内金额降序 */
async function batchOverview() {
  const { BATCH_STATUS } = collectStore;
  const statusOrder = {
    [BATCH_STATUS.DRAFT]: 0,
    [BATCH_STATUS.LOCKED]: 1,
    [BATCH_STATUS.SUBMITTED]: 2,
    [BATCH_STATUS.PAID]: 3,
    [BATCH_STATUS.REJECTED]: 4,
  };
  const batches = await collectStore.listBatches();
  return batches
    .map(b => ({
      batchNo: String(b.fields['批次号'] || ''),
      project: b.fields['项目'] || '',
      count: b.fields['张数'] || 0,
      amount: typeof b.fields['金额合计'] === 'number' ? b.fields['金额合计'] : (parseFloat(b.fields['金额合计']) || 0),
      status: b.fields['状态'] || collectStore.BATCH_STATUS.LOCKED,
      taker: String(b.fields['接取人'] || ''),
      operator: String(b.fields['最后操作人'] || ''),
    }))
    .sort((a, b) => ((statusOrder[a.status] ?? 99) - (statusOrder[b.status] ?? 99) || b.amount - a.amount));
}

/** 批次推进超期（周报用，2026-09-29）：已锁定/已提交状态超过 days 天仍未到账的批次，最久在前 */
async function getStaleBatches(days = config.batch.staleDays) {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const active = [collectStore.BATCH_STATUS.LOCKED, collectStore.BATCH_STATUS.SUBMITTED];
  return (await collectStore.listBatches())
    .filter(b => active.includes(b.fields['状态']))
    .filter(b => (Number(b.fields['锁定时间']) || 0) > 0 && Number(b.fields['锁定时间']) < cutoff)
    .map(b => ({
      batchNo: String(b.fields['批次号'] || ''),
      project: String(b.fields['项目'] || ''),
      count: b.fields['张数'] || 0,
      amount: typeof b.fields['金额合计'] === 'number' ? b.fields['金额合计'] : (parseFloat(b.fields['金额合计']) || 0),
      status: b.fields['状态'],
      lockedAt: Number(b.fields['锁定时间']),
      taker: String(b.fields['接取人'] || ''),
    }))
    .sort((a, b) => a.lockedAt - b.lockedAt);
}

module.exports = {
  getPoolWithRecords,
  previewBatch,
  getUnbatchedInvoicedByProject,
  getUnbatchedInvoicedByPerson,
  lockBatch,
  isSpecialItem,
  markBatch,
  regenerateBatchFiles,
  batchOverview,
  uploadBatchPdf,
  uploadBatchDocx,
  uploadBatchSpecialSheetPdf,
  uploadBatchSpecialSheetDocx,
  uploadBatchBom,
  uploadBatchMaterialList,
  uploadBatchScanSheetDocx,
  buildBatchQrImages,
  fetchPhysicalPhotos, // 宣运物资实物图（stub 测试与缺图核对用；主链内部走 prefetch）
  confirmDelivery,
  markPrinted,
  getPrintAskTargets,
  markPrintAsked,
  getConfirmRemindTargets,
  markConfirmReminded,
  claimBatch,
  nextProjectOrdinal,
  nextProjectSeq,
  formatReimbursementNo,
  composeSummary,
  buildArchiveFolderName,
  fmtDateMs,
};
