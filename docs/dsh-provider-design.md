# DSH provider 设计：把 `evofenceRuntime` 真正接到一个会话上

> 状态：设计稿，未实现。实现前需要第 6 节的决策。
> 对象：向 Cordis 提供 `evofenceRuntime` 服务的独立插件（provider）。它不属于 `integrations/deepseek-harness` 这个 bundle，但 bundle 的 `inject` 现在要求它存在才会激活。
> 依据：[DshComposition](../src/hosts/dsh/types.ts)、[CreateSessionRequest](../src/runtime/session/types.ts)、[BudgetPolicy](../src/protocol/objects/policy.ts)、[config 面](config.md)、[DSH 插件审查](dsh-plugin-review.md)。

## 0. 一句话结论

最小可用的 provider 不是“把 CLI 包一层”，而是：**为每个被治理的原生 agent 构造一个单节点、单轮次的 kernel 会话种子**，预算从 `.evofence/contract.yaml` 映射，没有映射依据的字段一律 fail closed（拒绝激活或拒绝该会话），绝不猜。子代理与 USD 计价在 MVP 明确不覆盖。

## 1. 事实与约束（源码为准）

### 1.1 provider 必须交出的对象

`DshComposition`（[types.ts:133](../src/hosts/dsh/types.ts#L133) 起）：

| 字段 | 要求 |
| --- | --- |
| `version` | 必须 `>=0.2.2-rc.5`，否则 binding 直接拒绝 |
| `helpers` | `message(text)`、`defineTool(def)`、`projectionSchema.parse` |
| `ports` | `store`、`artifacts`、`clock`、`digest`、`policy`、`evaluator`，以及 `leaseTtlMs`/`effectTtlMs`/`maxConcurrentAgents`/`depth`/`maxDepth` |
| `sessionFor(agent)` | 返回 seed 或 `null`；同一个 agent 重开时必须返回**同一份** seed |
| `usageSource` | `'host-normalized'`（DSH 的 usage 已归一化） |
| `allowTool(effect, exec)` | 每个原生工具调用的第二道许可；没有额外策略时返回 ok |
| `onObservation(observation)` | 只收 metadata（type / hostSessionId / seq / callId / isError），不得依赖 prompt |

### 1.2 seed 的形状

`CreateSessionRequest = SessionSeed + { epoch, protocol }`（[types.ts:18](../src/runtime/session/types.ts#L18)、[types.ts:112](../src/runtime/session/types.ts#L112)）：

| 字段 | 来源 | 备注 |
| --- | --- | --- |
| `sessionId` | `agent.id` | adapter 强制 `sessionId === agent.id === agent.session.id` |
| `graph` | `compileGraph(spec)` | 编译后的图，不是 YAML |
| `graphRef` | `{graphId, revision, digest}` | digest 覆盖 canonical spec |
| `policy` | BudgetPolicy | 见 1.4 映射 |
| `reservePerRequest` | 正整数 micro-USD | kernel 强制；不是可选项 |
| `grants` | `DelegationGrant[]` | 至少要有一条 root grant |
| `operations` | `{nodeId: {kind, payload, inputRefs}}` | 节点不会隐式变成工具调用 |
| `epoch` | `1` | 新会话 |
| `protocol` | `PROTOCOL` 常量 | 从 `evofence/protocol` 取 |

### 1.3 `.evofence` 能给什么、不能给什么

四份 YAML（[config.md](config.md)）里，provider 能稳定拿到的只有：

- `contract.yaml` 的 `budgets.*`、`objective.command`、`capabilities.authority_ceiling`、`protected_paths`、`allowed_evolution_surface`；
- `config.yaml` 的适配器设置。

**拿不到**：task graph、`maxInputTokens`、价格表、会话工作目录。这四项必须由 provider 自己的配置或显式拒绝来补齐（见 1.5、1.6）。

### 1.4 两个硬约束

1. **`agent.options.maxTokens` 必须是 1..`policy.maxOutputTokens` 的整数。** 缺失或超限时 adapter 在派发前返回 `EFK_BUDGET_NOT_AUTHORIZED`（[port.ts:123](../src/hosts/dsh/port.ts#L123)），provider 不允许替用户改宿主 options。
2. **`NativeAgent` 只暴露 `id`、`session`、`status`、`options{maxTokens,provider,model}`**（[types.ts:39](../src/hosts/dsh/types.ts#L39)）。**没有 cwd**，所以 provider 无法“按项目目录治理”。这是 1.6 的第一个未决问题。

### 1.5 激活顺序

bundle 的 `inject` 含 `evofenceRuntime`；Cordis 会等到 provider 发布服务后才应用 bundle（已验证：无 provider 时 0 工具，provider 后到后 6 工具）。provider 自己的激活不能反过来依赖 bundle 的任何服务。

### 1.6 已有的失败语义（provider 要顺着它设计）

- `sessionFor` 返回 `null` = composition 明确拒绝：该会话 deny-all 工具，**永不重试**。
- `sessionFor` 抛错或 adapter 内部失败 = 临时失败：该会话先被 shield，下次 idle 重试最多 3 次。
- 因此 **`sessionFor` 必须快、幂等、无长 I/O**；需要读文件的决策应在激活时预先算好，而不是每次 attach 才读盘。

## 2. 设计决策

### D1 治理单元：一个原生 agent 一个 kernel 会话，MVP 单节点图

- 每个 `agent/created` 由 adapter 调一次 `sessionFor(agent)`；provider 为被允许的 agent 生成一个 kernel 会话。
- MVP 的图是**一个 terminal 节点**，`operations[nodeId] = { kind: 'host.agent', inputRefs: [], payload: { context: null, toolName: null, argumentsRef: null, graphRef: null, targetIds: [], assetRef: null, previousSnapshot: null, deliveryGuarantee: 'none' } }`。
- 一次 `evofence_continue`（或 `step`）就是一次 `host.agent` 效果，等于一次原生模型请求；这与 adapter 的“一个效果一次请求”完全对齐，不需要多节点调度器。

理由：多节点图需要 task 图作者与 fan-in/fan-out 语义，MVP 用不上；单节点已经能提供“每轮可判定 + 预算 + 证据”。

### D2 谁能被治理：显式 opt-in，默认拒绝

由于 provider 看不到 cwd（1.4），可用的准入信号只有 `agent.id`、`options.provider/model`、以及 provider 自己的配置。MVP 提供三种模式，默认第一种：

1. `allow: 'listed'` —— 配置里列出允许的 session id（或 id 前缀）；其余返回 `null`。
2. `allow: 'all'` —— operator 显式打开；所有会话都治理（危险，仅测试）。
3. `allow: 'models'` —— 按 `options.provider/model` 白名单。

**推荐 MVP 用 `listed`**：最小权限、可测试、不会因为一次安装把所有会话都拖进内核。要按工作目录治理，就得扩展 adapter 暴露 cwd（见第 6 节 Q1），不在本次设计里做。

### D3 预算映射：contract → BudgetPolicy

| contract `budgets` | kernel `BudgetPolicy` | 规则 |
| --- | --- | --- |
| `max_iterations` | `maxRequests` | 直接映射；必须有值 |
| `max_tokens` | `maxOutputTokens` | 再取 `min(contract.max_tokens, agent.options.maxTokens)`；缺失 `agent.options.maxTokens` → 该会话返回 `null` |
| `max_wall_clock_ms` | `maxWallMs` | 直接映射 |
| `max_usd` | `maxUsdMicros` | **只有存在冻结价格表（`priceRef`）时才能设非 null**；没有价格表 → 只能 `null`（仅 `development` 类别允许），否则拒绝激活 |
| — | `maxInputTokens` | contract 没有，provider 配置**必填**；缺失即拒绝激活（不猜） |
| — | `maxConcurrentRequests` | provider 配置，默认 `1` |
| — | `priceRef` | 价格表 artifact；MVP 为 `null` |
| — | `poolId` / `category` / `authorizationRef` | `poolId` 由 provider 配置；`category: 'development'`；`authorizationRef: null`（非 controlled-experiment） |
| — | `missingUsagePolicy` | 固定 `'retain-reservation'` |

`reservePerRequest` 是 kernel 必填的正整数。没有价格表时它无法表达真实成本，provider 必须提供 `reserveMicrosPerRequest` 配置并**在文档里说明它只约束并发节奏，不是 USD 记账**。这是 MVP 的已知妥协，不能悄悄设成 1 假装免费。

### D4 grant 与 scope

- root grant：`{ grantId: 'dsh-grant-' + agent.id, rootAuthorityRef: provider 配置的 authorityRef, scope, budget: policy, issuedEpoch: 1, expiresAt: now + maxWallMs, remainingDepth: provider 配置, maxConcurrency: policy.maxConcurrentRequests, revocationEpoch: 0, revoked: false }`。
- `scope`：`workspaceRef: null`、`trustDomain: 'same-user'`、`readResources`/`writeResources` 从 `allowed_evolution_surface` 与 `protected_paths` 推导**资源 id**。contract 里是路径 glob，不是资源 id；MVP 用空数组（等价于只允许 `host.agent` 操作，不放宽资源），并在 provider 文档里说明。
- 不使用 `delegate()`（子代理不覆盖，见 D6）。

### D5 存储与恢复

- MVP：`createMemoryEventStore` + `createMemoryArtifactStore`（零 I/O、零凭据；重启即丢，符合“未确认不重放”）。
- durable：显式配置 SQLite 路径（默认不启用），并确认该 store 实现 `sessionMetadata`（`recovery.ts` 依赖它保存 receipts/usages/boardLinks）。路径不得落在仓库内；建议 `~/.evofence/`。
- 同一 agent 重开时，`sessionFor` 必须返回同一 seed（adapter 以 `source === 'resume'` 走 `runtime.open`）。seed 的生成必须**只依赖 agent id 与预先算好的配置**，不能依赖时间或随机数；`epoch` 恒为 1。

### D6 子代理：MVP 不覆盖，写清门槛

adapter 对子代理的 `agent/created` 同样调用 `sessionFor`；所以“是否治理子代”完全由 provider 决定。

- **MVP（推荐）：不覆盖。** 对没有显式名单记录的 child 返回 `null`；README 已声明子代理不在治理面。这不会产生错误结论——只会少覆盖。
- **Phase 2：覆盖。** `sessionFor(child)` 用 `delegate(parentGrant, { scope: 子集, budget: 子预算, depth: remainingDepth - 1, maxConcurrency }, now)` 派生 child grant，child 图同样是单节点。需要先满足：父 grant 持久化、child 生命周期与父会话绑定的清理规则、预算竞争的测试。`delegate()` 已经强制“只缩小”，不要自己复制 grant。

### D7 评估器

- MVP：`evaluator.evaluateTask` 返回 `EFK_CAPABILITY_UNSUPPORTED`，`evofence_evaluate` 因此失败——**这是诚实结果**，不要用一个固定 `true` 冒充通过。
- Phase 2：用 `contract.objective.command` 作为独立评估进程。这是任意命令执行，必须 operator 显式打开、限制超时与输出、并记录到 observation；不属于本设计的最小面。

### D8 观察与诊断

`onObservation` 只存 metadata，建议按类型计数并落 provider 自己的日志：

- 新增的 `continue/settled`（`isError` 表示排队那轮成败）与 `projection/register-failed` 必须被处理；后者意味着 `evofenceNative` 视图不可用，但治理仍继续。
- 不得把 prompt、工具参数、凭据写进 observation；adapter 的 `unexpected()` 已经只保留 stage 与 typed error。

### D9 配置形态（建议）

provider 自己的 Cordis `Config`（由 profile 保存，不写进 `.evofence`）：

```
enabled: boolean
repoRoot: string            // 读 .evofence/contract.yaml 的根
allow: 'listed' | 'all' | 'models'
sessions: string[]          // listed 模式的 id/前缀
models: string[]            // models 模式
maxInputTokens: number      // 必填；contract 没有
maxConcurrentRequests: number   // 默认 1
reserveMicrosPerRequest: number // 必填；无价格表时的占位
maxDepth: number            // 默认 0/MVP 不覆盖子代理
store: { kind: 'memory' } | { kind: 'sqlite'; path: string }
evaluate: 'off'             // MVP 只有 off
```

配置缺失任何必填项 → provider **不发布服务**（bundle 因此不激活），错误写进 host log；不要发布一个“半坏”的 composition。

## 3. 最小实现流程

1. **加载并校验配置**：`repoRoot/.evofence/contract.yaml` 走现有 `src/lib/config`（未知字段/缺失字段 fail closed）。
2. **预算映射**：按 D3 生成 `BudgetPolicy`；任何必需项缺失 → 拒绝发布。
3. **种子工厂**：`buildSeed(agent)` 返回 `CreateSessionRequest`（单节点图 + root grant + operations）。纯函数，不读盘、不取时间。
4. **ports**：memory store/artifacts；`clock.now = Date.now`；`digest` 用 `sha256`；`policy` 用 `deriveAuthority`（root grant 与 node demands）；`evaluator` 返回 unsupported。
5. **发布**：作为独立 Cordis 插件提供 `evofenceRuntime` 服务；`sessionFor` 只对被允许的 agent 返回种子。
6. **验收**：见第 4 节。

伪代码（只表达形状，不是可运行代码）：

```js
export const name = 'evofence-dsh-provider';
export const inject = []; // provider 不依赖 bundle；bundle 依赖它
export function apply(ctx, config) {
  const contract = loadContract(config.repoRoot);
  const policy = mapBudget(contract.budgets, config);   // 失败则 return（不提供）
  const composition = {
    version: DSH_HOST_VERSION,
    helpers: { message, defineTool, projectionSchema },
    ports: { store, artifacts, clock, digest, policy: policyPort, evaluator },
    sessionFor: agent => admitted(agent, config) ? buildSeed(agent, policy, config) : null,
    usageSource: 'host-normalized',
    allowTool: async () => ok(undefined),
    onObservation: observation => providerLog(observation),
  };
  ctx.provide('evofenceRuntime', composition);
}
```

## 4. 验收标准（实现时必须全部满足）

1. **无 provider**：bundle 不激活，`tools.size === 0`（已有真实 Cordis 证据，作为回归基线）。
2. **listed 模式**：只有名单内的 agent 被绑定；名单外会话被 deny-all 且不重试（现有 C5 测试覆盖拒绝路径）。
3. **maxTokens 规则**：缺少 `agent.options.maxTokens` 的会话返回 `null`，不产生派发。
4. **预算不可映射**（缺 `maxInputTokens`、`max_usd` 非 null 但无价格表、`max_tokens` 缺失）：provider 不发布服务；host log 有明确原因。
5. **一轮闭环**：fixture LLM 下 `step` 产生一次 `host.agent` 请求、一份 receipt；`continue` 后能收到 `continue/settled`。
6. **重启**：memory 模式重启后未知效果保持 unknown、不重放；durable 模式能恢复 receipts/usages/boardLinks。
7. **不产生付费请求**：provider-live 需要单独授权；MVP 只跑 fixture。

## 5. 非目标

- 不做多节点 task 图调度、fan-in/fan-out；
- 不做 USD 计价（没有冻结价格表）；
- 不做子代理覆盖（Phase 2）；
- 不做 CLI 子进程探测、凭据发现；
- 不声称 worktree 或进程隔离；adapter 的 capability 声明保持不变。

## 6. 需要拍板的问题

1. **会话准入没有 cwd**：接受 `listed` 模式，还是先扩展 `NativeAgent`/adapter 暴露工作目录？推荐前者；后者会改宿主契约，需要单独评审。
2. **USD 预算**：MVP 关闭（`maxUsdMicros: null`，development 类别），还是要求先有冻结价格表 artifact？推荐前者，但必须写明“USD 未启用”。
3. **子代理**：MVP 不覆盖是否可接受？（adapter 侧已经能把每个 child 交给 provider；覆盖只是 Phase 2。）
4. **durable store**：MVP 是否必须 durable，还是 memory 起步？推荐 memory 起步，durable 作为配置项。
5. **评估器**：是否允许 provider 执行 `objective.command`？这是任意命令执行，默认关闭。
