/**
 * 存量发票回溯（approval_code 驱动，2026-09-25 真机演练后重构）：
 *
 * 真机实测结论（演练 drill-online.js）：
 * - 审批表「SourceID」是飞书内部复合格式（解码为 <串>:<UUID>-<n>:<hash>:1），
 *   拿它调 GET /approval/v4/instances/:id 报 1390003 instance code not found——
 *   表格 SourceID 不是审批 OpenAPI 的 instance_id，此路不通；
 * - 正确链路：APPROVAL_CODE（审批定义 code，飞书审批管理后台 → 流程详情获取，一次性配置）
 *   → POST /approval/v4/instances/query 批量拉实例（instance.code + instance.serial_id）
 *   → GET /approval/v4/instances/:code 实例详情（form 附件引用 + user_id + start_time）
 *   → 下载附件识别 → 优先「serial_id == 表格申请编号」精确回填，
 *     未命中回落「发起人 + 发起时间±3天窗 + 发票金额 vs 申请金额精确」模糊匹配。
 *
 * 2026-10-17 枚举链校准（工单定义 code 实测，勿回退）：
 *   - 旧实现 GET /approval/v4/instances 读 `instance_ids` + 秒级 start/end——实测响应字段
 *     实为 instance_code_list、时间窗实为毫秒，三口径全错 → 枚举恒空，backfill 静默零处理；
 *   - 换 POST /instances/query 后实测：时间参数 instance_start_time_from/to 毫秒、
 *     单次跨度上限 30 天（31 天报 1390001）、分页 has_more + page_token、
 *     实例摘要含 serial_id（审批编号 == 表格「申请编号」，如 202610160001）。
 *
 * 未配置 APPROVAL_CODE 时 backfill 返回清晰指引，不做任何写入。
 */
const config = require('../config');
const client = require('../feishu/client');
const approvalService = require('./approvalService');
const collectStore = require('./collectStore');
const ocrService = require('./ocrService');
const invoiceParser = require('./invoiceParser');
// 复用实时采集的按发票号串行锁（复查 P2：backfill 与 hub 实时采集并发时两边都要过同一把锁）
const { withRecordLock } = require('./invoiceCollectService');

const DAY_MS = 24 * 3600 * 1000;

/** 从实例详情 form 中抽取发票附件引用。
 *  实测结构（2026-10-17，采购流程实例 form 为控件数组 {id,name,type,ext,value}）：
 *  发票控件 type=attachmentV2、name=发票、value=[免登下载直链]（internal-api-drive-stream
 *  .../download/authcode?code=…，裸 GET 即得文件本体，实测 JPEG 313KB）；
 *  「示意图」为 image 类型控件（非 attachmentV2），不抓。
 *  旧假设的 file_id/file_code 对象结构保留为最末兜底（兼容其它流程/版本）。
 * @returns {Array<{url?: string, fileId?: string, name: string}>}
 */
function extractAttachmentRefs(formValue) {
  const found = [];
  let items = formValue;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch (e) { items = []; }
  }

  // 1) 发票附件控件直链（name/标题含「发票」）
  if (Array.isArray(items)) {
    for (const ctl of items) {
      if (!ctl || typeof ctl !== 'object') continue;
      const name = String(ctl.name || ctl.title || '');
      if (String(ctl.type) === 'attachmentV2' && /发票/.test(name) && Array.isArray(ctl.value)) {
        for (const u of ctl.value) {
          if (typeof u === 'string' && /^https?:\/\//.test(u)) found.push({ url: u, name });
        }
      }
    }
  }
  if (found.length) return found;

  // 2) 宽松兜底：任意 attachmentV2 控件的直链（name 未命中「发票」时；image 控件不抓）
  if (Array.isArray(items)) {
    for (const ctl of items) {
      if (ctl && String(ctl.type) === 'attachmentV2' && Array.isArray(ctl.value)) {
        for (const u of ctl.value) {
          if (typeof u === 'string' && /^https?:\/\//.test(u)) found.push({ url: u, name: String(ctl.name || '') });
        }
      }
    }
  }
  if (found.length) return found;

  // 3) file_id/file_code 对象递归（旧结构兜底）
  const visit = (node) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const fileId = node.file_id || node.fileId || node.file_code || node.fileCode;
    if (fileId && typeof fileId === 'string') {
      found.push({ fileId, name: node.name || '' });
      return;
    }
    Object.values(node).forEach(visit);
  };
  visit(items);
  return found;
}

/** 附件直链下载（attachmentV2 value 的 authcode 免登直链，裸 GET 即得文件本体；20s 超时）。
 *  2026-11-06 加固：空响应/text/html（登录壳、失效跳转页）一律拒收——此前空壳字节会被
 *  静默上传成坏 token（渲染时占位页「下载失败」，排查时难分采集坏与下载坏）。 */
async function downloadByUrl(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    let msg = ct;
    try {
      const b = await res.json();
      msg = `${b.code || res.status}: ${b.msg || ''}`;
    } catch (e) { /* 非 JSON */ }
    throw new Error(`直链返回 JSON（疑似失效/受限）: ${msg}`);
  }
  if (ct.includes('text/html')) throw new Error('直链返回 HTML（疑似登录壳/失效跳转）');
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('直链返回空响应');
  return buf;
}

/** 批量拉取审批实例（code + 申请编号 serial_id）：毫秒时间窗 30 天分片、片内翻页。
 *  接口口径见文件头「2026-10-17 枚举链校准」注释。
 *  v109 提速（曼波定「补采提速」）：200 天窗=7 个分片，实测每请求 2~5s 串行 6~7 分钟——
 *  分片间互不依赖改 **并发**（8 路批内并发），片内翻页仍串行（page_token 依赖）。
 *  吴子建 1127 实案：376 实例枚举从 6~7 分钟压到 ~30s。 */
async function listInstances(approvalCode, sinceMs) {
  const CHUNK = 30 * DAY_MS; // 接口硬限制：单次查询跨度不得超过 30 天（1390001）
  const now = Date.now();
  const shards = [];
  for (let start = sinceMs; start < now; start += CHUNK) {
    shards.push({ start, end: Math.min(start + CHUNK, now) });
  }
  // 单分片拉取（片内翻页串行——page_token 依赖）
  async function pullShard(start, end) {
    const items = [];
    let pageToken = '';
    do {
      // page_token 必须走 query string（2026-10-17 实测：放 body 被忽略 → 恒返回第 1 页
      // 且 has_more 恒 true，翻页死循环）
      const res = await client.requestAPI(
        'POST',
        `/approval/v4/instances/query${pageToken ? `?page_token=${encodeURIComponent(pageToken)}` : ''}`,
        {
          approval_code: approvalCode,
          instance_start_time_from: start,
          instance_start_time_to: end,
          page_size: 100,
        }
      );
      if (res.code === 1390002) throw new Error('approval code not found（APPROVAL_CODE 配置有误）');
      if (res.code !== 0) throw new Error(`批量获取审批实例失败: ${res.msg} (code: ${res.code})`);
      for (const item of res.data?.instance_list || []) {
        const inst = item.instance || {};
        if (inst.code) items.push({ code: String(inst.code), serialId: String(inst.serial_id || ''), status: inst.status || '' });
      }
      pageToken = res.data?.has_more ? res.data.page_token : '';
    } while (pageToken);
    return items;
  }
  // 8 路批内并发（实测飞书审批 query 限流容忍良好；失败即抛保持原有调用方语义）
  const CONC = 8;
  const out = [];
  for (let i = 0; i < shards.length; i += CONC) {
    const batch = shards.slice(i, i + CONC);
    const results = await Promise.all(batch.map(s => pullShard(s.start, s.end)));
    for (const items of results) out.push(...items);
  }
  return out;
}

/**
 * 回溯执行（APPROVAL_CODE 未配置时直接报错并给指引）。
 * @param {object} [options] {limit, sinceDays} 单次最多处理实例数（默认 20）、回溯天数（默认 200）
 * @returns {object} {scanned, collected, skipped, failed, errors[]}
 */
let backfillRunning = false; // 重入闸（对抗审查 P3-4）：并发触发会重复跑 OCR/下载白烧配额
async function backfillCollect(options = {}) {
  if (backfillRunning) {
    const err = new Error('上一轮回溯仍在执行中，请稍后再试（防并发重复跑 OCR/下载）');
    err.statusCode = 429;
    throw err;
  }
  backfillRunning = true;
  // 跨进程互斥（v115，2026-12-08 曼波报「每张发票出现两次」实案）：withRecordLock/backfillRunning
  // 都是进程内——两次补采进程并发（后台超时假死未退+前台重跑）时双查重闸互不可见 → 同票双落
  // （22 组采集重复实案，时间差 0~1s）。lockfile wx 原子创建，残锁 30 分钟超龄自动接管。
  const fsLock = require('fs');
  const pathLock = require('path');
  const lockFile = pathLock.join(__dirname, '..', 'data', 'backfill.lock');
  const LOCK_STALE_MS = 30 * 60 * 1000;
  fsLock.mkdirSync(pathLock.dirname(lockFile), { recursive: true });
  let gotLock = false;
  for (let waited = 0; waited < 120 * 1000; waited += 3000) {
    let stale = false;
    try { stale = Date.now() - fsLock.statSync(lockFile).mtimeMs > LOCK_STALE_MS; } catch { /* 不存在 */ }
    try { fsLock.writeFileSync(lockFile, String(Date.now()), { flag: 'wx' }); gotLock = true; break; }
    catch (err) {
      if (err.code === 'EEXIST' && stale) { try { fsLock.unlinkSync(lockFile); } catch { /* 被抢 */ } continue; }
      console.warn('[回溯] 跨进程锁被占用，等待中…(' + Math.round(waited / 1000) + 's)');
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  if (!gotLock) { backfillRunning = false; throw new Error('跨进程锁等待超时（120s）——另一补采进程仍在跑'); }
  const lockToucher = setInterval(() => { try { fsLock.utimesSync(lockFile, new Date(), new Date()); } catch { /* 无妨 */ } }, 60000);
  try {
    return await doBackfillCollect(options);
  } finally {
    backfillRunning = false;
    try { fsLock.unlinkSync(lockFile); } catch { /* 已被接管 */ }
    clearInterval(lockToucher);
  }
}

async function doBackfillCollect(options = {}) {
  const approvalCode = process.env.APPROVAL_CODE || '';
  if (!approvalCode) {
    const err = new Error('未配置 APPROVAL_CODE（审批定义 code）：请在飞书审批管理后台打开「采购申请/发票提交」流程详情获取，配入 .env 后重试');
    err.statusCode = 400;
    throw err;
  }

  const limit = Math.min(parseInt(options.limit, 10) || 20, 100);
  const sinceDays = Math.min(parseInt(options.sinceDays, 10) || 200, 365);
  // 定向补采（2026-10-17，制单金额线锁定前用）：只处理指定项目的候选记录。
  // 项目归属走 resolveProject（2026-11-03 对齐统一口径：教师垫付人名项目也能定向；
  // 宣运物资组别补采传 onlyProjects=['宣运物资']）。两集合同传时按「或」匹配
  // （金额线补采一次可能同时带人名组与宣运物资组，AND 语义会互相打架）
  const onlyProjects = Array.isArray(options.onlyProjects) && options.onlyProjects.length
    ? new Set(options.onlyProjects) : null;
  // 按发起人定向补采（2026-10-27 分组维度改人名）：匹配审批记录「发起人」第一人姓名
  const onlyPersons = Array.isArray(options.onlyPersons) && options.onlyPersons.length
    ? new Set(options.onlyPersons) : null;
  // 指定申请补收（2026-10-20 漏票修复用）：允许「已采集过」的申请重新参与候选——
  // 一申请多张票时此前只收到部分，补收时按发票号查重跳过已收，只补缺失附件
  const includeApplyNos = new Set(Array.isArray(options.includeApplyNos) ? options.includeApplyNos : []);

  // 表格侧候选：已通过 + 活跃流程 + 已交票 + **未收齐**（多票求和制 v103：
  // 「台账收录 ≥1 张」不再排除候选——部分交的申请剩余票正是补采要收的尾票，
  // 旧 1/N 排除会让锁定前补采不收尾票 → 拆单；收齐判定统一 collectStore.isFullyCollected，
  // 总金额不可解析时视为未收齐继续补，由查重闸兜住重复）。includeApplyNos 仍可强制重扫收齐单。
  const all = await approvalService.getAllApprovals();
  const collectedSumMap = await collectStore.sumByApplyNo();
  const candidates = all.filter((r) => {
    const f = r.fields || {};
    if (f['申请状态'] !== config.approvalStatus.APPROVED) return false;
    if (!approvalService.isActiveProcess(f)) return false;
    const applyNo = f['申请编号'] ? (f['申请编号'].text || String(f['申请编号'])) : '';
    const collected = applyNo ? collectedSumMap.get(applyNo) : null;
    if (!approvalService.hasInvoiceSubmitted(f) && !collected) return false;
    if (collected && collectStore.isFullyCollected(collected.sum, Number.isFinite(Number(f['总金额'])) ? Number(f['总金额']) : null)) {
      return includeApplyNos.has(applyNo); // 已收齐：仅显式 include 才重扫
    }
    if (onlyProjects && onlyPersons) {
      // 双定向（或语义，2026-11-03）：命中任一集合即放行
      const project = approvalService.resolveProject(f);
      const person = (Array.isArray(f['发起人']) && f['发起人'][0]?.name) || '';
      if (!onlyProjects.has(project) && !(person && onlyPersons.has(person))) return false;
    } else if (onlyProjects) {
      if (!onlyProjects.has(approvalService.resolveProject(f))) return false;
    } else if (onlyPersons) {
      const person = (Array.isArray(f['发起人']) && f['发起人'][0]?.name) || '';
      if (!person || !onlyPersons.has(person)) return false;
    }
    return Boolean(applyNo);
  });
  if (!candidates.length) {
    // 定向补采零命中要把定向值带回给调用方（2026-11-03 审查 P2：此前静默零处理，
    // 定向值写错——如往 onlyPersons 传组别名——看起来像"跑完了"实际一张没扫）
    const directed = [];
    if (onlyProjects) directed.push(`onlyProjects=[${[...onlyProjects].join('/')}]`);
    if (onlyPersons) directed.push(`onlyPersons=[${[...onlyPersons].join('/')}]`);
    return {
      scanned: 0, collected: 0, skipped: 0, failed: 0,
      errors: [directed.length
        ? `没有待回填的表格记录（定向 ${directed.join('，')}，请核对定向值与表格「项目/发起人」字段值是否一致）`
        : '没有待回填的表格记录'],
    };
  }

  const instances = await listInstances(approvalCode, Date.now() - sinceDays * DAY_MS);
  // serial_id（= 表格「申请编号」）→ 候选记录：编号精确匹配索引（2026-10-17 校准升级；
  // 旧「同人 + 发起时间±3天窗 + 金额精确」保留为 fallback，兜 serial 缺失的实例）
  const candByApplyNo = new Map();
  for (const r of candidates) {
    const applyNo = r.fields['申请编号'] ? (r.fields['申请编号'].text || String(r.fields['申请编号'])) : '';
    if (applyNo) candByApplyNo.set(applyNo, r);
  }
  // 报销单号 → 批次映射（2026-10-20 迟到票归属）：以批次表「报销单号」列为准
  const formNoToBatch = new Map();
  try {
    for (const b of await collectStore.listBatches()) {
      const no = String((b.fields || {})['报销单号'] || '');
      if (no) formNoToBatch.set(no, { batchNo: String(b.fields['批次号'] || ''), confirmed: Number(b.fields['交付确认时间'] || 0) > 0 });
    }
  } catch (mapErr) {
    console.warn('[回溯] 批次表报销单号映射读取失败（迟到票按历史标签处理）:', mapErr.message);
  }
  const result = { scanned: 0, collected: 0, skipped: 0, failed: 0, errors: [], totalInstances: instances.length };

  for (const inst of instances) {
    const instanceId = inst.code;
    if (result.collected >= limit) break;
    // 快速跳过：serial 已分配但不在候选（已采集/不在待办名单）的实例不拉详情——省配额
    if (inst.serialId && !candByApplyNo.has(inst.serialId)) continue;
    result.scanned++;

    let detail;
    try {
      detail = await client.getApprovalInstance(instanceId);
      if (detail.code !== 0) throw new Error(`${detail.msg} (code: ${detail.code})`);
    } catch (err) {
      result.failed++;
      result.errors.push(`实例 ${String(instanceId).slice(0, 16)}…: ${err.message.slice(0, 120)}`);
      continue;
    }

    const userId = detail.data?.user_id || '';
    const createTimeMs = (parseInt(detail.data?.start_time, 10) || 0) * 1000;
    let forms = detail.data?.form;
    if (typeof forms === 'string') {
      try { forms = JSON.parse(forms); } catch (err) { forms = []; }
    }
    const attachments = extractAttachmentRefs(forms);
    if (!attachments.length) continue;

    // 匹配表格记录（2026-10-17 校准升级）：优先 serial_id（审批编号 == 表格「申请编号」）
    // 精确命中；未命中再回落旧链「同人 + 发起时间 ±3 天窗」模糊匹配。
    // 时间缺失不放宽为「同人全量」（复查 P2-11：宽匹配会把票错配到同人其他申请）——
    // serial 未命中且任一侧时间缺失即跳过该实例转人工，绝不盲配
    const serialHit = inst.serialId ? candByApplyNo.get(inst.serialId) : null;
    let window;
    if (serialHit) {
      window = [serialHit];
    } else {
      if (!createTimeMs) {
        console.warn(`[回溯] 实例 ${String(instanceId).slice(0, 16)}…: 实例缺发起时间，跳过转人工`);
        continue;
      }
      window = candidates.filter((r) => {
        const f = r.fields || {};
        const uid = Array.isArray(f['发起人']) ? f['发起人'][0]?.id : '';
        if (userId && uid && uid !== userId) return false;
        const launch = typeof f['发起时间'] === 'number' ? f['发起时间'] : parseInt(f['发起时间'], 10);
        if (!launch) {
          console.warn(`[回溯] 实例 ${String(instanceId).slice(0, 16)}…: 候选记录 ${r.record_id} 缺「发起时间」，不参与匹配（转人工）`);
          return false;
        }
        return Math.abs(launch - createTimeMs) <= 3 * DAY_MS;
      });
      if (!window.length) continue;
    }

    // 逐附件识别 → 发票金额在窗口内精确匹配唯一记录 → 回填（复用金额匹配语义）
    let matchedAny = false;
    // 全量附件（2026-10-20 实案：一申请挂 8 张发票，原 slice(0,3) 只处理前 3 个 → 漏票）。
    // 上限 50 防异常大附件列表兜底；2026-11-19 吴子建实案：23 附件在旧上限 20 处静默截断
    // 漏收 3 张真票（¥2310.74）——截断必须显式告警进 errors，不再静默。
    const ATT_LIMIT = 50;
    if (attachments.length > ATT_LIMIT) {
      result.errors.push(`实例 ${String(instanceId).slice(0, 16)}…: 附件 ${attachments.length} 个超上限 ${ATT_LIMIT}，仅处理前 ${ATT_LIMIT} 个（${attachments.length - ATT_LIMIT} 个被截断，需人工补）`);
    }
    for (const att of attachments.slice(0, ATT_LIMIT)) {
      if (result.collected >= limit) break;
      let buffer;
      try {
        buffer = att.url
          ? await downloadByUrl(att.url) // attachmentV2 免登直链（URL 随取随用，无过期顾虑）
          : await client.downloadApprovalFile(instanceId, att.fileId);
      } catch (err) {
        result.errors.push(`实例 ${String(instanceId).slice(0, 16)}…: 附件下载失败 - ${err.message.slice(0, 100)}`);
        continue;
      }
      let parsed;
      try {
        parsed = await invoiceParser.recognizeInvoice(buffer, {}, (buf) => ocrService.recognizeBuffer(buf));
      } catch (err) {
        // 识别管线异常兜底（全量审查工位 C#P3）：parser 内 resize/OCR 链路可能 throw
        // （首次解码成功后重采样失败等）——单附件失败不炸整轮回溯（下载/实例详情同款口径）
        result.errors.push(`实例 ${String(instanceId).slice(0, 16)}…: 识别异常 - ${err.message.slice(0, 100)}`);
        continue;
      }
      if (!parsed.ok || !parsed.fields.invoiceNo) {
        result.errors.push(`实例 ${String(instanceId).slice(0, 16)}…: 识别不完整（${parsed.reason || '未知'}）`);
        continue;
      }
      const fields = parsed.fields;
      let hit;
      if (serialHit) {
        // serial 精确命中：编号唯一即锚定，不要求票面金额与申请金额相等
        // （差额经「金额差」字段入表可见，校验状态按容差判定）
        hit = serialHit;
      } else {
        // 模糊链唯一匹配断言（对抗审查 P1-1：原 find 永取第一条，同人同额多申请会静默错配，
        // 票随批次错报销）——命中数 ≠1 一律转人工，与 ledger ambiguous 口径对齐
        const hits = window.filter((r) => {
          const amt = typeof r.fields['总金额'] === 'number' ? r.fields['总金额'] : parseFloat(r.fields['总金额']);
          return amt !== null && !Number.isNaN(amt) && Math.abs(amt - fields.totalAmount) < 0.01;
        });
        if (hits.length > 1) {
          result.errors.push(`实例 ${String(instanceId).slice(0, 16)}…: 发票 ¥${fields.totalAmount} 在同人时间窗内命中 ${hits.length} 条同额申请（ambiguous），转人工`);
          continue;
        }
        hit = hits[0];
        if (!hit) {
          result.errors.push(`实例 ${String(instanceId).slice(0, 16)}…: 发票 ¥${fields.totalAmount} 在同人时间窗内无金额精确匹配的记录，转人工`);
          continue;
        }
      }

      // 查重双闸 + 落表整体按发票号加锁（复查 P2：与实时采集同双闸——backfill 与 hub
      // 实时采集并发时，各自通过查重后再各自落一条重复票；三元组近似闸同 invoiceCollectService）
      // 开票日期先换算再判空（全量审查工位 C#P2）：parseInvoiceText 只校月 1-12/日 1-31，
      // 「2026-02-30」能过正则但 issueDateToMs 回读比对得 null——按 issueDate 真值守卫会
      // 写出显式 null 列（该票从此三元组闸永不匹配）。同修 invoiceCollectService 同款点。
      const issueDateMs = fields.issueDate ? require('../utils/time').issueDateToMs(fields.issueDate) : null;
      const hf = hit.fields || {};
      const applyNo = hf['申请编号'] ? (hf['申请编号'].text || String(hf['申请编号'])) : hit.record_id;
      const applyAmount = typeof hf['总金额'] === 'number' ? hf['总金额'] : (parseFloat(hf['总金额']) || null);
      // 多票求和制（v103）：金额差/校验状态统一「剩余额度」口径（与实时采集同源，P2-6 分叉修复）——
      // remaining = 申请总额 - 台账已收和（含本轮回溯已落库的票，本地增量防 N+1）；
      // 票 ≤ 剩余额度是多票合法中间态不标异常（负差留财务核对），只拦超交。
      const collectedBefore = collectedSumMap.get(applyNo) || { sum: 0, count: 0 };
      const remaining = applyAmount !== null ? Math.round((applyAmount - collectedBefore.sum) * 100) / 100 : null;
      const amountDiff = remaining !== null ? Math.round((fields.totalAmount - remaining) * 100) / 100 : null;
      // 迟到票归属（2026-10-20）：报销单值命中批次表「报销单号」→ 机器人批次——
      // 未确认批次（交付件未生成，可安全追加）批次列直接写批次号并入该批；
      // 已确认批次 → 批次留空进池走下一批；人工历史标签 → 保持原值（历史批次标记=出池）
      const historyBatchRaw = hf['报销单'] ? String(hf['报销单']) : '';
      let historyBatch = historyBatchRaw;
      if (historyBatchRaw) {
        const mapped = formNoToBatch.get(historyBatchRaw);
        if (mapped) historyBatch = mapped.confirmed ? '' : mapped.batchNo;
      }
      let outcome;
      try {
        outcome = await withRecordLock(`inv_${fields.invoiceNo}`, async () => {
        const dupExact = await collectStore.findByInvoiceNo(fields.invoiceNo);
        if (dupExact.length) return { kind: 'dup_exact' };
        const dupSimilar = await collectStore.findBySimilarity({ issueDate: fields.issueDate, totalAmount: fields.totalAmount, sellerTaxNo: fields.sellerTaxNo });
        if (dupSimilar.length) {
          // 多票同申请豁免（v113 二版，赵乙璠 202611300002 实案：同审批挂丝杆+同步带两张票，
          // 同日同供应商同价——三元组近似闸把第二张误判「发票号错位重复」转人工，财务看到
          // 「第二个没在系统里录入」）。近似闸本意=防「同一张票 OCR 错一位重交」；**发票号
          // 完全不同 + 命中记录归属同一申请** = 多票分批交的合法形态，放行不转人工（发票号
          // 精确闸已在前兜住真重复）。
          const sameApply = dupSimilar.some(r => String(r.fields['关联申请编号'] || '') === String(applyNo));
          if (!sameApply) {
            // v114 二版：跨申请但**同提交人**也放行（赵乙璠 202611300002 实案二连：同队员
            // 同日在两单买同价 ¥15 小票，短票文本层抽不到税号 → 三元组退化为「日期+金额」
            // 二元组跨申请误杀）。发票号完全不同 = 新票（错位重交的票号会近似，精确闸+本闸
            // 双闸口径下发票号全异即视为独立票）；真重复由发票号精确闸兜住。
            const hitApplyNo = applyNo; // hf 即 hit.fields（候选审批行），applyNo 同源
            const curSubmitter = String((Array.isArray(hf['发起人']) && hf['发起人'][0]?.id) || '');
            const sameSubmitter = dupSimilar.some(r => String(r.fields['提交人'] || '') === curSubmitter && curSubmitter);
            if (sameSubmitter) {
              console.warn(`[backfill] 三元组近似命中但同提交人跨申请（尾号 ${String(fields.invoiceNo).slice(-6)} vs ${String(dupSimilar[0].fields['发票号码'] || '?').slice(-6)}，申请 ${applyNo} vs ${hitApplyNo}）——同队员多单小票放行`);
            } else {
              return { kind: 'dup_similar' };
            }
          }
          console.warn(`[backfill] 三元组近似命中但同申请多票（尾号 ${String(fields.invoiceNo).slice(-6)} vs ${String(dupSimilar[0].fields['发票号码'] || '?').slice(-6)}）——放行落库`);
        }
        const magic = buffer.slice(0, 4);
        const ext = magic.toString('latin1') === '%PDF' ? 'pdf' : (magic[0] === 0x89 && magic[1] === 0x50 ? 'png' : 'jpg');
        const fileToken = await client.uploadMediaToBitable(buffer, `invoice_${fields.invoiceNo}.${ext}`).catch((err) => {
          console.error(`[backfill] 发票原件上传失败（尾号 ${String(fields.invoiceNo).slice(-6)}，将落无附件记录）: ${err.message}`);
          return null;
        });
        await collectStore.createCollect({
          '发票号码': fields.invoiceNo,
          ...(fields.invoiceCode ? { '发票代码': fields.invoiceCode } : {}),
          '票种': parsed.invoiceType || 'unknown',
          // NaN 安全（2026-11-03 审查 P2）：非法日期返回 null 不写该列，防查重闸失效
          ...(issueDateMs ? { '开票日期': issueDateMs } : {}),
          '价税合计': fields.totalAmount,
          ...(fields.buyerName ? { '购买方名称': fields.buyerName } : {}),
          ...(fields.buyerTaxNo ? { '购买方税号': fields.buyerTaxNo } : {}),
          ...(fields.sellerName ? { '销售方名称': fields.sellerName } : {}),
          ...(fields.sellerTaxNo ? { '销售方税号': fields.sellerTaxNo } : {}),
          ...(fields.checkCode ? { '校验码后6位': fields.checkCode } : {}),
          '提交人': (Array.isArray(hf['发起人']) && hf['发起人'][0]?.id) || userId || 'backfill',
          ...(Array.isArray(hf['发起人']) && hf['发起人'][0]?.name ? { '提交人姓名': hf['发起人'][0].name } : {}),
          '关联申请编号': applyNo,
          ...(applyAmount !== null ? { '申请金额': applyAmount } : {}),
          ...(amountDiff !== null ? { '金额差': amountDiff } : {}),
          '识别通道': parsed.source === 'qrcode+ocr' ? 'qrcode+ocr' : parsed.source,
          '校验状态': verifyStatusFor(fields.totalAmount, applyAmount, collectedBefore.sum),
          // 二维码原文（扫码清单重生成同源；qrcode/渲染通道识别时携带）——与实时采集同口径
          ...(parsed.qrPayload ? { '二维码内容': String(parsed.qrPayload) } : {}),
          ...(historyBatch ? { '批次': historyBatch } : {}),
          ...(fileToken ? { '发票图片': [{ file_token: fileToken }] } : {}),
          '采集时间': Date.now(),
          '备注': '存量回溯',
        });
        return { kind: 'created' };
      });
      if (outcome.kind === 'dup_exact') { matchedAny = true; continue; }
      if (outcome.kind === 'dup_similar') {
        result.errors.push(`实例 ${String(instanceId).slice(0, 16)}…: 发票尾号 ${String(fields.invoiceNo).slice(-6)} 三元组近似命中已收发票（疑似重复/发票号错位），转人工`);
        matchedAny = true;
        continue;
      }
      } catch (lockErr) {
        // 落表链路异常兜底（全量审查工位 C#P3）：查重/上传/写表 throw 不炸整轮回溯
        // （withRecordLock 内外均可能抛——上传失败已有内部 catch，此处兜底其余路径）
        result.failed++;
        result.errors.push(`实例 ${String(instanceId).slice(0, 16)}…: 落表失败（尾号 ${String(fields.invoiceNo).slice(-6)}）- ${lockErr.message.slice(0, 80)}`);
        continue;
      }
      result.collected++;
      matchedAny = true;
      // 本地增量：同实例/同申请多票串行落库时，下一张的剩余额度要扣掉刚落的这张
      const agg = collectedSumMap.get(applyNo) || { sum: 0, count: 0 };
      collectedSumMap.set(applyNo, { sum: agg.sum + fields.totalAmount, count: agg.count + 1 });
      // 从候选与编号索引移除已回填记录（防同一记录被多个实例/多附件重复回填）
      const idx = candidates.indexOf(hit);
      if (idx >= 0) candidates.splice(idx, 1);
      if (inst.serialId) candByApplyNo.delete(inst.serialId);
    }
    // 多票同申请聚合校验（2026-10-20 实案：一申请挂 8 张票，单票 vs 申请金额必「金额不符」）：
    // 该实例全部附件处理完后，按「该申请下采集票票面合计 vs 申请金额」统一回写校验状态
    if (matchedAny && serialHit) {
      const hf2 = serialHit.fields || {};
      const applyNo2 = hf2['申请编号'] ? (hf2['申请编号'].text || String(hf2['申请编号'])) : String(inst.serialId || '');
      const applyAmount2 = typeof hf2['总金额'] === 'number' ? hf2['总金额'] : (parseFloat(String(hf2['总金额'] ?? '').replace(/,/g, '')) || null);
      try {
        await reconcileApplyAmount(applyNo2, applyAmount2);
      } catch (aggErr) {
        console.warn(`[回溯] 多票聚合校验失败（${applyNo2}）:`, aggErr.message);
      }
    }
    if (!matchedAny) result.skipped++;
  }

  // 回溯落表后即时触发制单金额线检查（同采集钩子口径：过静默闸、夜间顺延补跑；
  // 测试环境 FORM_ALERT_DISABLED=1 自跳过）——回溯后无需干等次日 10:35 兜底。
  // noFormAlert：制单金额线「锁定前补采」调用时置位——防 checkAndBroadcast→补采→触发 递归
  if (result.collected > 0 && !options.noFormAlert) {
    try {
      // 延迟 require：formAlertService 顶部连着 batchService 重依赖（同 invoiceCollectService 口径）
      const formAlertService = require('./formAlertService');
      formAlertService.triggerAfterCollect();
    } catch (err) {
      console.warn('[回溯] 制单金额线即时检查触发失败（不影响回溯结果）:', err.message);
    }
  }

  return result;
}

/** 多票同申请聚合校验（v105 三态修正，全量审查工位 C#P1/P2）：
 *  聚合和 vs 申请总额——**先判超收再判收齐**（v103 曾顺序写反：`sum >= 总额-tol` 先命中，
 *  `sum > 总额+tol` 数学不可达 → 超收票被整单翻「通过」洗白，实案 sum=550/总额500 输出通过）：
 *  超收（sum > 总额+tol）→ 各票统一「金额不符」；收齐（总额-tol ≤ sum ≤ 总额+tol）→
 *  统一「通过」；**未收齐（sum < 总额-tol）→ 不动**（多票分批交的合法中间态，单票落表时点
 *  的单侧闸判定站得住——旧版双向判定会把未收齐申请下全部票误标「金额不符」，吴子建 23 张
 *  实案；未收齐的收口在锁定时 notFullyCollected 聚合对账暴露给财务，不在采集期吓队员）。
 *  覆盖范围只限**金额类**状态（通过/金额不符）——「抬头存疑/待人工」等非金额判定不被
 *  聚合回写覆盖（工位 C#P2：错抬头票不得被收齐聚合静默洗白）。
 *  一申请多张票时单票金额必然 ≠ 申请金额，逐票判定会全部误标异常
 *  （2026-10-20 实案：202610050001 挂 8 张票合计 188.82，单票 53.43 被判金额不符）。 */
async function reconcileApplyAmount(applyNo, applyAmount) {
  if (!applyNo || applyAmount === null || applyAmount === undefined || Number.isNaN(applyAmount)) return;
  const list = await collectStore.listCollect();
  const rows = list.filter(r => String(r.fields['关联申请编号'] || '') === String(applyNo));
  if (rows.length < 2) return; // 单票申请走落表时点判定
  let sum = 0;
  for (const r of rows) {
    const v = parseFloat(String(r.fields['价税合计'] ?? '').replace(/,/g, ''));
    if (!Number.isNaN(v)) sum += v;
  }
  const tol = Math.max(Math.abs(applyAmount) * config.invoiceCollect.amountToleranceRatio, config.invoiceCollect.amountToleranceFixed);
  let status = null;
  if (sum > applyAmount + tol) status = '金额不符';
  else if (sum >= applyAmount - tol) status = '通过';
  else return; // 未收齐中间态：不覆盖各票自身判定
  for (const r of rows) {
    const cur = String(r.fields['校验状态'] || '');
    if (cur !== '通过' && cur !== '金额不符') continue; // 抬头存疑/待人工等非金额状态不覆盖
    if (cur !== status) {
      await collectStore.updateCollect(r.record_id, { '校验状态': status });
    }
  }
}

/** 校验状态判定（v103 单侧拦超，与实时采集同口径）：超「剩余额度」才标金额不符，
 *  票 ≤ 剩余额度是多票合法中间态不标（负差落「金额差」字段留财务核对）。 */
function verifyStatusFor(invoiceAmount, applyAmount, collectedSum = 0) {
  if (applyAmount === null) return '待人工';
  const remaining = Math.round((applyAmount - (collectedSum || 0)) * 100) / 100;
  const tol = Math.max(Math.abs(remaining) * config.invoiceCollect.amountToleranceRatio, config.invoiceCollect.amountToleranceFixed);
  return invoiceAmount - remaining > tol ? '金额不符' : '通过';
}

module.exports = { backfillCollect, extractAttachmentRefs, listInstances, reconcileApplyAmount };
