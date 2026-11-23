const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

function parseArrayConfig(value) {
  if (!value) return [];
  return value.split(',').map(v => v.trim()).filter(v => v);
}

// ============================================================
// 与所有 qianli 项目共用同一个飞书应用（APP_ID 相同）。
// 事件由 feishu-gateway 唯一长连接接收并转发到 /api/feishu/event。
// 本项目仅服务审批群（BOT_CHAT_ID），播报为纯定时任务：
//   - 每周财务催办周报（催发票/催报销单/催转账 + 本周统计）
//   - 每日待审批提醒（有「审批中」记录才发送）
// 不做审批提交/审批结果的事件即时播报。
// ============================================================

module.exports = {
  port: process.env.PORT || 3002,

  feishu: {
    appId: process.env.APP_ID || '',
    appSecret: process.env.APP_SECRET || '',
    // 租户子域（卡片里的表链接等拼前缀用；feishu.cn 裸域在部分租户/网络下打不开）
    tenantBaseUrl: process.env.FEISHU_TENANT_BASE_URL || 'https://cquqianli.feishu.cn',
  },

  bitable: {
    appToken: process.env.BITABLE_APP_TOKEN || '',
    approvalTableId: process.env.BITABLE_APPROVAL_TABLE_ID || '',
    // 发票采集/报销批次表（机器人自建自写，先跑 scripts/create-collect-tables.js 再把 table_id 配进来）
    collectTableId: process.env.BITABLE_COLLECT_TABLE_ID || '',
    batchTableId: process.env.BITABLE_BATCH_TABLE_ID || '',
    // 项目额度表（2026-11-21 曼波定额度功能：每项目花销从给定额度扣除，周报播报剩余；
    // 空=额度功能整体关闭，播报/指令/端点全部降级「未配置」）
    quotaTableId: process.env.BITABLE_QUOTA_TABLE_ID || '',
  },

  feishuEvent: {
    verificationToken: process.env.FEISHU_VERIFICATION_TOKEN || '',
    encryptKey: process.env.FEISHU_ENCRYPT_KEY || '',
    // 安全默认必须为 false：本项目只做定时拉取与被动接收网关转发，
    // 自行开长连接会与 feishu-gateway 抢共用应用的事件（架构铁律）
    useLongConnection: process.env.FEISHU_USE_LONG_CONNECTION === 'true',
  },

  bot: {
    name: process.env.BOT_NAME || '爆米花机-对话型',
    webhookUrl: process.env.BOT_WEBHOOK_URL || '',
    // 本项目唯一服务的群聊：指令与对话触发只在该群生效，
    // 其他群的消息一律不处理（与正常其他群的对话能力分离）
    chatId: process.env.BOT_CHAT_ID || '',
  },

  // 审批流程过滤：审批表里的记录可能来自多个审批流程定义（含历史/测试流程），
  // 只有当前活跃流程才触发播报；留空表示不过滤
  approvalProcesses: parseArrayConfig(process.env.APPROVAL_PROCESS_NAMES),

  // 申请状态（单选字段「申请状态」的实际取值，来自多维表格）
  approvalStatus: {
    PENDING: '审批中',
    APPROVED: '已通过',
    REJECTED: '已拒绝',
    // 终态但无需播报的状态（撤回/取消/终止/删除），仅更新快照
    SILENT_TERMINAL: ['已撤回', '已取消', '已终止', '已删除'],
  },

  // 催发票私聊：已通过且完成时间满 graceDays 天仍未交发票 → 私聊发起人催交
  // （私聊走应用 IM API sendPostToUser，链接用「申请编号」自带的审批实例链接）
  // 节奏：定时任务每天跑（回复轮询每日不漏），同一记录距上次私聊不满 intervalDays 天不重复催；
  // 回复监听：回复「延期/推迟」→ deferDays 天内不催该批记录（回复可带时长，如「延期 7 天」「延期一周」）；
  //   回复「无法提交」→ 停止催该批记录，状态呈报周报给财务；
  //   同一记录私聊满 maxTimes 次 → 停止私聊，升级周报展示给财务。
  invoiceUrge: {
    // 留空 = 不启用（与每日提醒同款开关约定）
    schedule: process.env.INVOICE_URGE_SCHEDULE || '',
    graceDays: parseInt(process.env.INVOICE_URGE_GRACE_DAYS, 10) || 14,
    intervalDays: parseInt(process.env.INVOICE_URGE_INTERVAL_DAYS, 10) || 2,
    deferDays: parseInt(process.env.INVOICE_URGE_DEFER_DAYS, 10) || 3,
    maxTimes: parseInt(process.env.INVOICE_URGE_MAX_TIMES, 10) || 5,
    // 状态文件：部署目标的 SFTP 部署会清空项目目录，生产应配到项目目录之外
    stateFile: process.env.INVOICE_URGE_STATE_FILE || '',
    // 回复轮询（小时级，2026-10-04）：催办私聊里的「延期/无法提交」文字回复与回票图片
    // 即时处理+回执，不再等每日 10:30 催办轮（陈方硕延期反馈：回复后 18h 无确认+hub
    // 欢迎语干扰，用户视角=功能坏了）。只发对话回执不发催办，属交互回路不受晚间静默限；
    // 与其它 schedule 不同，本项代码默认启用（显式配空字符串才停用）
    replyPollSchedule: process.env.INVOICE_REPLY_POLL_SCHEDULE !== undefined
      ? process.env.INVOICE_REPLY_POLL_SCHEDULE
      : '0 45 * * * *',
  },

  // 每日待审批提醒（发票提醒）：@当前处理人，为空时回落到配置的审批人
  reminder: {
    schedule: process.env.DAILY_INVOICE_REMINDER_SCHEDULE || '',
    // 显式配置优先，否则回落到历史变量里的两位审批人
    mentionIds: parseArrayConfig(process.env.DAILY_REMINDER_MENTION_IDS).length > 0
      ? parseArrayConfig(process.env.DAILY_REMINDER_MENTION_IDS)
      : parseArrayConfig(
          [process.env.REMINDER_FALLBACK_OPEN_ID_1, process.env.REMINDER_FALLBACK_OPEN_ID_2]
            .filter(Boolean)
            .join(',')
        ),
  },

  // 审批者配置（逗号分隔 open_id，用于提醒回落等场景）
  approvers: parseArrayConfig(process.env.APPROVERS),

  // 群播报熔断（2026-09-30 曼波定）：同一类型卡片/文本当日超过额度即拒发（防自动化
  // 失控刷屏财务群），当天首次熔断发一张独立告警卡；额度按上海日历日滚动
  broadcast: {
    dailyQuotaPerType: parseInt(process.env.BROADCAST_DAILY_QUOTA, 10) || 3,
    // 计数文件：SFTP 部署清空可接受（重启清零仅影响当天已计数），稳妥可配到项目外
    quotaFile: process.env.BROADCAST_QUOTA_FILE || '',
  },

  // 资金指令操作人白名单（逗号分隔 open_id，2026-09-27 对抗审查 P1）：配置后
  // lock/submit/paid/reject 仅限名单内操作人（以 hub 透传 senderId 为准，自报名不可信）；
  // 留空 = 不限（回执仍显示操作人校验状态）。建议配置财务 open_id
  fundOperatorIds: parseArrayConfig(process.env.APPROVAL_FUND_OPERATOR_IDS),

  // 每周播报（默认环境变量为每周一 18:00）
  cron: {
    schedule: process.env.CRON_SCHEDULE || '0 0 18 * * 1',
  },

  // 发票图像 OCR 转录（飞书官方 OCR，免费，识别结果按区域分段返回）
  ocr: {
    // 默认开启；未开通飞书「图片识别」权限前调用会报错，可用 OCR_ENABLED=false 关闭
    enabled: process.env.OCR_ENABLED !== 'false',
    // OCR 请求超时（base64 大图比普通 API 慢，长于默认 15s）
    timeoutMs: parseInt(process.env.OCR_TIMEOUT_MS, 10) || 30000,
    maxImageBytes: parseInt(process.env.OCR_MAX_IMAGE_BYTES, 10) || 5 * 1024 * 1024,
    // 字段提取规则文件（JSON）。部署目标的 SFTP 部署会清空项目目录，
    // 生产应配到项目目录之外（同 INVOICE_URGE_STATE_FILE 口径）
    fieldsFile: process.env.OCR_FIELDS_FILE || '.ocr-fields.local.json',
  },

  // 发票采集（私聊/催办回复交票 → 识别 → 采集表）
  invoiceCollect: {
    // 报销抬头校验（可选，逗号分隔多套「名称|税号」；不配则只记录不校验）。
    // 名称与税号命中其一即放行，都不匹配 → 校验状态=抬头存疑（打回提醒）
    allowedBuyers: parseArrayConfig(process.env.INVOICE_ALLOWED_BUYERS),
    // 金额比对阈值：发票价税合计 vs 审批「总金额」，绝对差超过 max(比例, 固定) 即标记金额不符
    amountToleranceRatio: parseFloat(process.env.INVOICE_AMOUNT_TOLERANCE_RATIO) || 0.05,
    amountToleranceFixed: parseFloat(process.env.INVOICE_AMOUNT_TOLERANCE_FIXED) || 10,
  },

  // 制单金额线自动锁定（2026-09-29 曼波定：财务同学听机器人发布报销单，不再主动拟批——
  // 审批表「是否打印=是」的票视为已进财务打印/制单流程，不进票池、不催制单、不计入本统计）。
  // 项目维度「已开发票且未制单」金额合计满阈值 → **自动锁定批次**：生成三件套+扫码清单、
  // 回写「报销单」栏与「是否打印=是」、群发交付卡（卡内按序内嵌全部有效发票二维码）；
  // 触发点：发票采集落库后即时 + schedule 每日兜底（防存量满额无人触发）；
  // 同一项目冷却时间内不重复触发（锁定失败防循环）
  formAlert: {
    // 留空 = 不启用每日兜底（采集落库后的即时触发不受此开关影响）。
    // 2026-11-03 审查 P2：原 `||` 写法把显式空串也吞成默认值，「留空禁用」从未生效
    // （cron 的未启用分支不可达）——改 `??`（未配置才回落默认）
    schedule: process.env.FORM_ALERT_SCHEDULE ?? '0 35 10 * * *',
    amount: parseFloat(process.env.FORM_ALERT_AMOUNT) || 500,
    // 宣运物资组别警戒线（2026-11-03 曼波定：审批新组别「宣运物资」不按人名 500 线，
    // 全组共用一条独立线——组内任意人交票都往一条线上累；线值待财务定，暂沿用 500 兜底）
    xuanYunAmount: parseFloat(process.env.FORM_ALERT_XUANYUN_AMOUNT) || 500,
    // 张数线（2026-11-24 曼波定）：单组笔数（票池张数+补充口径条数）≥ 此值也触发锁定——
    // 小额多票型队员（高阳洋实案 12 条 ¥368.97）金额够不着线但票堆着不制单；
    // 0 = 禁用张数线（纯金额线口径）
    countTrigger: parseInt(process.env.FORM_ALERT_COUNT_TRIGGER, 10) || 0,
    cooldownHours: parseInt(process.env.FORM_ALERT_COOLDOWN_HOURS, 10) || 24,
    // 状态文件：部署目标的 SFTP 部署会清空项目目录，生产应配到项目目录之外
    stateFile: process.env.FORM_ALERT_STATE_FILE || '',
  },

  // 报销交付包（锁定批次后自动生成：校格式物料清单 + 扫码清单，照财务《物料清单》模板口径；
  // 投递底单已移除（2026-10-12 曼波定：实际投递单由财务在学校智能财务服务大厅生成）；
  // 敏感信息（卡号）只存 .env，不进 git）
  batch: {
    // 摘要拼装：`${summaryPrefix}-${season}-${项目}-${用途}-${feeType}-第N笔`
    // 模板实例：机甲大师实验室-27赛季-对抗赛-飞镖机器人-材料费-第二十四笔
    summaryPrefix: process.env.BATCH_SUMMARY_PREFIX || '机甲大师实验室',
    season: process.env.BATCH_SEASON || '',
    feeType: process.env.BATCH_FEE_TYPE || '材料费',
    // 投递单「费用项」与物料清单「采购类型」默认值（锁定时可用 费用项=/采购类型= 覆盖）
    feeItem: process.env.BATCH_FEE_ITEM || '实验室用品',
    purchaseType: process.env.BATCH_PURCHASE_TYPE || '机器人零件',
    // 物料清单「制单人」（留空回落报销人姓名）
    preparer: process.env.BATCH_PREPARER_NAME || '',
    // 摘要「用途」段默认值（lock 用途= 覆盖；2026-09-29 曼波定——此前默认=项目名，
    // 造成摘要「步兵机器人-步兵机器人」重复段；实样该位是「对抗赛」类用途词）
    defaultPurpose: process.env.BATCH_DEFAULT_PURPOSE || '对抗赛',
    // 特殊事项附页触发金额阈值（≥此额 或 支付记录/实物佐证字段非空 → 单独排纸；2026-09-27 曼波反馈）
    specialAmount: parseFloat(process.env.BATCH_SPECIAL_AMOUNT) || 500,
    // 批次推进超期线（周报「批次推进超期」段）：已锁定/已提交状态超此天数未到账 → 周报提醒（2026-09-29）
    staleDays: parseInt(process.env.BATCH_STALE_DAYS, 10) || 7,
    // 笔序下限基数（财务已完成的「第N笔」数，台账常滞后于实际进度——曼波 2026-09-29 口供 30）：
    // 下一笔序 = max(台账解析最大笔序, 本基数) + 1；台账与基数都不可用才回落本地批次计数
    ordinalBase: parseInt(process.env.BATCH_ORDINAL_BASE, 10) || 0,
    // 交付确认后询问打印情况的延时（默认 12h）与扫描节奏（每小时扫，发送过晚间静默闸）
    printAskDelayHours: parseInt(process.env.BATCH_PRINT_ASK_DELAY_HOURS, 10) || 12,
    printAskSchedule: process.env.BATCH_PRINT_ASK_SCHEDULE || '0 15 * * * *',
    // 锁定后未确认交付的超期提醒（2026-10-12 曼波定）：自动批次锁定超此天数无人
    // /approval-batch confirm（0929 首单卡 13 天事故）→ 群发提醒卡引导 confirm，
    // 每批只提醒一次（确认提醒时间留痕防重）；扫描节奏每小时扫，发送过晚间静默闸
    confirmRemindDays: parseInt(process.env.BATCH_CONFIRM_REMIND_DAYS, 10) || 1,
    confirmRemindSchedule: process.env.BATCH_CONFIRM_REMIND_SCHEDULE || '0 25 * * * *',
    // 报销人（批次表「收款方」默认值=台账同步用；工号/电话为学校系统侧人工信息）
    reporterStuId: process.env.CQ_REPORTER_STU_ID || '',
    reporterName: process.env.CQ_REPORTER_NAME || '',
    reporterPhone: process.env.CQ_REPORTER_PHONE || '',
    // 项目归属（学校经费卡）
    projectCode: process.env.CQ_PROJECT_CODE || '',
    projectName: process.env.CQ_PROJECT_NAME || '',
    projectDept: process.env.CQ_PROJECT_DEPT || '',
    projectLeader: process.env.CQ_PROJECT_LEADER || '',
    // 转卡收款账户（敏感：只存 .env）
    bankCardNo: process.env.CQ_BANK_CARD_NO || '',
    bankName: process.env.CQ_BANK_NAME || '',
  },

  // 报销台账电子表格同步（submit 追加行 / printed 预登记 / paid·reject 回填状态；空 token = 关闭）
  ledger: {
    // 《2027年千里团队报销台账》
    spreadsheetToken: process.env.LEDGER_SPREADSHEET_TOKEN || '',
    // 工作表 sheet_id（留空 = 取第一个工作表）
    sheetId: process.env.LEDGER_SHEET_ID || '',
  },

  // 公用卡收支明细同步（2026-11-06 曼波定）：台账行「入账日期」被填（paid 回填或财务手填）
  // → 转换后追加进 wiki「公用卡收支明细」多维表格的数据表27（收入行，上一笔余额链式递推）。
  // 触发=paid 即时 + 每小时轮询 diff（手填也能被兜到）；空 nodeToken/tableId = 关闭
  cardFlow: {
    // wiki 节点 https://cquqianli.feishu.cn/wiki/O1A9wLFAeiZU3FkeoUicgzYanMg（公用卡收支明细）
    nodeToken: process.env.WIKI_CARD_FLOW_NODE_TOKEN || '',
    // 目标表=「数据表27」（27 赛季活跃账本；「数据表」是 25 赛季前的旧账）
    tableId: process.env.WIKI_CARD_FLOW_TABLE_ID || '',
    // 轮询 diff 调度（每小时一次，过晚间静默闸）
    // 部署约束（2026-11-09 审查 P2 成文）：syncOnce 互斥为进程内变量（running），
    // 生产必须 pm2 fork 单实例（现状即如此）——cluster 多实例会并发双写+余额重复加
    schedule: process.env.CARD_FLOW_SYNC_SCHEDULE || '0 40 * * * *',
    // 状态文件（已同步摘要集合）
    stateFile: process.env.CARD_FLOW_SYNC_STATE_FILE || '',
  },
};
