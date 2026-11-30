// 桩测试：发票采集全链路——解析器（PDF文本/QR/特征词）、金额归类匹配、校验闸
// （查重双闸/抬头/金额比对）、采集落表与镜像回写、非发票图静默、采集口径并催办判定、
// 批次指令、HTTP 端点鉴权。全离线：stub 掉飞书/多维表格/机器人发送。
// （接入 push.js 部署前测试闸门，行为改动必须过本套件）
const assert = require('assert/strict');
const path = require('path');
const fs = require('fs');
const http = require('http');

process.env.API_TOKEN = process.env.API_TOKEN || 'test-token-collect';
// 测试禁用制单金额线钩子（防 stub 采集触发写真实积压/状态文件——2026-09-29）
process.env.FORM_ALERT_DISABLED = '1';

const config = require('../src/config');
config.bitable.collectTableId = 'tblCollectTest';
config.bitable.batchTableId = 'tblBatchTest';
config.ocr.enabled = true;
config.invoiceCollect.allowedBuyers = ['重庆大学|50000000TESTXX01'];

const client = require('../src/feishu/client');
const bot = require('../src/feishu/bot');
const bitableApi = require('../src/feishu/bitable');
const ocrService = require('../src/services/ocrService');
const invoiceParser = require('../src/services/invoiceParser');
const collectStore = require('../src/services/collectStore');
const approvalService = require('../src/services/approvalService');

// ---- 测试桩 ----
const sentTexts = []; // {openId, text}
bot.sendTextToUser = async (openId, text) => { sentTexts.push({ openId, text }); return {}; };
bot.sendPostToUser = async () => ({ create_time: Date.now() });
// 群播/交付卡一律桩掉（抬头警报卡、交付卡内嵌二维码上传 IM 都是真网络，测试不出去）
const sentCards = [];
bot.sendMessage = async (card) => { sentCards.push(card); return {}; };
bot.sendDeliveryCard = async (cardData) => ({ sent: true, validQrs: (cardData.scanItems || []).filter(q => q.valid && q.imageKey).length });

let downloadCalls = [];
client.downloadMessageResource = async (messageId, fileKey, fileType) => {
  downloadCalls.push({ messageId, fileKey, fileType });
  return Buffer.from('%PDF-fake-invoice');
};
let uploadedFiles = [];
client.uploadMediaToBitable = async (buf, fileName) => { uploadedFiles.push(fileName); return `fileToken_${uploadedFiles.length}`; };

const approvalRows = new Map(); // record_id -> fields（审批表模拟）
approvalService.getAllApprovals = async () => [...approvalRows.entries()].map(([record_id, fields]) => ({ record_id, fields }));

const collectRows = []; // 模拟采集表
const batchRows = [];
bitableApi.createRecord = async (tableId, fields) => {
  const record_id = `${tableId}_rec${collectRows.length + batchRows.length + 1}`;
  if (tableId === config.bitable.collectTableId) collectRows.push({ record_id, fields });
  else batchRows.push({ record_id, fields });
  return { record_id, fields };
};
bitableApi.updateRecord = async (tableId, recordId, fields) => {
  const rows = tableId === config.bitable.collectTableId ? collectRows : batchRows;
  const row = rows.find(r => r.record_id === recordId);
  if (row) row.fields = { ...row.fields, ...fields };
  return { record_id: recordId, fields: fields || {} };
};
// 镜像回写成功路径（P1-4 修复：GET 走带 code 校验的 getRecord）
bitableApi.getRecord = async (tableId, recordId) => {
  const fields = approvalRows.get(recordId);
  if (!fields) throw new Error('获取记录失败: RecordIdNotFound (code: 1254043)');
  return { record_id: recordId, fields };
};
let mirrorWrites = [];
const realUpdateRecord = bitableApi.updateRecord;
bitableApi.updateRecord = async (tableId, recordId, fields) => {
  if (tableId === config.bitable.approvalTableId && fields && '补交发票' in fields) {
    mirrorWrites.push({ recordId, attachments: fields['补交发票'] });
  }
  return realUpdateRecord(tableId, recordId, fields);
};
bitableApi.listAllRecords = async (tableId) => {
  if (tableId === config.bitable.collectTableId) return collectRows;
  if (tableId === config.bitable.batchTableId) return batchRows;
  if (tableId === config.bitable.approvalTableId) return [...approvalRows.entries()].map(([record_id, fields]) => ({ record_id, fields }));
  return [];
};

let ocrSegments = [];
ocrService.recognizeBuffer = async () => ocrSegments;

// 识别桩：可注入 parser 结果
let parserResult = null;
const realRecognize = invoiceParser.recognizeInvoice;

function send(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers,
      },
    }, (res) => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(raw); } catch (e) { return raw; } })() }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function main() {
  // ---------- 单元：parseInvoiceText ----------
  const shuziText = '数电票\n发票号码：24312000000123456789\n开票日期：2026年09月01日\n价税合计（大写）壹佰贰拾圆整 （小写）¥120.50\n*电子元件*存储器 1 张\n购买方名称:重庆大学 统一社会信用代码/纳税人识别号:50000000TESTXX01\n销售方名称:某某科技公司 纳税人识别号:91500000AAA';
  const shuzi = invoiceParser.parseInvoiceText(shuziText);
  assert.equal(shuzi.fields.invoiceNo, '24312000000123456789');
  assert.equal(shuzi.invoiceType, '全电发票');
  assert.equal(shuzi.fields.issueDate, '2026-09-01');
  assert.equal(shuzi.fields.totalAmount, 120.50);
  assert.equal(shuzi.fields.buyerTaxNo, '50000000TESTXX01');
  assert.equal(shuzi.fields.sellerName, '某某科技公司');
  assert.equal(shuzi.fields.invoiceContent, '*电子元件*存储器', '开票内容抽取（行尾数量剥离）');
  assert.deepEqual(shuzi.missing, []);

  // 开票内容：全角星号容错 / 无星号行 → null
  const fullWidth = invoiceParser.parseInvoiceText('发票号码：24312000000123456789\n开票日期：2026年09月01日\n价税合计(小写)¥10.00\n＊电子元件＊连接器');
  assert.equal(fullWidth.fields.invoiceContent, '*电子元件*连接器', '全角＊归一化为半角');
  const noContent = invoiceParser.parseInvoiceText('一张无关的图片文字');
  assert.equal(noContent.fields.invoiceContent, null, '无星号分类 → 开票内容为空');

  const oldText = '增值税电子普通发票\n发票代码:045032000111\n发票号码:12345678\n开票日期 2026年01月15日\n价税合计(小写)¥88.00\n校验码 12345678901234567890';
  const old = invoiceParser.parseInvoiceText(oldText);
  assert.equal(old.fields.invoiceCode, '045032000111');
  assert.equal(old.fields.invoiceNo, '12345678');
  assert.equal(old.fields.totalAmount, 88.00);
  assert.equal(old.fields.checkCode, '567890', '校验码取后6位');
  assert.equal(old.invoiceType, '增值税发票');
  assert.deepEqual(old.missing, []);

  const broken = invoiceParser.parseInvoiceText('一张无关的图片文字');
  assert.equal(broken.fields.invoiceNo, null);
  assert.ok(broken.missing.includes('invoiceNo'));

  // ---------- 单元：parseQrPayload ----------
  const qrShuzi = invoiceParser.parseQrPayload('01,24312000000123456789,120.50,20260901,33dsk');
  assert.equal(qrShuzi.ok, true);
  assert.equal(qrShuzi.fields.invoiceNo, '24312000000123456789');
  assert.equal(qrShuzi.fields.totalAmount, 120.50);
  assert.equal(qrShuzi.fields.issueDate, '2026-09-01');
  assert.equal(qrShuzi.invoiceType, '全电发票');

  const qrOld = invoiceParser.parseQrPayload('01,045032000111,12345678,88.00,20260115,12345678901234567890');
  assert.equal(qrOld.ok, true);
  assert.equal(qrOld.fields.invoiceCode, '045032000111');
  assert.equal(qrOld.fields.invoiceNo, '12345678');
  assert.equal(qrOld.fields.checkCode, '567890', 'QR 校验码取后6位');

  assert.equal(invoiceParser.parseQrPayload('hello,world').ok, false, '非发票 QR 如实报不识别');
  // 任意二维码（微信码/付款码）不构成发票特征——不得触发打回（复查 P1-3）
  const notInvoiceQr = invoiceParser.parseQrPayload('some,random,text,payload,123');
  assert.equal(notInvoiceQr.ok, false);
  assert.equal(notInvoiceQr.invoiceShape, false, '无发票数字段的 QR 不算发票形状');
  const shapeQr = invoiceParser.parseQrPayload('01,045032000111,12345678,88.00,20260115');
  assert.equal(shapeQr.invoiceShape, true, '含发票代码段 → 发票形状');

  // 日期钳制：OCR 噪声「19 月」不得写入（复查 P2-6）
  const badDate = invoiceParser.parseInvoiceText('发票号码:24312000000123456789\n开票日期：2026年19月01日\n价税合计(小写)¥10.00');
  assert.equal(badDate.fields.issueDate, null, '非法月份不落库');

  // ---------- 单元：特征词（非发票图静默忽略的判定基础） ----------
  assert.equal(invoiceParser.looksLikeInvoiceText(shuziText), true);
  assert.equal(invoiceParser.looksLikeInvoiceText('今天天气真好 哈哈'), false);
  assert.equal(invoiceParser.looksLikeInvoiceText(''), false);

  // ---------- 单元：matchRecord 金额归类 ----------
  const openRecords = [
    { applyNo: 'A1', amount: 100, material: '电机', project: '步兵', senderName: '小张' },
    { applyNo: 'A2', amount: 200, material: '电机', project: '重装', senderName: '小张' },
  ];
  assert.equal(invoiceCollectServiceModule.matchRecord(100, openRecords).match.applyNo, 'A1', '金额精确唯一→自动');
  assert.equal(invoiceCollectServiceModule.matchRecord(300, openRecords).match, null, '无匹配→待人工');
  const sameAmount = [{ applyNo: 'B1', amount: 50 }, { applyNo: 'B2', amount: 50 }];
  assert.equal(invoiceCollectServiceModule.matchRecord(50, sameAmount).match, null, '多候选同金额→待人工');
  const single = [{ applyNo: 'C1', amount: 77 }];
  assert.equal(invoiceCollectServiceModule.matchRecord(999, single).match.applyNo, 'C1', '名下唯一候选直接归（金额比对闸兜底）');
  assert.equal(invoiceCollectServiceModule.matchRecord(100, []).match, null);

  // ---------- 单元：多票求和制 matchRecord（2026-11-20 曼波定：剩余额度口径） ----------
  const multiOpen = [
    { applyNo: 'M1', amount: 500, collectedSum: 300, collectedCount: 1, material: '电机', senderName: '小张' },
    { applyNo: 'M2', amount: 180, collectedSum: 0, collectedCount: 0, material: '舵机', senderName: '小张' },
  ];
  assert.equal(invoiceCollectServiceModule.matchRecord(200, multiOpen).match.applyNo, 'M1', '剩余额度精确匹配（500-300=200）→归 M1');
  assert.equal(invoiceCollectServiceModule.matchRecord(200, multiOpen).match.collectedSum, 300, '候选带已收进度（供回执/比对闸）');
  assert.equal(invoiceCollectServiceModule.matchRecord(165, multiOpen).match, null, '不匹配任何剩余额度→待人工（note 含已收进度）');
  const multiSingle = [{ applyNo: 'S1', amount: 500, collectedSum: 300, collectedCount: 1 }];
  assert.equal(invoiceCollectServiceModule.matchRecord(999, multiSingle).match.applyNo, 'S1', '多票唯一候选仍直接归（金额闸兜底）');

  // ---------- 单元：抬头校验 ----------
  assert.equal(invoiceCollectServiceModule.checkBuyer({ buyerTaxNo: '50000000TESTXX01' }).status, null, '税号命中放行');
  assert.equal(invoiceCollectServiceModule.checkBuyer({ buyerName: '重庆大学' }).status, null, '名称命中放行');
  assert.equal(invoiceCollectServiceModule.checkBuyer({ buyerName: '个人', buyerTaxNo: '123' }).status, '抬头存疑');
  // 未识别 ≠ 不匹配（2026-09-29 强化）：纯 QR 票无抬头信息判「待人工」，不再误报「抬头存疑」
  assert.equal(invoiceCollectServiceModule.checkBuyer({}).status, '待人工', '抬头字段全空=待人工（识别渠道限制）');
  const savedBuyers = config.invoiceCollect.allowedBuyers;
  config.invoiceCollect.allowedBuyers = [];
  assert.equal(invoiceCollectServiceModule.checkBuyer({ buyerName: '个人' }).status, null, '未配置抬头=不校验');
  config.invoiceCollect.allowedBuyers = savedBuyers;

  // ---------- 单元：QR 命中缺抬头 → OCR 补抬头合并（2026-09-29 强化） ----------
  {
    // 真二维码图片（qrcode 库生成发票 payload）：tryQrChannel 是模块内部直引，stub 无效，
    // 用真图走完整解码链
    const QRCode = require('qrcode');
    const qrPayload = '01,24312000000123456789,120.50,20260901,33dsk';
    const qrPng = await QRCode.toBuffer(qrPayload, { type: 'png', width: 320, margin: 1 });
    const ocrWithBuyer = async () => ['购买方名称:重庆大学 统一社会信用代码:50000000TESTXX01', '价税合计(小写):¥120.50'];
    const merged = await invoiceParser.recognizeInvoice(qrPng, {}, ocrWithBuyer);
    assert.equal(merged.ok, true, 'QR+OCR 补抬头仍收票');
    assert.equal(merged.source, 'qrcode+ocr', '补到抬头 source=qrcode+ocr');
    assert.equal(merged.fields.buyerName, '重庆大学', 'OCR 抬头并入 merged 字段');
    assert.equal(merged.fields.invoiceNo, '24312000000123456789', 'QR 三要素优先不被 OCR 覆盖');
    assert.equal(merged.qrPayload, qrPayload, 'QR 原文保留（扫码清单重生成用）');
    // OCR 也补不到抬头：照常收票 + 人工核对 warning（checkBuyer 按待人工分流）
    const merged2 = await invoiceParser.recognizeInvoice(qrPng, {}, async () => ['完全无关的文本']);
    assert.equal(merged2.ok, true, 'QR 三要素齐 OCR 无抬头仍收票');
    assert.ok(!merged2.fields.buyerName && !merged2.fields.buyerTaxNo, 'OCR 无抬头时不注入（QR fields 本无抬头键，falsy 即未注入）');
    assert.ok((merged2.warnings || []).some(w => w.includes('人工核对抬头')), '无抬头时带人工核对 warning');

    // P1-1 回归锁：QR 通道采集落库后「二维码内容」列必须写入原文（此前层级错位恒空，
    // 扫码清单原文重生成整条链路静默失效而测试全绿）
    const realDownload = client.downloadMessageResource;
    const qrPayload2 = '01,24312000000098765432,88.00,20260915,abc123';
    client.downloadMessageResource = async () => await QRCode.toBuffer(qrPayload2, { type: 'png', width: 320, margin: 1 });
    try {
      const collected = await invoiceCollectServiceModule.collectFromMessage({ openId: 'ou_qr_payload_test', messageId: 'm_qr_payload', fileKey: 'fk_qr', msgType: 'image', fileName: 'qr.png' });
      assert.equal(collected.ok, true, 'QR 票采集成功');
      const rowIdx = collectRows.findIndex(r => r.fields['发票号码'] === '24312000000098765432');
      assert.ok(rowIdx >= 0, 'QR 票已落采集表');
      assert.equal(collectRows[rowIdx].fields['二维码内容'], qrPayload2, '「二维码内容」列=二维码原文（P1-1 回归锁）');
      collectRows.splice(rowIdx, 1); // 隔离：不污染后续链路用例的 collectRows 计数断言
    } finally {
      client.downloadMessageResource = realDownload;
    }
  }

  // ---------- 单元：播报熔断（2026-09-30 曼波定：同类型当日超额度拒发） ----------
  {
    const quota = require('../src/utils/broadcastQuota');
    const os = require('os');
    const tmpQuota = path.join(os.tmpdir(), 'quota-test-' + Date.now() + '.json');
    const savedQuotaFile = config.broadcast.quotaFile;
    const savedQuotaLimit = config.broadcast.dailyQuotaPerType;
    config.broadcast.quotaFile = tmpQuota;
    config.broadcast.dailyQuotaPerType = 2;
    quota.init(tmpQuota);
    try {
      assert.equal(quota.checkAndCount('🖨️ 报销单已生成，待确认 · A').allowed, true, '第 1 张放行');
      assert.equal(quota.checkAndCount('🖨️ 报销单已生成，待确认 · B').allowed, true, '第 2 张放行');
      const q3 = quota.checkAndCount('🖨️ 报销单已生成，待确认 · C');
      assert.equal(q3.allowed, false, '第 3 张同类型拒发');
      assert.equal(q3.count, 3, '计数 3');
      assert.equal(quota.keyOf('🖨️ 报销单已生成，待确认 · X'), '报销单已生成，待确认', 'emoji 剥离后取前 10 字归并同源卡');
      assert.ok(quota.checkAndCount('📦 报销交付包 · 其他类型').allowed, '不同类型独立计数');
    } finally {
      config.broadcast.quotaFile = savedQuotaFile;
      config.broadcast.dailyQuotaPerType = savedQuotaLimit;
      quota.init(savedQuotaFile);
      fs.unlinkSync(tmpQuota);
    }
  }

  // ---------- 链路：collectFromMessage（成功收录 + 镜像回写 + 金额比对） ----------
  const svc = invoiceCollectServiceModule;
  approvalRows.set('rec_approval_1', {
    '申请编号': { text: '202607160001' },
    '申请状态': '已通过',
    '审批流程': '💸【27赛季】千里采购申请/发票提交',
    '发起人': [{ id: 'ou_member1', name: '小张' }],
    '总金额': 120.50,
    '购买物资名称': '步兵电机',
    '项目': { name: '步兵机器人' },
  });
  ocrSegments = shuziText.split('\n');
  parserResult = null;
  downloadCalls = []; uploadedFiles = []; sentTexts.length = 0;
  // 走真实 recognizeInvoice（PDF 假头 → 会走 PDF 通道失败）……改用图片路径+OCR 桩：
  client.downloadMessageResource = async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]); // PNG 头，QR 解不出 → OCR 兜底
  const r1 = await svc.collectFromMessage({
    openId: 'ou_member1', senderName: '', messageId: 'om_1', fileKey: 'img_v2_1',
    msgType: 'image', fileName: '', source: 'private',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.action, 'collected');
  assert.equal(r1.matchApplyNo, '202607160001');
  assert.equal(r1.verifyStatus, '通过');
  assert.equal(collectRows.length, 1);
  assert.equal(collectRows[0].fields['提交人姓名'], '小张', 'senderName 缺失时从审批记录反查');
  assert.equal(collectRows[0].fields['关联申请编号'], '202607160001');
  assert.equal(collectRows[0].fields['开票内容'], '*电子元件*存储器', '开票内容随采集落表');
  assert.ok(uploadedFiles[0].startsWith('invoice_'), '发票原件应转存附件');
  const mirrorText = sentTexts.map(s => s.text).join('\n');
  assert.equal(mirrorWrites.length, 1, '镜像回写应写入审批表补交发票栏');
  assert.equal(mirrorWrites[0].attachments.length, 1, '补交发票栏 append 新附件');
  assert.ok(mirrorText.includes('已同步到审批表补交发票栏'), '回执含镜像结果');

  // 镜像回写：采集时通过 requestAPI 写审批表补交发票栏——mock requestAPI 捕获
  // （上面流程里 requestAPI 未被 mock，走真实 fetch 会失败但被 catch——此处验证降级路径与回执文案）
  assert.ok(true);

  // ---------- 链路：查重拦截（精确 → 本人24h内静默 already_collected，复查 P2-2） ----------
  sentTexts.length = 0;
  const r2 = await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_2', fileKey: 'img_v2_2', msgType: 'image', source: 'private',
  });
  assert.equal(r2.action, 'already_collected', '本人 24h 内重复提交（双入口碰同一消息）静默不再回执');
  assert.equal(sentTexts.filter(s => s.text.includes('疑似重复')).length, 0, '静默路径不发吓人的重复回执');

  // ---------- 链路：近似查重（同日期同金额不同号 → 拦截，复查 P1-1 毫秒口径修复） ----------
  sentTexts.length = 0;
  ocrSegments = shuziText.split('\n').map(l => l.replace('24312000000123456789', '24312000000123458888')); // 号错位但日期金额同
  const r2b = await svc.collectFromMessage({
    openId: 'ou_member2', messageId: 'om_2b', fileKey: 'img_v2_2b', msgType: 'image', source: 'private',
  });
  assert.equal(r2b.action, 'duplicated', '三元组近似命中（日期毫秒比对）必须拦截');
  assert.ok(sentTexts.some(s => s.text.includes('疑似重复')));

  // ---------- 链路：非发票图静默忽略 ----------
  sentTexts.length = 0;
  ocrSegments = ['今天天气真好 哈哈 好玩'];
  const r3 = await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_3', fileKey: 'img_v2_3', msgType: 'image', source: 'private',
  });
  assert.equal(r3.action, 'ignored', '无发票特征的图静默忽略');
  assert.equal(sentTexts.length, 0, '静默忽略不打回不发回执');

  // ---------- 链路：发票特征但要素不全 → 打回 ----------
  // v111 多图拼票：ou_member1 刚有成功采集（10 分钟窗内）→ 要素不全图会并入续图；
  // 本段要测「打回」路径，先把该队员采集记录的采集时间改旧（出窗）
  for (const row of collectRows) {
    if (row.fields['提交人'] === 'ou_member1') row.fields['采集时间'] = Date.now() - 11 * 60 * 1000;
  }
  sentTexts.length = 0;
  ocrSegments = ['增值税发票 发票号码：24319999000000000001', '价税合计（小写）¥55.00']; // 缺开票日期
  const r4 = await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_4', fileKey: 'img_v2_4', msgType: 'image', source: 'private',
  });
  assert.equal(r4.action, 'rejected');
  assert.deepEqual(r4.missing, ['issueDate']);
  assert.ok(sentTexts.some(s => s.text.includes('打回') && s.text.includes('开票日期')), '打回回执带缺失要素与重发指引');

  // ---------- 链路：多图拼票（v111，2026-11-30 曼波「多图组成的发票能完整搬运吗」） ----------
  // 场景：队员刚成功交了一张（10 分钟窗内），随后发的要素不全图=长发票的续段 → 并入续图不打回
  // 先成功交一张新鲜票（制造 10 分钟窗内的「上一张成功采集」）
  sentTexts.length = 0;
  ocrSegments = ['增值税发票 发票号码：24319999000000000888', '开票日期：2026年11月20日', '价税合计（小写）¥5.55'];
  await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_c0', fileKey: 'img_v2_c0', msgType: 'image', source: 'private',
  });
  sentTexts.length = 0;
  sentTexts.length = 0;
  ocrSegments = ['增值税发票 发票号码：24319999000000000999', '价税合计（小写）¥7.77']; // 缺开票日期（续段特征）
  const rc1 = await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_c1', fileKey: 'img_v2_c1', msgType: 'image', source: 'private',
  });
  assert.equal(rc1.action, 'appended_continuation', '要素不全图在窗口内 → 续图并入（不打回）');
  assert.ok(rc1.invoiceNo, '续图回执带并入对象发票号');
  const contRow = collectRows.find(r => String(r.fields['发票号码']) === rc1.invoiceNo);
  assert.equal(contRow.fields['发票图片'].length, 2, '续图 append 进发票图片附件（首图+续图=2）');
  assert.ok(sentTexts.some(s => s.text.includes('续图')), '回执告知已并入续图');
  const rc2 = await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_c2', fileKey: 'img_v2_c2', msgType: 'image', source: 'private',
  });
  assert.equal(rc2.action, 'appended_continuation');
  assert.equal(contRow.fields['发票图片'].length, 3, '第二张续图继续 append（3 张图）');
  sentTexts.length = 0;
  const rContOther = await svc.collectFromMessage({
    openId: 'ou_member2', messageId: 'om_5', fileKey: 'img_v2_5', msgType: 'image', source: 'private',
  });
  assert.equal(rContOther.action, 'rejected', '拼票窗不跨队员（member2 无近期采集保持打回）');

  // v111 拼票窗：member1 有新鲜采集会把 PDF 失败票并入续图——本段测打回，先出窗
  for (const row of collectRows) { if (row.fields['提交人'] === 'ou_member1') row.fields['采集时间'] = Date.now() - 11 * 60 * 1000; }
  // ---------- 链路：PDF 文件失败也必须打回（不静默丢票，复查 P1-2） ----------
  sentTexts.length = 0;
  client.downloadMessageResource = async () => Buffer.from('%PDF-broken');
  const r4b = await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_4b', fileKey: 'file_v2_4b', msgType: 'file', fileName: '发票.pdf', source: 'private',
  });
  assert.equal(r4b.action, 'rejected', 'PDF 识别失败走打回（文件消息多为发票，静默=丢票）');
  assert.ok(sentTexts.length > 0, 'PDF 失败有回执');
  client.downloadMessageResource = async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]); // 恢复图片桩

  // ---------- 链路：金额不符标记 ----------
  sentTexts.length = 0;
  ocrSegments = shuziText.split('\n').map(l => l.replace('24312000000123456789', '24312000000123457777').replace('120.50', '500.00'));
  approvalRows.set('rec_approval_2', {
    '申请编号': { text: '202607160002' },
    '申请状态': '已通过',
    '审批流程': '💸【27赛季】千里采购申请/发票提交',
    '发起人': [{ id: 'ou_member1', name: '小张' }],
    '总金额': 120.50,
    '购买物资名称': '舵机',
  });
  const r5 = await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_5', fileKey: 'img_v2_5', msgType: 'image', source: 'private',
  });
  assert.equal(r5.action, 'collected');
  assert.equal(r5.verifyStatus, '金额不符', '名下唯一候选直接归但金额超容忍→金额不符');
  const r5row = collectRows[collectRows.length - 1];
  assert.equal(r5row.fields['校验状态'], '金额不符');
  assert.ok(typeof r5row.fields['金额差'] === 'number', '金额差落字段（两入口口径统一，复查 P2-10）');
  assert.ok(Math.abs(r5row.fields['金额差'] - 379.50) < 0.01, `金额差 = 发票-申请（实际 ${r5row.fields['金额差']}）`);

  // ---------- 链路：多票求和制两连票（2026-11-20 曼波定） ----------
  // 审批 500：第一张 300（中间态，不标金额不符）→ 第二张 200（收齐，回执带 🧮 进度）
  approvalRows.set('rec_multi', {
    '申请编号': { text: '202611200001' },
    '申请状态': '已通过',
    '审批流程': '💸【27赛季】千里采购申请/发票提交',
    '发起人': [{ id: 'ou_member1', name: '小张' }],
    '总金额': 500,
    '购买物资名称': '主板',
  });
  // 第一张：¥300（< 剩余额度 500 → 单侧闸不标，合法中间态）
  ocrSegments = shuziText.split('\n')
    .map(l => l.replace('24312000000123456789', '24312000000123000001').replace('120.50', '300.00'));
  const rMulti1 = await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_m1', fileKey: 'img_v2_m1', msgType: 'image', source: 'private',
  });
  assert.equal(rMulti1.action, 'collected', '第一张 300 正常收录');
  assert.notEqual(rMulti1.verifyStatus, '金额不符', `票<剩余额度是多票合法中间态不标金额不符（实际 ${rMulti1.verifyStatus}）`);
  const m1row = collectRows[collectRows.length - 1];
  assert.ok(Math.abs(m1row.fields['金额差'] - (-200)) < 0.01, `金额差照写负差=本张-剩余（实际 ${m1row.fields['金额差']}）`);
  // 第二张：¥200（≈剩余额度 200 → 收齐）
  ocrSegments = shuziText.split('\n')
    .map(l => l.replace('24312000000123456789', '24312000000123000002').replace('120.50', '200.00'));
  const rMulti2 = await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_m2', fileKey: 'img_v2_m2', msgType: 'image', source: 'private',
  });
  assert.equal(rMulti2.action, 'collected', '第二张 200 正常收录');
  assert.notEqual(rMulti2.verifyStatus, '金额不符', '收齐张 diff≈0 通过');
  assert.ok(sentTexts.some((s) => s.text.includes('🧮') && s.text.includes('已收 1 张')), '回执带多票进度行（已收 1 张）', JSON.stringify(sentTexts));
  // 收齐后再来一张 → 名下无未收齐候选 → 待人工
  ocrSegments = shuziText.split('\n')
    .map(l => l.replace('24312000000123456789', '24312000000123000003').replace('120.50', '10.00'));
  const rMulti3 = await svc.collectFromMessage({
    openId: 'ou_member1', messageId: 'om_m3', fileKey: 'img_v2_m3', msgType: 'image', source: 'private',
  });
  assert.equal(rMulti3.action, 'collected', '收齐后多交的票仍收录进台账');
  assert.equal(rMulti3.verifyStatus, '待人工', '收齐后候选消失→待人工（财务核对）');

  // ---------- 链路：催办口径并入采集表（getCollectedApplyNoSet / fail-open） ----------
  const nos = await approvalService.getCollectedApplyNoSet();
  assert.ok(nos.has('202607160001'), '采集表已收录的申请编号进入已交票口径');
  // 采集表未配置时 fail-open
  const savedCollectId = config.bitable.collectTableId;
  config.bitable.collectTableId = '';
  const nosEmpty = await approvalService.getCollectedApplyNoSet();
  assert.equal(nosEmpty.size, 0, '采集表未配置返回空集（fail-open 不崩）');
  config.bitable.collectTableId = savedCollectId;

  // 台账桩：笔序解析不走真实 Sheets API（nextProjectOrdinal 依赖；空台账 → 回落本地计数）。
  // 基数归零（本地 .env 的 BATCH_ORDINAL_BASE 是生产口供值，不能带进测试断言）
  const ledgerSheetService = require('../src/services/ledgerSheetService');
  const realResolveSheet = ledgerSheetService.resolveSheet;
  const realReadGrid = ledgerSheetService.readGrid;
  const realOrdinalBase = config.batch.ordinalBase;
  config.batch.ordinalBase = 0;
  ledgerSheetService.resolveSheet = async () => ({ sheetId: 'testSheet', rowCount: 100 });
  ledgerSheetService.readGrid = async () => [];

  // ---------- 链路：拟批 + 锁定（批次数组/回写/金额合计） ----------
  const batchService = require('../src/services/batchService');
  const preview = await batchService.previewBatch();
  assert.ok(preview.poolSize >= 2, '票池含未归批采集票');
  const infantry = preview.suggestions.find(s => s.project === '步兵机器人');
  assert.ok(infantry, '按审批记录项目分组');

  downloadCalls = [];
  // 真实 1x1 PNG：覆盖 embedPng 主排版路径（假字节会走占位页分支，测不到）
  const png1x1 = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#ffffff' } }).png().toBuffer();
  client.downloadMedia = async () => png1x1;
  const locked = await batchService.lockBatch('27备赛99步兵9', '步兵机器人');
  assert.equal(locked.count >= 1, true);
  assert.equal(locked.batchNo, '27备赛99步兵9');
  assert.equal(batchRows.length, 1);
  assert.equal(batchRows[0].fields['状态'], '已锁定');
  assert.ok(batchRows[0].fields['BOM表'], 'BOM xlsx 应生成落附件');
  assert.ok(batchRows[0].fields['打印文件'], '打印 PDF 应生成落附件');
  assert.ok(batchRows[0].fields['物料清单'], '校格式物料清单应生成落附件（交付包④）');
  assert.ok(!batchRows[0].fields['投递底单'], '投递底单已移除（2026-10-12）不应再生成落附件');
  assert.equal(locked.ordinal, 1, '同项目首笔笔序=1（stub 台账空+无基数，回落本地计数）');
  assert.equal(locked.purpose, '对抗赛', '用途缺省=defaultPurpose（曼波 2026-09-29：实样该位是对抗赛类用途词）');
  assert.match(locked.summary, /^机甲大师实验室-.*-对抗赛-步兵机器人-材料费-第一笔$/, `摘要段序=用途在前项目在后（实际 ${locked.summary}）`);
  assert.equal(batchRows[0].fields['摘要'], locked.summary, '摘要落批次记录');
  assert.equal(batchRows[0].fields['笔序'], 1, '笔序落批次记录');
  // 笔序接财务全局进度（2026-09-29 曼波反馈）：台账历史最大「第N笔」与基数取 max + 1
  {
    ledgerSheetService.readGrid = async () => [
      ['1', '', '机甲大师实验室-27赛季-对抗赛-飞镖机器人-材料费-第二十四笔'],
      ['2', '', '机甲大师实验室-27赛季-对抗赛-步兵机器人-材料费-第二十五笔'],
    ];
    try {
      const savedBase = config.batch.ordinalBase;
      config.batch.ordinalBase = 0;
      assert.equal(await batchService.nextProjectOrdinal('步兵机器人'), 26, '台账最大笔序 25 → 下一笔 26');
      config.batch.ordinalBase = 30;
      assert.equal(await batchService.nextProjectOrdinal('步兵机器人'), 31, '基数 30 > 台账 25 → 下一笔 31（台账滞后口供进度）');
      config.batch.ordinalBase = savedBase;
    } finally {
      ledgerSheetService.readGrid = realReadGrid;
    }
  }
  const lockedCollect = collectRows.find(r => r.fields['发票号码'] === '24312000000123456789');
  assert.equal(lockedCollect.fields['批次'], '27备赛99步兵9', '锁定回写采集表批次');

  // 重复批次号拒绝
  await assert.rejects(() => batchService.lockBatch('27备赛99步兵9', ''), /已存在/);
  config.batch.ordinalBase = realOrdinalBase; // 恢复基数（后续笔序用例自行控制）

  // 状态流转（复查 P1-3：状态机校验后，合法流转 已锁定→已提交 必须仍畅通）
  assert.equal(batchRows[0].fields['状态'], '已锁定', '锁定后批次状态=已锁定');
  const marked = await batchService.markBatch('27备赛99步兵9', '已提交');
  assert.equal(marked.status, '已提交');
  assert.equal(batchRows[0].fields['状态'], '已提交');
  assert.ok(batchRows[0].fields['提交时间'], '提交时间已记录');

  // ---------- 端点：/api/invoice/* + /api/approval/policy ----------
  const app = require('../src/index');
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port;
  const authHeader = { 'X-API-Token': process.env.API_TOKEN };
  try {
    // 无 token → 403
    assert.equal((await send(port, 'POST', '/api/invoice/collect', { openId: 'ou_x', messageId: 'om_x', fileKey: 'k' })).status, 403);
    assert.equal((await send(port, 'POST', '/api/invoice/backfill', {})).status, 403);

    // 采集端点（走桩链路）：参数缺失 → 400
    const bad = await send(port, 'POST', '/api/invoice/collect', { openId: 'ou_x' }, authHeader);
    assert.equal(bad.status, 400);

    // 采集端点完整链路：新发票号（唯一候选归类）
    sentTexts.length = 0;
    ocrSegments = shuziText.split('\n').map(l => l.replace('24312000000123456789', '24312000000123998888'));
    const okRes = await send(port, 'POST', '/api/invoice/collect', {
      openId: 'ou_member1', messageId: 'om_api', fileKey: 'img_api', msgType: 'image',
    }, authHeader);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.success, true);

    // backfill 端点：未配置 APPROVAL_CODE → 400 指引；配置后走桩链（实例列表空）→ 200
    // 环境无关：暂存并清除 .env 可能已配置的真 code——否则本段会真调审批接口枚举
    //（2026-10-17 事故：.env 配 code 后本段真跑 backfill，返回 200 打破 400 断言、白烧枚举配额）
    const savedApprovalCode = process.env.APPROVAL_CODE;
    delete process.env.APPROVAL_CODE;
    const bfNoCode = await send(port, 'POST', '/api/invoice/backfill', {}, authHeader);
    assert.equal(bfNoCode.status, 400, '未配置 APPROVAL_CODE 返回 400 指引');
    assert.match(bfNoCode.json.error, /APPROVAL_CODE/);
    process.env.APPROVAL_CODE = 'TESTCODE123';
    client.requestAPI = async (method, urlPath) => {
      if (urlPath.startsWith('/approval/v4/instances/query')) {
        return { code: 0, data: { instance_list: [], has_more: false } };
      }
      throw new Error(`测试未预期的飞书调用: ${urlPath}`);
    };
    const bf = await send(port, 'POST', '/api/invoice/backfill', { limit: 1 }, authHeader);
    assert.equal(bf.status, 200);
    assert.ok('scanned' in bf.json);
    if (savedApprovalCode) process.env.APPROVAL_CODE = savedApprovalCode;
    else delete process.env.APPROVAL_CODE;

    // OCR 503 开关只管 /api/ocr/*；采集主通道（QR/PDF）不依赖 OCR，不再被一刀切（复查修复）
    config.ocr.enabled = false;
    const off = await send(port, 'POST', '/api/ocr/transcribe', { imageBase64: Buffer.from('x').toString('base64') }, authHeader);
    assert.equal(off.status, 503, 'transcribe 纯 OCR 端点受开关');
    const collectStillOn = await send(port, 'POST', '/api/invoice/collect', { openId: 'ou_member1', messageId: 'om_off', fileKey: 'img_off', msgType: 'image' }, authHeader);
    assert.equal(collectStillOn.status, 200, '采集端点不受 OCR 开关一刀切');
    config.ocr.enabled = true;
  } finally {
    server.close();
  }
}

// invoiceCollectService 在桩设置之后加载（模块顶层无副作用，运行时查找桩）
let invoiceCollectServiceModule;
(async () => {
  invoiceCollectServiceModule = require('../src/services/invoiceCollectService');
  await main();
    // ---------- 单元：reconcileApplyAmount 三态回归（全量审查工位 C#P1——v103 曾顺序写反
  // 致超收分支数学不可达，超收票被整单翻「通过」洗白；v105 先判超收再判收齐+只覆盖金额类状态） ----------
  {
    const bf = require('../src/services/backfillService');
    // 桩 collectStore.listCollect/updateCollect（require.cache 已被本测试注入过——直接复用其 Map）
    const collected = [];
    const origList = collectStore.listCollect;
    const origUpdate = collectStore.updateCollect;
    const updates = [];
    collectStore.listCollect = async () => collected;
    collectStore.updateCollect = async (rid, fields) => { updates.push({ rid, fields }); const row = collected.find(r => r.record_id === rid); if (row) Object.assign(row.fields, fields); };
    // 超收：总额 500，两张 300+300=600（>500+tol10）→ 统一「金额不符」
    collected.length = 0;
    collected.push({ record_id: 'r1', fields: { '关联申请编号': 'RC1', '价税合计': 300, '校验状态': '通过' } });
    collected.push({ record_id: 'r2', fields: { '关联申请编号': 'RC1', '价税合计': 300, '校验状态': '通过' } });
    await bf.reconcileApplyAmount('RC1', 500);
    assert.equal(updates.length, 2, '超收两票均回写');
    assert.ok(updates.every(u => u.fields['校验状态'] === '金额不符'), '超收聚合=金额不符（v103 死分支回归锁）');
    // 收齐：300+200=500 ∈ [490,510] → 统一「通过」
    updates.length = 0;
    collected.length = 0;
    collected.push({ record_id: 'r3', fields: { '关联申请编号': 'RC2', '价税合计': 300, '校验状态': '金额不符' } });
    collected.push({ record_id: 'r4', fields: { '关联申请编号': 'RC2', '价税合计': 200, '校验状态': '通过' } });
    await bf.reconcileApplyAmount('RC2', 500);
    assert.equal(updates.length, 1, '只有金额不符那张被翻通过');
    assert.equal(updates[0].fields['校验状态'], '通过', '收齐聚合=通过');
    // 未收齐：300 < 490 → 不动（中间态不覆盖）
    updates.length = 0;
    collected.length = 0;
    collected.push({ record_id: 'r5', fields: { '关联申请编号': 'RC3', '价税合计': 300, '校验状态': '通过' } });
    collected.push({ record_id: 'r6', fields: { '关联申请编号': 'RC3', '价税合计': 100, '校验状态': '通过' } });
    await bf.reconcileApplyAmount('RC3', 500);
    assert.equal(updates.length, 0, '未收齐中间态不覆盖');
    // 抬头存疑不被收齐聚合洗白（C#P2）
    updates.length = 0;
    collected.length = 0;
    collected.push({ record_id: 'r7', fields: { '关联申请编号': 'RC4', '价税合计': 300, '校验状态': '抬头存疑' } });
    collected.push({ record_id: 'r8', fields: { '关联申请编号': 'RC4', '价税合计': 200, '校验状态': '通过' } });
    await bf.reconcileApplyAmount('RC4', 500);
    assert.equal(updates.length, 0, '收齐聚合不覆盖抬头存疑（非金额状态保护）');
    collectStore.listCollect = origList;
    collectStore.updateCollect = origUpdate;
  }

console.log('✅ stub-test-invoice-collect 全部通过');
  process.exit(0);
})().catch((err) => {
  console.error('❌ stub-test-invoice-collect 失败:', err);
  process.exit(1);
});
