# DEVLOG · approval-bot（财务审批机器人）

版本隔离单位：一次 `npm run push`（= 一次 git 提交 + 一次部署）。v1~v15 于 2026-09-04 按提交历史回溯编号，此后每次 push 在文末追加新版本（规则见顶层 [AGENTS.md](../AGENTS.md)）。

当前最新：**v115**（2026-12-08，采集重复双写修复：两次补采进程并发跨进程互斥缺失致同票双落（22 组实案）——backfillCollect 加 lockfile 跨进程锁+数据清重 464→442，24 套全绿）。上一版 **v114**（2026-12-03，三元组近似闸多票同申请豁免：同审批丝杆+同步带两张同日同价票第二张被误判「错位重复」转人工（赵乙璠 202611300002 实案「第二个没在系统里录入」）——发票号不同+同申请归属=多票合法形态放行，24 套全绿）。上一版 **v113**（2026-12-01，lockBatch 多人合并锁定：options.persons 数组任一命中入批（三人小额零散票合并一单，关账冲刺），24 套全绿）。上一版 **v112**（2026-11-30，合并多票 PDF 防线：parseInvoiceText 检测 ≥2 个互不相同 20 位票号→warnings 提示拆分（三种形态实证：多文件✓/多页同票号续页✓/单文件多票存量零实例但代码只识别第一张），24 套全绿）。上一版 **v111**（2026-11-30，多图拼票：识别失败的疑似发票图+队员 10 分钟窗内有成功采集→续图并入上一票附件（上限 4 张）不打回——长发票分段拍/多页拍多图完整搬运（交付端 fileTokens 多附件天然多 slot 零改动），拼票窗不跨队员，24 套全绿）。上一版 **v110**（2026-11-30，版式数据层缺失检测——PDF 票文本层<600 字符且无价税合计数值=数据层缺失并入 blankCount 标注（宣运-1130 实案 10 张打印空壳 ink 阈值抓不到），卡文案升级重下指引；随批 v109 一并上生产，24 套全绿）。上一版 **v109**（2026-11-28，补采异步化+枚举提速+卡假警报修复——判定即锁+补采挪后台跑+收齐自动重算、listInstances 7 分片批内并发 376 实例 6~7 分钟→~30s、锁定后 reconcile 翻回假警报+负差额过滤+缺开票内容文案软化（吴子建 1127 实案三连），24 套全绿）。上一版 **v108**（2026-11-24，交付件原件直搬——pdf-parse 渲染丢叠加层中文致「半空白」票被当真空白换掉好票，口径重构：交付=原件直接搬（PDF 原页嵌入/图片直嵌），blankPageOf 只标注不消费替换，24 套全绿）。上一版 **v107**（2026-11-23，金额线加张数线 FORM_ALERT_COUNT_TRIGGER=10——单组笔数≥10 也触发锁定，与金额线 OR 共享冷却（高阳洋 12 条 ¥368.97 实案），24 套全绿）。上一版 **v106**（2026-11-23，金额线瘫痪修复——v105 批 node -e patch 在 CRLF 文件静默未落盘（parseTotalAmount 导出缺失+cardFlowTask 漏停），教训=CRLF 仓库禁用 \n-based 字符串 replace 一律走结构化编辑，24 套全绿）。上一版 **v105**（2026-11-21，全量审查批：四异源工位并行 17 项发现全部收口——A1 发票栏信号回归（isInvoiceSettled 统一判据）/B2 notFullyCollected 全局口径（跨批误报修复）/B1 BOM 申请金额接线/C1 reconcile 超收死分支（回归锁）/D1 quota 指令 args 错位/D2 运维台 GET 403（overview 改 POST）/D3 cron 泄漏等，24 套全绿）。

## 阶段十 · 私聊链接文本简化（2026-09-05）

### v27 · 2026-09-05 · feat（随本提交落地，无独立哈希）
**催发票私聊改富文本：审批入口超链接文本简化为「项目名+金额」**
- 私聊从纯文本（text）升级为富文本（post）：纯文本不渲染 markdown 链接，升级后超链接可点击；地址仍是「申请编号」自带的审批实例链接，展示文本简化为「项目名 + 金额」（无项目回落物资名称，再回落申请编号），行尾保留 编号/完成时间。
- 新增 `sendPostToUser`（msg_type=post，沿用 230013 可用范围提示）与 `buildInvoiceUrgePost`/`previewInvoiceUrgePost`；`buildInvoiceUrgeText`（纯文本版）移除。回复轮询不受影响（post 发送响应同样返回 chat_id/create_time）。
- 实测：dry-run 预览（如 `[步兵机器人 541.13 CNY](applink…)`）+ 真实 post 发送（财务负责人，带测试标记）均通过。

## 阶段九 · 补交发票双栏判断（2026-09-05）

### v26 · 2026-09-05 · feat（随本提交落地，无独立哈希）
**发票判断改双栏：发票/补交发票任一栏有值即算已交**
- 财务在多维表格「发票」栏后新增「补交发票」附件栏（type 17）；所有发票相关判断改为两栏任一有值即通过：周报未交发票分支（`getFinanceFollowUp`）与催发票私聊超期判定（`getOverdueInvoices`）统一收敛到新助手 `hasInvoiceSubmitted(fields)`。
- `hasAttachment` 天然兼容两种形态：Url 字段（发票 = {link,text} 对象）与附件字段（补交发票 = 数组，按长度判空）。
- 实测：当前补交栏全表无数据，名单数量无变化（未交 14 / 超期私聊 5），无回归。

## 阶段八 · 私聊失败群聊兜底链路移除（2026-09-05）

### v25 · 2026-09-05 · fix（随本提交落地，无独立哈希）
**移除"私聊不行→群聊兜底"链路（应需求方要求：机器人已可直达所有人私聊）**
- 实测结论（阶段七）：主动私聊不依赖"先私聊一次"，正常在册员工均可直达（杨彬意实证）；唯一 230013 个案（胡茗媛）系已离队，属账号生命周期问题，不再需要群侧兜底呈现。
- 移除 v23 引入的兜底呈现：① 催交失败不再写 `lastUrgeError/lastUrgeErrorAt` 状态；② 周报徽标去掉「**[私聊失败]**」分支（`invoiceStatusBadge` 回归 无法提交/已延期/已催N次 三态）。
- 保留：`sendTextToUser` 的 230013 中文提示与失败日志（仅日志诊断用，不进群聊）；`/approval-urge` 回复里的失败计数；「今日已催」卡与周报的业务升级链路（多次催交/无法提交/已催满）——它们是业务职能而非私聊失败兜底。
- 效果：私聊失败回归安静失败（日志可见），群聊内容只承载业务语义（催交明细/财务关注/周报）。


## 阶段八 · 今日已催每日播报（2026-09-05）

### v24 · 2026-09-05 · feat（随本提交落地，无独立哈希）
**新增「今日已催」每日群播报（与周报能力分开），重点提醒多次催交/无法提交**
- 每日 10:30 私聊催交后（及 `/approval-urge` 发票分支）独立群播「🔔 今日已催」卡：① 今日已私聊明细（单号审批超链接+状态徽标）；② ⚠️ 需财务关注——多次催交仍无票（已催 ≥2 次，含满 3 次升级）与回复得知「无法提交」的记录，加粗原因标签；③ 未私聊汇总（延期中/无法提交/已催满）。有需关注记录时卡片头红色；无催交且无重点关注不发卡。
- 与周报严格分开：周报（周一 18:00）保持三段全量清单+本周统计+项目分布，不含今日已催内容；今日已催卡也不含未制单/未转账段。
- `runInvoiceUrge` 返回值补 `overdueRecords`（全量超期名单，供重点名单计算）；新增 `announceTodayUrged`（播报失败不抛出，避免定时重试导致私聊重复发送）；`buildInvoiceUrgeReportCard` 更名重构为 `buildTodayUrgedCard`。
- 同提交入库并行会话的 v23 改动（230013 显性化/lastUrgeError/[私聊失败]徽标/nas-diag.tmp.js 清理），详见阶段七。

## 阶段七 · 私聊不可达显性化（2026-09-05）

### v23 · 2026-09-05 · fix（随本提交落地，无独立哈希）
**私聊失败显性化：230013 可用范围拒绝 → 中文提示 + 周报「私聊失败」徽标**
- 排查"必须用户先私聊一次机器人才能触发私聊能力"：实为飞书 `230013 Bot has NO availability to this user`——共用应用「可用范围」不含目标用户（日志实证：胡茗媛被拒、徐进成功），属平台 ACL，代码/API 层无法绕过；彻底解法是管理员在飞书开发者后台把应用可用范围改为全员（或加入会被私聊的员工），改后无需对方先私聊。
- 代码侧让这类失败不再静默：① `sendTextToUser` 对 230013 附加可操作中文提示；② 私聊失败原因落 `urgeStateStore`（`lastUrgeError/lastUrgeErrorAt`），成功后自动清除；③ 周报未交票行对"从未成功私聊且最近一次失败"的记录加粗显示「**[私聊失败]**」徽标（已被成功催过的记录仍显示已催次数，避免误伤）。
- 顺带清理：上一提交误收的本会话临时诊断脚本 nas-diag.tmp.js 已删除。


## 阶段六 · 催发票私聊与周报项目分布（2026-09-05）

### v22 · 2026-09-05 · feat（随本提交落地，无独立哈希）
**手动催办卡改版：默认展示本次私聊催交的未开票明细（未制单/未转账归位周报）**
- `/approval-urge` 留空（或 发票/全部）→ 走发票私聊催交后，群播新卡片「🔔 发票催交播报」：本次实际私聊的未开票记录逐条列出（单号审批超链接 + 私聊状态徽标），尾部汇总未私聊（延期中/无法提交/已催满）——解决此前手动催办卡只显示未制单、看不出"刚催了哪些"的问题。
- `报销单`/`转账` 改为仅显式传参才播对应清单卡（该二分支常规展示归周报职能），回复文本注明"常规展示见每周一 18:00 周报"。
- `runInvoiceUrge` 返回值新增 `urgedRecords`（本次实际私聊成功的记录）；新增 `buildInvoiceUrgeReportCard`。

### v21 · 2026-09-05 · feat（随本提交落地，无独立哈希）
**周报单号超链接 + 催发票私聊回复监听（延期/无法提交/满3次升级）**
- 周报与催办卡片所有单号改为超链接（`[编号](审批实例链接)`，取「申请编号」Url 字段的 link），财务可点击直达审批详情页。
- 催发票私聊升级为有状态链路：每次私聊前用 IM 消息列表 API 轮询 p2p 会话新消息（不经网关事件链路，保持纯定时拉取定位；网关侧确认 p2p 默认进 hub，approval-bot 收不到私聊事件，故不走事件方案）。
  - 回复含「延期/推迟」→ 该批记录（最近一次私聊涉及的记录）3 天内不催，发确认回执；
  - 回复含「无法提交/交不了/开不出」→ 停止催该批记录，发确认回执；
  - 无回复 → 每天继续；同一笔累计私聊满 `INVOICE_URGE_MAX_TIMES`（默认 3）次仍无票 → 停止私聊升级财务。
- 周报未交发票行新增状态徽标：`[无法提交]`/`[已延期至M-D]`（加粗，需财务重点跟进）/`[已催N次]`/`[已催满3次]`（加粗）。
- 新增 `urgeStateStore`（JSON 文件持久化，pm2 重启不丢；`INVOICE_URGE_STATE_FILE` 必须配到项目目录外——SFTP 部署会清空 /opt/approval-bot，已配 /home/qianli/approval-bot-data/urge-state.json）。已交票记录状态自动清理。
- 新增 .env：`INVOICE_URGE_DEFER_DAYS=3`、`INVOICE_URGE_MAX_TIMES=3`、`INVOICE_URGE_STATE_FILE`。
- 实测：状态过滤（延期/无法提交/已催满各 1 → 私聊 5→2）、周报徽标与超链接渲染、parseReply 六组用例全部通过；IM 消息列表 API 实测可用（发送响应自带 chat_id + create_time 毫秒，sender.id 为 app_id 机器人、open_id 为用户）。
- 踩坑：① `im:chat` 权限后台未实际开通（repo 的 permissions.json 只是声明），会话列表 API 不可用——改为发送响应直接取 chat_id，不依赖 chats 列表；② 状态播种必须发生在 store 指向正确文件之后，否则 ensureInit 重载空状态。

### v20 · 2026-09-05 · docs+verify（随本提交落地，无独立哈希）
**三条催办链路确认（两条通道实发验证）+ README 链路一览表**
- 私聊通道实发验证：以「催发票私聊」真实文案（带【链路测试】标记）发往财务负责人（REMINDER_FALLBACK_OPEN_ID_1），IM API 投递成功——`sendTextToUser` 权限与链路首次实测打通。
- 群卡片通道实发验证：真实周报渲染卡片（含 @标记、三段催办、按项目分布）加测试标记后经 webhook 实发成功——近期生产日志里周报只有 dry-run 记录，真实发送路径借此补验。
- 生产日志核查：每日提醒定时链路多次正常执行（无审批中即跳过）；error log 中 PayloadTooLargeError 栈为历史残留（文件 mtime 2026-09-04 00:50，早于当天 2mb 修复部署），非现存问题。
- README 第四节新增「三条催办链路一览」表：分支判定条件、催办对象/通道、触发时机一表收敛。

### v19 · 2026-09-05 · feat（随本提交落地，无独立哈希）
**新增手动催办指令 /approval-urge（触发未开票/未制单/未转账催办能力）**
- `/approval-urge [发票|报销单|转账]`，留空=全部；回复触发结果摘要。
- 分支与催办通道一一对应（与定时任务同款能力、按需触发）：未开票 → 私聊发起人（复用 invoiceUrgeService，与每天 10:30 定时私聊同一能力）；未制单/未转账 → 新增 `buildUrgeCard` 群卡片（@财务，经审批群自定义机器人 webhook 直发，两段都为空则不发卡片）。
- help 文案与 README 指令表同步更新。

### v18 · 2026-09-05 · feat（随本提交落地，无独立哈希）
**新增催发票私聊 + 周报本周统计按项目分布**
- 催发票私聊（第三个定时任务 `INVOICE_URGE_SCHEDULE`，默认建议每天 10:30，留空不启用）：「已通过」且完成时间满 `INVOICE_URGE_GRACE_DAYS`（默认 14）天仍未交发票 → 按发起人分组私聊（应用 IM API `sendTextToUser`），一人一条汇总名下全部超期记录，附「申请编号」Url 字段自带的**审批实例链接**（applink 审批详情页，非表格链接，同 ticket-bot 结单提醒同源），引导到审批界面补交；发起人为空的记录跳过并告警。
- 周报卡片底部本周统计（近7天）新增按「项目」单选字段粗分类：新增/通过/拒绝各自的项目条数分布（`approvalService.getApprovalStats` 返回 `projects` 分组，拒绝为 0 时省略该行）。
- 新增 `services/invoiceUrgeService.js`（支持 dryRun）与 `POST /api/bot/test-invoice-urge` 测试端点；`scripts/dryrun-invoice-urge.js` 预览脚本。
- 实测：超期 5 条涉及 2 人；本周 13 条通过按项目分布 = 步兵机器人 5、重装机器人 4、英雄机器人 3、无人机 1。
- 踩坑备忘：「申请编号」是 Url 字段 `{text, link}`，`fieldText` 只取 text，取审批链接必须读 `.link`，别拼表格记录链接。


## 阶段五 · 开发历史建档（2026-09-04）

### v16 · 2026-09-04 · `5f4b8af` · docs
**新增 DEVLOG 开发历史 v1~v15（按 push 回溯建档）**
- 本 DEVLOG 诞生：v1~v15 按提交历史回溯编号，此后每次 push 追加一版（规则见顶层 AGENTS.md「开发日志（DEVLOG）」节）。

### v17 · 2026-09-05 · docs（随本提交落地，无独立哈希）
**补记 v16 建档条目（昨日建档时「当前最新」头部与阶段五段落遗留未提交）**
- 无代码改动，仅提交 DEVLOG 头部修正（v15 → v16）与阶段五建档段落；同批部署为无差异重发。

## 阶段一 · 框架搭建（2026-07-21）

### v1 · 2026-07-21 · `87b2b13` · init
**Initial commit**（仅 .gitignore，GitHub 仓库初始化）

### v2 · 2026-07-21 · `23f6190` · init
**init: approval-bot - 审批机器人框架，含多维表格事件订阅、定时播报、指令交互**
- 首提骨架：feishu 四件套 + approval/broadcast/chat 三个 service + cron，沿用 pm-robot 的项目模板。

## 阶段二 · 数据层补全与播报框架成形（2026-08-06 ~ 08-30）

### v3 · 2026-08-06 · `5c50d1b` · fix
**补全数据访问层与指令处理层，修复播报链路断裂**
- 项目搁置两周后的救活性提交，链路首次端到端跑通。

### v4 · 2026-08-30 · `7513864` · feat
**完成审批播报框架——快照对账播报引擎、群聊隔离、每日提醒与周播报**
- 新增 reminderService；快照对账思路与 ticket-bot 的对账兜底同源。

## 阶段三 · 网关化与「纯定时催办」定型（2026-08-31 ~ 09-01）

### v5 · 2026-08-31 · `9e0d38d` · fix
**审批群内直接发送 /help 也响应财务帮助（未@时兜底）**

### v6 · 2026-09-01 · `9438682` · feat
**统一事件网关接入与字段展示修复；push.js 统一部署（密钥与脚本分离）**
- 自有长连接下线，改 HTTP 消费网关事件；新增 `src/utils/fields.js` 处理富文本字段。

### v7 · 2026-09-01 · `1476d19` · fix
**push.js 增加 NAS git fetch 失败自动转 SFTP 直传的兜底**

### v8 · 2026-09-01 · `df7c692` · feat
**播报重构为纯定时财务催办——移除事件即时播报**
- 职能定型：不再盯表格事件做即时播报，只做每日待审批提醒 + 催办周报（发票/报销单/转账）。

### v9 · 2026-09-01 · `207c4a8` · fix
**转发端点未知指令返回财务指引**

### v10 · 2026-09-01 · `a457499` · fix
**@识别兼容 mentioned_type=bot，BOT_NAME 修正为真实名称 爆米花机-对话型**

### v11 · 2026-09-01 · `0f2a55c` · docs
**对话模块标注架构铁律（生产对话由对话型机器人触发，本模块仅调试用）**

### v12 · 2026-09-01 · `b28711b` · fix
**移除 Actions 旧式部署（Secrets 回写 .env 与 push.js 冲突），统一走 push.js**

## 阶段四 · 边界文档与收尾（2026-09-02 ~ 09-04）

### v13 · 2026-09-02 · `04663c8` · docs
**增加项目职能边界声明（发错会话防护，需求错位即提醒停手）**

### v14 · 2026-09-03 · `439ba4a` · docs
**AGENTS.md 增加「顶层规则与交互性」段（独立会话内联交互契约，开工先读顶层总表）**

### v15 · 2026-09-04 · `fb43cae` · fix
**网关转发大事件 413——express body 放宽到 2mb**
- 与 ticket-bot、pm-robot 同批修复：审批实例事件体超 express 默认 100kb。

## 阶段五 · 全项目审查修复批次（2026-09-06）

### v28 · 2026-09-06 · e0b0a29 · fix
**全项目审查修复：dry-run 真只读 + 回执失败不中断 + 催办并发互斥 + 文档对齐**
- 催发票 dry-run 不再消费回复：原 pollAllReplies 的 silent 模式仍写延期/无法提交状态并推进 lastReadTime——dry-run 预览会把申请人刚回复的「延期/无法提交」消费掉且申请人收不到回执，与「只预览不改状态」的文档承诺相反；改为纯只读，回复留到真实执行再消费。
- 回执发送失败仅记日志不中断整轮（原先单个用户回执失败会让当天所有人的催办私聊与「今日已催」卡全部不发）；runInvoiceUrge 加并发互斥（定时任务、/approval-urge、测试接口重入会重复私聊、urgeCount 双计）。
- 周报「本周统计/项目分布」补活跃流程过滤（原 getApprovalStats 不过滤，测试流程记录混入周报，违反「非活跃流程一律静默」口径）；cron 下次执行时间计算支持周域与时区语义（原周报在非周一也显示「今天/明天 18:00」）；月末 setMonth 溢出钳制（11-30+3月滚到3-02）；「今日未私聊 NaN 条」防护。
- FEISHU_USE_LONG_CONNECTION 安全默认改 false（漏配时不再自行开长连接抢网关事件；生产 .env 已显式 false，行为不变）。
- 文档对齐：README 机器人名改「爆米花机-对话型」、删已不存在的 /api/bot/sync、催发票主消息通道改 sendPostToUser、卡片名「今日已催」、API 表补 /api/feishu/event、结构补 dryrun-urge-state.js，并移除误提交的群机器人 webhook 完整地址（应轮换）；另将上批遗留未提交的 AGENTS.md 边界补充一并入库。
- 版本线备注：v16~v27 期间条目未及时入档，版本号以 git 提交消息为准（fb5ae6f=v27），本条起恢复逐 push 记录。

## 阶段六 · 晚间静默——播报时段限制（2026-09-06）

### v29 · 2026-09-06 · 137e6fc · feat
**02:00–09:00（Asia/Shanghai）静默窗口：三个定时播报积压到 09:00 统一补跑（可配可关）**
- 新增 `src/utils/quietHours.js`（顶层 AGENTS.md「晚间静默」规则的本仓实现）：窗口 `[QUIET_HOURS_START, QUIET_HOURS_END)`（默认 2→9，支持跨午夜写法，`QUIET_HOURS_DISABLED=1` 关闭）内 cron 触发不直接执行，登记积压持久化 `.quiet-backlog.json`（重启不丢），窗口结束整点重跑整个任务函数；启动时过点立即补冲刷；冲刷失败单条保留重试 ≤3 次。
- 接线：催办周报/每日待审批提醒/催发票私聊三个定时任务统一过 `gateTask`（同触发槽位去重）；冲刷重跑以补发时刻最新数据重查——夜里已了结的审批不再催，催办状态/已催标记/p2p 回复轮询都以实际补发时刻为准；催发票的「今日已催」群播属同一任务流一并顺延。
- 现状默认调度（周一18:00 / 每天09:00 / 每天10:30）均不在窗口内，本改动为规则兜底：调度改进窗口或未来新增夜间播报时自动生效。
- 豁免：人工接口（`/api/broadcast`、urge/reminder 手动触发、dryRun）不受限。
- 其他：`getCronStatus` 附 `quietHours` 状态；.gitignore/.env.example 同步；README §四 补静默说明；顶层 AGENTS.md 新增「晚间静默」规则段。
- 同批补：README §九 项目结构树补 `src/utils/quietHours.js`（例行维护扫描发现结构树漏登记新文件）。

### v30 · 2026-09-11 · 6e38233 · chore

**隐私整改（代码与文档零人名/群号）+ 提醒回落变量名通用化**

- `src/config.js`：提醒 @ 回落变量 `HE_YUNJIE_OPEN_ID`/`ZHANG_GUOHAO_OPEN_ID` → `REMINDER_FALLBACK_OPEN_ID_1/2`（本地与 NAS `.env` 已随批同步改名，行为不变：留空回落 `DAILY_REMINDER_MENTION_IDS` 配置）
- README 移除硬编码审批群号与人名（群 id 只存 .env）；DEVLOG 历史条目人名最小替换（角色称谓，内容不变）
- 无功能变更；`.env.example` 键名同步

### v31 · 2026-09-11 · 1e8630f · fix

**全仓审计 debug 批：飞书 API 客户端加超时 + 静默积压文件可配**

- `requestAPI` 与 tenant_access_token 获取加 15s AbortSignal 超时 + 非 JSON 响应保护——此前网络挂起会把 cron 无限挂住，催发票私聊的互斥锁永不释放（之后每天 skip 'already_running' 直到重启）
- quietHours 积压文件支持 QUIET_BACKLOG_FILE 挪出项目目录；`.env` 已配 /home/qianli/approval-bot-data/（目录已存在，与催发票状态文件同目录），SFTP 部署清目录不再丢积压

### v32 · 2026-09-11 · 0728e21 · feat

**定制窗口 GET /api/approval/policy（顶层「机器人后端定制窗口」规则首批落地）**

- 只读全景：审批流程名/状态映射（APPROVAL_PROCESS_NAMES/STATUS）、审批人白名单（APPROVERS）、催发票参数（INVOICE_URGE_*）、提醒与 cron 配置、审批群 chatId。
- 只读窗口；催办等行为的修改仍走 .env + push。

### v33 · 2026-09-12 · 随本提交落地 · chore

**全量 debug 批：quietHours 建目录守卫 + 文档补齐**

- quietHours 补启动自动建目录（对齐 ticket-bot/bambu/duty 版本）：`QUIET_BACKLOG_FILE` 指向项目外时目录无人预建，此前依赖 NAS 侧目录已存在。
- `.env.example` 补 `QUIET_BACKLOG_FILE` 键（v31 起 `.env` 已配，模板漏键）。
- README API 表补 `GET /api/approval/policy` 定制窗口行（v32 上线时漏记）。
- DEVLOG 哈希回填：v28（e0b0a29）/ v29（137e6fc）/ v30（6e38233）/ v31（1e8630f）；头部「当前最新」指针 v29 → v33。

### v34 · 2026-09-13 · cabe8d7 · feat

**管理端点鉴权 + 部署前测试闸门（体系推荐 R2/R4）**

- 新增 src/auth.js：/api/bot/test-* 触发端点需 X-API-Token（fail-closed）。运维台代理自动带头。
- push.js 加部署前测试闸门：入口/服务语法检查（本仓暂无 stub 套件）。

### v35 · 2026-09-14 · a7eed1c · chore

**部署目标切换小电脑（Windows）——push.js 路径双轨**

- 路由器割接完成：机器人运行环境整体从 NAS 迁至小电脑 DESKTOP-FE1MIGI（192.168.31.57，Windows + PortableGit + node v22.10.0 + pm2，ssh 默认 shell = git-bash，开机自启 pm2 resurrect）。
- push.js 目标段双轨：exec 走 MSYS 路径（/c/qianli/...），SFTP 走 Windows 路径（C:/qianli/...）；REMOTE_DIR/TAR_REMOTE 改指小电脑。
- 本仓 .env 的 NAS_* 四值改指小电脑（192.168.31.57:22 mechax）——运维台 /api/nas/api 代理随之自动指向。
- NAS 转入备件位：保留 copyparty/快照/备份职能，校园网保活脚本已部署于 NAS（每分钟 cron + @reboot，v35 前置迁移项）。

### v36 · 2026-09-14 · 8dfccd9 · docs

**README 部署目标表述清扫收尾（NAS→部署目标，纯文档，随下次 push 部署）**

- 「八、部署到 NAS」→「部署到部署目标（小电脑）」，`NAS_*` 键标注历史命名语义=部署目标，`/opt/approval-bot` 路径表述同步；「私聊状态文件必须放项目目录外」一句的「NAS 的 SFTP 部署」改为「部署目标的 SFTP 部署」。属顶层 v64 全量表述清扫的漏网收尾（上一会话遗留，本批盘点入库）。

### v37 · 2026-09-15 · 92f84fb · feat

**催发票私聊前通讯录兜底校验——发起人退队停止私聊并呈报财务**

- 背景：胡茗媛已退队（v23/v25 即实证的 230013 个案），其名下超期记录每天仍进私聊名单、必然失败（230013 刷日志），且因从未成功私聊、无状态记录，永不进「需财务关注」，财务侧无感知。
- 新增 `src/feishu/contacts.js`：`listActiveOpenIds()` 拉全租户部门×成员 → 活跃成员 open_id 集合（离职不在任何部门、停用 activated=false 均不入集合）；端点与 duty-bot contacts.js 同款（共用应用，权限 contact:user.base:readonly 已在应用清单）。
- `invoiceUrgeService` 私聊前新增校验步：候选发起人不在通讯录 → 记录标记 `resigned` 停止私聊，转呈财务——周报徽标 `[发起人已退队]`、「今日已催」需财务关注、未私聊汇总行（延期中/无法提交/已催满/已退队）三处可见；`resigned` 记录每轮重过校验，发起人重新入队自动恢复催办；通讯录校验失败 fail-open（本轮按原名单继续，不阻塞催办）；dry-run 静默不写状态。
- 文档同步：README（逻辑总览/状态机表/徽标清单/项目结构）、用户侧《机器人总成使用指南.html》今日已催卡描述（工作区外，不进 git）。
- 实测：node --check 全过；生产数据 dry-run——超期 9 条中胡茗媛 1 条被正确标记退队排除出私聊名单，其余 8 条正常分组预览（徐进 7 笔/卢裕阳 1 笔）。

### v38 · 2026-09-15 · 49e5fe4 · fix

**R10/R13 鉴权与卫生批（全项目审查推荐落地批，仅配置）**

- .env：FEISHU_VERIFICATION_TOKEN 补配共享密钥——/api/feishu/event 的 token 校验此前因密钥为空整体跳过（fail-open），LAN 可伪造 im.message 事件驱动 /approval-* 指令链路；现网关转发帧注入同一密钥，校验真实生效（代码校验逻辑本就有，纯配置就位）。
- .env：数据文件 POSIX 路径显式化 C:/home/qianli/...（防 cwd 换盘静默漂移）。

### v39 · 2026-09-15 · 随本提交落地 · feat

**催发票节奏改 2 天一催 + 上限 5 次 + 回执监听与引导优化**

- 节奏：新增 `INVOICE_URGE_INTERVAL_DAYS`（默认 2）间隔闸——定时任务仍每天 10:30 跑（回复轮询每日不漏），同一笔距上次私聊不满 2 天不重复催；「今日已催」卡改为仅实际催交日发送（间隔未到日不发空卡），未私聊汇总三处（卡片/指令回执/日志）补「间隔未到」计数。
- 上限：`INVOICE_URGE_MAX_TIMES` 默认 3 → 5（.env 与模板同步）。注意：上限上调后，此前催满 3 次升级的记录会重回私聊名单、最多再催 2 轮（间隔 2 天）。
- 引导优化（此前最大缺口：私聊文案从未告知可回复，监听器近乎空转）：私聊文案补回复指引——回复「延期」（可带时长）顺延、回复「无法提交」转财务；parseReply 识别词扩充（还没/未开/没开/过几天/晚点/稍后/改天/下周 → 延期；办不了 → 无法提交）；新增 `parseDeferDays` 时长解析（支持中文数字与天/周，钳制 1~60 天，无时长回落 deferDays），延期回执按实际时长确认，statusNote 记录申请天数。
- 可测性：invoiceUrgeService 发送/回执/播报改走 bot 模块对象（可桩替换）；新增 `scripts/test-invoice-urge.js` 桩测试（parseReply ×10 / parseDeferDays ×8 / 间隔闸 / 计数升级 / 满上限跳过，全离线、状态写临时文件），接入 push.js 部署前测试闸门——本仓首个 stub 套件，补上 v34 注明的缺口。
- 文档同步：README（节奏/状态机表/播报规则/结构树）、AGENTS.md 职能段、用户侧 HTML 私聊节奏四处。
- 实测：桩测试全绿；生产数据 dry-run——新文案渲染正确，通讯录兜底（1 条退队）与既有状态过滤无回归。
- 并发备注：本批开发期间另一会话落地 v38（纯 .env 配置），本批 DEVLOG 顺手回填 v37/v38 哈希。

### v40 · 2026-09-17 · 随本提交落地 · fix

**全量 debug 批：v39 催发票三处逻辑 bug 修复 + 配置收口（v39 同批收口上线）**

- parseDeferDays 复合中文数字修复：十五天=15/二十天=20/二十五天=25（旧解析只认单字）、两周零三天=17（周+天求和）、单位补「日」（延期7日=7）、半周=3、「下周…」=7；保留 1~60 钳制与回落。
- 间隔闸改按上海日历日比较（旧精确毫秒比较因 now/lastUrgeAt 打点时差，「2 天一催」实际 3 天；现第 0 天催、第 2 天可再催）。
- announceTodayUrged 播报闸修复：当日新增「需财务关注」（无法提交/退队，statusChangedAt 记账）不再被「无催交即跳过」吞掉——当天无催交且无当日状态变化才不发卡。
- 「今日已催」卡头「延期 3 天内免催」改插值 deferDays + 可带时长表述（与 v39 私聊文案同口径）。
- .env.example NAS 三键迁小电脑实值；cron 头注释注明「默认留空=不启用，注释时刻为现网配置值」。
- 测试：stub-test-invoice-urge 扩到 parseDeferDays ×16 + 48h 边界 + 第 1 天 hold + 播报闸正反用例，全绿。

### v41 · 2026-09-19 · 随本提交落地 · chore

**npm test 与 push.js 闸门同源（R27）**

- package.json `test` 由 `echo "Error: no test specified"` 占位符改为与 push.js 测试闸门完全相同的清单（`node --check src/index.js && node --check src/services/chatService.js && node scripts/test-invoice-urge.js`）——此前直接 `npm test` 得到误导输出，与 README「测试」节口径脱节（09-18 全量 debug 批观察项 R27）。
- 纯元数据批，无行为改动；npm test 实跑验证全绿。

## v42 · 2026-09-20 · 随本提交落地 · fix

**全量 debug 批：催发票回复轮询 230001 根因修复 + 分页补齐**

- **P1 · 回复轮询 230001 根因修复**：`listChatMessages` 把毫秒 `lastReadTime` 直接当 `GET /im/v1/messages` 的 `start_time` 传且不传 `end_time`——该接口查询参数是**秒级**（响应体 `create_time` 才是毫秒），13 位毫秒被解释为「未来」，end 缺省小于 start → 230001。凡成功私聊催过一次的用户回复轮询必失败：用户回「延期/无法提交」永远不被识别，延期者被反复私聊到催满、`lastReadTime` 永不推进。现 `start_time=秒(since/1000)` + 显式 `end_time=秒(now)`，客户端毫秒过滤口径不变。此病自催发票私聊上线起存在（v40 修的是同模块另外三处，桩测试从未执行过该路径所以漏网）。
- **分页补齐**：①会话消息拉取补 `has_more/page_token` 循环（原 page_size=50 一页，未读超 50 条时延期识别按天拖沓）；②`contacts.listActiveOpenIds` 部门列表补翻页（原单页 50，组织超 50 部门时漏人 → 误标 resigned 持久化停催且无法自愈）。
- **桩测试 230001 回归锁**：`invoiceUrgeService` 改经 `client.requestAPI` 模块引用以便打桩；新增场景断言 start_time/end_time 均为 10 位秒级且 end≥start。全绿。

### v43 · 2026-09-24 · 432e8a0 · fix

**事件端点 fail-closed + auth 废除 ?token=（全仓复查批，附 README 回填）**

- 提交说明：fix: /api/feishu/event fail-closed（同 ticket-bot 口径）+ auth 废除 ?token=
- src/index.js：/api/feishu/event 原 fail-open（token 未配置即跳过校验），补「未配置 FEISHU_VERIFICATION_TOKEN 一律 403 拒绝 im.message.receive_v1 帧」；本仓该端点仅调试用消息处理消费，现网 .env 已配 token，行为无实际变化。
- src/auth.js：删除 req.query.token 回退（R10② 同口径，token 会进访问/代理日志）。
- 随本提交入库：README 部署路径 /opt/ → /c/qianli/opt/（09-22 遗留文档批）。
- 测试：node --check ×2 + 催发票桩全套通过。

### v44 · 2026-09-24 · 随本提交落地 · feat

**发票图像 OCR 转录（飞书免费 OCR + 字段提取规则引擎 + 定制窗口热改）**

- 提交说明：feat: 发票图像 OCR 转录——飞书免费 OCR+字段规则引擎+定制窗口热改+桩测试
- **引擎选型**：飞书开放平台「识别图片中的文字」（`POST /open-apis/optical_char_recognition/v1/image/basic_recognize`），**免费**（官方 API 清单 chargingMethod=none，单租户 20 QPS，图片 <5MB）；发票图下载自飞书消息、识别在飞书侧完成，数据不经第三方，图片不落盘（内存直传）、转录结果不持久化。飞书 OCR 返回按区域分段文本但无坐标，「某些区域转录」用可配置字段规则在分段上实现（anchor 标签锚点 same/next/same_or_next + occurrence 区分买方/卖方同标签；regex 取捕获组）。内置默认规则：发票号码/开票日期/买卖方名称与税号/价税合计大写+小写。
- **新增 src/services/ocrService.js**：`recognizeBuffer`（base64 调 OCR，非 0 错误码如实透出、超限前置拒绝不发请求）、`transcribe`（message 入口=downloadImage+OCR；base64 入口直连；组装 segments/fullText/fields/misses/meta）、`extractFields` 纯函数规则引擎、规则持久化 `.ocr-fields.local.json`（首次种子落盘，`setFieldRules` 整表校验替换即时生效，`resetFieldRules` 回内置默认）。
- **client.js**：+`downloadImage`（duty-bot v28 同款：用户图片必须走消息资源接口 `/im/v1/messages/:id/resources/:file_key`，走 `/im/v1/images` 对用户图片报 234001；需 `im:resource` 权限）；`requestAPI` 加 `opts.timeoutMs`（OCR 大 base64 体用 30s，默认仍 15s，向后兼容）。
- **index.js 端点**：`POST /api/ocr/transcribe`（requireApiToken；`{messageId, imageKey}` 或 `{imageBase64}`；OCR_ENABLED=false 时 503）、`GET /api/ocr/fields`（只读窗口）、`POST /api/ocr/fields`（热改，requireApiToken，action=set/reset）；`GET /api/approval/policy` 增 `ocr` 段（engine/enabled/fieldCount/fields 清单）。
- **config/.env.example**：`OCR_ENABLED`（默认开）、`OCR_TIMEOUT_MS`（默认 30000）、`OCR_MAX_IMAGE_BYTES`（默认 5MB）、`OCR_FIELDS_FILE`（默认项目内 `.ocr-fields.local.json`，生产应配项目外——SFTP 部署清目录；push.js 打包排除清单同步加该文件，防「本地种子覆盖部署目标运行时规则」）。
- **桩测试 scripts/stub-test-ocr.js**（并入 npm test 与 push.js 闸门）：validateRules 非法形态 ×7、extractFields（三种 take/occurrence 第 N 命中/regex 捕获组与整匹配/全未命中 misses）、OCR 调用契约（路径/base64 往返/timeoutMs 透传/错误码透出/空与超限拒绝不发请求/空识别报错）、transcribe 双入口与参数校验、规则窗口热改与落盘（校验失败不丢生效规则）、端点 403 鉴权/200 链路/500 错误透出/503 开关/policy ocr 段。**take=same 误跨段回落 bug 由本套件抓出后修复**（stub 先行红绿流程）。
- **权限（后台待开通）**：`im:resource`（获取与上传图片或资源）、`optical_char_recognition`（图片识别，高级权限）；feishu-permissions.json/.txt 与 README 权限节同步。开通前调用 OCR 会报错。
- **接入状态**：本期只落服务端能力（HTTP 端点 + service），消息侧入口（私聊回传识别/审批群交互）待需求方定接口形态后另批接入；真实票据分段形态联调后可经 `/api/ocr/fields` 热改规则。
- 测试：npm test 全绿（node --check ×3 + 催发票桩全套 + OCR 桩全套）。

### v45 · 2026-09-25 · 随本提交落地 · feat

**发票采集全链路 + 报销批次三件套（对接重庆大学财务/小翼Plus 流程，hub 同批联动）**

- 提交说明：feat: 发票采集全链路(私聊/催办回票+三通道识别+双闸查重+金额归类+采集台账)+报销批次三件套(自动拟批/锁定/打印PDF/BOM)+存量回溯
- **队员侧交票（减负：干掉「修改审批」交票）**：队员私聊机器人（或催发票私聊直接回图）发 发票 PDF/二维码截图/拍照 → `invoiceParser` 三通道识别（数电票 PDF 文本层直读 > 发票二维码解码（与重大小翼Plus 扫码同源）> OCR 兜底，`looksLikeInvoiceText` 特征词判定非发票图静默忽略不打回）→ 校验闸：查重双闸（发票号精确+日期/金额/销售方三元组近似）→ 抬头校验（`INVOICE_ALLOWED_BUYERS`「名称|税号」可多套，不配只记录）→ 金额归类匹配（精确唯一自动归；名下唯一候选直接归由金额比对闸 ±5%/¥10 兜底标「金额不符」；多候选转财务人工；**候选排除采集台账已收录申请——「发票/补交发票/采集台账」三口径等价的函数级落地**，修连续交多张票时旧记录干扰归类）→ 落「发票采集」表（真源）+回写审批表「补交发票」附件栏（镜像，先读后 append+按记录串行锁防丢图）→ 私聊回执核对单/打回提醒（带缺失要素与重发指引）。
- **hub 同批联动**（pm-robot chatService）：p2p 图片/文件消息 fire-and-forget 转发 approval-bot `POST /api/invoice/collect`（X-API-Token，usageReport 同源 token）；值日照片线照旧，两条线靠「特征词静默」互不干扰。
- **催办闭环**：`invoiceUrgeService` 回复轮询扩展 image/file 消息 → 走采集链路；采集成功→补交发票栏回写→下轮催办名单自动排除（`getOverdueInvoices`/`getFinanceFollowUp` 并入采集台账口径，fail-open：采集表未配置退回两栏判断不崩）。
- **财务三件套（/approval-batch 指令）**：`preview` 票池按项目分组拟批建议；`lock <批次号> [项目]` 锁定（批次号沿用财务既有命名 27备赛N×X，回写采集表「批次」+审批表「报销单」栏，**锁定后顺序不可变、迟到票进下一批**）；`submit/paid/reject <批次号>` 状态流转。锁定即自动生成 ②打印件 PDF（A4 竖版一页两票、严格按录入顺序，pdf-lib；原件缺失生成 ASCII 占位页——pdf-lib 内置字体无中文）③BOM xlsx（exceljs，申请/物资/型号/金额/发票/校验状态+合计），均落「报销批次」表附件。批次状态机 拟批→已锁定→已提交→已到账/已退回。
- **存量回溯**：`POST /api/invoice/backfill`（X-API-Token）——审批表已交票经 SourceID→`GET /approval/v4/instances/:id` 附件引用→`downloadApprovalFile` 探测式下载（两个候选路径，**飞书各文档源对下载路径表述不一，首次运行即验证，路径有变改 client.js 候选清单**）→识别回填采集表；历史「报销单」批次值同步到采集表（历史批次只记录不重建状态机）。
- **播报增强**：周报卡新增「报销台账」段（票池待归集张数/金额+各状态批次汇总；采集表未配置降级跳过）。
- **新表**：审批 base 下「发票采集」「报销批次」（`scripts/create-collect-tables.js` 幂等建表，表 ID 配 `BITABLE_COLLECT_TABLE_ID`/`BITABLE_BATCH_TABLE_ID`）。**采集表为唯一真源，补交发票栏为镜像**（曼波确认：修改审批仅一次机会、队员交票后不再改审批，镜像覆盖风险可忽略）。
- **依赖新增（全免费 npm）**：sharp/jsqr（二维码解码）、pdf-parse（数电票 PDF 文本）、pdf-lib（打印件排版）、exceljs（BOM）。**权限新增（后台待开通）**：`approval:approval:readonly`（存量回溯）、`drive:drive`（附件转存/打印件/BOM 落表）。
- **桩测试** `scripts/stub-test-invoice-collect.js`（并入 npm test 与 push 闸门）：解析器（数电票/老票文本、QR 两代格式、特征词）、金额归类四场景、抬头三态、采集链路（收录+镜像+查重双闸+非发票静默+缺要素打回+金额不符）、三口径等价与 fail-open、拟批/锁定/状态流转、端点鉴权 403/400/200/503。**测试先行抓出三处实现缺陷并修复**：take=same 式跨段吞税号、PDF 排版下半页 y 坐标错位、addPage 参数形态错误。
- 测试：npm test 全绿（node --check ×7 + 催发票桩 + OCR 桩 + 采集桩全套）。

### v46 · 2026-09-25 · 随本提交落地 · fix

**全量开发复查修复批 + OCR 兼容性演练（演练抓出 pdf-parse v2 API 断裂）**

- 提交说明：fix: 全量复查修复批——近似查重日期毫秒口径/PDF失败改打回/任意QR不触发打回/镜像回写防整列覆盖/lockBatch先建批次/查重加锁+抬头校验配置+演练脚本
- **独立复查战果（P1×6 全修）**：①近似查重闸恒不命中——采集表「开票日期」是毫秒而比对串是 'YYYY-MM-DD'，collectStore.findBySimilarity 改毫秒比对；②PDF 识别失败被静默忽略（按指引转发 PDF 的队员丢票无感知）→ PDF 失败分支置 looksLikeInvoice:true 走打回；③`looksLikeInvoice: like || true` 恒真——任意二维码（微信码/付款码）截图会被误打回，parseQrPayload 增加 invoiceShape（发票数字段形状判定），仅形似发票码才触发打回；④镜像回写裸 requestAPI GET 不校验业务码，读失败时 PUT 以空列覆盖「补交发票」栏 → 改用带 code 校验的 bitableApi.getRecord；⑤lockBatch 半途失败死局（票已出池、批次表无记录）→ 先建批次记录再打标，失败可 regen 自愈；⑥查重/落表与 lock 的 TOCTOU → 按发票号/批次号互斥锁。
- **P2 系列同批**：hub 转发超时 15s→60s（正常慢识别被误报失败）；双入口碰同一消息的重复「疑似重复」回执改静默（本人 24h 内）；collectFromMessage 补写「金额差」字段（与 backfill 口径统一）；「金额差」两入口统一；日期解析钳制（19 月不落库）；/approval-batch reject 退回票回池（清批次标记）；新增 regen 子指令（打印件/BOM 失败自愈）；backfill 校验状态按金额容差不再恒「通过」；express body limit 2mb→10mb（transcribe 直传 base64 被 2mb 卡）；/api/invoice/collect 移除 OCR_ENABLED 一刀切（QR/PDF 主通道不依赖 OCR，503 只管 /api/ocr/*）；端点服务端失败补队员私聊回执；QR 大图缩放取 sharp 实际输出尺寸。
- **OCR 兼容性演练（scripts/drill-ocr-compat.js，12/12 通过）**：真发票 QR（数电票/老票）经 jsQR 图片全链路解码、非发票 QR 不误判、PDF 文本层、OCR 噪声变体（全角/半角冒号、标签换行、买方卖方同段混排、千分位金额）、特征词静默判定、两票一页打印件 PDF 几何验证。**演练抓出 pdf-parse v2.4.5 API 断裂**（v1 函数调用已废弃 → `new PDFParse({data}).getText()`），修复后 PDF 通道真跑通过。
- **在线真机演练（scripts/drill-online.js）**：health/policy/fields/403 负例/collect 缺参全过；**transcribe 真调 404**——路径与官方 OpenAPI 一致，判定为「图片识别」权限未开通时网关即 404，待权限开通+应用发布后复测；**backfill 实测表格 SourceID 调实例详情报 1390003**（SourceID 是飞书内部复合串非 instance_id）→ backfill 重构为 APPROVAL_CODE 驱动（批量拉实例→详情附件→同人±3天窗+金额精确匹配回填），code 从审批管理后台获取配 .env，未配置返回 400 指引。
- **抬头校验配置落地**：INVOICE_ALLOWED_BUYERS=重庆大学|12100000400002697C（地址/开户行/账号留档 .env 注释）。
- 测试：npm test 全绿（node --check ×7 + 催发票桩 + OCR 桩 + 采集桩全套，新增近似查重毫秒口径/静默重复/PDF 打回/invoiceShape/金额差/503 收窄断言）。

### v47 · 2026-09-25 · 随本提交落地 · docs

**《财务协作指南》——面向财务同学的人机协作手册**

- 提交说明：docs: 财务人机协作指南(队员交票/三件套流程/例外处理/FAQ/边界)
- 面向财务同学的实战手册，以工作流为主线：人机分工总览表 → 平时收票（全自动+四类例外处理表）→ 报销三件套四步（拟批/锁定/小翼Plus 录入/submit-paid-reject）→ 台账与周报 → 五条 FAQ → 机器人边界（学校系统操作与最终核对责任在人）。
- 随批同步：桌面《机器人总成使用指南.html》财务卡片补发票直交/三件套/台账能力与周报台账段表述。
- 纯文档批，无行为改动；npm test 闸门照跑全绿。

## v48 · 2026-09-25 · `24617de` · fix+docs

**batchOverview 排序比较器修复 + 全量审查文档批**

- 提交说明：fix: /approval-batch status 排序比较器失效修复（状态机分组+组内金额降序）+ README/AGENTS 文档批
- **排序修复**：`batchOverview` 原比较器 `(a.status === b.status ? b.amount - a.amount : 0)` 对不同状态恒返回 0 等于不排序，总览分组直觉失效；改为 BATCH_STATUS 状态机先后分组（拟批→已锁定→已提交→已到账→已退回，未知状态排最后）、组内金额降序。
- **文档批（全量审查对齐，v45-v47 文档欠账收口）**：README 补 `/approval-batch regen` 子指令（v46 P2-5）、API 表 test-* 三行补 X-API-Token 标注、每日提醒注明「代码默认留空=不启用」、backfill 前置 APPROVAL_CODE（未配置按设计返 400）、项目结构补 v44-v46 五个新脚本与财务协作指南；AGENTS 职能段补发票采集全链路/批次三件套（v44-v47）、express.json 表述改 10mb 现状、速览补 duty/wecom；quietHours/urgeStateStore 两处过时注释修正（/api/broadcast→/api/bot/test-*、NAS→部署目标）。
- **测试**：npm test 全链过（语法检查×7 + test-invoice-urge + stub-test-ocr + stub-test-invoice-collect）；排序为纯展示层修复，桩无新断言（batchOverview 不在桩覆盖面，行为人工核对）。

## v49 · 2026-09-25 · 随本提交落地 · feat

**报销交付包：物料清单（校格式）+ 投递底单 + 审批群「接取」领取（照财务《物料清单》模板与学校投递单实样）**

- 提交说明：feat: 报销交付包——校格式物料清单+投递底单生成、审批群「接取」领取、paid 归档名建议
- **交付包④物料清单（校格式）**：`uploadBatchMaterialList` 严格复刻财务《物料清单》模板排版（Sheet1/A1:E1 标题合并/序号/项目/金额/用途/采购类型/总金额 SUM 公式/制单人），「项目」列=票面**开票内容**；`invoiceParser` 新增 `extractInvoiceContent`（星号分类抽取，全角＊归一化、行尾数量/金额剥离，多行货物取第一行，QR 通道无此信息）→ 采集表新列「开票内容」；纯 QR 票缺开票内容 → 单元格留空**标黄**（ExcelJS fill 必须带 `type:'pattern'` 否则写文件静默丢填充——本批踩坑）。
- **交付包⑤投递底单**：`uploadBatchDeliverySheet` 照学校「智能财务服务大厅投递单」字段全预填（投递号/公章/认证状态留空；报销人三件套/项目编号·名称·部门·负责人/摘要/费用项/申请总金额+大写金额/转卡收款人/电子发票明细），缺失配置标黄；新增 `utils/cny.js`（`numToCnyUpper` 大写金额 237.04→贰佰叁拾柒圆零肆分、`numToCnOrdinal` 中文序号 24→二十四，各 10+ 用例桩断言）。
- **摘要/笔序自动拼装**：`composeSummary`（`机甲大师实验室-27赛季-项目-用途-材料费-第N笔`，实样段序）+ `nextProjectOrdinal`（同项目批次数+1）；lock 新参数 `用途=/费用项=/采购类型=`（覆盖 `.env` 默认），摘要/用途/笔序/费用项/采购类型落批次表；`regen` 全部四件重生成（元数据从批次记录读回）。
- **「接取」领取**：锁定后 `buildDeliveryCard` 交付卡发审批群（四附件清单+摘要复制段+异常/标黄提示+接取指引；人工锁定触发的直接回路，即时发送不接静默闸门，同 /approval-urge 手动路径口径）；`claimBatch` 登记批次「接取人/接取时间」（不带批次号=接最近锁定的未接取批次；重复接取幂等、他人已接取报错、非已锁定拒绝）；hub v115 转发裸词并透传 senderName/senderId（`/api/chat/command` 入参扩展，向后兼容）；`paid` 回执附归档文件夹名建议 `YYYYMMDD-项目-用途-第N笔-金额`（实样 `20260920-对抗赛-飞镖-第二十四笔-237.04`）。
- **配套**：`create-collect-tables.js` 补 10 列（采集表「开票内容」；批次表 摘要/用途/笔序/费用项/采购类型/接取人/接取时间/物料清单/投递底单）**已对生产 base 执行完成**；`.env.example` + 本地 `.env` 补 `BATCH_*`/`CQ_*` 配置（值取自实样投递单：报销人贺韵洁/项目编号 02520011130031/农行卡等，敏感键只存 .env 随 push 下发）。
- 测试：`npm test` 全绿（node --check ×8 + 催发票桩 + OCR 桩 + 采集桩 + 新增 `stub-test-delivery.js`：大写金额/序号/摘要/归档名/两生成器读回断言（含标黄 fill/合并/SUM 公式）/claimBatch 状态机；采集桩补开票内容抽取与落表、lock 四附件/摘要/笔序断言）。
- 文档：README §六/§七/§八/§十、财务协作指南（分工表/第1-3步）、本 AGENTS、registry、桌面 HTML 财务卡、hub v115（接取转发）联动。
- 部署状态：代码与文档随本提交入库；**部署待笔记本回实验室网段后 `npm run push` 补上**（下一批回填哈希）。

## v50 · 2026-09-25 · `d0331bd` · feat

**报销台账电子表格同步（《2027年千里团队报销台账》submit 追加行 / paid·reject 按摘要回填）**

- 提交说明：feat: 报销台账电子表格同步——submit 追加行、paid/reject 摘要匹配回填、ledger 子指令手动补
- 曼波给台账表（`LEDGER_SPREADSHEET_TOKEN=Y4AXsvHsnhBuvHto1thcWyEKnwh`）：列结构照实表 A..M（序号/投递单号/报销摘要/报销金额/项目编号/支付方式/收款方/收款账号/经办人/申请日期/投递日期/入账日期/状态），日期写 'YYYY/M/D' 字符串与人工风格一致，状态沿用财务词表「已提交至中心」起步、机器人侧「已到账/已退回」。
- `ledgerSheetService`：`resolveSheet`（LEDGER_SHEET_ID 可指定，默认首工作表）+ `syncOnSubmit`（幂等追加——摘要已存在跳过，仅投递单号留空时补填；序号=上一行+1；收款方/收款账号回退 CQ_* 报销人配置，批次记录优先；经办人=接取人回退报销人）+ `syncOnStatus`（paid 回填入账日期+已到账 / reject 标记已退回，**按批次摘要精确等值匹配**，摘要含「第N笔」唯一；not_found 如实上报绝不误改财务手填的行；no_summary（旧批次）跳过）。
- 指令接线：`submit <批次号> [投递单号]`（投递号纯数字写数值同实表）、`paid`/`reject` 自动同步（`syncLedgerQuietly` 写失败不阻断状态流转，回执如实提示可 `ledger` 重试）；新增 `/approval-batch ledger <批次号> [投递单号]` 手动补同步；lock 新参数 `收款方=/收款账号=`（批次表新列，已对生产 base 执行迁移）。
- 权限：写电子表格经临时表建→写→删全链验证（drive 权限覆盖，临时表已删）。
- 测试：`npm test` 全绿（新增 `stub-test-ledger.js`：追加行 13 列逐格断言/幂等/投递单号补填/收款方覆盖与回退/paid·reject 回填/not_found 不误写/no_summary/disabled；`stub-test-delivery` 基线修正——CQ_* 断言固定为「未配置」基线，不再受真实 .env 实值影响）。
- 文档：README §七/§八/§十、财务协作指南（第3步/台账与周报）、本 AGENTS、registry、桌面 HTML 财务卡、.env(+example) LEDGER_* 键。
- 部署状态：与 v49 同批，**待实验室网段恢复后一次 `npm run push` 上线**（下一批回填哈希）。

## v51 · 2026-09-25 · `3507af0` · fix

**全量安全审查修复批（曼波要求「涉及钱的全量对抗性审查」后的 P0/P1 修复，审查报告见会话）**

- 提交说明：fix: 安全审查修复——回环监听、操作人实名留痕、台账并发互斥
- **#1（HIGH）回环监听**：`src/index.js` listen 显式绑 `127.0.0.1`——原全网卡监听使 31.x 网段任意主机可未鉴权调 `/api/chat/command` 篡改资金状态（假到账）/写台账/触发全量私聊。合法消费方零感知：hub 同机 `localhost:3002`、运维台 `/api/nas/api` SSH 代理本机 curl。配套：`drill-online.js` 默认目标改 localhost（演练 ssh 到目标机跑）、运维台 NET_TARGETS 摘除 3002（LAN 探测恒 ✗ 属预期，dashboard 仓同批）。故意不做成配置项——放开暴露必须改代码。
- **#2（MEDIUM）操作人实名留痕（防冒名）**：新增 `chatService.resolveOperator`——资金指令操作人以 hub 透传的 senderId（open_id）**反查通讯录实名**为准，不信自报 senderName（防「接取嫁祸/经办人冒名」）；通讯录失败 fail-open 回落自报且回执标注「未经通讯录校验」。`feishu/contacts` 新增 `listActiveUsers`（Map<open_id,姓名>，5 分钟缓存，`listActiveOpenIds` 语义不变）；`markBatch` 留痕批次表新列「最后操作人/最后操作时间」（**已对生产 base 迁移**），`status` 总览与回执显示操作人。hub v116 同批：`/approval-*` 全量（含 /help）透传 senderName/senderId，不再只「接取」带。
- **#3（MEDIUM）台账读改写互斥**：`ledgerSheetService` 按 spreadsheetToken 加进程内互斥（withLock 同款 promise 链）——修复并发 submit 在 readGrid await 点交错、算出同一追加行互相覆盖丢账的竞态。
- 测试：`npm test` 五套全绿；`stub-test-ledger` 新增并发互斥回归（首次读网格延迟 50ms 制造交错窗口，断言两次追加落不同行）；`stub-test-delivery` 新增 resolveOperator 四态断言（实名优先/查无此人降级/通讯录失败 fail-open/无身份不编造）+ markBatch 留痕与无身份不覆盖断言。
- 部署状态：与 v49/v50 同批，待实验室网段恢复后一次 `npm run push` 上线（下一批回填哈希）。审查报告其余管理项（token 拆分/webhook 签名/台账对账/审批 base 权限盘点等）按清单排期，见顶层 DEVLOG v109。

## v52 · 2026-09-25 · `a1fe3ba` · docs

**《财务协作指南》全文连贯性梳理（曼波点名更新）**

- 提交说明：docs: 财务协作指南全文梳理——总账落点/交付包流程改名/收款方参数/台账 FAQ/边界节
- v46 成文的框架配 v49-v51 的新功能，此前三批都是打补丁，本次通读全文收口：①引言「所有台账都在审批多维表格」过时 → 明确明细两表（多维表格）+ 总账（《报销台账》电子表格）双落点；②§三标题「三件套流程」→「从锁定到到账」；③§一分工表拆出「总账同步」行；④第 1 步 lock 参数补全（用途/费用项/采购类型/**收款方+收款账号**——自垫付批次务必带，默认记报销人农行卡）；⑤§四补「唯一要你动手的」投递单号回填提醒与操作留痕说明；⑥FAQ 新增 Q6（台账无行/未找到 → ledger 指令手动补）与 Q7（投递单号留空的两种补法）；⑦§六边界节补两条：台账只在生命周期点动笔且不碰手工行/不做税务查验（把关在小翼Plus 扫码）、操作人按群账号实名记录（改名片冒充无用）。
- 纯文档批，无行为改动；指南版本行对齐 v52。
- 部署状态：与 v49-v51 同批待上线。

## v53 · 2026-09-26 · `1379f0c` · fix

**七仓全量审查修复批（子代理审查+主会话甄别修复，资金路径优先）**

- 提交说明：fix: 全量审查修复——regen 排序/笔序并发锁/markBatch 状态机/操作留痕/接取互斥等
- **P1×3**：①regenerateBatchFiles 映射漏 collectedAt 致排序恒 0、regen 后打印件顺序漂移（违背「锁定后顺序不可变」）——票池/regen 映射收敛为共享 collectToItem 并补字段；②「第N笔」笔序在 per-batchNo 锁内计算，同项目并发锁定会重复笔序→台账按摘要匹配丢账——笔序+createBatch 段包 withLock('proj_<项目>') 嵌套锁；③markBatch 无状态机校验（已到账可再 reject=重复报销风险）——新增 BATCH_TRANSITIONS 合法流转表，非法流转抛错。
- **P2**：lock 操作留痕（resolveOperator→最后操作人/时间，回执带锁定人）、claimBatch 全局互斥、lock 打标失败清单暴露（回执+批次备注）、催办私聊成功处补写 user.name、backfill 时间缺失改跳过转人工、urgeStateStore 原子写（tmp+rename）、bitable listAllRecords 死参删除、/approval-help 参数补齐+去重、.env.example 旧 NAS 路径改 /c/qianli 风格、交付卡链接补租户子域（FEISHU_TENANT_BASE_URL）、readGrid 行数动态化。
- 测试：npm test 五套全绿；stub-test-delivery 新增 regen 顺序/非法流转/锁定人/打标失败/并发接取断言。
- 部署状态：与 v49-v52 同批待上线。

## v54 · 2026-09-27 · 随本提交落地 · fix

**第二轮全量对抗审查修复批（资金路径深审，对抗实验全部复现后修复）**

- 提交说明：fix: 第二轮对抗审查——票池全局锁/markBatch 互斥/reject 幂等回票/交付包收款方贯通/台账 ambiguous 等
- **P1×5**：①票池并发双批——batch_ 锁只互斥同批次号，不同批次号并发 lock 共享池各自快照双金额双张数（实验复现），lockBatch 全程加 withLock('pool')；②markBatch TOCTOU——并发 paid+reject 双成功击穿防重复报销（实验复现），全程 batch_ 锁互斥；③reject 中断卡票——逐票 catch 收集失败 + 「已退回→已退回」幂等重入继续回票 + 同循环清审批表「报销单」栏；④收款方覆盖不进投递底单（lock 收款方=/收款账号= 只进批次与台账，底单恒写默认卡=账实分离），meta 贯通 lock/regen 两路；⑤regen 金额漂移静默——重算总额与锁定值差 >0.005 时回执 ⚠️ + 批次备注（防「底单=现值、台账=快照」两套金额，财务照被改金额打款的结构洞）。
- **P2×10**：资金指令操作人白名单机制（APPROVAL_FUND_OPERATOR_IDS，留空=不限）、BOM 空校验状态改「未校验」且计入 warningCount、ledger 子指令加 submit|paid|reject 模式（补齐台账 L/M 列无指令可补救缺口）、LEDGER_SHEET_ID 分支动态行数、'/' 项目名笔序精确匹配、backfill 补锁与三元组近似闸、numToCnOrdinal >999 空串兜底、工作表名批次号消毒、金额 NaN/≤0 计入 warningCount+底单标黄、台账摘要多行 ambiguous 转人工（绝不猜行）、交付卡 stripCardInjection 消毒、千分位逗号解析、接取回执 verified 标注。
- 测试：五套全绿；stub-test-delivery/ledger 新增约 20 组断言（并发 lock 不双计/并发 paid+reject 单成功/漂移告警/ambiguous/白名单闸等）。
- 部署：与后续批一并上线；`APPROVAL_FUND_OPERATOR_IDS` 建议配置（桌面存疑清单二.2）。

## v55 · 2026-09-27 · 随本提交落地 · feat

**曼波反馈批：打印件 docx 可编辑版 + 特殊事项附页（公私属性不分明/大额票单独排纸）**

- 提交说明：feat: 打印件 docx 可编辑版 + 特殊事项附页（大额/公私属性不分明票单独排纸）
- **打印件 docx**：发票图片按录入序纵向排入 Word（`docx` 新依赖，sharp 量尺寸），「PDF 后续不好改」的解法——财务在 Word 里调/删后直接打印；PDF 原件票在 docx 里标注「版面见 PDF 版」；与 PDF 同挂「打印文件」附件。
- **特殊事项附页**：触发=价税合计 ≥ `BATCH_SPECIAL_AMOUNT`（默认 500）或审批记录「支付记录（大于800元或宣传材料需要）」/「实物佐证照片（公私属性不分明或宣传材料需要）-副本」非空（表单字段名自带触发规则，实据查询生产表确认值形态=审批管理员预览链接）。每张特殊票单独一页 A4：物资/编号/金额/发票尾号 + 触发原因 + 付款记录/实物佐证预览链接（财务有管理员权限，浏览器点开即原件；PDF 侧运行时加载系统 simhei 中文字体——pdf-lib 中文渲染解锁，docx 侧 Word 原生全支持）。pdf+docx 落批次表新列「特殊事项附页」（已对生产 base 迁移）。
- 测试：五套全绿；stub-test-delivery 新增约 10 组断言（触发判定三分支/附页 docx 解包含两条预览链接/pdf 文本层含链接/打印件 docx 图片嵌入+PDF 原件标注）。
- 部署：与待上线批一并 push；APPROVAL_CODE 配置后可升级「预览链接→实例附件图片直嵌」（设计已留位）。

## v56 · 2026-09-29 · `0a4528b` · feat

**人机制单去重「是否打印」列 + 制单金额线播报（曼波定：财务同学也在自行制报销单）**

- 审批表单选列「是否打印」（是/否，存量 140 条回填「否」，`scripts/add-print-flag-field.js` 幂等）；lock 批次自动回写批次内票对应记录=是；「是」的票不进票池/不催办（整条跳过不催制单不催转账）。
- formAlertService 初版：项目「已开发票且未制单」满 500 播报提醒（采集落库后即时+每日 10:35 兜底，24h 冷却）；夜间过静默闸。
- 部署状态：已上线（首次部署遇 NAS 不可达，git push 成功后改日 SFTP 直传完成）。

## v57 · 2026-09-29 · `1393dc2` · feat

**金额线升级自动锁定 + 扫码清单交付件 + 队员侧闭环（曼波定：财务听机器人发布报销单）**

- 自动锁定：满 500 → 自动 lockBatch（批次号 `自动-<项目>-<MMDD>`）+群发交付卡；冷却防锁失败循环。
- 扫码清单 docx：批次内全部票二维码按录入序重生成+序号+金额+尾号；采集表新列「二维码内容」存 QR 原文（parseQrPayload 保留 rawPayload），原文重生成 100% 可扫→回退解码原图→无效票红字不跳号；交付卡卡内按序内嵌全部有效二维码（`client.uploadImageToIM` 走 im/v1/images 换 image_key，bot.sendDeliveryCard 人工/自动共用）。
- reject/paid 自动私聊发起人（notifyApplicantsOfBatch 按申请聚合，幂等重入不重发，失败不阻断状态机）；周报新增「批次推进超期」段（getStaleBatches，BATCH_STALE_DAYS 默认 7）。
- 抬头校验只认重庆大学：打回提交人之外加审批群红色警报卡。
- 线上建列：采集表「二维码内容」/批次表「扫码清单」。
- 部署状态：已上线。

## v58 · 2026-09-29 · `1625a62` · feat

**自动批次改两阶段流程（曼波定：详情确认→确认生成交付件→12h 询问打印）**

- lockBatch 加 deferDelivery：自动锁定只建批+打标+群发详情卡（buildAutoLockNoticeCard 带 confirm/reject 指引），不生成交付件。
- confirmDelivery：`/approval-batch confirm` 后 regenerate 全套附件+发二维码卡开始工作；留痕 交付确认人/时间；幂等。markPrinted+`printed` 子指令：打印完成标记。
- cron 新任务 printAsk（每小时 15 分）：确认超 BATCH_PRINT_ASK_DELAY_HOURS（默认 12h）未回复打印→群发询问卡，每批只自动问一次，过静默闸顺延。批次表新增 5 列（交付确认人/时间、打印确认人/时间、打印询问时间，线上已建）。
- 部署状态：已上线；首部署暴露 `qrcode` 在 devDependencies 致 NAS `--omit=dev` 缺包崩溃（pm2 重启 61 次），`ca0bb13` 移入 dependencies 修复——**教训：新增运行时依赖必须落在 dependencies**。

## v59 · 2026-09-29 · `bda62d9` · fix

**第三轮对抗审查修复批（子代理扫边缘模块+主会话攻新功能接缝，10 修 5 记）**

- **P1**：①backfill 唯一匹配落实代码（find→filter，命中>1 转人工——同人同额多申请不再静默错配）；②指令通道零鉴权缓解 CORS 收敛 origin:false（完整修复 v61 与 hub v122 同批）。
- **P2**：催发票 lastReadTime 竞态（发送后不越过 poll 水位，回复不再永久丢失）；卡片注入统一消毒（truncate 必经口+抬头警报卡+打印询问卡过 stripCardInjection）；时区统一 UTC+8（新增 utils/time，台账日期/播报短日期/批次号 MMDD 三处收敛）。
- **接缝**：submit 流程闸（自动批次未 confirm 禁止标记已提交）；confirmDelivery 包批次锁（防并发双 regen 双卡）；交付卡二维码上限 24 张（超出扫码清单附件兜底）。
- P3：quietHours 积压原子写；backfill 重入闸（429）。
- 已知限制记录：待归类采集票与「发票」列同票理论双算（低概率提前触发）；「二维码内容」列人工可改（信任边界）；confirm/printed 无白名单（与「接取」同口径）。
- 测试：五套全绿。部署状态：已上线（CORS 收敛实测：预检响应无 ACAO 头）。

## v60 · 2026-09-29 · `ca9e9b5` · fix

**指令通道鉴权完整闭环（P1-2 第二半，hub v122 同批）**

- `/api/chat/command` 挂 `requireApiToken`（此前零鉴权信任 body 自报 senderId，本机进程/浏览器 CSRF 可伪造资金状态写台账/触发私聊）；调用方唯一=hub（含裸词「接取」），hub 侧 `handleApprovalCommand` 同批补 X-API-Token 头（hub v122 先部署），链路无断窗。运维台只 GET 只读端点不受影响；auth.js「用户可达链路不挂鉴权」历史口径废止注释更新。
- 验证：目标机本机 curl 无 token 403 / 带 token 200。

## v61 · 2026-09-29 · `9c60ca6`+`e332524` 两连 · feat

**异常票明细带审批号超链接 + OCR 抬头识别强化（曼波反馈两连）**

- **异常票明细**：collectToItem 提取审批「申请编号」Url link 与采集备注；collectAbnormalItems（lock/regen 共用）输出 批内序号/金额/尾号/状态/备注/审批号超链接；详情卡与交付卡 warning 行升级为逐张明细（上限 8 张，超出指向采集表；未关联申请如实标注），首张自动批次已实证触发（¥541.13 抬头存疑票 → 可点开 202608160002 审批页）。
- **OCR 强化**：根因=发票 QR payload 不含购买方，纯 qrcode 通道抬头字段全空，checkBuyer 把「没识别」误判成「不匹配」。①recognizeInvoice 图片分支：QR 命中但缺抬头时继续跑 OCR 补抬头（QR 精确要素优先，补到 source=qrcode+ocr；补不到带「人工核对」warning 照常收票）；②checkBuyer 区分：抬头字段全空=「待人工」（识别渠道限制），「抬头存疑」只留给识别出但真不匹配的票。
- 测试：五套全绿；stub 新增 真二维码图（qrcode 库生成）走完整解码链的合并断言（stub tryQrChannel 无效——模块内部直引，教训记录）；checkBuyer 空字段=待人工断言。

## v62 · 2026-09-29 · `0ce1d2f` · fix

**摘要段序/用途默认 + 笔序接财务全局进度（曼波核对首张自动批次反馈）**

- **段序**：composeSummary 从 [prefix,season,项目,用途,材料费] 改为 [prefix,season,**用途,项目**,材料费]——对齐财务实样「…27赛季-对抗赛-飞镖机器人-材料费-第二十四笔」（台账真实行实锤段序）；此前项目名占用途位造成「步兵机器人-步兵机器人」重复段。
- **用途默认**：lock 未传 用途= 时从「=项目名」改为 BATCH_DEFAULT_PURPOSE（默认「对抗赛」），人工/自动锁定共用。
- **笔序**：nextProjectOrdinal 从「本项目机器人批次数+1」（自动批次恒第一笔）改为 **max(台账摘要列解析的全局最大「第X笔」, BATCH_ORDINAL_BASE 基数) + 1**——财务笔序是全局递增且台账常滞后（口供 30 笔时台账仅录 25，基数=进度下限）；新增 utils/cny.cnOrdinalToNum 中文序号反解析（二十四→24，简繁容错）；台账与基数都不可用才回落本地计数。
- **线上修正**：自动-步兵机器人-0929 摘要改「机甲大师实验室-27赛季-对抗赛-步兵机器人-材料费-第三十一笔」、笔序 31、用途 对抗赛（未 confirm 未生成交付件，改字段即可，confirm 后 regen 用新值）。
- 测试：五套全绿；新增 笔序接台账断言（台账 25→26、基数 30→31）+ 摘要段序断言；stub 环境 ordinalBase 归零（.env 生产值不进断言）。

## v63 · 2026-09-29 · `dca5628` · fix

**第四轮对抗审查修复批（子代理攻新代码面 + 主会话攻接缝，13 修）**

- **P1×2（都是「链路断了但测试全绿」的静默失效）**：①qrPayload 层级错位——识别结果顶层字段被当 fields 成员读，「二维码内容」列从未写入、扫码清单原文重生成整条链路空转（建列成了死列）；改读 result.qrPayload + 落库后列非空的端到端回归锁（stub 意识到 stub tryQrChannel 无效改用真二维码图）。②reject 回票不清「是否打印=是」——退回的票被票池/催办/金额线三处过滤永久隐身且 reject 终态无自愈；reject 分支随「报销单」一并清标记。
- **P2×5**：regen 加批次锁（拆 doRegenerateBatchFiles 无锁内核防 confirm 自死锁；confirm 幂等补扫码清单缺失检测防半截生成）；QRCode.toBuffer 容错（超长 payload 单票降级不炸整批清单）；两处卡片 batchNo 消毒（自动批次号含项目段，与打印询问卡口径拉齐）+ 上传文件名 batchNoFileSafe + applyLink 协议白名单；nextProjectOrdinal readGrid 上限 1000→5000（台账增长超限后笔序倒退撞摘要）；票池过滤非「已通过」申请的票（撤回/拒绝申请的票不得自动锁进付款批次）。
- **主会话自查×2**：formAlertService 跳过「未归类」项目（未归类票满 500 会自动锁出无主批次）与「票池 0 张」的补充口径-only 项目（lockBatch 必抛且无冷却无限重试）；red 警报触发条件改看 buyerCheck（金额不符优先级压过抬头存疑时警报不再被吞）。
- **P3×4**：fmtDateMs/buildArchiveFolderName 时区统一 UTC+8（P2-3 漏网）；test-form-alert 手动触发路由；状态文件损坏改名备份（urgeStateStore/formAlertService）；withLock Map settle 后清理（只增不删内存爬升）。
- **测试纪律教训**：本轮暴露 delivery 套件自 v57（sendDeliveryCard 上线）起就没跑过全绿——sendDeliveryCard 模块内直引 sendMessage 绕过 stub，**测试交付卡一直在偷偷发往真实 webhook**（tryQrChannel 同款直引陷阱第二次踩）；修复走 module.exports 引用，个人测试命令的 grep 筛选把 ❌ 行滤掉了（tail -1 只看最后一行）导致多轮带病运行——已改为跑完整输出。五套全绿（delivery 补 台账桩/基数归零/回写断言更新/无交付件 submit 闸断言）。

## v64 · 2026-09-30 · `3e56185` · feat

**群播报当日量熔断 + pm2 日志时间戳（曼波问「群里自动发送这么多是否失控」的加固批）**

- 背景：排查确认无失控（自动锁定仅 1 次、打印询问 0 条、周报/今日已催均为既定节奏；pm2 日志 append 无时间戳造成「连发」观感），但失控防线值得前置。
- **播报熔断**：新增 utils/broadcastQuota——bot.js 四个群播出口（webhook 卡/文、IM 卡/文；私聊不计）发送前按「类型 key（标题去 emoji 前 10 字，同源卡归并）×上海日历日」计数，超 BROADCAST_DAILY_QUOTA（默认 3 张/类型/天）拒发并在 error 日志告警；当天首次熔断发一张独立「🛑 自动播报已熔断」红卡（自身限 1 张/天）。计数 JSON 原子写持久化（BROADCAST_QUOTA_FILE 可配项目外）。
- **pm2 --time**：push.js 重启命令加 --time，日志带时间戳前缀——以后「群里某时刻发了什么」可按时间线秒查。
- 测试：五套全绿；熔断单元断言（额度内放行/超限拒发/emoji 归并/异类型独立计数）。

## v65 · 2026-09-30 · `a313f81` · fix

**卡片「报销批次表」链接补 view 参数（曼波反馈打不开）**

- 排查结论：链接本身有效（302→登录后可达）、链接分享已开 tenant_readable、table id 与 API 表清单一致——权限与 URL 结构均无问题。
- 加固：两处卡片链接带 `&view=` 默认视图（views API 实取，部分客户端缺视图参数导航异常）；新增 `scripts/ensure-base-link-share.js`（链接分享幂等检查/设置脚本，本次实测已开）。

## v66 · 2026-09-29 · `973f089` · fix（补记：实际时间介于 v58/v59 之间，系漏记补登，版本号按文末追加惯例不回插）

**金额线落实「发票/补交发票」两列等效口径（曼波 2026-09-29 定）**

- 新增 `getUnbatchedInvoicedByProject`：审批表维度补算「已通过+活跃+发票列或补交发票列任一有票+报销单空+是否打印≠是+无采集票」的记录金额（申请总金额近似），与票池（采集表票面金额）按项目合并——审批时直接附票未走采集的记录不再漏算。
- 触发金额含补充口径；补充笔数在详情卡如实提示（无票面图片进不了打印批，回溯采集后自动并入后续批次）；dry-run 验证统计 1→3 项、触发判定不变。催发票/催办原本就走 hasInvoiceSubmitted 两列等效，无需改动。

## v67 · 2026-10-04 · 随本提交落地 · fix

**小时级回复轮询 + 轮询互斥 + 部署后健康检查（陈方硕延期反馈批）**

- 排查结论（曼波 2026-10-04 两问）：①陈方硕「延期7天」回复识别链路本身正常（dry-run 实测 deferred:2），坏在体验——回复轮询只挂在每日 10:30 催办轮（回复后最长 18h 无确认），叠加 hub 对私聊回复回欢迎语（用户视角=没听懂；hub 侧同批静默让位，hub v123）；②「财务助手没有一次生效制作报销单」非触发链路 bug——制单金额线票池自 09-29 首单后为空（dry-run checked:0，无未制单发票可锁），当时超期 7 条均未交票；
- 附带定罪一段历史：目标机 node_modules 半残（qrcode 缺失）曾致进程 crash 循环 44 次（错误日志止于 10-03 16:23，与 10-03 目标机断电 + RTC 停摆 + NTP 校时跳变叠加），现存进程自校时后健康。防复发：**push.js 新增部署后健康检查**（重启后轮询 /api/health 至多 6 次，不就绪判部署失败退出）——「部署成功但进程起不来」从此部署期即炸；
- **小时级回复轮询**：新增 `INVOICE_REPLY_POLL_SCHEDULE`（代码默认 `0 45 * * * *`，显式空串停用）——「延期/无法提交/回票」即时处理+回执，不等每日催办轮；只发对话回执不发催办，交互回路不受晚间静默限；getCronStatus 增 replyPoll 段；
- **轮询互斥**：pollAllReplies 模块级锁，小时轮询与催办轮轮询阶段撞车时后到跳过（防双回执/双采集）；
- 测试：五套全绿；test-invoice-urge 新增 互斥三断言 + 默认调度断言（第三跑保持桩离线）。

## v68 · 2026-10-07 · `5780a98` · fix

**周报「批次推进超期」段漏 require 修复 + cron 下次执行展示修正（例行状态巡检发现）**

- 巡检（曼波问运作状态）：进程 30h 无重启、六 cron 全跑、小时级回复轮询正常（监听 5 用户，延期/无法提交均 0）；10-05 18:45～10-06 00:45 六次 fetch failed 为目标机网络波动已自愈；静默积压机制复核无重复发送风险（任务名+槽位去重，冲刷重扫整个任务、markPrintAsked 闸防重）。
- **周报超期段哑弹**：broadcastService.js 调 batchService.getStaleBatches 但文件未 require——v57 上线起每周一 18:00 抛 ReferenceError 被「查询失败降级跳过」catch 吞掉，该段从未显示（10-05 18:00 错误日志实锤）。修复=try 内延迟 require（照 formAlertService 模式）。教训：降级 catch 吞一切 + 测试没覆盖该段，「测试全绿」掩盖「线上每周必炸」。stub-test-delivery 补端到端回归（stub 超期批次→dry-run 周报→断言卡片含超期段/批次号/接取人）。
- **cron 下次执行展示**：getNextExecutionTime 把 6 段 cron 的小时位 '*' parseInt 成 NaN→静默落 0 点，每小时任务（printAsk/replyPoll）显示成「明天 00:15/00:45」。修复=小时位通配展开为每小时、分/秒域列表或通配显性「未知」、新增 now 注入参数（断言确定性）；导出供测试。上线实测 cron-status 恢复「今天 10:15/09:45」。
- 测试：五套全绿（完整输出核验，无 grep 筛选）。
- 部署：已上线（目标机拉 GitHub 不通自动走 SFTP 直传 fallback；健康检查第 3 次通过）。⚠️ 部署 commit `3aef361` 混入并行会话的 NAS_*→DEPLOY_* 命名迁移半成品（.env.example/push.js）；README/src/index.js/.env 的改名当时未提交——部署本身不受影响（.env 上传于改名落盘前），待改名会话整批完成后归位。
- **金额线现状（曼波问）**：dry-run `checked:0`——票池为空，无「已开发票且未制单」可锁，与 v67 结论一致（09-29 首单 自动-步兵机器人-0929 之后无新票进池，超期未交票的记录走催发票私聊，票不回来金额线就无事可做）。触发链路本身健康（本次 dry-run 成功执行=链路通）。

## v69 · 2026-10-07 · 随本提交落地 · chore

**NAS_*→DEPLOY_* 连接键改名收口批（旧 NAS 残留清理，曼波定）**

- 背景：2026-10-07 旧 NAS（qianli-NAS 192.168.31.153）实测探查——机器人零在跑（pm2 空、`pm2-qianli` disabled、docker 空），残留 cron（campus-keepalive/snapshot-data）已注释停用（原样备份在其 `/home/qianli/backups/crontab.bak-20261007`）。曼波令：全工作区 NAS 命名残留修正防误导。
- 本仓收口：README 部署节/安全节键名与 `/api/nas/api`→`/api/deploy/api` 口径、src/index.js 合法消费方注释、AGENTS.md 部署行、本地 .env 键 NAS_*→DEPLOY_*（push 时覆盖部署目标同批生效）；v68 混入的 push.js/.env.example 半成品就此归位。
- 不影响运行时行为：服务进程不消费部署连接键，改名只涉部署链路与文档；历史 DEVLOG/事故记录保持原貌。

## v70 · 2026-10-10 · <本提交哈希> · fix

全量审查修复批（quietHours 家族五仓联动）。

- **冲刷收尾竞态修复**（自 ticket-bot 09-27 同款移植）：runFlush 收尾原 saveBacklog(remaining) 覆盖整个积压文件，冲刷期间并发落盘的 gateTask 积压被静默丢——收尾前重读文件按身份键合并保存。
- **积压条目身份键唯一化**：gateTask/gatePayload 入队签发 crypto.randomUUID()，存量无 id 条目回落旧键兼容；补导出 runFlush。
- 新增 scripts/stub-test-quiet-flush.js（任务型 9 断言：冲刷期间落盘不丢/失败保留回写/同毫秒不互吞）并入 package.json test 链。
- **push.js 测试闸门对齐**：原手工清单比 npm run test 少 ledgerSheetService/cny 两个 --check 与 delivery/ledger 两套桩——闸门改跑 npm run test 单一事实来源。
- npm test 六套全过。部署状态：git 先行入库，部署因小电脑离线挂起——上线后重跑 npm run push 补部署，无新版本。

## v71 · 2026-10-12 · <本提交哈希> · fix

**交付卡二维码上传 `client is not defined` 修复 + 0929 首单补 confirm（曼波报「二维码与打印回执功能未见」排查批）**

- **双因定位**：①流程层——`自动-步兵机器人-0929` 9-29 10:35 自动锁定后**财务始终未 confirm**（批次表 交付确认人/时间 空），两阶段流程卡在第一阶段 13 天，交付件与二维码卡从未生成；贺韵洁 9-29 17:17 已接取（接取仅要求已锁定状态，两阶段间无耦合闸），接取后一直无产出可领。②代码层——补 confirm 后日志实锤 `[交付卡] 二维码 #1 上传失败（client is not defined)`：bot.js `sendDeliveryCard` 用 `client.uploadImageToIM` 但头部仅解构 `{ requestAPI }`，`client` 未定义 → ReferenceError 被单码降级 catch 吞掉（v49 交付卡内嵌二维码上线起**从未成功过**，每次都静默降级为「扫码清单附件扫码」）。修复=头部补 `const client = require('./client')`（uploadImageToIM 在 client.js 正常导出）。
- **补 confirm 操作**：曼波授权，经 SSH→`POST /api/chat/command`（X-API-Token，senderName 留痕「曼波授权补confirm(Exusiai)」）触发线上 `confirmDelivery`——交付件五件套（打印件 pdf+docx/物料清单/投递底单/扫码清单/BOM/异常票特殊附页）生成落批次表、详情卡群发；操作留痕符合资金指令留痕口径。⚠️ 运维坑：中文批次号经 SSH→远端 shell 传参会被编码损坏（`批次不存在：？？？`），body 需 base64 编码落远端临时文件再 `--data-binary @`。
- 后续动作：部署本版后对该批次执行 `/approval-batch regen 自动-步兵机器人-0929` 重新生成+发卡，验证卡内嵌二维码真实上传成功（confirm 幂等不会重发卡，regen 会）。
- 经验：与 v68 周报超期段同款模式——**降级 catch 吞 ReferenceError + 无「成功上传」断言的测试，「功能未见」13 天无人知**。异常票附页/扫码清单兜底让降级链路产出正常-looking 的卡，掩盖了主链路死亡。
- 测试：六套全绿（bot.js 头部 require 变更，stub-test-delivery 端到端过）。部署：随本提交上线（v70 一并补部署）。

## v72 · 2026-10-12 · <本提交哈希> · feat+refactor

**投递底单移除 + 锁定未确认交付提醒 + 全量审查修复批（曼波三连指令）**

- **投递底单移除**（曼波定：实际投递单由财务在学校智能财务服务大厅生成，机器人预填稿与实做流程不符）：batchService 删 uploadBatchDeliverySheet 生成器与 lock/regen 两处生成链、meta.payee/payeeAccount（批次表「收款方」字段保留——台账同步仍用）；chatService lock/regen 回执与帮助文本、bot.js 交付卡附件清单、config 注释同步；create-collect-tables.js 删字段定义；测试改负向断言（防回归）。numToCnyUpper 成无调用死代码但作为通用工具保留（测试覆盖仍在）。现网批次表「投递底单」列部署后 API 显式删除（ensureField 不会删存量列）。
- **锁定未确认交付提醒**（0929 首单卡 13 天无人 confirm 事故的流程补漏）：锁定超 `BATCH_CONFIRM_REMIND_DAYS`（默认 1 天）且无交付确认时间的批次 → cron 每小时 25 分扫（`BATCH_CONFIRM_REMIND_SCHEDULE`，过静默闸）群发黄卡引导 `/approval-batch confirm`，「确认提醒时间」列留痕每批只提醒一次。批次表加列（create-collect-tables 幂等建）。
- **全量审查（TRAE-code-review + 双子代理交叉验证，4 发现全确认全修）**：①[major] 人工 lock 批次会被误报——targets 补「无打印文件」过滤（人工批次交付件即时生成无 confirm 环节；边角：人工批次双附件全挂时命中属良性重叠，confirm 即自愈）；②[major] 播报熔断静默丢提醒——bot.sendMessage 熔断/无 webhook 静默返回 null 不抛错，原实现照写防重标致提醒永久丢失（且 ⏳ U+23F3 不在 quota keyOf 剥离区间，全部自动批次共享同一天 3 张桶），修=sent 为空跳过防重标下轮重试；既有 askPendingPrintConfirm 同款缺陷顺带修；③[minor] invoice-collect 投递底单断言改负向；④[minor] 提醒防重断言自引用改结构断言（键集/recordId/时间窗），既有 :559 空洞断言（期望值取自实际值）顺带修。
- 配置：`.env.example` 加 BATCH_CONFIRM_REMIND_DAYS/SCHEDULE（代码默认 1 天 / 0 25 * * * *，现网未配走默认）。
- 测试：六套全绿（含提醒目标筛选/防重/人工批次豁免断言）。部署后动作：跑 create-collect-tables.js 建「确认提醒时间」列 + API 删「投递底单」列 + 验证 cron 启动日志第 7 任务。

## v73 · 2026-10-12 · <本提交哈希> · fix

**物料清单口径修正 + 交付卡附件顺序 + 扫码清单篇幅（曼波实地使用反馈批）**

- **物料清单三改**：①删「采购类型」列（学校模板不需要；批次表「采购类型」元数据列保留，lock 覆盖指令不变）；②「用途」列从批次用途（如「对抗赛」）改为**该票审批记录的「项目」分类**（如「步兵机器人」——曼波：用途应从审批的项目分类来），无审批关联回落批次用途；③「项目」列 qrcode 通道票回落**审批「购买物资名称」**——0929 首单实查：该票走 qrcode 通道（二维码里没有票面文本，开票内容必然为空，非提取 bug），空着标黄不如回落队员申报的物资名。开票内容本身仍只取第一个货品（**曼波确认口径**：一张发票可能多货品，物料清单一行对应首个主要货品；中途曾误改为全量拼接，已当场撤回）。
- **交付卡附件顺序**（按使用顺序）：物料清单 → 扫码清单 → 打印文件 → 打印件 docx → BOM表 → 特殊事项附页（原：打印文件在最前、物料清单居中）。
- **扫码清单篇幅**：二维码 150→120px、格边距 120→60、标题字号 26→24——一页约 4 票提升至 6 票，多票批次纸张减 1/3；120px≈3.2cm 打印扫码可靠。
- 实地依据：下载 0929 批次实际生成的物料清单/扫码清单/打印件核对（项目列空标黄/用途=对抗赛/采购类型列在/扫码清单 150px）。
- 测试：六套全绿（物料清单断言重写：4 列结构/用途取审批项目/qrcode 票回落物资名不标黄）。

## v74 · 2026-10-12 · 随本提交落地 · chore

**wecom-attendance-bot 项目废止清理联动（顶层 v146 批）**：仅 AGENTS.md 顶层职能速览行去除 wecom-attendance-bot 段（项目整体废止，详见顶层 DEVLOG v146）。本仓代码零改动。

## v75 · 2026-10-17 · `6b93efe` · fix+feat

**backfill 全链打通（APPROVAL_CODE 配置后首战）+ 枚举三硬伤修复 + serial 精确匹配**

- **背景**：曼波「走 b」——审批管理后台取得采购流程 definitionCode 配入 .env，打通存量回溯，把「审批表单已交票、未走采集通道」的票收进采集池（此前该链路从未成功跑过）。
- **枚举三硬伤**（以已授权工单定义 code 实测校准）：① 响应字段名错——代码读 `instance_ids`，实测为 `instance_code_list`；② 时间窗单位错——代码传秒，接口吃毫秒（秒窗=1970，恒空）；③ 翻页 token 位置错——放 body 被忽略→恒返首页且 has_more 恒 true→死循环（冒烟实测撞上），正确姿势=query string。
- **枚举接口切换**：GET /approval/v4/instances → POST /instances/query（实测：跨度上限 30 天报 1390001、分页 has_more+page_token、实例摘要带 serial_id=表格「申请编号」）；匹配链升级为 serial_id 精确命中优先（编号唯一即锚定，不强制票面=申请金额），旧「同人+发起±3天窗+金额精确」保留 fallback；带 serial 但不属候选的实例跳过详情拉取（省配额）。
- **下载链适配**：实测发票控件 type=attachmentV2、value=[免登下载直链]（internal-api-drive-stream .../download/authcode?code=…，裸 GET 即得文件本体）；extractAttachmentRefs 重写（直链优先 + file_id 递归兜底）。
- **回溯落表后即时触发制单金额线检查**（过静默闸）——回溯→票池→自动锁批一条链闭环。
- **首战战绩（10-17 凌晨）**：四轮回溯累计 138 张入库（采集表 1→139）；自动锁定「自动-重装机器人-1017」（4 张）与「自动-团队建设-1017」（5 张）；重装剩余 16 张在池等 24h 冷却过后次日 10:35 兜底补批。**拆单记录**：满额即锁时该项目票未采集齐（识别问题拖慢收票），批次只锁已采集票、其余进下批——「锁定时先定向补采该项目已交票再锁」改进待曼波定夺。
- 桩测试与 .env 解耦：backfill 测试段显式暂存/清除 APPROVAL_CODE（配真 code 后该段曾真跑审批接口枚举，白烧配额且破坏 400 断言）。
- 测试：六套全绿。

## v76 · 2026-10-17 · `3d63cee` · fix

**回溯识别双修复（PDF 文本流乱序版式）**

- **问题**：批量回溯中大量「PDF 文本层识别要素不全（缺 invoiceNo）」。抽查实测根因：部分开票平台 PDF 文本流「标签先行、数值堆尾」——「发票号码：」与 20 位号码在文本中分离，标签式正则抓不到；且 RE_TOTAL_LOOSE 兜底会误抓「金额」列不含税金额（6.82 vs 价税合计 7.71）。
- **修复**：① 发票号新增「全文唯一 20 位数字」锚定（需文本含发票特征词；多个 20 位数字不锚，保守转人工）；② 价税合计新增中文大写金额锚定（「柒圆柒角壹分」后随小写 ¥7.71），插入 RE_TOTAL 与 RE_TOTAL_LOOSE 之间。
- 效果：第三轮回溯单轮收 87 张；重装机器人剩余 16 张全量入库。剩余失败 3 张（2 张扫描版 PDF 无有效文本层 + 1 张图片票 OCR 404——飞书「图片识别」权限自 v44 时代未开通，待曼波定是否开权限）。
- 测试：六套全绿（既有识别样本无回归，真实失败 PDF 复验通过：票号/日期/价税合计全对）。

## v77 · 2026-10-19 · `564d366` · fix+feat

**识别链全票覆盖（曼波「所有发票都得识别抠二维码/抠文本完成 BOM」）+ 锁定前补采机制**

- **PDF 渲染回落**：文本层识别失败的扫描版/版式异常 PDF → 页面渲染为图走二维码/OCR 通道（实测救回 2 张原判死票）。渲染实现踩坑两轮：pdf-to-img 自带 pdfjs 6.x 与 pdf-parse 5.x fake worker 冲突（"API version does not match Worker version"）→ 弃用；@napi-rs/canvas 直配 pdfjs 仍有 worker 报错 → **最终复用 pdf-parse 自带 getScreenshot**（同库同 pdfjs 源零冲突）。
- **乱序文本货品名拼接**：extractInvoiceContent 对「星号分类后按列拆行」的文本流逐行拼接纯中文行（拼到列数据/空行为止，上限 60 字）——实测「*金属制品*镀铜带焊点内」→ 完整货品名。
- **OCR 加固**：超 5MB 大图先压缩（缩放 2000px + JPEG 质量渐降，留 500KB 余量）再送飞书 OCR（此前直接拒收，7.78MB 照片票实案）；recognizeBuffer 收 Uint8Array（PDF 渲染页）先归一 Buffer（此前误报「内容为空」）。
- **二维码原文全链路**：回溯落表补写「二维码内容」（扫码清单重生成同源）；qrcode 通道无 OCR 兜底时不再落误导性失败分支（QR 三要素齐照常收票、抬头标待人工）。
- **锁定前补采**（「一个项目一单做齐」）：formAlert 待锁项目若仍有已交未采集票 → 先 backfillCollect 定向补采（onlyProjects，noFormAlert 防递归）再锁；收不全不拦锁。
- 卡文案更新（「请先发票回溯采集」已过时）。
- 测试：六套全绿；真实失败 PDF 复验（票号/日期/价税合计全对）。

## v78 · 2026-10-19 · `bab2f19` · fix

**笔序撞车修复 + v77 补部署**

- **笔序撞车（1017/1018 实案：三单摘要全为「第三十一笔」）**：台账只在 submit 时写入，nextProjectOrdinal 不算「已锁定未提交」批次 → 连续锁定重号，将来台账按摘要回填必撞行。修复=合并批次表「笔序」列已占用值取 max；存量数据校正为 31/32/33。
- 教训同 v71 交付卡 client 未定义款：**降级 catch 吞错 + 无人核对摘要**，靠曼波肉眼发现。
- v77 因部署机网络抖动未上去，本版一并补部署（生产非 git 仓库走 SFTP 直传）。

## v79 · 2026-10-19 · `6362e2e` · fix

**PDF 文本通道票补抠二维码原文（扫码清单不缺码）**：pdfText 票原图=PDF，扫码清单「回退解码原图」解不出 PDF → 缺「二维码内容」的票永远无码。recognizeInvoice 文本通道成功后补抠（renderPdfPages+tryQrChannel，失败不影响文本结果）；历史 95 张 pdfText 票一次性回填（99 待补：95 补码 / 4 跳过——跳过原因见 v87，scale 不够）。

## v80 · 2026-10-19 · `1a6722b` · fix

**打印件双修复（1018 实案：confirm 后打印文件/清单全空白）**

- **打印 PDF 从未成功过（含 PDF 票的批次）**：pdf-lib 1.17 drawPage 只接受 embedPage 产物，代码直接传 copyPages 的 PDFPage → 抛 "must be of type PDFEmbeddedPage, actually NaN" 被降级 catch 吞（此前批次全是图片票未暴露）。修=embedPage 后按 embedded.width/height 排版。
- **打印件 docx 空白**：PDF 票在 docx 只写「版面见打印件 PDF 版」一行，而 PDF 版又没生成 → 两头空。修=PDF 票面渲染成图嵌入（渲染失败才回落说明行）。
- 1018 交付件已 regen：PDF 8 页 2.2MB / docx 2.27MB / 扫码清单 16 码。
- 同款教训第三起：**吞错 catch 掩盖主链路死亡**（v71 二维码、v78 笔序、本版打印）。

## v81 · 2026-10-19 · `7d82c35` · fix

**票池排除「关联审批记录已有报销单（含历史人工单）」的票**：财务群反馈「两笔单子在表格里不见了」实查=学校系统扫码报「发票被<陈**20256008>已入库」（重复入库被校验拦下），且财务已批量补标历史单号——其票仍在采集池，会被锁进新批次二次报销。修=collectToItem 增 hasForm，票池过滤（reject 回滚场景不受影响：reject 先清「报销单」再回池）。本次 7 张已制单票自动出池。核对结论：机器人对审批表仅写 报销单/是否打印/补交发票 三字段，1018 十六票全量正确打标无漏。

## v82 · 2026-10-19 · `dd9ca1e` · feat

**报销单号命名对齐财务手工格式（曼波定「兵种按项目分组」）**：解析 33 种历史值得规则——兵种 `{赛季}{用途简称}{全局笔序}{兵种简称}{项目内笔序}`（实样 27对抗23重装4）、非兵种 `{赛季}{项目名}{项目内笔序}`（实样 27团队建设1）；BINGZHONG_SHORT 映射（重装/步兵/工程/英雄/飞镖/无人机/雷达），项目内笔序从审批表该项目历史值末位 max+1 自动续号（跳过 自动- 前缀机器值，上限护栏 200）。lockBatch 回写改用新命名；1017/1018 三批 25 条存量值批量改齐（27对抗31重装6 / 27团队建设4 / 27对抗33重装7）。

## v83 · 2026-10-19 · `9cec0dd` · feat

**物料清单恢复「采购类型」为最后一列**（v73 删除后曼波恢复需求；取值 机器人零件/耗材，批次维一值来自批次表「采购类型」元数据，lock 可 采购类型=耗材 覆盖）。1018 已重生成验列（A1:E1 合并/表头 5 列/数据行带值）。

## v84 · 2026-10-20 · `d02c758` · fix

**多票申请漏票修复（财务群实案：202610050001 挂 8 张发票机器人只交了第 1 张，重装 1017 四申请 11 张只收 4 张）**：①回溯附件上限 slice(0,3)→20；②新增 includeApplyNos（已采集申请可补收剩余票，发票号查重防重复）；③多票同申请聚合校验 reconcileApplyAmount（合计 vs 申请金额——单票逐张判定会全部误标「金额不符」）。补收 7 张全齐（8 张票面合计 ¥188.82 = 申请金额分毫不差），已并入 1017（11 张 ¥312.74），群发更正说明卡。

## v85 · 2026-10-20 · `59a0f03` 前后 · feat

**迟到票自动归属（「以后的规则」闭环）**：批次表加「报销单号」列（create-collect-tables 幂等建列，存量四批回填 27对抗29步兵10/27对抗31重装6/27团队建设4/27对抗33重装7）；backfill 落表按映射分流——命中未确认批次→批次列直接写批次号并入该批；命中已确认批次→批次留空进池走下批；人工历史标签→保持原值出池。票池过滤改 formNo 语义：机器人批次标签（在报销单号集合内）的票可进池（迟到票进下批），人工标签出池防重复报销。

## v86 · 2026-10-20 · `d83eaa1` · perf

**confirm 全链提速进 hub 60s 窗口（曼波「分批生成延迟发送，保证一次性发送」）**：附件下载运行内缓存（dlCache Map）+分批并行预热（每批 5 个——原打印PDF/docx/扫码清单三处重复串行下载 48 次→16 次）；交付卡二维码分批并行上传 IM（每批 4 张，原逐张串行）。实测 16 票全链 19.3s（原估 50-70s）——不再触发 hub 超时的「财务审批服务暂不可用」兜底错（10-18 16:01 与 10-27 11:25 两次实案），回执与交付卡一次完整发出。

## v87 · 2026-10-27 · `609f829` · fix

**二维码补全（财务群实案：团队建设-1017 五票只出 3 码）**：①扫码清单回退解码支持 PDF 原件（此前 buildBatchQrImages 直接跳过 PDF 附件——缺「二维码内容」的票交付卡/清单永远无码）；渲染 scale 3/2 双档（部分票面 scale=2 解不出，6 张历史缺码票全靠 scale=3 救回：1017 重装×3、团队×2、步兵 0929×1）；②regen 交付卡缺失实案（重生成文件但群里无新卡）——当时手动补发，流程修复在 v88。含 v86 补部署（部署机网络抖动，SFTP 通道成功）。

## v88 · 2026-10-27 · `c4b46fd` · feat

**制单金额线分组维度从项目改发起人（曼波定「个人超过 500 的归档并完成，已生成的不变」）**：formAlert 聚合改按发起人（票池 getPoolWithRecords 按 applicant + 补充 getUnbatchedInvoicedByPerson），批次号 自动-<人名>-<MMDD>，lockBatch 增 person 过滤，补采按人定向（backfill onlyPersons），冷却键从项目名变人名（同一 state 结构）；AGENTS.md 职能段同步。**regen 后自动重发交付卡**（chatService regen 流程补 sendDeliveryCard——v87 实案的流程性修复）。台账同步失败实案（91403 Forbidden）：应用对《2027年千里团队报销台账》电子表格无编辑权限（读正常写拒），等曼波把「爆米花机」加为协作者可编辑后 /approval-batch ledger submit 补录两单；另 OCR 接口持续限频 99991400（权限已开，纯图片无二维码票暂收不了）。
- 运维坑补记：①台式机连校园网（CQU_WiFi）时进不去实验室内网 192.168.31.x——部署/SSH 前先确认 WiFi 在 SuperQianLi_5G（本日来回踩三次）；②Tailscale 是另一项目计算平台，**不得挪用于部署通道**（曼波 2026-10-27 定）。

## v89 · 2026-10-28 · `a3003c6` · feat

**审批结构更新预迁移：统一项目归属 resolveProject + 教师垫付人名项目**（条目为 2026-10-30 维护批补记——本批提交时 DEVLOG 条目与头部指针遗漏）

- `approvalService.js` 新增 `resolveProject` 统一项目归属：票池、金额线补充、周报统计同源取值；表单「是否参与集中采购？」演进为「是否为教师垫付」口径——**是**且「项目」栏为空 → 项目=发起人姓名（人名项目），此类记录报销单号非兵种格式 `27{人名}{序}`，摘要/物料清单用途同源。
- 新表单列未同步前安全回落「未归类」，不影响现网流程；旧「集中采购」两列留存历史数据（代码零引用）。
- `batchService.js` 金额线补充接入同源；AGENTS.md 职能段同步教师垫付口径。

## v90 · 2026-10-30 · 随本提交落地 · fix

**全量审查修复批（子代理只读审查 + 主会话修复，测试全绿）**

- **P1 · form_alert_live 冲刷执行器注册**：`triggerAfterCollect` 以 `form_alert_live` 落晚间静默积压，但 cron 的 `quietTaskRunners` 漏注册该键——夜间采集触发的自动锁定补跑必失败被丢弃（`FORM_ALERT_SCHEDULE` 留空组合下永久丢失，与 formAlertService 头注「窗口结束补跑」承诺不符）。修复=cron/index.js 注册同名 runner（冲刷重算最新票池，与每日兜底同链；fireKey 按任务名隔离不冲突）；`quietTaskRunners` 透出 exports，新增 `stub-test-form-alert-live.js` 4 断言。
- **P2 · 回执诚实性**：lock/confirm/regen 三处交付卡发送接住返回值——`sendMessage` 被播报熔断静默返回 null 时回执如实说「暂缓」，不再谎报「已发群」（同 cron 先例口径）。
- **P2 · /approval-urge 撞轮**：`runInvoiceUrge` 返回 skipped（already_running）时回「上一轮催办仍在执行中」而非误报「本次无私聊」。
- **P2 · ledger 子指令挂资金白名单**：`/approval-batch ledger submit|paid|reject` 写的是台账真账，补挂 `fundOperatorDenied`（此前绕过 lock/submit/paid/reject 的操作人口径）。
- **P2 · 内存锁泄漏**：`invoiceCollectService.withRecordLock` 照 batchService.withLock 同款 wrapped-delete 模式补清理（此前只增不删，长期运行缓慢爬升）。
- **P2 · 时区统一**：`bot.js` 的 fmtTime/fmtDayShort 改走 utils/time（新增 shanghaiYmdDash），原服务器本地时区在部署机 TZ≠Asia/Shanghai 时跨日倒退一天。
- **P2 · 消毒补网**：fmtNoMarkdown 的申请编号（表格人工可写）过 stripCardInjection 再拼 markdown 链接（唯此一处漏网 truncate 全覆盖面）。
- **P2 · .env.example 补 17 键**：制单金额线/批次询问/播报配额/静默窗口/回复轮询五段按 config.js 默认值回填（2026-09-29 后新增特性整批未回填的欠账）。
- 已知偏离（待确认未修）：print_ask/confirm_remind 每小时任务静默窗口内各积压一条、09:00 冲刷重跑 7 次（幂等无害，白烧 API）——按全局口径应整轮跳过，涉 cron 触发语义改动待曼波裁定。
- 全量桩测试全绿（含新套）。
## v91 · 2026-11-05 · 随本提交落地 · feat/fix

**11-03 宣运物资批 + 全量审查 P1 收口（合并入库批：11-03 并行会话遗留 22 文件 + 2026-11-04 深夜全量审查 approval 域 P1）**

- **宣运物资组别独立警戒线（2026-11-03 曼波定）**：审批新组别「宣运物资」的记录不按人名 500 线——全组跨发起人共用 config.formAlert.xuanYunAmount 独立线（线值待财务定暂沿用 500），满线锁「自动-宣运物资-<MMDD>」整批；补采分流按 onlyProjects 定向（组别名不是人名）；新增 stub-test-xuanyun-group（组别识别/独立线/锁定路由/物料清单用途列/日期 NaN 安全）与 stub-test-xuanyun-purchase-type（实物图嵌入/缓存魔数过滤）两套。
- **P1 invoice_buyer_alert 死接线修复（src/services/invoiceCollectService.js）**：2026-11-03 静默改造只做了接收端（cron 注册 payloadHandler），发送端抬头警戒红卡仍直发——静默窗口内采集的警报绕闸。修：发送点接 quietHours.gatePayload('invoice_buyer_alert', card)，与 notifyReviewers 同范式，夜间载荷积压 09:00 补发。
- **P1 两口径双计审查裁定（formAlertService 注释成文）**：实测票池与补充口径互斥已由 applyNo 链路保证（采集表为真源带关联申请编号，补充口径按 getCollectedApplyNoSet 排除已采集记录）；残留边缘=采集条目申请编号为空（OCR 缺失）时一次双计，注释如实成文+人工核对兜底，暂不做发票号级模糊匹配。
- **11-03 审查修复同批**：quietHours 冲刷重试 3→8 次×60s（09:00 飞书抖动超 2 分钟周报条目不再被放弃）+ registerPayloadHandler 一次性载荷补发基建；time.js parseInvoiceDate 两道闸（NaN 拒绝+日历滚动回读比对，2026-02-30 类静默漂移入不了库）。
- **测试**：npm test 全绿（form-alert-live/xuanyun×2/quiet-flush 等十套）。

## v92 · 2026-11-06 · 随本提交落地 · fix/feat

**发票下载修复 + 台账 printed 预登记（曼波令：台账做成打印回执确认后触发 + 排查鄢政批次打印件 4/4 占位页）**

- **P0 发票下载根因（2026-11-06 夜定位）**：审批 base 在 10-20~11-06 之间被开启「高级权限」，飞书新规要求高级权限多维表格的附件下载（drive/v1/medias/:token/download 与 batch_get_tmp_download_url）必须带 `extra` 查询参数（bitablePerm 结构）鉴权，裸 token 调用返回 **HTTP 400 空 body**——`自动-鄢政-1106` 打印件 4/4「票面原件下载失败」占位页即此（10 月老票 token 同样 400，往返测试新上传 token 立即 400 排除 token 老化/补采链路嫌疑；scout 假设 H1/H2 被实证推翻）。
- **修复**：`client.downloadMediaByUrl(url)` 新增——查询记录接口对高级权限 base 的附件字段自带预鉴权 url（内嵌 extra=bitablePerm，实测 GET+Bearer 200 取回 152KB PDF）；票池 item 增 `fileUrls`（token→url 映射），`downloadMediaSafe` 改三级：预鉴权 url → 失败回落裸 token → 失败占位页（低级权限 base 无 url 字段天然走老路，双形态兼容）；预热/打印PDF/docx/扫码清单四处全部接线。**端到端验证：本地同代码路径 regen 鄢政批次 13s 全套四件套成功，新打印 PDF 588KB/2 页（一页两票）/含 /Image 对象=4 张真票面嵌入**。
- **台账 printed 预登记（2026-11-06 曼波定：打印回执即记账）**：`syncOnSubmit(batchNo, deliveryNo, {stage})` 双阶段——printed：行不存在追加「预登记」行（13 列同构历史台账，投递日期/状态留空=尚未提交学校不撒谎；幂等），chatService printed 分支回执附台账结果；submit：行已在（预登记行/财务手先行）补填 B 投递单号/K 投递日期/M 状态 中的空列（L 入账日期归 paid 管辖不碰），updated 字段透出补了啥。财务到账仍建议走 paid 指令（手填表会绕过队员到账私聊闭环）。
- **采集链加固（排查副产物）**：backfill `downloadByUrl` 拒收空响应/text/html（登录壳/失效跳转不再被静默上传成坏 token）；采集/backfill 两处 `uploadMediaToBitable().catch(()=>null)` 补显式报错日志。
- **测试**：stub-test-ledger 新增 printed 预登记 4 断言（落行格式/幂等/submit 三列补填/全齐无写入）；顺带修正写表桩潜伏缺陷（无视列字母一律从 A 列落——部分列写入实际落错列，新用例首次回读网格暴露）。全套桩测试全绿。
- **遗留提醒**：duty-bot 等仓的 bitable base 若同样被开高级权限，附件下载会以同症状 400（本修复模式可平移）；printed 不在资金白名单（lock/submit/paid/reject/ledger 挂），现在它写台账了是否纳入名单待曼波裁定。

## v93 · 2026-11-06 · 随本提交落地 · fix/docs

**printed 挂资金白名单 + 财务协作指南「指令优先」段（曼波批 v92 遗留两裁决点「都做」）**

- **printed 入资金白名单**：fundOperatorDenied 指令清单 lock/submit/paid/reject → lock/printed/submit/paid/reject/ledger（printed 自 v92 起写台账真账，与 ledger 子指令同口径）；chatService printed 分支在 resolveOperator 前挂闸（照 submit 分支先例）；拒绝文案同步更新。贺韵洁本就在名单（10-27 有 submit 留痕），无操作断点。
- **财务协作指南补段**：第 2 步尾加 printed 步骤（打印完成即发）；第 3 步台账同步描述改「printed 预登记 → submit 补齐 → paid/reject 回填」三段式；新增 ⚠️ 提醒块「到账/退回请发指令别手填表」（手填绕过队员到账私聊闭环）+ 手填行兼容说明（机器人按摘要只补空格不重复加行）；FAQ 新增 Q8（到账手填行不行→尽量 paid，已手填补 paid 也不冲突）；台账与周报段、操作留痕段同步白名单六指令口径。
- **AGENTS.md 口径同步**：资金指令段补 v93 白名单清单；printed 流程段补台账预登记口径。
- **测试**：stub-test-delivery 白名单段新增 printed 拒绝断言（名单外 printed 被拒）；全套桩测试全绿。

## v94 · 2026-11-07 · 随本提交落地 · feat

**公用卡收支明细同步（2026-11-07 曼波定：台账入账日期行 → wiki「公用卡收支明细」数据表27 自动记账）**

- **背景**：wiki 节点 O1A9wLFAeiZU3FkeoUicgzYanMg=bitable「公用卡收支明细」（数据表=25 赛季前旧账、数据表27=27 赛季活跃账本）；财务一直手动把台账到账行搬进 27 表（摘要全文/来源=学校/收入/日期=入账日期/上一笔余额=链尾手工接、余额=公式自动）——本功能把这一手搬自动化。
- **实现**：新增 src/services/cardFlowSyncService.js——触发=paid 即时（chatService paid 分支钩子 triggerAfterPaid）+每小时轮询 diff（cron card_flow_sync，过静默闸；手填入账也兜到）；转换映射照手搬先例；「上一笔余额」本地递推（链尾=wiki 最晚日期行公式余额，多行按台账行序串链），「余额」公式字段不写；三层幂等=状态文件+收编扫描（wiki 已有同摘要行只记状态不建行）+整批成功才写状态；dryRun 只查不写（含基线警告）。
- **首航基线快照（dryRun 实案拦截）**：上线时台账已有 37 行历史入账行，其中大量在 wiki 是聚合「报销款」行记账（无逐笔摘要）——整批回灌会双重记账。首航把存量待同步行只记基线不建行，此后只同步新填入账日期的行；dryRun 未建基线时返回 baselineWarning。
- **配置**：WIKI_CARD_FLOW_NODE_TOKEN/WIKI_CARD_FLOW_TABLE_ID（任一空=关闭）/CARD_FLOW_SYNC_SCHEDULE（默认每小时 40 分）/CARD_FLOW_SYNC_STATE_FILE（默认项目内 data/）；getCronStatus 透出 cardFlowSync。
- **测试**：新增 stub-test-card-flow（基线快照/收编/递推链/失败不写追加行状态/幂等重试/dryRun 纯净/paid 兜底/互斥 already_running，夹具模拟公式重算）；全套桩测试全绿。写权限探针实案：wiki 表 batch_create+batch_delete 双 code=0。

## v95 · 2026-11-13 · c7913c9 · fix/docs

**2026-11-09 全量审查修复批（会话遗留回库收编，2026-11-12 文档巡检批盘点发现）+ README 定时任务口径同步**

- **P1 wiki 表翻页修复（cardFlowSyncService `readWikiTable`）**：records/search 单页上限 500——账本超 500 行后无翻页会 ①收编扫描漏旧页同名行 → 已同步行重复追加（幂等第 2 层失效）②datedRows 缺旧页 → 链尾余额读到旧值 → 递推错账；page_token 走 query string（放 body 被忽略恒回第 1 页，instances/query 同款实测坑）。
- **P2 实例预扫塌缩 API 放大（batchService `prefetchInstanceCodes`）**：此前每条不同申请独立扫 200 天窗（30 天分片≈7+ 次 API/条），一批 10 张不同票 ≈70+ 次 API 撞实例查询配额；改批次级一次全窗扫按 serialId 预灌缓存，未命中也记 null 防后续逐条重复全窗扫，失败回落独立查找兜底。
- **P3 余额残行防御**：余额列（公式列）缺失/null/空串的行不进链——人工行填了日期漏填余额时 `Number()||0` 会把链尾拉成 0，下一笔递推与真实余额脱节；余额读数 round2 与递推同口径（公式列浮点尾差归一到分）。
- **实物图魔数双闸补强**：PNG 验完整 8 字节签名、jpeg 验 2 字节 SOI（原 2 字节判别误判面收窄）。
- **静默闸裁定成文（`triggerAfterPaid`）**：paid=财务当下主动发的指令（交互回路，晚间静默契约明文不受限），写 wiki 数据表27 与 paid 回填台账 L 列同属「业务动作（写表）」不延迟；cron 每小时轮询路径已过 gateTask——两路径口径各有依据不统一改闸（工位报 P1 不采纳，裁定记录在案）。
- **config.js 部署约束成文**：cardFlow syncOnce 互斥为进程内变量（running）——生产必须 pm2 fork 单实例，cluster 多实例会并发双写+余额重复加。
- **测试**：stub-test-card-flow 增预扫断言（10 条申请一次扫描命中 10 实例）、stub-test-xuanyun-purchase-type 配套扩展；全套桩测试 14 套全绿（EXIT=0 实跑确认）。
- **docs 同步（本批文档巡检）**：README 项目结构「六个定时任务」→八个（补：锁定未确认交付提醒 每小时 :25（BATCH_CONFIRM_REMIND_SCHEDULE）/ 公用卡收支轮询（CARD_FLOW_SYNC_SCHEDULE 默认每小时）），§四播报逻辑总览图补两块。

## 阶段 · 金额线盲区修复（2026-11-16）

### v96 · 2026-11-16 · fix（随本提交落地）
**制单金额线「纯补充口径满线人不锁批」盲区修复（郭禹澄 ¥1229.39/42笔 九天静默实案）**
- **根因（生产 SSH 实测+伴随核查工位交叉确认）**：`computeGroupAmounts` 把 poolCount=0 的组整组剔除（本意防 lockBatch「票池无票」失败循环），而「锁定前补采」排在剔除之后——**纯补充口径满线人**（票全在审批表直接附票、从未走采集通道）永远进不了补采段，每日 10:35 扫描 checked=0 静默返回、无任何日志。触发演变：10-17 批量回溯采集的 138 张票被财务陆续手工归批 → 采集票全出池 → 郭禹澄从「票池有票」变「纯补充口径」→ 从金额线视野消失；11-15/16 两天 42 条申请审批通过（「大量发票入账」）推他过 ¥1229.39。宣运物资组 ¥712.05 同中招。
- **修复（formAlertService）**：computeGroupAmounts 不再剔除 poolCount=0 的组；满线组先走锁定前补采（onlyPersons/onlyProjects 分流原样）；补采后仍票池无票的组在锁定段**显式跳过 + warn 日志 + noPoolSkipped 字段**——防失败循环本意保留但不再静默；dryRun 预览带 poolCount 标注。
- **发票主通道口径成文（AGENTS.md，2026-11-16 曼波口径+实证）**：发票主要来源=审批系统直接提交（历史 245 条已交票申请 47% 从未走机器人通道；当时待处理金额 100%（82 笔/¥3886.91）在补充口径、票池 0 张）——「补充口径满线→锁定前补采回溯→锁定」是金额线主工作形态而非边角救场；补采是锁定必经步骤（交付件需要票面原件），分钟级属预期（10:35 兜底异步跑）。
- **诊断基建沉淀**：生产部署目录=C:/qianli/opt/approval-bot（非 ~/app）；pm2 日志每日 00:00 轮转（当日=out.log，历史=__日期后缀文件）——排障先对着轮转文件 grep。
- **测试**：新增 stub-test-form-alert-supplement-only（纯补充口径满线：进预览/触发补采/收票后锁定/收不到显式跳过/不满线不动作），接入 test 链；全套 15 套全绿。
- **docs**：AGENTS.md 金额线段补主通道口径+盲区修复；README 测试树补两行。

### v97 · 2026-11-16 · fix（随本提交落地）
**补采抛错 catch 后重算最新票池——锁定不再白丢一轮**
- 郭禹澄实案跟进：v96 部署后第 1 轮补采实际收回 37 张票入库，但收尾超时抛错——catch 分支沿用进补采前的旧快照（票池 0 张）跳过锁定，已入库的票白白再等一轮（收敛慢真凶）。
- **修复（formAlertService，一行级）**：补采 catch 分支追加 computeGroupAmounts 重算——注释「按现票池锁定」终于名副其实；重算失败回落旧快照（防二次异常）。
- **测试**：stub-test-form-alert-supplement-only 补「补采抛错但票已入库 → catch 重算后立即锁定」断言；15 套全绿。

### v98 · 2026-11-18 · fix+feat（随本提交落地）
**OCR 识别增强批（曼波点名：用真实失败票做素材增强，重点截图交票分辨率/位置不可控）**
- **素材盘点（真实数据实证）**：采集表 197 张识别通道只有 pdfText 146/qrcode 51，**qrcode+ocr 组合 0 张**——OCR 支线从未生效；购销方/开票内容/校验码字段全库近全空（校验「通过」系 backfill 金额比对口径，非抬头）。
- **P0·OCR API 双前缀 404**：ocrService.OCR_API_PATH 误带 /open-apis 前缀，requestAPI 的 BASE_URL 已含 → 请求 /open-apis/open-apis/… 恒 404——**OCR 自上线起一次都没成功过**（QR 票抬头补录 51/51 全灭的根因）。修复+双前缀回归锁断言。真实票实测：修复后 115 段文本全出（此前 warning「HTTP 404: /open-api」一直被当噪声）。
- **购销方真值表锚定（extractPartiesAnchored）**：真实素材三形态实测——①OCR 分段流（标题段+名称对+税号对）②PDF 乱序流（立创版式：标签逐字分行+销方税号先于购方出现，nth 位置猜张冠李戴）③税号裸奔（无标签，标签式正则扫不到）。策略=INVOICE_ALLOWED_BUYERS「名称|税号」双向锚定（税号命中→配置回填报购方，另一条归销方取「非购方最后一条」防 OCR 漏位变体误占；名称命中配置→购方，票面命中优先保真）；裸税号兜底=18 位统一信用代码扫描（前后防 20 位发票号子串）。未配置部署完全保留旧行为。字段级覆盖（旧 nth 部分成功但名称丢失/反了时逐字段修正）。真实重放：5 张样例票购销方全部正确（增强前全 ✗/✗ 或张冠李戴）。
- **开票内容列截断**：单空格列流「连接器 AFC01-S24FCA-0 个 15 0.653…」遇「量词+数字」列数据截断（此前规格/数量/单价全吞）；行尾剥离要求数字前有空白（防型号尾数字「S24FCA-0」误剥）。
- **QR 多尺度解码（tryQrChannel）**：首档失败才升级——小图(<900px)放大 2x → 灰度+normalise → 组合（截图票分辨率/对比度不可控）；OCR 小图放大（recognizeBuffer：宽<700px 先放大到 1200px 再喂飞书）。
- **测试**：stub-test-ocr 增三形态锚定断言（OCR 分段流/乱序流/裸税号）+ 双前缀回归锁 + 列截断断言 + 无配置兼容断言；15 套全绿。

### v99 · 2026-11-18 · feat（随本提交落地）
**空白票面自动检测（863426 空白票实案驱动）**
- **背景**：队员交来的数电票版式文件结构合法但数据层未写入（QR 模板层在、票面全空）——QR 通道照常识别入账，打印件整页白纸，财务装订时才发现（863426 塞打螺丝 ¥5.99 实案）。
- **检测（batchService.inkRatioOf/blankPageOf）**：渲染帧非白像素占比（灰度 <200 计墨），正常发票文字+表格密度 >2%、空白模板 <0.5%——阈值 0.005；渲染宽 480px、**最小统计像素 40000**（过小样本占比无统计意义，宁漏判不误伤真票——stub-test-delivery 白色夹具实案修正）；结果 memo 到 item（同 token 跨 PDF/docx 双链复用，一次检测两处生效）。
- **落点**：打印 PDF 空白票用占位页（ASCII 说明+指引重下）；docx 可编辑版红字提示；交付卡/详情卡 blankCount 提示（「请队员从电子税务局重新下载票面补印，扫码录入不受影响」）；lock/regen 返回值带 blankCount。
- **同期**：历史 51 张 QR 票抬头重刷完成（v98 OCR 修复后补齐 51/51 零失败——购买方/销售方/开票内容只补空不覆盖、票号一致性防错位）。
- **测试**：15 套全绿（stub-test-delivery 白色夹具触发最小像素门槛，实案修正）。

### v100 · 2026-11-19 · audit+fix（随本提交落地）
**财务大对账轮（曼波令「启动一次财务系统/台账/公用卡维护/金额大对账」）**
- **大对账工具入库（scripts/audit-reconcile.js）**：只读巡检，复用 src/services 生产口径五方交叉核查——审批表（催办三分支/金额线现状）/发票采集表（双闸查重/校验分布）/报销批次表（状态机/金额对账）/<2027年千里团队报销台账>（摘要匹配/状态一致性/孤儿行）/wiki 公用卡收支明细（覆盖核对/余额递推链）；产物落 .audit/（已进 .gitignore）。首轮战果 P0=0/P1=5/P2=54（误报已人工定性收敛，报告 .audit/reconcile-report-2026-11-19.md）。
- **台账 91403 断链取证+补录（运维轮，域记忆 feishu-bots-dt-evt_010/011）**：生产 error 日志实锤 submit 时点 `台账写入失败: Forbidden (code: 91403)`——10-27 起 23 天读正常写 403；11-07 曼波授权待办曾打勾但 11-17 实测仍 403（授权未生效/再失效）。曼波 2026-11-19 重授权限后一次性补录 4 批次（自动-重装机器人-1018/鄢政-1106/郭禹澄-1116/宣运物资-1116，行 90~93，序号 92~95 无缝衔接财务预填序列 62~91；投递日期按批次表「最后操作时间」=真实 submit 日，非补录当日），逐批回读验证全过。**防复发**：首笔 paid 回填将验证写链路健康。
- **README 代差修正**：§七补 v92「printed 预登记台账」口径（追加预登记行留空 B/K/M、submit 只补空列、L 归 paid）——此前 README 只写 submit 记账，与 v92+ 实现有代差；§十补 audit-reconcile.js 条目。
- **宣运物资警戒线定稿**：曼波 2026-11-19 拍板 **500**——生产兜底值与定稿值一致（行为零变化），本地 .env 显式化 + .env.example 注释定稿（「线值待财务定」→「曼波定稿=500」），memory 待定项闭环。
- **.env.example 强化**：CARD_FLOW_SYNC_STATE_FILE 注释标明「生产必须配到项目外」（SFTP 部署清项目目录会吞 baselined 标记致重新首航，2026-11-19 大对账 P1-3；生产 .env 已随本批外迁到 C:/home/qianli/approval-bot-data/）。
- **测试**：15 套全绿（文档+工具批，无行为代码改动）。

### v101 · 2026-11-19 · fix（随本提交落地）
**补采附件截断修复（吴子建 23 附件实案：静默漏收 3 张真票）**
- **实案**：自动-吴子建-1119 锁 21 张，审批实例 202611180008 挂 23 个附件——`backfillService` 的 `attachments.slice(0, 20)` 上限（2026-10-20 防异常大附件所加，当时实案仅 8 张）把第 21~23 个附件**静默丢弃**，漏收 3 张 PDF 真票（¥837/¥1398/¥75.74，合计 ¥2310.74），批次金额虚低至 ¥7100.02。
- **修复**：上限 20→50（防异常列表的兜底本意保留）；超限截断显式 push 进 `result.errors`（不再静默——宁可日志吵，不可漏票无声）。
- **数据修复**：定向补采（onlyPersons+includeApplyNos）收回 3 张票（双闸查重过、票面合计 ¥9379.88 与审批总金额分毫不差）；3 票归属回填「自动-吴子建-1119」（财务 15:23 已 confirm，但本批未 submit 未投递，regen 自愈口径内补票合规）；批次「金额合计」回写 7100.02→9410.76（24 张=21+3+另一笔 ¥30.88 老单）。
- **交付包**：regen 全套重生成（打印PDF/docx/BOM/物料清单/扫码清单/特殊事项附页×2 全 ✅，blankCount=0），24 张版二维码交付卡已补发审批群（旧 21 张卡作废）。
- **测试**：15 套全绿。
## v102 · 2026-11-20 · feat（曼波侧提交，随 4c50cee 落地；v103 批补编号）

**发票多票求和对账（曼波定：多张发票金额加起来=审批即可）**

- **病灶**：一个审批分多张发票交时，第一张采集后审批即从候选消失（两栏排除+台账收录排除），第二张必然「待人工」；即使归类成功金额闸也按「单张=审批总额」双向比对误标「金额不符」。
- **求和制三改**：①`collectStore.sumByApplyNo()`——台账按关联申请编号内存聚合已收金额和/张数（防 N+1）；②`listOpenRecordsByOpenId` 排除口径从「台账收录过」改「**未收齐**」（已收和 < 审批总额-0.01 保留候选，带 collectedSum/Count 进度；收齐出列再交转待人工）；「发票/补交发票」两栏排除**废止**（自动采集每张都镜像 append 补交发票栏，多票第二张起该栏必非空——本需求病灶本体）；③`matchRecord`/金额比对闸改「剩余额度」口径 remaining=总额-已收和，匹配对 remaining、**金额闸单侧化**（只拦超剩余额度——票<剩余是多票合法中间态不标），「金额差」照写负差供财务收齐核对；回执带 🧮 进度行（已收 N 张 ¥X，本张后累计 ¥Y/共 ¥Z）。
- **兼容**：单票场景 collectedSum=0 → remaining=总额，行为与旧版完全一致；「已收齐」由台账求和自动判定，无需人工维护。
- **测试**：matchRecord 剩余匹配 4 断言 + 链路两连票 8 断言（中间态不标/收齐通过+进度行/收齐后转待人工）；调试三坑自吞（测试数据双命中撞车/remainingNote 困 dupGuard 闭包/sentTexts 形状）——全修。approval-bot 全量 23 套全绿。

### v103 · 2026-11-20 · fix+feat（随本提交落地）
**多票求和制全链路收口 + 识别率体检回刷 + 未识别报告（曼波令「验收复核+OCR debug+最大识别率+未识别报告+校核姿态」迭代轮）**
- **验收与复核**：cross-check 异源复核 v102（4c50cee）——求和制核心算法正确但「半修」，四处消费「已交票」的链路仍用 1/N 旧口径（P1×4）。本轮全部收口：
  - ①催办三分支 `getFinanceFollowUp`（approvalService）：改收齐口径（`getCollectedSumMap`+`isFullyCollected`）——交 1/N 张继续催发票不再提前催制单（拆单根除）；总金额不可解析时 fail-open 回落旧口径；
  - ②催发票私聊 `getOverdueInvoices`（approvalService）：同改收齐口径——未收齐的申请持续催剩余票（旧口径交 1 张即永久退出催票名单）；
  - ③金额线补充口径 `getUnbatchedInvoicedByPerson/ByProject`（batchService）：排除「收齐」而非「收录」，金额计**剩余额度**（总金额-已收和）——v96 郭禹澄盲区的新变体（部分采集低估金额线）修复；
  - ④backfill 候选过滤（backfillService）：同改未收齐保留候选——锁定前补采不再漏收尾票（拆单修复）；backfill 金额差/校验状态与实时采集统一剩余额度单侧闸（P2-6 分叉修复，本地增量 Map 防 N+1）。
- **校核姿态**：①`reconcileApplyAmount` 三态化——收齐→统一「通过」/超收→「金额不符」/**未收齐→不动**（不再误标中间态，吴子建 23 张实案根因）；②lockBatch/regen 新增**未收齐申请聚合对账**（notFullyCollected：按申请聚合票面 vs 总额、还差多少）——详情卡/交付卡/手动 lock 回执三处渲染 🧮 段，采集期不吓队员、锁批时收口信号集中给财务。
- **未识别报告（周报「🧪 采集识别质量」段）**：字段缺失（购销方/开票内容）+校验异常（金额不符/抬头存疑）存量每周随周报走，识别率体检常态化；查询失败降级跳过不炸周报。
- **识别率体检与存量回刷**：233 张票字段缺失实测（购销方 146/62.7%、开票内容 200/85.8%）→ 根因=v98 解析增强只回刷过 QR 票、pdfText 存量未享受 → **回刷 182 张全部补齐（0 失败）**；17 张顽固票文本层无购销方段（人工核对）；parser 空标签过滤修复（乱序流 sellerName='名称：' 脏值）。
- **误报澄清**：OCR 通道并未坏死（此前诊断脚本误读 recognizeBuffer 返回结构——throw 型非 {ok} 型），15 张「OCR 失败」全为脚本误报，真实 OCR 正常。
- **测试**：23 套全绿（exit 0）。

### v104 · 2026-11-21 · feat（随本提交落地）
**项目额度功能（曼波定：每项目花销从给定额度扣除，周报播报剩余，额度输入/重置走运维台）**
- **数据模型**：审批 base 新增「项目额度」表（create-collect-tables.js 幂等扩展，生产已建 tblDtuU4t74fePSn）：项目（唯一 key，=批次表「项目」口径）/ 总额度 / 初始已用 / 备注 / 更新时间；BITABLE_QUOTA_TABLE_ID 配置（空=额度功能整体关闭，播报/指令/端点全降级）。
- **占用口径（细化定稿）**：quotaService（新建）——消耗 spent=批次表「已锁定/已提交/已到账」金额合计按项目聚合（**承诺即占用**：锁定=报销单已发布注定要花；已到账=真实消耗）；「已退回」释放、「拟批」不占；多项目批次（'A/B'）按主项目归属（金额不可拆，成文已知限制）；初始已用=建账前历史消耗预扣（v50 前手工批次只在台账，批次表统计不到）；remaining=额度-初始已用-占用，<0=超支 🚨。额度是管理信号不是硬闸（无配置/未设额度的项目照常报销，unmanaged 提示补配）。
- **播报**：周报新增「💰 项目额度」段（剩余/额度+占用明细 锁N/提N/账N，🚨超支置顶 ⚠️<20%预警，未设额度项目提示补配）。
- **即时预警**：lockBatch 锁定后主项目剩余<0 → 🚨 进手动 lock 回执+自动锁详情卡（remainingAfter=当前值防双重扣——createBatch 先行占用已生效）；预警不阻断锁定。
- **操作入口**：①财务群 `/approval-quota`（总览全员可用；set/unset 挂 fundOperatorDenied 资金白名单）；②HTTP `GET /api/quota/overview`、`POST /api/quota/set {project,amount,initialSpent?,note?}`、`POST /api/quota/unset`（requireApiToken，运维台 deploy/api 代理 tokenKey=API_TOKEN）；③运维台 UI（dashboard/public/index.html）：approval 定制窗口「💰 项目额度 查看/设置」→ 抽屉面板（总览行内改/撤销+设置表单，quEdit/quotaSubmit/quotaUnset）。
- **测试**：stub-test-quota.js 新增（占用口径边界：退回释放/拟批不占/主项目归属聚合、upsert 幂等、非法值拒绝、初始已用>额度拒绝、超支排序置顶、撤销、周报渲染、空配置子进程真实验证）——npm test 24 段全绿。
- **bitable.deleteRecord 补齐**（此前只有 CRUD 无 D）。
- **部署注**：本批提交时台式机在校园网（SuperQianLi_5G 不可达）——SFTP 通道不通，**提交与部署分离**：代码与 .env（含 tblDtuU4t74fePSn）随下次在实验室 push 生效；运维台 UI 在 dashboard 仓（index.html 已改，静态文件刷新即生效）。

### v105 · 2026-11-21 · 87b91ca · fix（全量审查批）
**全项目代码审查+修复（曼波令「全面审查全项目代码，寻找 bug 和不通链路并修复」）——四异源工位并行（A催办/B批次台账/C识别采集/D播报接线），17 项发现全部裁决收口**
- **工位 A（催办链路，deepseek cross-check）**：
  - A1【高危回归】v103「两栏判断废止」过度修正——「发票」栏（Url，审批直附）是干净信号被误杀，47% 直附记录被永久误催发票。修复：新统一判据 `isInvoiceSettled`（直附 || 台账收齐；补交发票栏不再单独算已交——求和制病灶本体保留废止），getFinanceFollowUp/getOverdueInvoices 双消费点接入；
  - A2【口径分叉】getOverdueInvoices 缺总金额缺失 fail-open（同一记录周报不催私聊催）——补齐同款回落；
  - A3【锁持有】lockBatch 额度预警+聚合对账移出 pool 锁（两次全表扫描不占锁）；
  - A4 deferred 到期重催清回 none（状态残留）；A5 formAlert 过时注释更新（getCollectedApplyNoSet 保留——测试套件在用作 fail-open 回归断言，工位误报全死）；
  - A6 总金额解析统一 parseTotalAmount（千分位容错，approvalService 导出+batchService 两处接入）；
  - A9「是否打印=是 × 求和制部分锁批」周报丢失剩余催票——裁定成文不改（私聊链路兜底，低频）。
- **工位 B（批次/台账/额度，deepseek cross-check）**：
  - B1【接线遗漏】BOM「申请金额」列恒空字符串——接上 item.applyAmount（v103 字段就位但没接）；
  - B2【真口径分裂】notFullyCollected 本批局部聚合 vs 全局总额——跨批申请误报「还差」（实案：总额 1000=5×200，A 批收 400 B 批收 600，B 批报「还差 400」而 400 在 A 批）。改 sumByApplyNo 全局已收和（lockBatch/regen 双路径）；
  - B3 额度同名重复行 set 时顺手清理（warn 只进日志操作者看不到）；B4/B6 confirm/regen 补 quotaAlert（一致性缺口）+buildDeliveryCard 渲染。
- **工位 C（识别采集，bigmodel dev-worker）**：
  - C1【P1 死分支】reconcileApplyAmount 三态顺序写反（v103 本会话所写：`sum >= 总额-tol` 先命中，`sum > 总额+tol` 数学不可达——超收票被整单翻「通过」洗白，0..2000 全扫描实证零命中）。修复：先判超收再判收齐 + 回归断言锁进桩测试；
  - C2【P2】开票日期「2026-02-30」格式合法但不存在 → issueDateToMs 得 null 仍显式落库 → 三元组闸对该票永久失效。两入口修（先换算再判空）；
  - C2b【P2】reconcile 聚合回写只覆盖金额类状态（通过/金额不符）——「抬头存疑/待人工」不再被收齐聚合静默洗白；
  - C3【P3】实时链路 applyAmount=null 终态与 backfill 对齐（「待人工」+null 字段守卫）；
  - C4【P3】backfill 逐附件识别/落表 catch（单点失败不再炸整轮回溯）；
  - C 观察项成文不改：三元组闸 sellerTaxNo 缺失退化二元组（误伤方向非绕过）、backfill 不跑 checkBuyer（产品口径待曼波定）、sumByApplyNo 计入异常票（财务看标记收口）。
- **工位 D（播报/接线，bigmodel dev-worker）**：
  - D1【P0】/approval-quota set/unset 的 args 索引错位（v104 本会话所写：sub=args[1] 应为 args[0]，写通道全死恒回用法错误；总览歪打正着可用）——修正+参数顺移；
  - D2【P0】运维台代理 GET 分支无 X-API-Token（fail-closed 端点经 GET 恒 403）+面板静默假空态——overview 端点改 POST + dashboard 前端同步（已 commit b03db8a）+README「管理端点一律 POST」口径；
  - D3【P1】stopCronJobs 漏停 cardFlowTask（重复 start 定时器泄漏、card_flow_sync 每小时双跑）——补停+头注释「七个」→八个；
  - D4 帮助/拦截文案漂移（lock 收款账号=xx、资金闸覆盖 ledger+quota set/unset）；D5 卡片消毒三处补齐（周报项目分布/台账段 status/提醒卡申请编号）。
- **测试**：reconcileApplyAmount 三态回归断言新增（超收=金额不符/收齐=通过/未收齐不动/抬头存疑不洗白），npm test 24 段全绿。
- **部署注**：v104（a3796da）已随内网恢复部署生产（额度端点实测回真实 unmanaged 数据：实验室建设 ¥10005/重装 ¥3739/团队建设 ¥1156/步兵 ¥541/宣运 ¥220 待设额度）；本批 v105 随后部署。

### v106 · 2026-11-23 · fix（随本提交落地）
**金额线瘫痪修复（曼波报「500 金额系统没在工作」——v105 批接线 bug 实锤）**
- **现象**：11-22/11-23 10:35 制单金额线兜底连续失败 `approvalService.parseTotalAmount is not a function`（生产 error 日志实锤），满线人静默漏锁。徐进 ¥686.94 实际已过线（dryRun 复测命中）。
- **根因**：v105 批两处用 node -e 字符串 replace 做的补丁**静默未落盘**——①parseTotalAmount 导出（当时打印「导出 OK」但目标串 `\n` 匹配不到 CRLF 文件的 `\r\n`）；②cron cardFlowTask.stop 同批同款失败。**教训入档：Windows CRLF 仓库禁止用 node -e 的 \n-based replace 做 patch，一律走结构化编辑工具**（语法检查覆盖不了「导出缺失/补丁未生效」这类语义性失败——本例 node --check 全程绿）。
- **修复**：①approvalService 导出补 parseTotalAmount；②cron stopCronJobs 补 cardFlowTask 停靠（工位 D#3 原修复补落）。
- **验证**：dryRun 复跑 checked=12 分组正常、徐进 ¥686.94 满线命中（pool=0 纯补充口径，实跑将先锁定前补采再锁）；24 套全绿。

### v107 · 2026-11-23 · feat（随本提交落地）
**金额线加张数线（曼波定：单项目发票数量超过 10 个也触发锁定——高阳洋实案驱动）**
- **动机实案**：高阳洋补充口径 12 条 ¥368.97——小额多票型队员（单条小额、累计不过 500）金额线永远够不着，票堆着不制单；「票多」本身就该是锁定信号。
- **实现**：`FORM_ALERT_COUNT_TRIGGER`（默认 10，0=禁用）——单组笔数（票池张数+补充口径条数，computeGroupAmounts 新增 batchCount 字段两路累计）≥ 阈值即触发锁定，与金额线 **OR** 关系；三处 hits 判定同步（首算+补采后重算×2）；锁定回执/日志带触发原因（「张数 N ≥ 10（金额未满线）」vs「满额 ¥X」）。冷却/补采/锁定路由全复用金额线现有机制（同人一张线，两线共享冷却不双锁）。
- **测试**：24 套全绿；dryRun 实测高阳洋命中（¥368.97/12 条/pool=0，锁定前补采将先收入再锁）。

### v108 · 2026-11-24 · fix（随本提交落地）
**交付件原件直搬（曼波裁定「发票搬运模块坏了——交付=原件直接搬，识别和文本提取只给其他文本工作用」）**
- **实案反噬定性**：财务确认发票原件没问题，打印件却出现「半空白」票面（QR/税号 ASCII 在、中文/明细全无）——pdf-parse 自带 pdfjs 渲染丢叠加层（OverPrint/透明度层）中文；v99 的 blankPageOf 检测把这种「渲染假阳性」当真空白，占位页替换把好票换成白纸+英文警告。**识别域判断污染了交付域**。
- **口径重构（曼波定）**：交付件（打印 PDF/docx）永远**原件直接搬运**——PDF 走 copyPages+embedPage 原页嵌入、图片走 embedJpg/Png，只缩放不替换不跳过；blankPageOf 检测保留（blankCount 数据源，交付卡/详情卡仍提醒队员核对）但**不再消费其结果做替换/跳过**——真空票由打印实纸自然暴露，财务按原件处置（我们没资格断定「原件空」）。docx 侧同步（检出票照常嵌图）。
- **日志文案同步**：空白检出 warn 改「v108 原件直搬不替换，仅 blankCount 标注」。
- **回归锁**：stub-test-delivery 新增直搬断言（全白 PNG+有内容 PNG 两票批次——blank 票不产生占位 Slot、docx 生成不 throw；此前 v99 的实案修正只在 DEVLOG 无断言，本次补上）。
- **部署注**：regen 一次即可把存量批次的占位页换成原件（24 张版吴子建批次如受影响可 /approval-batch regen）。
- **测试**：24 套全绿。

### v109 · 2026-11-28 · fix+perf（随本提交落地）
**补采异步化+枚举提速+卡文案修复（曼波定「都要」——吴子建 1127 实案三连：补采 6~7 分钟拖死全链路+假警报卡吓财务 reject+负差额展示矛盾）**
- **B 补采异步化（formAlertService）**：判定即锁（poolCount>0 立刻锁+发卡），补采挪 setImmediate 后台跑（不再同步等 6~7 分钟拖死 cron/HTTP）——收进来的票经迟到票归属自动并入未确认批次，**补采完成后主动重跑一轮 checkAndBroadcast（skipBackfill 防递归：纯补充口径组首轮 poolCount=0 只补采，次轮锁定）**；noPoolSkipped 时同步登记异步补采；preCollected 字段保留恒 0（兼容）。详情卡 unCollected 提示沿用。
- **C 枚举提速（backfillService.listInstances）**：200 天窗=7 分片互不依赖改 8 路批内并发（片内翻页仍串行 page_token 依赖）——吴子建实案 376 实例枚举从 6~7 分钟压到 ~30s（每请求实测 2~5s 串行是旧瓶颈）。
- **A1 卡假警报修复（batchService.lockBatch 锁外）**：锁定后对批内 applyNo 逐个跑 reconcileApplyAmount（补采收齐后聚合和=总额，把「剩余额度」单侧闸误标的「金额不符」翻回「通过」——吴子建 1127 实案 11 张全标假警报吓财务 reject），重算 warningCount/abnormalItems；只覆盖金额类状态，抬头存疑保留。
- **A2 🧮 负差额过滤（bot.js 交付卡+详情卡）**：「还差 ¥-61」自相矛盾展示（超收≠未收齐）——short≤0 条目过滤。
- **A3 缺开票内容文案软化（两处卡）**：⚠️→ℹ️「票面未提取到（打印版式文件/多货品票常见，票本身没问题）」——不吓财务。
- **D regen 刷新批次表（batchService）**：amountDrift 时顺带把「张数/金额合计」刷新为现值（异步补采并票后批次表与台账统计/额度占用同源），备注留痕历史值。
- **测试**：stub-test-form-alert-supplement-only 改造（异步口径：锁定先行/异步补采 flush 断言/抛错下轮兜底/noPoolSkipped 显式），24 套全绿。

### v109 · 2026-11-28 · fix+perf（随本提交落地）
**补采异步化+枚举提速+卡文案修复（曼波定「都要」——吴子建 1127 实案三连：补采 6~7 分钟拖死全链路+假警报卡吓财务 reject+负差额展示矛盾）**
- **B 补采异步化（formAlertService）**：判定即锁（poolCount>0 立刻锁+发卡），补采挪 setImmediate 后台跑（不再同步等 6~7 分钟拖死 cron/HTTP）——收进来的票经迟到票归属自动并入未确认批次，**补采完成后主动重跑一轮 checkAndBroadcast（skipBackfill 防递归：纯补充口径组首轮 poolCount=0 只补采，次轮锁定）**；noPoolSkipped 时同步登记异步补采；preCollected 字段保留恒 0（兼容）。详情卡 unCollected 提示沿用。
- **C 枚举提速（backfillService.listInstances）**：200 天窗=7 分片互不依赖改 8 路批内并发（片内翻页仍串行 page_token 依赖）——吴子建实案 376 实例枚举从 6~7 分钟压到 ~30s（每请求实测 2~5s 串行是旧瓶颈）。
- **A1 卡假警报修复（batchService.lockBatch 锁外）**：锁定后对批内 applyNo 逐个跑 reconcileApplyAmount（补采收齐后聚合和=总额，把「剩余额度」单侧闸误标的「金额不符」翻回「通过」——吴子建 1127 实案 11 张全标假警报吓财务 reject），重算 warningCount/abnormalItems；只覆盖金额类状态，抬头存疑保留。
- **A2 🧮 负差额过滤（bot.js 交付卡+详情卡）**：「还差 ¥-61」自相矛盾展示（超收≠未收齐）——short≤0 条目过滤。
- **A3 缺开票内容文案软化（两处卡）**：⚠️→ℹ️「票面未提取到（打印版式文件/多货品票常见，票本身没问题）」——不吓财务。
- **D regen 刷新批次表（batchService）**：amountDrift 时顺带把「张数/金额合计」刷新为现值（异步补采并票后批次表与台账统计/额度占用同源），备注留痕历史值——**幂等语义**：首次 regen 消化漂移，二次 regen 无警示是正确行为（stub 断言已改两段式：首 regen 警示+刷新/二 regen 无警示）。
- **测试**：stub-test-form-alert-supplement-only 改造（异步口径：锁定先行/异步补采 flush 断言/抛错下轮兜底/noPoolSkipped 显式），stub-test-delivery 漂移断言两段式，24 套全绿。
- **教训**：node -e/正则锚点补丁在 CRLF+多层转义下反复翻车——行级定位（split(/\r?\n/) + 行号 splice）是唯一可靠路径；「都修」批次中三个非结构化 patch 全部翻车重来，结构化行编辑一次过。

### v110 · 2026-11-30 · feat（随本提交落地）
**版式数据层缺失检测（曼波报「财务群两张图都是财务系统问题」——宣运-1130 实案：12 张里 10 张 PDF 全是打印空壳）**
- **实案定性**：财务图 1（7. 明信片封皮 050541 打印空白）+图 2「发票没给全」——宣运-1130 批 12 张里 **10 张 PDF 全是「无数据层版式」**（队员批量交来打印空壳：QR 有数据采集通过 qrcode+ocr、票面无明细层，打印必白壳；陈夏菲-1129 的 44 张全是好票）。v108 原件直搬后打印件忠实呈现=忠实打出白壳——搬运没错，错在**没有检测能力告诉财务「这批有 10 张白壳」**（ink 阈值抓不到：模板线框+税号墨量 5.7% > 0.5% 空白线）。
- **检测口径（dataLayerMissingOf）**：PDF 票文本层 <600 字符 且 无价税合计数值特征（¥金额/大写金额/价税合计数值）→ 数据层缺失。对照实测：好票 823306 文本层 2377 字符含 15+ 行明细；空壳 050541 仅 223 字符纯模板标签。与 blankPageOf 同款 memo（__dataMissing），**并轨计入 blankCount**（lockBatch/regen 两处聚合同步）。
- **卡文案**：blankCount 提示升级「🚨 N 张票面版式异常（空白/无数据层——打印出来是空白页，扫码录入不受影响）：请队员从电子税务局重新下载含明细数据的版式文件（或直接拍照上传）补换」。
- **测试**：24 套全绿（白色 PNG 夹具不受影响——dataLayerMissingOf 仅 PDF 票）。
- **v110 二版（部署后端到端验收抓到自己两个坑）**：①PDFParse 无 destroy 的批量诊断产生 pdfjs 状态污染——「10 张全空壳」是集体假象，带 destroy 逐张复测**只有 050541 一张真空壳**（其余 9 张是单明细小票的正常短文本层 300~390）；②一版口径（长度+价税合计）会漏判「有票号金额但无明细」的半空壳——二版改**货物明细行判定**（*类别* 名称是数电票数据层本质特征，无明细行=空壳），dataLayerMissingOf 加 finally destroy。
- **财务答复口径（宣运-1130）**：12 张里只有 1 张（明信片封皮 050541）是队员交错的空白版式（打印空白），其余 11 张正常——「发票没给全」的观感来自这张白纸+44 张大批（1129）的打印量冲击；该张需队员重新下载含明细版式补换，regen 后交付卡已带 🚨 提示。
- **附**：v109（补采异步化+枚举提速+卡文案修复）随本批一并上生产（昨日校园网部署卡点解除）。

### v111 · 2026-11-30 · feat（随本提交落地）
**多图拼票（曼波问「有的发票是由多张图片组成，能完整搬运吗」——答案：v111 起能）**
- **病灶**：长发票拍照分段/多页拍多图时，每张图被 hub 当独立交票处理——第一段（含 QR/抬头）识别成功落库，**后续段识别不出要素直接打回 → 打印件只有半张票 =「发票没给全」的又一真凶**。
- **实现（invoiceCollectService）**：打回闸前插入续图并入——识别失败的疑似发票图（looksLikeInvoice）+ 该队员 **10 分钟窗内**有成功采集（提交人匹配+采集时间窗）→ 不打回，**追加进上一票的「发票图片」附件**（先读后 append 防整列覆盖；单票上限 4 张防滥用），回执告知「已作为续图并入（现共 N 张图）」；无近期采集保持打回原样（拼票窗不跨队员）。
- **交付端零改动**：collectToItem.fileTokens 数组 + uploadBatchPdf/docx 逐附件排版——多图发票天然每图一 slot 完整进交付件（续图并入后 regen/confirm 即完整搬运）。
- **上传**：续图魔数判扩展名（pdf/png/jpg），上传失败静默回 null 保持打回（下轮队员可重发）。
- **测试**：stub-test-invoice-collect 新增拼票段（新鲜票前置制造窗口/续图 append 计数/回执文案/跨队员不拼/超窗打回），既有打回用例出窗适配；24 套全绿。
- **边界成文**：①多张图是否同一发票系统无法自动区分——以「要素是否可独立识别」为界（能独立识别=独立票走正常采集；不能+窗口内=续图）；②续图不计金额不入台账（要素来自首图）；③上限 4 张，超限打回。

### v112 · 2026-11-30 · feat（随本提交落地）
**合并多票 PDF 防线（曼波问「审批里现成的多发票文件的识别和处理」）**
- **三种形态实证定性**（对已采集 40 个 PDF 逐个体检+多页样本逐页验票号）：
  - ①一审批挂多个独立发票文件（吴子建 23 附件）：v101 已处理（50 上限+截断告警，每文件独立识别落库）✓
  - ②多页 PDF=同票明细续页（数电票明细多自动分页，每页同票号、尾页合计=落库金额）：打印件 copyPages 全页嵌入完整 ✓——105778（2 页）/082645（3 页）实证，非多票
  - ③单文件多票（一个 PDF 多个不同票号）：**存量实测零实例**，但代码只识别第一张票（票号正则 match 单值），其余票不进台账/扫码清单——理论缺口
- **防线**：parseInvoiceText 检测文本层 ≥2 个互不相同 20 位票号 → warnings「文件含 N 个不同发票号（疑似合并多票 PDF），仅识别第一张——请拆分后分别提交或人工核对」（回执/运维可见；存量零实例不误伤，出现即提示拆分）。
- **测试**：24 套全绿。

### v113 · 2026-12-01 · feat（随本提交落地）
**lockBatch 多人合并锁定（曼波令「陈方硕/李妍/陈奕天放一起做一单」——三人票各不过线凑一单省批次）**
- lockBatch 新增 `options.persons`（数组，任一发起人命中即入批）——与单值 person 正交；摘要主项目取 projects[0]（混人批次摘要以首个项目名义，财务按实收核对）。部署后经运维链路执行合并锁定（自动-合并-1201）。


## v103 · 2026-11-20 · fix+feat

**多票求和制全链路收口 + 识别率体检回刷 + 未识别报告**

- 催办/催发票/金额线/backfill 四处统一收齐判据（cross-check 复核 P1×4 口径裂缝修复）+锁定聚合对账未收齐段（校核姿态）+周报采集质量段+存量回刷 182 张购销方/开票内容补齐+parser 空标签修复。锚点 2d16cff。

## v104 · 2026-11-21 · feat

**项目额度功能——批次表承诺即占用口径**

- 锁定+提交+到账三段占用（退回释放）+周报额度段+锁批超支预警+/approval-quota 指令（资金白名单）+HTTP 三端点（运维台对接）+运维台额度面板+初始已用兜历史消耗。24 套全绿（SFTP 待回实验室部署）。锚点 a3796da。

## v105 · 2026-11-21 · fix

**全量审查批——四异源工位 17 项发现全部收口**

- A1 发票栏信号回归/B2 跨批口径分裂/B1 BOM 接线/C1 reconcile 超收死分支+回归锁/D1 quota 指令 args 错位/D2 运维台 GET 403/D3 cron 泄漏等。24 套全绿。锚点 87b91ca（哈希回填见 deb3eca docs 批）。

## v106 · 2026-11-23 · fix

**金额线瘫痪修复——v105 批 node -e patch 在 CRLF 文件静默未落盘**

- parseTotalAmount 导出缺失+cron cardFlowTask 漏停致生产 10:35 连续两日 throw；教训=CRLF 仓库禁用 \n-based replace 一律走结构化编辑；dryRun 复测徐进 ¥686.94 满线命中。24 套全绿。锚点 3a581ad。

## v107 · 2026-11-24 · feat

**金额线加张数线——FORM_ALERT_COUNT_TRIGGER=10**

- 单组笔数（票池+补充口径）≥10 也触发锁定（高阳洋 12 条 ¥368.97 实案），与金额线 OR 共享冷却，回执带触发原因。24 套全绿。锚点 b38dccd。

## v108 · 2026-11-24 · fix

**交付件原件直搬——blankPageOf 识别域判断不再污染交付域**

- 打印 PDF/docx 永远原件直接搬运（财务确认原件没问题而打印件半空白实案=pdfjs 渲染丢叠加层中文假阳性），blank 检测降级为标注信号，直搬回归锁入桩。24 套全绿。锚点 12eaaeb。

## v109 · 2026-11-28 · fix+perf

**补采异步化+枚举提速+卡文案修复**

- 判定即锁补采后台跑（完成自动重跑防递归）/listInstances 7 分片 8 路并发（376 实例 6~7 分钟→30s）/锁定后聚合 reconcile 消金额不符假警报（吴子建 1127 财务 reject 实案）/负差额过滤/缺开票内容文案软化/regen 刷新批次表（幂等）。24 套全绿。锚点 ad2370a。

## v110 · 2026-11-30 · fix

**版式数据层缺失检测（v110 三连：首版+二版修订）**

- PDF 票文本层<600 字符且无价税合计数值=数据层缺失并入 blankCount 标注（宣运-1130 实案 10 张打印空壳 ink 阈值抓不到）；二版判定改货物明细行特征（无 destroy 批量诊断的状态污染实证只有 050541 一张真空壳）+dataLayerMissingOf 加 finally destroy 防污染+卡文案升级重下指引；regen 端到端验收。24 套全绿。锚点 67ace74/915ad30/f65203e。

## v111 · 2026-12-01 · feat

**多图拼票——长发票分段拍/多页拍完整搬运**

- 识别失败的疑似发票图+队员 10 分钟窗内有成功采集→续图并入上一票附件（上限 4 张）不打回；拼票窗不跨队员，交付端多附件排版零改动。24 套全绿。锚点 942f29d。

## v112 · 2026-12-01 · fix

**合并多票 PDF 防线**

- parseInvoiceText 检测≥2 个互不相同 20 位票号→warnings 提示拆分或人工核对（三种形态实证：多文件已处理/多页同票号续页完整/单文件多票存量零实例但识别只取第一张的理论缺口补上）。24 套全绿。锚点 0fcb882。

## v113 · 2026-12-01 · feat

**lockBatch 多人合并锁定**

- options.persons 数组任一命中入批（三人小额零散票合并一单）。24 套全绿。锚点 40f33b1。


### v114 · 2026-12-03 · fix（锚 de9ccc6+fe171ac）
**三元组近似闸多票同申请豁免（曼波报「第二个没在系统里录入」——赵乙璠 202611300002 实案）**
- **实案**：一个审批挂丝杆+同步带两张 PDF（同供应商同日同价小票）——补采第 1 张（丝杆尾号 191646）落库后，第 2 张（同步带尾号 00061）被**三元组近似闸**误判「发票号错位重复」转人工 → 财务看到「第二个没在系统里录入」。
- **根因**：近似闸本意=防「同一张票 OCR 错一位重交」——但同申请下多张同日同价小票（多票分批交合法形态）全被误杀。
- **修复（backfillService）**：三元组近似命中时若**发票号完全不同且命中记录归属同一申请** → 放行落库（发票号精确闸已在前兜住真重复）；跨申请近似仍转人工。
- **测试**：24 套全绿。
- **运维补录**：同步带票经重放补收入库（includeApplyNos 强制重扫），迟到票归属自动-赵乙璠-1201。
- **v114 二版（首版部署后重放仍转人工抓到自己两个坑）**：①一版豁免引用 hf 在定义前（ReferenceError 被落表 catch 吃成「落表失败」——调试桩实证）；②真对照票是**另一单的 ¥15 小票**（赵乙璠同日两单同价，短票无税号 → 三元组退化「日期+金额」二元组跨申请误杀）——二版加**同提交人豁免**（curSubmitter 用发起人 id 一致性，发票号全异=新票）。重放实测 collected=1，两版豁免链都触发。
- **教训**：转人工类 catch 会把代码错误（ReferenceError）伪装成业务失败（「落表失败」）——排查时先看错误原文再信业务文案。
### v115 · 2026-12-08 · fix（随本提交落地）
**采集重复双写修复（曼波报「每张发票在文件里出现了两次」）**
- **实案**：交付件/docx 里同尾号标题成对出现（1208 批 17 个标题唯一仅 9）——采集表 22 组票号各有两条记录（不同 record_id、采集时间差 0~1s、批次字段一致）。**新旧批次全有**（27备赛11无人机1 等老批 ×8 + 1208 等 12-8 新批 ×14）。
- **根因**：12-1/12-8 两次全量补采**双进程并发**（第一次后台超时挂起未死 + 第二次前台重跑）——`withRecordLock`/`backfillRunning` 全是进程内互斥，跨进程双查重闸互不可见 → 同票双落。
- **修复（backfillService）**：`backfillCollect` 进程内重入闸后加**跨进程 lockfile**（`data/backfill.lock` wx 原子创建；残锁 30 分钟超龄自动接管；持锁心跳 touch 防误判；等锁最长 120s 超时抛错）。
- **数据修复**：22 组重复记录各删一条（保留信息最全的），采集表 464→442 条、票号重复组清零；1208 批 17→9 张（真实张数）——**批次表「张数/金额合计」需随 regen 刷新**（v109-D 漂移刷新已覆盖）。
- **测试**：24 套全绿。
- **教训**：进程内互斥原语（Map/布尔闸）在「多进程部署形态」（本地直调+生产服务并存）下是装饰品——跨进程资源必须 lockfile/OS 级锁。
