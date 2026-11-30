/**
 * 发票识别解析器：三通道识别 + 字段抽取（纯函数为主，桩测试直接断言）
 *
 * 通道优先级（准确率从高到低，多通道互补）：
 *   1. pdfText  数电票/电子票 PDF 版式文件文本层直接抽取（最准）
 *   2. qrcode   发票左上角二维码解码（与重大财务系统小翼Plus 扫码同源，查验要素精确）
 *   3. ocr      OCR 全票面兜底（拍照/截图，复用 ocrService 的飞书免费 OCR）
 *
 * 完整性口径：查验三要素（发票号码/开票日期/价税合计）齐 = 可入库；
 * 购买方/销售方/校验码缺失只记 warning（小翼Plus 录入以三要素为主）。
 * 任一三要素缺失 = 打回（reason + missing 明细，供打回提醒链路引用）。
 */
const sharp = require('sharp');
const jsQR = require('jsqr');
// pdf-parse v2（2.4.x）改为类 API：new PDFParse({data}).getText()；v1 的函数调用形态已废弃
const { PDFParse } = require('pdf-parse');
const config = require('../config');

/** 已知购方真值表（购销方锚定兜底用；来自抬头校验配置「名称|税号」，纯解析无副作用） */
function knownBuyers() {
  return (config.invoiceCollect.allowedBuyers || [])
    .map((raw) => {
      const [name, taxNo] = String(raw).split('|').map(x => (x || '').trim());
      return { name: name || '', taxNo: taxNo || '' };
    })
    .filter(k => k.name || k.taxNo);
}

// ---------- 文本字段抽取（PDF 文本与 OCR 分段拼接文本共用） ----------

const RE_INVOICE_NO_20 = /(?:发票号码|号码)\s*[:：]?\s*(\d{20})/;
const RE_INVOICE_CODE = /(?:发票代码|代码)\s*[:：]?\s*(\d{10,12})/;
const RE_INVOICE_NO_8 = /(?:发票号码|号码)\s*[:：]?\s*(\d{8})(?!\d)/;
const RE_ISSUE_DATE = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/;
// 价税合计(小写) 后的第一个金额；防止误抓「金额」「税额」列（不含税价）
const RE_TOTAL = /价税合计[\s\S]{0,40}?[（(]\s*小写\s*[)）]\s*[:：]?\s*[¥￥]?\s*([0-9,]+\.[0-9]{2})/;
// 乱序文本兜底（2026-10-17 采购表单回溯实测）：「价税合计（小写）」标签与数值分离的 PDF
// 版式下防 RE_TOTAL_LOOSE 误抓「金额/税额」列——中文大写金额（柒圆柒角壹分/壹仟贰佰圆整）
// 后随的小写金额是乱序流里最可靠锚点
const RE_TOTAL_UPPER = /[零壹贰叁肆伍陆柒捌玖拾佰仟万亿]{1,}[圆元][零壹贰叁肆伍陆柒捌玖拾佰仟万亿角分整正]{0,10}[\s\S]{0,12}?[¥￥]\s*([0-9,]+\.[0-9]{2})/;
const RE_TOTAL_LOOSE = /[¥￥]\s*([0-9,]+\.[0-9]{2})/;
const RE_CHECK_CODE = /(?:校验码|校验)\s*[:：]?\s*([0-9]{6,20})/;
const RE_TAX_NO = /(?:统一社会信用代码|纳税人识别号)\s*[\/／]?\s*[:：]?\s*([0-9A-Z]{15,20})/;

/**
 * 开票内容（票面货物名称行的星号分类，如「*电子元件*存储器」）。
 * 校格式物料清单「项目」列同源；
 * 仅 PDF 文本层/OCR 通道可见（票面印刷信息，二维码里没有）。
 * 多货品发票只取第一个货品（2026-10-12 曼波确认口径：物料清单一行对应首个主要货品）。
 */
function extractInvoiceContent(rawText) {
  const text = String(rawText || '').replace(/＊/g, '*');
  const m = text.match(/\*\s*([^*\n]{1,20}?)\s*\*\s*([^*\n]{1,80})/);
  if (!m) return null;
  // 列分隔截断：PDF 文本层列间多空格；行尾数量/金额（如「1 张」「3.97」）剥掉
  let name = m[2].split(/\s{2,}/)[0];
  // 列数据截断（2026-11-18 增强，立创开票平台实样）：单空格列流「连接器 AFC01-S24FCA-0
  // 个 15 0.6533333333 9.80 13%」——多空格截不断，遇「量词+数字」列数据形态即停
  const colIdx = name.search(/\s+(个|张|台|件|只|枚|套|米|卷|次|片|根|块|把|条|盒|包|箱|瓶|本|册|份|支|袋|双|副|对|颗|粒|卷)\s+\d/);
  if (colIdx >= 0) name = name.slice(0, colIdx).trim();
  // 行尾剥离要求数字前有空白（2026-11-18 修）：型号尾数字（AFC01-S24FCA-0）不得误剥——
  // 原 \s*[0-9.]+ 对「-0」的 0 前零宽匹配会剥掉型号尾段
  name = name.replace(/\s+[0-9.]+\s*(张|个|台|件|只|枚|套|米|卷|次)?\s*$/, '').trim();
  // 乱序文本流兜底（2026-10-17）：部分开票平台 PDF 把货品名按列拆行（行尾即折行截断）——
  // 后续行仍为纯中文（无数字/字母/百分号等列数据特征）时逐行拼接，拼到列数据行/空行为止
  const after = text.slice(m.index + m[0].length);
  if (after.startsWith('\n')) {
    for (const ln of after.slice(1).split('\n')) {
      const seg = ln.trim();
      if (!seg || /[0-9A-Za-z%¥￥]/.test(seg) || seg.length > 30) break;
      name += seg.replace(/\s+/g, '');
      if (name.length >= 60) break;
    }
  }
  name = name.slice(0, 60);
  if (!m[1].trim() || !name) return null;
  return `*${m[1].trim()}*${name}`;
}

/** 发票特征词（私聊转发图片的「是不是发票」前置判断：非发票图静默忽略不打回） */
function looksLikeInvoiceText(text) {
  return /(发票|价税合计|统一社会信用代码|纳税人识别号|增值税|机器编号|开票日期)/.test(String(text || ''));
}

/** 名称值清洗（乱序文本流「名称： \t名称：」空标签过滤——2026-11-20 大对账诊断实案：
 *  PDF 乱序流的「名称：」值段吞进下一个标签，落库 sellerName='名称：' 脏值） */
function cleanNameValue(v) {
  const t = String(v || '').split(/统一社会信用代码|纳税人识别号|销售方|购买方/)[0].replace(/[\s,，;；]+$/, '').trim();
  if (!t || /^[^：:]{0,6}[:：]\s*$/.test(t) || /^\d+$/.test(t)) return null;
  return t;
}

/** 从一段含「购买方…销售方」或分段拼接的文本中按角色取名称/税号 */
function extractParty(text, role) {
  // 形态1：同段「购买方名称:XXX 统一社会信用代码:YYY」（OCR 拼接/PDF 文本）
  const namePatterns = [
    new RegExp(role + `名称\\s*[:：]\\s*([^\\n\\r,，;；（(]{2,60})`),
    new RegExp(role + `\\s*[:：]\\s*([^\\n\\r,，;；（(]{2,60})`),
  ];
  let name = null;
  for (const re of namePatterns) {
    const m = text.match(re);
    if (m) {
      // 同段混排（OCR 拼接常见）：名称截断到税号字段标签之前，避免吞进「纳税人识别号:…」
      name = cleanNameValue(m[1]);
      if (name) break;
    }
  }
  // 税号按角色分段截取后匹配（购买方在前销售方在后，第一个/第二个命中）
  const nth = role === '销售方' ? 2 : 1;
  let taxNo = null;
  const globalRe = new RegExp(RE_TAX_NO.source, 'g');
  let hit = 0, m;
  while ((m = globalRe.exec(text)) !== null) {
    hit++;
    if (hit === nth) { taxNo = m[1]; break; }
  }
  return { name, taxNo };
}

/**
 * 购销方提取兜底（2026-11-18 增强，真实素材实测三种失效形态后新增）：
 *   ① OCR 分段流（飞书 basic_recognize 实测形态）：「购买方信息/销售方信息」标题段 +
 *     「名称:XXX」独立段 ×2 + 「统一社会信用代码/纳税人识别号:XXX」独立段 ×2（购前销后）
 *     ——无「购买方名称:」紧邻标签，extractParty 名称全空；
 *   ② PDF 乱序文本流（立创开票平台实样）：「…销 售 方 信 息 … 购 买 方 信 息
 *     <销方税号> <购方税号> 名称:深圳嘉立创…」标签逐字分行+税号先于名称出现，
 *     位置猜测（第 1=购/第 2=销）会张冠李戴；
 *   ③ 税号裸奔形态：部分版式税号前无「统一社会信用代码」标签（标签在别处/缺失），
 *     标签式 RE_TAX_NO 扫不到。
 * 策略：用抬头校验配置（INVOICE_ALLOWED_BUYERS「名称|税号」=真值表）双向锚定——
 * 税号或名称命中已知购方 → 购方字段以配置回填，另一条税号/名称归销方；
 * 税号扫描含裸税号兜底（统一信用代码 18 位=17 数字+校验位，前后防 20 位发票号子串）。
 * 未配置/未对号返回 {}（完全保留旧逻辑结果，兼容无抬头校验配置的部署）。
 * @param {string} text 拼接文本
 * @param {Array<{name: string, taxNo: string}>} knownBuyers 配置真值表
 */
function extractPartiesAnchored(text, knownBuyers) {
  if (!Array.isArray(knownBuyers) || !knownBuyers.length) return {};
  const taxHits = [];
  let m;
  const taxRe = new RegExp(RE_TAX_NO.source, 'g');
  while ((m = taxRe.exec(text)) !== null) taxHits.push(m[1]);
  // 裸税号兜底（形态③）：标签式扫描无命中时才启用（防与标签命中重复）
  if (!taxHits.length) {
    const bareRe = /(?<![0-9A-Z])[0-9]{17}[0-9A-Z](?![0-9A-Z])/g;
    while ((m = bareRe.exec(text)) !== null) taxHits.push(m[0]);
  }
  const uniqTax = [...new Set(taxHits)];

  const nameHits = [];
  const nameRe = /名称\s*[:：]\s*([^\n\r,，;；]{2,60})/g;
  while ((m = nameRe.exec(text)) !== null) {
    const v = cleanNameValue(m[1]);
    if (v) nameHits.push(v);
  }
  const uniqNames = [...new Set(nameHits)];

  // 购方锚定：税号命中配置优先，名称命中配置（包含关系）次之
  const buyerCfg = knownBuyers.find(k => k.taxNo && uniqTax.includes(k.taxNo))
    || knownBuyers.find(k => k.name && uniqNames.some(n => n.includes(k.name)));
  if (!buyerCfg) return {};
  // 销方税号取「非购方的最后一条」：版式购左销右、OCR 自上而下销方段靠后；且购方税号
  // 可能有 OCR 漏位变体（实案：12100000400002697C 被 OCR 丢一位成 17 位）——取 first
  // 会把漏位变体误当销方（2026-11-18 实案修正），最后一条才是真销方
  const sellerTaxCandidates = uniqTax.filter(t => t !== buyerCfg.taxNo);
  const sellerTax = sellerTaxCandidates.length ? sellerTaxCandidates[sellerTaxCandidates.length - 1] : null;
  const sellerName = uniqNames.find(n => !(buyerCfg.name && n.includes(buyerCfg.name))) || null;
  const buyerNameHit = uniqNames.find(n => buyerCfg.name && n.includes(buyerCfg.name)) || null;
  return {
    buyerTaxNo: buyerCfg.taxNo || null,
    // 票面名称命中优先（保真原文），无命中回填配置名（抬头校验同源真值）
    buyerName: buyerNameHit || buyerCfg.name || null,
    sellerName,
    sellerTaxNo: sellerTax,
  };
}

/**
 * 从发票文本抽取字段。输入文本（PDF 文本层或 OCR 分段用 \n 拼接）。
 * @param {object} [opts] {knownBuyers} 已知购方真值表（购销方锚定兜底用，
 *   来自 INVOICE_ALLOWED_BUYERS 配置；纯函数不读 config 由调用方传入）
 */
function parseInvoiceText(rawText, opts = {}) {
  const text = String(rawText || '').replace(/\u00a0/g, ' ');
  const fields = { invoiceCode: null, invoiceNo: null, issueDate: null, totalAmount: null, checkCode: null, buyerName: null, buyerTaxNo: null, sellerName: null, sellerTaxNo: null, invoiceContent: null };
  const warnings = [];

  const m20 = text.match(RE_INVOICE_NO_20);
  if (m20) {
    fields.invoiceNo = m20[1];
  } else {
    const mCode = text.match(RE_INVOICE_CODE);
    const m8 = text.match(RE_INVOICE_NO_8);
    if (mCode) fields.invoiceCode = mCode[1];
    if (m8) fields.invoiceNo = m8[1];
    if (mCode && !m8) warnings.push('识别到发票代码但未识别到 8 位发票号码');
  }
  // 兜底锚定（2026-10-17 采购表单批量回溯实测）：部分开票平台 PDF 文本流「标签先行、
  // 数值堆尾」——「发票号码：」与 20 位号码在文本中分离，标签式正则抓不到。文本带发票
  // 特征词且全文恰有唯一 20 位数字时锚定为发票号；多个 20 位数字不锚（保守转人工，
  // 防误取校验码类字段）
  if (!fields.invoiceNo) {
    const all20 = text.match(/(?<!\d)\d{20}(?!\d)/g) || [];
    if (all20.length === 1 && /发票号码|电子发票|价税合计|开票日期/.test(text)) {
      fields.invoiceNo = all20[0];
      warnings.push('发票号由全文唯一 20 位数字锚定（文本流乱序）');
    }
  }
  // 多票文件防线（v112，曼波问「审批里多发票文件的识别和处理」）：文本层含 ≥2 个互不
  // 相同的 20 位票号 = 合并多票 PDF——本解析器只识别第一张（票号正则 match 单值），其余
  // 票不进台账/扫码清单但会随打印件全页嵌入（copyPages 原件直搬）→ 财务按扫码清单录入
  // 会漏票。当前存量实测零实例（40 个 PDF 全为单票/同票号明细续页），此 warning 作防线：
  // 回执/运维可见，出现即提示拆分或人工核对。
  const allDistinct20 = [...new Set(text.match(/(?<!\d)\d{20}(?!\d)/g) || [])];
  if (allDistinct20.length > 1) {
    warnings.push(`文件含 ${allDistinct20.length} 个不同发票号（疑似合并多票 PDF），本次仅识别第一张（尾号 ${String(fields.invoiceNo || allDistinct20[0]).slice(-6)}）——请拆分后分别提交或人工核对其余票`);
  }

  const mDate = text.match(RE_ISSUE_DATE);
  if (mDate) {
    const [, y, mRaw, dRaw] = mDate;
    const m = parseInt(mRaw, 10), d = parseInt(dRaw, 10);
    // 非法日期（OCR 噪声如 19 月）不落库：置空进 missing，防止 NaN/静默滚动（复查 P2-6）
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      fields.issueDate = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  const mTotal = text.match(RE_TOTAL) || text.match(RE_TOTAL_UPPER) || text.match(RE_TOTAL_LOOSE);
  if (mTotal) {
    fields.totalAmount = parseFloat(mTotal[1].replace(/,/g, ''));
  } else {
    warnings.push('未识别到「价税合计(小写)」金额');
  }

  const mCheck = text.match(RE_CHECK_CODE);
  if (mCheck) fields.checkCode = mCheck[1].slice(-6);

  const buyer = extractParty(text, '购买方');
  const seller = extractParty(text, '销售方');
  fields.buyerName = buyer.name;
  fields.buyerTaxNo = buyer.taxNo;
  fields.sellerName = seller.name;
  fields.sellerTaxNo = seller.taxNo;
  // 锚定兜底（2026-11-18 增强）：配置真值表（名称+税号）对号入座，字段级覆盖旧值——
  // 旧 nth 逻辑部分成功（如税号恰好猜对）但名称丢失/张冠李戴时，锚定值逐字段修正；
  // 锚定未对号（无配置/票面无购方特征）返回 {}，完全保留旧值（兼容无抬头校验配置部署）
  const knownBuyers = Array.isArray(opts.knownBuyers) ? opts.knownBuyers : [];
  const anchored = extractPartiesAnchored(text, knownBuyers);
  if (anchored.buyerTaxNo) fields.buyerTaxNo = anchored.buyerTaxNo;
  if (anchored.sellerTaxNo) fields.sellerTaxNo = anchored.sellerTaxNo;
  if (anchored.buyerName) fields.buyerName = anchored.buyerName;
  if (anchored.sellerName) fields.sellerName = anchored.sellerName;
  fields.invoiceContent = extractInvoiceContent(text);

  // 票种推断
  let invoiceType = 'unknown';
  if (fields.invoiceNo && fields.invoiceNo.length === 20) invoiceType = '全电发票';
  else if (fields.invoiceCode) invoiceType = '增值税发票';

  const missing = ['invoiceNo', 'issueDate', 'totalAmount'].filter(k => !fields[k]);
  return { fields, invoiceType, missing, warnings };
}

// ---------- 二维码通道（发票左上角 QR，与小翼Plus 扫码同源） ----------

/**
 * 解析发票二维码 payload。增值税票与数电票均为逗号分隔段，位置随票种有差异，
 * 这里按「数字长度启发式」容错解析；无法辨认的格式如实报 not recognized。
 * 已知形态：
 *   老票:  01,<10-12位发票代码>,<8位号码>,<金额>,<YYYYMMDD>,<校验码>[,...]
 *   数电票: 01,<20位号码>,<金额>,<YYYYMMDD>[,...]（或含 33 开头随机码段）
 * 返回带 invoiceShape：payload 是否形似发票 QR（区分「发票 QR 要素不全」与
 * 微信码/付款码等任意二维码——后者不得触发打回，复查 P1-3）。
 */
function parseQrPayload(rawPayload) {
  const payload = String(rawPayload || '');
  const parts = payload.split(',').map(s => s.trim()).filter(s => s !== '');
  if (parts.length < 4) return { ok: false, reason: 'qr 格式段数不足', invoiceShape: false };

  const fields = { invoiceCode: null, invoiceNo: null, issueDate: null, totalAmount: null, checkCode: null };
  for (const seg of parts) {
    if (/^\d{20}$/.test(seg) && !fields.invoiceNo) fields.invoiceNo = seg;
    else if (/^\d{10,12}$/.test(seg) && !fields.invoiceCode) fields.invoiceCode = seg;
    else if (/^\d{8}$/.test(seg) && !fields.invoiceNo && fields.invoiceCode) fields.invoiceNo = seg;
    else if (/^\d{8}$/.test(seg) && !fields.issueDate && /^\d{4}[01]\d[0-3]\d$/.test(seg)) fields.issueDate = `${seg.slice(0, 4)}-${seg.slice(4, 6)}-${seg.slice(6, 8)}`;
    else if (/^[0-9]+\.[0-9]{2}$/.test(seg) && fields.totalAmount === null) fields.totalAmount = parseFloat(seg);
    else if (/^\d{6,20}$/.test(seg) && !fields.checkCode && fields.invoiceNo && seg !== fields.invoiceNo) fields.checkCode = seg.slice(-6);
  }

  const invoiceShape = Boolean(fields.invoiceNo || fields.invoiceCode);
  const missing = ['invoiceNo', 'issueDate', 'totalAmount'].filter(k => !fields[k]);
  if (missing.length) return { ok: false, reason: 'qr 可读但查验要素不全', missing, fields, invoiceShape, qrPayload: String(rawPayload || '') };
  const invoiceType = fields.invoiceNo.length === 20 ? '全电发票' : '增值税发票';
  // rawPayload：二维码原始串原样保留（2026-09-29 曼波定：扫码清单要按序重新生成二维码供
  // 财务录入扫码——重大财务系统与小翼Plus 读的就是这个串，必须原文重生成不能重排字段）
  return { ok: true, fields, invoiceType, warnings: [], qrPayload: String(rawPayload || ''), invoiceShape };
}

/** 单档解码（供多尺度序列复用）：sharp 变换 → jsQR → parseQrPayload */
async function decodeQrWith(buffer, transform) {
  const raw = await (transform ? transform(sharp(buffer)) : sharp(buffer)).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { data, info } = raw;
  const found = jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), info.width, info.height);
  return found && found.data ? parseQrPayload(found.data) : null;
}

/** 图片 Buffer → 二维码解码 → parseQrPayload；无码/解码失败返回 null（调用方降级 OCR）。
 *  多尺度序列（2026-11-18 增强，截图票实测）：截图交票的分辨率/位置不可控——
 *  低分辨率截图的 QR 模块密度不足 jsQR 解不出。序列：原图（>1600px 先缩小）
 *  → 小图(<900px)放大 2x → 灰度+对比度归一（低对比截图）→ 放大 2x+灰度组合。 */
async function tryQrChannel(buffer) {
  let raw;
  try {
    raw = await sharp(buffer).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  } catch (err) {
    return { result: null, error: `图片解码失败: ${err.message}` };
  }
  let { data, info } = raw;
  // 大图缩小到 1600px 宽以内再解码（jsQR 对超大图既慢又易失败）
  if (info.width > 1600) {
    const scale = 1600 / info.width;
    const resized = await sharp(buffer).rotate().resize(Math.round(info.width * scale)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    data = resized.data;
    info = resized.info; // 用 sharp 实际输出尺寸，避免自行推算 ±1px 导致 jsQR 静默失败（复查 P2-11）
  }
  const found = jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), info.width, info.height);
  if (found && found.data) return { result: parseQrPayload(found.data), error: null };

  // 多尺度重试（首档失败才逐档升级，正常票只付一档开销）
  try {
    const isSmall = info.width < 900;
    const attempts = [];
    if (isSmall) attempts.push((s) => s.resize(Math.round(info.width * 2)));
    attempts.push((s) => s.grayscale().normalise());
    if (isSmall) attempts.push((s) => s.resize(Math.round(info.width * 2)).grayscale().normalise());
    for (const transform of attempts) {
      const result = await decodeQrWith(buffer, transform);
      if (result) return { result, error: null };
    }
  } catch (retryErr) { /* 增强档失败按原结果返回 */ }
  return { result: null, error: null };
}

// ---------- PDF 通道 ----------

async function tryPdfChannel(buffer) {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  let text = '';
  try {
    const parsed = await parser.getText();
    text = parsed.text || '';
  } finally {
    await parser.destroy().catch(() => {});
  }
  if (!text.trim()) return { result: null, error: 'PDF 无文本层（可能是扫描件，请发图片）' };
  const parsedInvoice = parseInvoiceText(text, { knownBuyers: knownBuyers() });
  if (parsedInvoice.missing.length) {
    return { result: null, error: `PDF 文本层识别要素不全（缺 ${parsedInvoice.missing.join('/')}）`, parsedInvoice };
  }
  return { result: { ok: true, source: 'pdfText', ...parsedInvoice }, error: null };
}

// ---------- 统一入口 ----------

/**
 * 发票识别主入口。
 * @param {Buffer} buffer 文件内容
 * @param {object} hint {fileName, msgType} 文件名/消息类型提示
 * @param {Function} ocrFallback OCR 兜底函数 async (buffer) => string[]（分段文本），由调用方注入（ocrService.recognizeBuffer）
 */
async function recognizeInvoice(buffer, hint = {}, ocrFallback) {
  const isPdf = hint.msgType === 'file' || /\.pdf$/i.test(hint.fileName || '') ||
    (buffer.length > 4 && buffer.slice(0, 4).toString('latin1') === '%PDF');

  if (isPdf) {
    const { result, error } = await tryPdfChannel(buffer).catch(err => ({ result: null, error: err.message }));
    if (result) {
      // 文本通道成功的 PDF 也补抠二维码（2026-10-19，曼波「所有发票都得抠二维码」）：
      // 扫码清单需要二维码原文；pdfText 票的原图是 PDF 文件，清单端「回退解码原图」
      // 解不出 PDF → 会判无效票。补码失败不影响文本识别结果。
      if (result.ok && !result.qrPayload) {
        try {
          const pages = await renderPdfPages(buffer, 1);
          for (const png of pages) {
            const qr = await tryQrChannel(png);
            if (qr.result && qr.result.qrPayload) { result.qrPayload = qr.result.qrPayload; break; }
          }
        } catch (qrBackfillErr) { /* 静默：文本结果已可用 */ }
      }
      return result;
    }
    // 渲染回落（2026-10-17 曼波定「所有发票都得识别抠二维码/抠文本」）：文本层失败的扫描版/
    // 文本流损坏数电票 PDF → 页面渲染为图走图片通道（二维码/OCR，实测救回原判死的票）
    try {
      const pages = await renderPdfPages(buffer);
      let lastFail = null;
      for (const png of pages) {
        const r = await recognizeFromImage(png, ocrFallback);
        if (r.ok) {
          return { ...r, warnings: [...(r.warnings || []), `PDF 文本层失败（${String(error || '').slice(0, 40)}），经页面渲染通道识别`] };
        }
        lastFail = r;
      }
      if (lastFail) {
        return { ...lastFail, reason: `文本层识别失败（${String(error || '').slice(0, 40)}）；页面渲染后仍失败（${String(lastFail.reason || '').slice(0, 40)}）`, looksLikeInvoice: true };
      }
    } catch (renderErr) {
      return { ok: false, source: 'pdfText', reason: `${error || 'PDF 识别失败'}（页面渲染回落亦失败：${String(renderErr.message).slice(0, 60)}）`, fields: {}, missing: [], warnings: [], looksLikeInvoice: true };
    }
    // 文件消息按指引多为发票 PDF（无文本层扫描件/版式变体），失败一律打回不静默（复查 P1-2）
    return { ok: false, source: 'pdfText', reason: error || 'PDF 识别失败', fields: {}, missing: [], warnings: [], looksLikeInvoice: true };
  }

  return recognizeFromImage(buffer, ocrFallback);
}

/** PDF 页面渲染为 PNG 列表（文本层失败 PDF 的兜底素材）。
 *  复用 pdf-parse 的 getScreenshot（与 tryPdfChannel 同一 pdfjs 源，规避多版本工作线程冲突——
 *  2026-10-17 实测：pdf-to-img 自带 pdfjs 6.x 与 pdf-parse 5.x 的 fake worker 打架）。
 *  只渲染前 maxPages 页（发票附件一般 1 页）。 */
async function renderPdfPages(buffer, maxPages = 3, scale = 2) {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const shot = await parser.getScreenshot({ first: maxPages, scale });
    return (shot.pages || []).map(p => p.data).filter(Boolean);
  } finally {
    await parser.destroy().catch(() => {});
  }
}

/**
 * 图片（或 PDF 页面渲染图）识别：先二维码，后 OCR。
 * 2026-09-29 强化：发票 QR payload 只含票号/日期/金额，不含购买方——QR 命中而抬头
 * 缺失时继续跑 OCR 补抬头字段（此前直接返回，抬头校验对纯 QR 票无料可校，全部误判
 * 「抬头存疑」）；OCR 失败/仍无抬头则带 warning 降级，QR 三要素齐全照常收票
 */
async function recognizeFromImage(buffer, ocrFallback) {
  const { result: qrResult, error: qrError } = await tryQrChannel(buffer);
  const qrOk = qrResult && qrResult.ok;
  const needBuyer = qrOk && !qrResult.fields.buyerName && !qrResult.fields.buyerTaxNo;

  if (qrOk && !needBuyer) return { source: 'qrcode', ...qrResult };

  if (qrOk && needBuyer) {
    if (typeof ocrFallback === 'function') {
      try {
        const segments = await ocrFallback(buffer);
        const parsedInvoice = parseInvoiceText(segments.join('\n'), { knownBuyers: knownBuyers() });
        const merged = { ...qrResult.fields };
        // QR 精确要素优先，OCR 只补 QR 没有的字段（购买方/销售方/开票内容等）
        for (const k of Object.keys(parsedInvoice.fields || {})) {
          if (parsedInvoice.fields[k] && !merged[k]) merged[k] = parsedInvoice.fields[k];
        }
        const warnings = [...(qrResult.warnings || [])];
        const gotBuyer = Boolean(merged.buyerName || merged.buyerTaxNo);
        if (!gotBuyer) warnings.push('二维码不含购买方信息，OCR 亦未识别到抬头——请对照票面人工核对抬头');
        return { source: gotBuyer ? 'qrcode+ocr' : 'qrcode', ...qrResult, fields: merged, warnings };
      } catch (err) {
        // OCR 补抬头失败不拦票（三要素已齐）：warning 标注，checkBuyer 按「待人工」分流
        return { source: 'qrcode', ...qrResult, warnings: [...(qrResult.warnings || []), `抬头补识别失败（${String(err.message).slice(0, 40)}），请人工核对票面抬头`] };
      }
    }
    // 无 OCR 兜底（离线校验/测试环境）：QR 三要素齐全照常收票，抬头按「待人工」分流
    // （2026-10-17：此前该组合会落到「未识别到二维码」的误导性失败——PDF 渲染路径实测撞上）
    return { source: 'qrcode', ...qrResult, warnings: [...(qrResult.warnings || []), '二维码不含购买方且无 OCR 兜底，请人工核对票面抬头'] };
  }

  if (typeof ocrFallback === 'function') {
    try {
      const segments = await ocrFallback(buffer);
      const joinedText = segments.join('\n');
      const parsedInvoice = parseInvoiceText(joinedText, { knownBuyers: knownBuyers() });
      if (!parsedInvoice.missing.length) return { ok: true, source: 'ocr', ...parsedInvoice };
      const like = looksLikeInvoiceText(joinedText);
      // OCR 三要素也不全：若 QR 有部分要素则合并（QR 精确字段优先，OCR 补抬头）
      if (qrResult) {
        const merged = { ...parsedInvoice.fields };
        for (const k of Object.keys(qrResult.fields || {})) {
          if (qrResult.fields[k] && !merged[k]) merged[k] = qrResult.fields[k];
        }
        const stillMissing = ['invoiceNo', 'issueDate', 'totalAmount'].filter(k => !merged[k]);
        if (!stillMissing.length) return { ok: true, source: 'qrcode+ocr', fields: merged, missing: [], warnings: parsedInvoice.warnings, invoiceType: qrResult.invoiceType, qrPayload: qrResult.qrPayload || '' };
        return { ok: false, source: 'ocr', reason: '识别要素不全', fields: merged, missing: stillMissing, warnings: parsedInvoice.warnings, looksLikeInvoice: like || Boolean(qrResult.invoiceShape) };
      }
      return { ok: false, source: 'ocr', reason: '识别要素不全', fields: parsedInvoice.fields, missing: parsedInvoice.missing, warnings: parsedInvoice.warnings, looksLikeInvoice: like };
    } catch (err) {
      return { ok: false, source: 'ocr', reason: `OCR 失败: ${err.message}`, fields: {}, missing: ['invoiceNo', 'issueDate', 'totalAmount'], warnings: [], looksLikeInvoice: false };
    }
  }

  return {
    ok: false,
    source: qrError ? 'image' : 'qrcode',
    reason: qrError || '未识别到发票二维码且无 OCR 兜底',
    fields: {},
    missing: ['invoiceNo', 'issueDate', 'totalAmount'],
    warnings: [],
    // 仅当扫出的 QR 形似发票码才算发票特征——微信码/付款码等任意 QR 不得触发打回（复查 P1-3）
    looksLikeInvoice: Boolean(qrResult && qrResult.invoiceShape),
  };
}

module.exports = {
  parseInvoiceText,
  parseQrPayload,
  tryQrChannel,
  tryPdfChannel,
  renderPdfPages,
  looksLikeInvoiceText,
  recognizeInvoice,
  extractInvoiceContent,
};
