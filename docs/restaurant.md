# 餐厅模块使用说明

本文对应单账号定制版新增的餐厅世界（SCENE 3）。牧场沿用仓库已有的 `ranch-*` 实现，农场沿用既有实现。

## 已实现

- 进入 `global_scene_id=3`，解析 `PlayerSceneLoginReply.restaurant_scene_ext_data`（字段 12），执行完自动回到农场场景（1）。
- 餐厅页面：`/restaurant`。展示等级、开放订单、到期结账、菜品档口、垃圾、营业预测、离线结算、员工/学习者/布局/装修评分。
- 自动控制（默认关闭）：
  - `checkoutDue`：把已到 `checkout_at_ms` 的订单加入 `ProcessOrders.checkout_order_ids`；
  - `cleanTrash`：清理自己餐厅 `social.trashes` 中的垃圾；`can_clean_trash` 是访问好友餐厅时的访客权限标记，不作为自己清理的门槛；
  - `autoOrders`：按当前餐厅等级的自然来客节奏生成新顾客订单；等级 34 为每 6340ms 一单，单轮最多 `maxOrdersPerRun` 单；每单消耗一个 `flow_control` 令牌并遵守容量限制；
  - `autoRestock`：已解锁菜品低于容量 50% 时补满，使用美食金币（道具 1034），始终保留 `coinReserve` 金币；
  - `autoReplace`：有更高收益的已掌握菜谱时，先把旧菜卖到低库存（5% 阈值）再执行 `ReplaceDish`，避免浪费已备库存；
  - `autoResearch`：当前没有研究中的菜谱且存在值得研究的高收益菜谱时，在保留金币的前提下调用 `ResearchRecipe`；
  - `coinReserve`：默认 300000 美食金币；`maxOrdersPerRun`：默认 5（允许 1–10）；
  - `submitOrders`：旧版实验开关保留兼容；新策略使用 `autoOrders`，默认关闭旧开关；
  - `pollIntervalMs`：巡回周期，默认 120 秒，允许 30 秒–30 分钟。
- 手动操作：
  - 手动补菜（必须先确认；调用 `RestockDish` 请求体中的 `slot`，回包会返回 `costs`）；
  - 手动测试下单（必须先确认；调用 `POST /api/restaurant/place-order`，用于验证 `place_id` 与真实回包）；
  - 刷新状态（进入餐厅并可选调用 `GetRestaurant`）。
- 只读详情：菜谱进度、员工概览、学习派遣、当前布局（用 `GetLayout` 读取当前布局的家具与扩建信息）、各等级家具上限（`furnitureLimits`）、已拥有/可购买家具与皮肤（`buildInventory`）、装修等级门槛与加成（`decorLevelRewards`）。
- 安全边界：员工招聘/辞退/换岗、学习派遣、家具与布局升级、好友蹭菜/清理社交物品仍不自动执行。

## 启动与环境变量

单账号部署时建议设置：

```powershell
$env:FARM_SINGLE_ACCOUNT = '1'
```

`FARM_SINGLE_ACCOUNT=1` 时，首次创建第二个账号会被 `/api/accounts` 拒绝；更换账号必须先删除原账号。默认不设置时保留上游的多账号能力。

账号登录、Code 刷新、Worker 启动仍沿用仓库原有流程：

```powershell
corepack pnpm build:web
node %USERPROFILE%\path\to\qq-farm-evolution\core\client.js
```

Windows 上可在 PowerShell 中设置环境变量后启动。实际路径以本机部署目录为准。

## API

所有接口都要求面板登录 Token（`x-admin-token`）及账号头（`x-account-id`，面板会自动带）。

- 并发保护：同一物理连接同时只能有一个餐厅场景租约；页面读取已对并发占用做短暂重试。并发占用时返回“餐厅正在处理其他操作，请稍后刷新”；只有一次场景租约本身执行超过 12 秒才会返回“本次餐厅场景处理超时，请稍后重试”。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/restaurant/state?refresh=1` | 进入餐厅场景并读取状态；`refresh=1` 再调用一次 `GetRestaurant` |
| GET | `/api/restaurant/snapshot` | 最近一次读取并缓存的快照，不访问游戏 |
| GET | `/api/restaurant/automation` | 当前策略、上次执行、最近错误、自动布局状态 |
| GET | `/api/restaurant/metrics?limit=240` | 最新指标、装修/等级/菜单看板、历史采样、累计及每日收支 |
| POST | `/api/restaurant/automation` | 保存策略（部分字段即可） |
| POST | `/api/restaurant/run` | 立即执行一次当前餐厅策略 |
| GET | `/api/restaurant/aux?view=...` | 只读详情：`recipeProgress` / `employment` / `staffCandidates` / `studyDispatches` / `layoutSet` / `furnitureLimits` / `buildInventory` / `decorLevelRewards` |
| GET | `/api/restaurant/study-candidates?hostGid=...&hostType=...` | 进入指定主机餐厅后读取可偷学候选；`hostType` 使用官方 `HostType`（真实玩家 0、系统 NPC 1） |
| GET | `/api/restaurant/visitor-view?hostGid=...&hostType=...` | 只读查看好友/系统餐厅访客视图（进入主机的场景操作由偷学流程内部处理） |
| POST | `/api/restaurant/study-pay` | 结算已完成/待结算学习派遣：`{ dispatchId, confirm:true }`；完成态实测费用为 0，并返回熟练度结果 |
| POST | `/api/restaurant/restock` | 手动补菜；必须带 `{ slotId, count, confirm: true }` |
| POST | `/api/restaurant/place-order` | 手动测试下单；必须带 `{ placeId, confirm: true }` |
| POST | `/api/restaurant/layout-preview` | 官方 `PreviewSaveLayout` 预览桌椅移动；body `{ updates: [{ instanceId, x, y, direction, zoneId? }] }`；不保存 |
| POST | `/api/restaurant/layout-move` | 先官方预览再 `SaveLayout` 保存桌椅移动；必须带 `{ updates, confirm: true }`；预览有费用时还需 `acceptCosts: true` |
| POST | `/api/restaurant/layout-optimize` | 重新枚举紧凑桌位并官方预览；`{ apply: false }` 只预演；`{ apply: true, confirm: true }` 才可能保存，有费用不自动保存 |
| POST | `/api/restaurant/hire-staff` | 雇佣系统 NPC/好友员工；`{ targets: [{ source, targetId, tierId, job, cfgId }], confirm: true }`；会扣工资 |

## 餐厅利润最大化策略

策略参数来自官方客户端 `RSTRestaurantDish`、`RSTRestaurantDishSlot`、`RSTRestaurantLevel`、`RSTRestaurantCfg` 配置，生成物为 `core/src/services/restaurant-strategy-config.generated.json`。

1. **订单吞吐**：按当前餐厅等级的 `enter_interval_ms` 生成顾客订单；等级 34 为 6340ms/单、场景上限 19。保留余数累计节奏，单轮订单数受 `maxOrdersPerRun`、并发订单容量与 `flow_control` 反馈约束；遇到 `CAPACITY_LIMIT` 自动临时下调单轮数量。
2. **菜单收益**：主菜按 `sell_price - buy_price` 排序，只使用已掌握（`recipe_state=2`）且当前等级允许的菜谱；配餐按等级自动可用。当前 Lv34 最优已掌握组合为 1902017/1903017/1902016 与 1900417/1900416；1901017 研究完成后会自动替换第三主菜。
3. **库存与金币**：低于容量 50% 的档口补满；按美食金币 1034 的价格计算成本，保留 `coinReserve`。当前服务器实测补菜单价与配置一致（1902017=141、1903017=141、1902016=132、1900417=74、1900416=69）。
4. **研究**：当前有研究任务时暂停新研究；只有存在比当前最弱档口更高收益、可研究且金币充足（扣除保留量）的菜谱时才发起。
5. **垃圾/结账**：清理与到期结账持续运行；轮询周期 30 秒。
6. **暂不自动**：员工招聘/辞退、学习派遣、家具与布局升级（不改变已验证的现有员工和装修）以及好友社交操作。

参考当前经营快照（Lv34）：营业预测会随时间波动，实测区间约 318–567 单/小时；历史峰值对应毛收入约 274635 美食金币/小时。实测一轮 4–5 单可自动下单并结账，补菜 3 个档口共消耗 757683 美食金币。

## 监测、历史与自动布局

- **历史采样**：每次自动周期或错误后更新累计指标，并按 60 秒桶写入 `history`（同一分钟内多次 30 秒周期合并，避免丢采样；最多 1440 点）；包含等级/经验、装修分与档次、订单/到期/垃圾、员工/学习者、官方预测、平均库存、生成/接受/拒绝订单、结账、回执、回执金币/经验、补菜支出、清理数、错误数。`/api/restaurant/metrics` 同时返回 `dashboard`（等级/装修进度、官方预测、每档位 `profit/buy/sell/stockValue`、平均库存）与累计/每日 `metrics`。
- **可视化面板**：餐厅页面显示等级/装修进度条、营业收入趋势、订单与结账趋势、预测单量与库存趋势、桌位 SVG 示意图、档口利润/库存条、运营商累计和最近 12 条历史采样。
- **收益最大化预设**：面板可一键将 `autoOrders/autoRestock/autoReplace/autoResearch/autoLayout/autoHire/autoStaffOptimize/autoStudy/checkoutDue/cleanTrash` 打开，保留金币 300000、每轮最多 5 单、30 秒巡回；员工目标在开启 `autoStaffOptimize` 时按当前等级/菜单/批量动态计算，未开启时使用 `staffCookTarget/staffWaiterTarget` 手工值。
- **自动偷学**：`autoStudy` 开启后，仅在 `GetStudyDispatches` 没有学习/待结算记录时执行。主机来源为历史学习派遣记录里去重后的 `(host_gid, host_type)`；进入每个主机的访客餐厅读取候选，按官方 `RSTRestaurantDish.condLevel`（`cond: 餐厅等级:N`）选出**唯一等级最高**的菜品；同等级按更短学习时长、更高预期熟练度、较小 dish_id 依次决胜。只会派发 1 条 `DispatchStudy`，存在活跃学习记录时不会派发第二条。自动读取/派发间隔按剩余学习时间动态安排在 10 分钟内；无候选时 1 小时后重试，主机读取失败时 30 分钟后重试。满熟练度 `state=2` 时自动调用 `PayStudyTuition` 结算（实测无预扣费用，本次 id20 结算后熟练度 8/8、state=3）；不足满熟练度的 `state=2` 不自动付费，等待人工处理。
- **自动补员工**：`autoHire` 开启后，当前员工数低于目标总人数时读取员工概览与候选；优先补服务员（可用好友候选通常比 NPC 灵活），再补厨师；只在候选可用、合同档位工资存在且扣费后仍保留 `coinReserve` 时雇佣。开启 `autoStaffOptimize` 时，目标不使用手工值，而是每次按当前等级 `employee_limit`、现有 guard、主菜 `cookTime`、预测/batch 订单量动态计算：厨师=`ceil(需求/3600*平均主菜 cookTime*1.25)`，服务员=`min(maxOrdersPerRun, 员工上限-guard-厨师)`；当前 Lv36 为 **4 厨 + 5 服 = 9 人**（含 1 个 guard 名额时自动降到 4+4）。`/api/restaurant/automation` 返回 `staffPlan`；未能补员时记录 `staffAuto.lastError` 并在 30 分钟后重试。
- **自动布局（含客人等待时间）**：`autoLayout` 开启后，在 `level:score.total:decorLevel:服务员数:每批订单:巡视频率:用餐时长` 变化（或距上次检查超过 6 小时）时重新枚举紧凑桌位。每个候选先按官方 Waiters 配置（`move_step_ms=500`、`collect_time_ms=1000`）计算上菜/结账任务时长，再用 FIFO 服务员队列模拟每批 `maxOrdersPerRun` 单的等待：每单等待=上菜排队+上菜时长+结账排队+结账时长（用餐时间不计入），按 **P95 等待 → 平均等待 → 总步数** 排序；只有同数量下严格更优、或新增可用桌椅时，且预览无费用才 `SaveLayout`。失败有 10 分钟冷却，不阻断订单/补菜。该模型不含厨房烹饪队列、顾客入座步行和真实寻路，属于静态代理，不是官方计时。
- **员工补员（手动接口）**：`/api/restaurant/hire-staff`、`staffCandidates` 仍可用；`autoHire` 已自动运行时作为手动兜底。当前账号实际员工可能低于动态目标，`autoHire` 会记录 `no-candidate` 并等待候选。
- **收益参数**：回执金币/经验直接计入累计；除补菜支出外的工资、装修一次性支出没有官方逐笔接口，面板中的“净金币”仅指回执金币减自动补菜支出。

## 数据文件

- Worker 数据目录下：`restaurant-<账号哈希>.json`，保存策略、快照、提交去重记录、上次执行结果、历史采样 `history`、累计指标 `metrics` 和自动布局状态 `layoutAuto`。
- 餐厅操作不会覆盖牧场的 `ranch-operations-*.json`。

## 测试

核心餐厅测试：

```powershell
cd core
node --test test/restaurant-*.test.js
```

现有牧场/场景回归：

```powershell
node --test test/ranch-*.test.js
```

Web 构建：

```powershell
corepack pnpm build:web
```

## 协议生成物

`core/src/services/restaurant-proto.generated.js` 由官方客户端 bundle 的 `restaurantpb`、`globalscenepb`、`corepb`、`shoppb`、`mallpb` 模块生成。客户端更新后可重新生成：

```powershell
node core/scripts/generate-restaurant-proto.js <官方 game.js 路径>
```

## 尚未验证 / 已知边界

1. **`ProcessOrders` 语义已小号实机验证**：`PlaceOrder` 的 `place_id` 可使用 1、2、20 等整数，服务端按并发容量接受/拒绝；`checkout_order_ids` 到期结账成功返回 `receipts`。每轮快速下单会消耗令牌，`flow_control.token_window` 与 `CAPACITY_LIMIT` 自动调节。
2. **自动补菜已实机验证**：低于 50% 的档口补齐，`costs` 返回美食金币扣款；当前由 `autoRestock` 自动执行（不再只有手动）。每个补菜 RPC 前会按配置价重新核对保留金币线；服务端实际扣款高于配置价导致余额击穿保留线时，本轮停止后续补菜并记录 `stoppedForReserve`。
3. **自动菜单替换/研究**：当前账号 1901017 仍在研究中，因此线上尚未触发实际替换；策略逻辑已由单元测试覆盖，研究完成后会先卖到 5% 库存再替换。
4. 员工换岗/裁员、自动召回或提前被驱逐后的部分学费支付、布局升级以及好友餐厅的蹭菜/清理社交仍未自动化；只保留只读和手动。
5. 机器人会话与桌面微信同一账号同时在线会互相踢下线（已实测一次），请只保留一个在线端。
7. 自动布局的“上菜/结账步数”是自建曼哈顿距离代理，不是官方客户端实际寻路时间；官方预览只验证占位、分数与费用。当前账号 Lv36 已摆 15 桌、仓库另有 1 张（Lv36 上限 16），自动布局签名 `36:17055:4` 会触发新增第 16 桌。2026-12-30 实机发现 `SaveLayout` 返回 1054410（服务端只接受最近一次预览）：代码已改为候选按步数从优到差排序，遇到第一个合法预览即停止并立即保存，不再预览后续候选。新增桌子的线上保存结果以 `layoutAuto` 与日志为准。
6. 当前运行期请求预算为总 140/60 秒、好友 100/60 秒、单接口 40/60 秒，限流保持开启；餐厅布局预览/移动、仪表盘刷新和自动布局没有关闭限流。频繁手动预览、验证期间累计看到 `droppedTotal` 增加（最近一次为 12），但没有触发熔断；正常自动周期继续成功。若持续出现预算拦截，应优先减少手动预览次数而不是关闭限流器。
