# MateLink App 全盘审核与竞品对照

2026-12-06，台北。审核对象为 Android App、Go 数据链和微信小程序之间的交接。iOS 和 Web 单独记验收状态。竞品依据截至本日可查的官方功能说明，功能可用性可能随地区、车型、订阅和账号变化。业务结论需回到同车、同记录和实际数据源。

## 可复核的版本与证据

| 对象 | 固定身份 | 结果范围 |
| --- | --- | --- |
| App 主干 | `d22a2c06c1400e175c434fac07de5e6030487238`，tree `8a304eb8ca7f6effc84d9021a75aa060a9920fd4` | [主干 CI 47503486290](https://github.com/Jovifei/tesla-master-mimo/actions/runs/47503486290) 16 项通过。Debug 2,095 通过，Release 2,087 通过、8 跳过。双 lint、R8、Go 全量、vet、race、PG18 与 20 万点门槛通过。 |
| 最近有真机回执的 App | `com.matelink`，PR #63，2.1.95 (115) | 同车同记录百公里能耗、断网回显、刷新保旧值通过。一笔历史充电接口点数与 Room 实存点数相符。#65、#66 是 CI 和测试阶段。详细证据见 [当前状态](CURRENT-STATE.md) 和 [验收矩阵](ACCEPTANCE-MATRIX.md)。 |
| 微信上次读取的实际包 | Android Android 实机 0.7.27 / `9327bcdfa360` | 一条抽样的行程有距离、速度和轨迹，能耗和 SOC 缺失；首页最近行程跳错日期；更多页滚动遮到状态栏；软件页显示历史数为 0，无法从该页读到当前版本。记录为该包上的真实现象，数据源和分支根因仍需分开核对。 |
| 微信待验候选 | 0.7.30 / `ead3bf7a3b3b`；输入 `3b5e9fe237dfe4761b0dcf5dd59eacfcb7f0c309`；归档 `d34c3de30a65913562973d3194fbf108ec4763f2` | 105 文件/1,663 测试，类型与资源检查通过；42 个入口有开发工具夹具扫页。扫页只验证路径和文本渲染，126 项参数实际效果及 Android、iPhone 微信同包仍待验。[PR #62](https://github.com/Jovifei/tesla-master-mimo/pull/62) 叠在 [PR #61](https://github.com/Jovifei/tesla-master-mimo/pull/61) 上，执行前核对远端状态。 |
| 微信当前后续候选 | [草稿 PR #67](https://github.com/Jovifei/tesla-master-mimo/pull/67)，`755d53b909af2df34457494ca74cdd32857db803`，0.7.30 构建 `d37859aa74dd` | 原 PR #62 之上的后续修复。开发回执记 1,774 测试、类型检查、两套构建和 42 个入口；本轮读回 PR/head。仅预览，Android/iPhone 同包与缺样估算需求 MP-D01–D03 仍待。 |

## 竞品的功能及数据

| 竞品 | 已在官方资料公开的展示 | MateLink 对照与可借鉴的做法 |
| --- | --- | --- |
| Tesla App | 车辆状态、续航、位置、软件版本；Charge Stats 按期间和地点类型聚合充电 kWh、估算费用、平均每 kWh 费用，自定义电价并标明估算口径。 | MateLink 有首页、充电和费用入口。将位置类型、时间范围、电量与费用并列；在有应用版本、车辆固件和可信更新源三种输入时分别展示。 [Tesla App 手册](https://www.tesla.com/ownersmanual/2020_2024_modely/en_us/GUID-F6E2CD5E-F226-4167-AC48-BD021D1FFDAB.html) · [充电统计](https://www.tesla.com/support/tesla-app/charge-stats) |
| Tessie | 行程路线和能效；行驶耗电采用 BMS 数据。充电历史含位置、电量、费率与费用。电池健康趋势明确采样前提。 | MateLink 已有行程曲线、效率和电池入口。按电量来源、覆盖时间和样本资格说明能耗为何可算；缺样仍显示独立的距离及其他已知字段。 [行程](https://help.tessie.com/article/43-drive-tracking) · [能效](https://help.tessie.com/article/59-driving-efficiency) · [充电](https://help.tessie.com/article/143-charge-tracking) · [电池](https://help.tessie.com/article/39-battery-health) |
| TeslaFi | 充电位置、功率和 SOC 曲线、费用、车辆软件历史；区分加入电池的电量与充电侧消耗。 | 用两种明确命名的充电字段保留来源和单位。先做历史可对账和可用数据展示，再评估多一条曲线的实际收益。 [充电记录](https://about.teslafi.com/charge-tracking/) · [功能说明](https://www.teslafi.com/userlogin.php?betaTo=%2F) |
| TeslaMate | 自托管看板包括 Drives、Charges、效率、电池、续航与软件更新等。统计和曲线受记录器实际收集的数据制约。 | 沿用来源、覆盖区间和证据质量表达；个人 TeslaMate 归档与 Fleet 的身份和记录窗口继续分开。 [官方看板](https://docs.teslamate.org/docs/screenshots/) · [常见问题](https://docs.teslamate.org/docs/faq/) |

## App 功能、风险与缺口

下表里的源码入口在固定 App 主干可定位。每个入口仍按 [用户需求](USER-REQUIREMENTS.md) 和 [验收矩阵](ACCEPTANCE-MATRIX.md) 逐项判定。

| 范围 | 当前读到的证据 | 问题或待验 |
| --- | --- | --- |
| 仪表盘、导航 | 有 `DashboardScreen`，七天电量趋势在最近行程上方有历史 Android 回执。 | 用同候选检查小屏、大字、最新与历史跳转，以及立刻显示已保存值。 |
| 行程列表、详情、能耗与速度 | 有 `TripDetailScreen`、`TripDetailViewModel`、`WeightedEfficiency`。指定样本的百公里能耗和冷启动有实证。 | App 对自然新增行程、其他缺样行程及更多历史记录仍需对账。微信缺能耗属另一端实证。缺少可信距离或能量时，分别按字段记录原因；跨记录使用旧值、把缺失写成 0、负值或单位混用列为门禁失败。 |
| 地图、出发/到达和充电地点 | 已有地点回填、地图入口和高德配置历史改动。 | 在线高德新请求、具体充电历史地点与配置实际加载仍需证明。把配置缺失、供应商错误、位置缺失、记录错配四类状态区分开。历史地点仅使用记录时窗内合格来源。 |
| 充电、费用、热力图 | 有 `ChargeDetailViewModel`。目标一笔跨过来源绑定和实存点数门槛。 | 连续多笔历史、不同采集时间与重叠错范围、空值、真实零、累计费用与地点仍需覆盖。充电侧用电与入电池电量保留不同含义。 |
| 更多、参数与专题页 | 有 `MoreScreen` 与效率、里程、电池、温度、胎压、续航、费用、时间线、哨兵等入口。 | 入口存在后逐项验证真实值、时间、单位及缺值说明；有部分字段可用时保留展示。更多页导航、系统栏和返回检查 Android 与微信各自执行。 |
| 当前版本、车辆固件、软件更新 | Android 已有应用与车辆版本分开呈现的历史回执；微信 0.7.27 软件页实见空。 | 真实更新源、已装/最新/失败状态及固件更新历史逐项验；未观测到更新和可证明已最新是两种条件。 |
| 通知、恢复、离线 | 现有 `TripNotificationManager`、`CompletedChargeNotificationManager`、Worker 和本机状态。目标详情的断网回显和刷新保旧值已通过。 | 自然行程/充电完成的系统通知和前台弹窗计数未验。冷启动、迟到响应、重复回放、重切车的隔离与单条历史回读是独立项。 |
| Fleet、授权、iOS、Web | Android 登录、数据就绪和来源选择均有源码入口；Go 有历史来源绑定；iOS 与 Web 有工程。 | 多人 Fleet 真车、独立 iOS 构建与真机、Web 当前修订实际状态都无本轮新验收。不能从 Android 单辆试用推导其他端可放量。 |
| 视觉与性能 | 产品已有 Apple 风格目标，当前产品页面和历史设计证据可作为比对基线。 | 安全区、长数字和单位、更新页/更多页空态、读屏以外的可读性、动效性能各需测量。保持数据卡可读和先有可信值，再评估玻璃材质。 [Apple 材质指引](https://developer.apple.com/design/human-interface-guidelines/materials) · [Android 性能指标](https://developer.android.com/topic/performance/benchmarking/macrobenchmark-metrics) |

本审核未进行新 App 实装、Fleet 扩围、实车操作、业务写入或发布。通知连弹留未验，仅 已授权车主 车辆维持已授的可回退灰度。执行建议和两路复核另见 [下阶段计划入口](NEXT-STAGE-20261206.md)。
