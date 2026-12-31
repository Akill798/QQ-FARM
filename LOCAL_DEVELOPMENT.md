# 本地二开说明（QQ Farm Bot / 单账号餐厅自动化）

本仓库在 `Xb-Fishing/qq-farm-evolution` 基础上保留了当前本机二开成果。源码、测试和运行配置已同步到 `Akill798/QQ-FARM` 的 `main`；本文件说明本地二开包含什么、如何验证、哪些边界仍是人工开关。

## 1. 基线

- 上游：`Xb-Fishing/qq-farm-evolution`
- 本地分支：`feature/restaurant-single-account`
- 单账号运行：`FARM_SINGLE_ACCOUNT=1`，账号 ID `1`
- 服务入口：`http://127.0.0.1:3007`
- 最近本地提交：
  - `54d8353` 餐厅活跃奖励
  - `1c91ca1` 合入目标仓库 LICENSE
  - `9317a91` 自动领取餐厅任务
  - `7cd7732` 餐厅任务读取与手动领取
  - `4ae7ea1` 餐厅任务只读/领取路由
  - `0525837` 布局方案列表三级冗余
  - `4c562dd` GetLayoutSet 1020002 处理
  - `511cbd2` 餐厅协议 57/57 路由
  - `94b5e58` 员工侧与地图点约束
  - `2f73657` 餐厅自动化、试配研究与安全门禁

## 2. 本地新增能力

### 2.1 单账号与场景调度

- 单账号绑定，禁止多账号共用运行数据。
- 农场、牧场、餐厅共用场景租约和请求预算；新增餐厅自动任务与现有调度隔离。
- 餐厅失败不会把错误吞成“未知错误”：动作错误、顶层错误码、场景抢占错误均有日志。

### 2.2 餐厅订单与运营

- 自动提交开放订单、结账到期订单、清理本店垃圾。
- 自动补菜：根据库存、目标余量、服务器价格和 `coinReserve` 控制支出。
- 自动菜单优化：仅替换可确认有收益的档口。
- 自动研究闭环：`RevealRecipe`（按需揭示）→ `TrialRecipe`（必须 matched）→ `ResearchRecipe`；试配失败/预算不足/食材不足会退避，不绕过。
- 自动偷学：候选比较、派遣、学费结算；沿用现有经营预算。

### 2.3 员工与任务

- `GetEmployOverview` 同时读取 `employer_state` 与 `employee_state`。
- `employeeSummary` 只输出 ID、状态、工资、信任检查摘要；不输出好友资料/头像/gid。
- 手动工资/雇佣奖励领取：`POST /api/restaurant/employee-claim`，必须 `confirm:true`，只允许历史 `status=2` 雇佣。
- 餐厅任务：`GET /api/restaurant/aux?view=restaurantTasks`，使用 `TaskService.TaskInfo(global_scene_id=3)`，只保留 task_type 7/8/9。
- `autoRestaurantTasks`（默认 false）自动领取，普通任务每次最多 3 个、活跃奖励每次最多 1 组，固定不分享翻倍；领取后重新读取核对。
- 手动任务领取：`POST /api/restaurant/task-claim`，必须 `confirm:true`。

### 2.4 布局安全

- 当前布局以 `GetLayout` 为准；地图点（含 `(7,4)`、`(8,4)`、`(8,3)`）与 pickup 点作为布局候选禁用点。
- 保留 x8 y5 起步规则；自动布局保存前记录 `previousLayout`，保存后连续两轮 `NO_TABLE` 自动回滚并关闭 `autoLayout`。
- 布局方案列表三级回退：
  - `GetLayoutSet` → `GetLayout` 逐槽位探测 → 官方静态方案配置；
  - 当前游戏服务 `GetLayoutSet` 返回 `1020002 ErrUnknownMethod`，已永久标记不支持，不反复重试；
  - 静态方案只读展示，标记 `ownership_unknown`，不冒充已拥有/已解锁。
- 等待模型：按官方服务员/厨师/顾客时长计算；布局候选同口径比较；不作为官方实时计时。

### 2.5 运营观测与策略

- `/api/restaurant/automation` 返回 `staffPlan`、`staffAuto`、`layoutAuto`、`studyAuto`、`taskAuto` 和策略。
- `/api/strategy/evaluate` 只产生建议，`autoApply` 默认 false；手动应用有 confirm 和审计。
- 策略评估会读取最近 60 分钟运行数据（生成/接受/拒绝/错误、员工数、预测订单）、动态 `staffPlan`、`staffAuto` 和 `orderBatchCap`：
  - `autoStaffOptimize=true` 时使用动态员工目标，不再用旧的 4 厨 2 服静态目标误报；
  - 显示自适应订单上限低于策略上限、候选不足和近期容量拒绝率等 warning；
  - `autoRestaurantTasks` 已加入已验证策略字段，可被评估与安全补丁白名单识别。
- UI 新增/完善餐厅概览、只读详情（菜谱/员工/学习/任务/布局/家具/仓库/档次）和自动控制开关。

## 3. 本地文件与模块

| 文件 | 作用 |
|---|---|
| `core/src/services/restaurant-service.js` | 餐厅自动化主服务、员工/任务/布局/研究/偷学 |
| `core/src/services/restaurant-codec.js` | 官方 57 个餐厅 RPC 路由 |
| `core/src/services/restaurant-wait.js` | 等待/员工目标代理模型 |
| `core/src/services/restaurant-strategy.js` | 菜单/研究/利润策略 |
| `core/src/services/restaurant-tasks.js` | 餐厅任务与活跃奖励解析 |
| `core/src/services/restaurant-map-config.generated.json` | 官方地图点 |
| `core/src/services/restaurant-layout-schemes.generated.json` | 官方静态布局方案 |
| `core/src/services/account-strategy-optimizer.js` | 账号策略评估 |
| `core/src/services/account-strategy-auto.js` | 自动应用与回滚 |
| `core/src/controllers/admin-restaurant-routes.js` | 餐厅管理接口 |
| `core/src/runtime/data-provider.js` | 账号/worker 调用封装 |
| `core/src/core/worker.js` | 餐厅定时任务与 API 调度 |
| `web/src/views/Restaurant.vue` | 餐厅面板 |
| `docs/restaurant.md` | 餐厅自动化运行说明 |
| `LOCAL_DEVELOPMENT.md` | 本文件 |

## 4. 运行与验证

```powershell
cd C:\Users\Akill\Desktop\qq-farm-helper\work\qq-farm-evolution\core
node --test test/restaurant-service.test.js test/restaurant-codec.test.js test/restaurant-tasks.test.js
cd ..
corepack pnpm -C core exec eslint src/services/restaurant-service.js src/services/restaurant-codec.js src/services/restaurant-tasks.js
corepack pnpm build:web
```

服务按项目现有方式启动：`node --env-file=.env core/client.js`（工作目录为仓库根目录）。凭据只保存在本机 `.env`，不进入仓库。

最近验证结果：

- 定向测试 **87/87 通过**；
- core 定向 ESLint 通过；
- Web 构建通过；
- 餐厅接口 57/57 路由覆盖；
- `GET /api/restaurant/aux?view=restaurantTasks` 实机返回 4 个任务；
- 自动任务已实机领取任务；`taskAuto.lastError=null`；
- 活跃奖励当前 `actives=[]`，逻辑仅单测覆盖；
- `GetLayoutSet` 当前服务器未注册（1020002），布局视图回退当前 layout。

## 5. 安全边界与已知限制

- `autoRestaurantTasks` 默认 false；当前账号可手动开启；不自动分享翻倍。
- 自动任务只处理类型 7/8/9；不处理农场任务。
- 不自动开始/决定信任检查（会消耗道具、产生随机结果）；仅展示 `employeeSummary.trustChecks`。
- 不自动辞退、改岗位、购买/切换布局、家具升级、蹭饭、研究加速、偷学召回；这些动作需要确认和独立策略。
- `GetLayoutSet` 不可用；静态布局方案不是服务端拥有列表。
- 活跃奖励当前实机无数据，不能声称已在本账号实机领取。
- 上游新餐厅模块（`restaurant-menu/social/tasks/events/ledger`）与当前自定义服务架构不同，只按需独立移植，不直接覆盖本分支。

## 6. 后续建议

1. 观察 `TaskInfo.actives` 出现后的活跃奖励自动领取。
2. 评估 `RecallStudy` 只读/手动入口，不自动处理有随机损失的 `MoochDish`。
3. 若要把上游新餐厅架构迁入，先做模块级对比和回归，不要整文件覆盖。
4. 每次本地二开变更同步更新本文件和 `docs/restaurant.md`，再生成新的目标仓库快照。
