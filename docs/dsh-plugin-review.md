# DSH 插件审查：从本质任务出发

> **状态**：这是 2026-11-25 的修复前审查快照；第 0–6 节的行号与删除面均指当时代码。第 7 节记录同日执行的修复。`src/hosts/dsh/delegation*.ts` 与两个 delegation 测试文件已按第 7 节删除，文中对它们的链接换成了代码引用。
>
> 审查对象：`integrations/deepseek-harness/*`（bundle 包）与 `src/hosts/dsh/*`（它加载的 host adapter）。
> 不在范围：EvoFence 内核、session runtime、CLI、其他宿主集成（除非“本质任务”需要它们）。
> 审查时间：2026-11-25。包含本轮新增或修正的代码（C5 的 `shield`、D4 的 `CONTROL_TOOLS`、README 两处），它们不享受“已证明正确”的待遇。
> 方法：全文件阅读 + 全仓库引用计数 + 真实 Cordis 复现；每条判定都附证据等级。
> 结论先行：**确认 1 个 P0**（激活时的 composition 快照使后到的 provider 永远不生效），**2 个 P1 范围问题**（整条 legacy delegation 路径在受支持配置下不可达；子代理完全在治理面之外）。P0 不复现不进 P0，本表按此执行。

## 0. 判定规则

### 0.0 术语

| 术语 | 本文含义 | 容易混淆的点 |
| --- | --- | --- |
| **bundle / 插件包** | `integrations/deepseek-harness` 这个包：manifest、patch、entry | 不是 Cordis 的“plugin 实例”，也不是 EvoFence 内核 |
| **host adapter** | `src/hosts/dsh` 的实现，被 bundle 通过 `evofence/hosts/dsh` 加载 | 与 bundle 是两个发布单元，版本可以不同步（A2） |
| **provider** | 向 Cordis 提供 `evofenceRuntime` 服务的插件 | 仓库里不存在（M4）；它不是“宿主” |
| **composition** | provider 交给 binding 的接口对象：helpers、ports、`sessionFor`、`allowTool`、`onObservation` | 不是“配置”，也不是“默认实现” |
| **bound / 被治理会话** | `sessionFor(agent)` 返回 seed，且 attach 成功的会话 | 与“restricted”（工具不可见）不是一回事；C5 让两者绑死 |
| **ungoverned / 未治理会话** | attach 失败或 provider 拒绝的会话；普通 DSH 工作继续 | idle 模式下所有会话都是这一类 |
| **shield** | attach 失败后对该 Agent deny 全部 6 个工具的动作（本轮新增） | 与 `restrict`（host API）不同，shield 是我们对它的调用策略 |
| **budget gate / request gate** | 派发前的 `maxTokens` 准入 / 模型请求 waterfall 里的准入 | C3：同一事实的两道门 |

### 0.1 本质任务（唯一标尺）

在真实 rc.5 宿主里，把一个原生 DSH 会话绑定到 EvoFence 内核日志：

1. **R1 接管条件**：只有 provider 显式供给 `evofenceRuntime` 时才接管；不接管时对普通会话零影响。
2. **R2 模型请求可判定**：接管后每一次模型请求都被授权或拒绝，且一个效果只消耗一次请求。
3. **R3 工具调用可判定**：接管后每一次工具调用都经过策略；宿主自身拒绝也要能留下痕迹。
4. **R4 失败即暂停**：判不了就暂停，未确认的原生结果永不重放。
5. **R5 卸载可逆**：卸载后普通会话照常，EvoFence 自己的注册全部回收。

任何代码，如果删掉它 R1–R5 仍然成立，就被判为“不服务于本质任务”。举证责任在代码，不在审查者。

### 0.2 五类之外的判定

- **防御性**：防外部边界（宿主对象、provider 输入、磁盘读回）→ 保留；防内部不变量（类型、构造顺序、我们自己的写入格式）→ 可疑，因为它把 bug 变成静默。
- **冗余**：按“在受支持配置（只有 rc.5）下是否可达”判。不可达就是死代码，写得多干净都一样。
- **逻辑错误**：必须给出“场景 → 期望 → 实际”。没有可执行场景的降级为“疑似”。
- **范围外**：不塞进五类，单独一节，因为它们的去留是产品决定，不是清理决定。
- **缺失面**：本质任务需要、代码里没有的东西，也单独一节。

### 0.3 证据等级

| 等级 | 含义 |
| --- | --- |
| 已复现 | 我在真实 Cordis 里跑出了可重复的现象 |
| 代码确证 | 路径、读取/写入点可由代码与全仓库引用计数唯一确定 |
| 测试确证 | 现有测试固定了该行为（删除/修改会牵连测试） |
| 推断 | 由代码与宿主契约推出，未端到端验证 |
| 未验证 | 已列入 [VERSION-MATRIX.md](../integrations/deepseek-harness/VERSION-MATRIX.md)，本轮不重复论证 |

### 0.4 动作与优先级

`keep` / `justify-with-comment` / `delete` / `rewrite` / `move-out-of-scope`。
P0 真实场景会出错且已复现；P1 影响本质任务、下次改这块必须处理；P2 记录，暂不动；P3 观察。

## 1. 总览表

| ID | 分类 | 位置 | 一句话 | 动作 | 优先级 | 证据 |
| --- | --- | --- | --- | --- | --- | --- |
| A1 | 莫名其妙 | [index.js:23](../integrations/deepseek-harness/index.js#L23) | 激活时快照 composition；后到的 provider 永远不生效，idle 模式仍装全套 hook 与 6 个工具 | rewrite | **P0** | 已复现 |
| A2 | 莫名其妙 | [index.js:3](../integrations/deepseek-harness/index.js#L3) | 入口优先加载同级 checkout 的 `dist/`，声明的 `evofence` 依赖被静默绕过 | rewrite | P2 | 代码确证 |
| A3 | 莫名其妙 | [binding.ts:18](../src/hosts/dsh/binding.ts#L18) | 当前 binding 仍接受 0.2.0-rc.2 composition，而 bundle 的 `engines.dsh` 禁止 rc.2 宿主 | rewrite | P2 | 测试确证 |
| A4 | 莫名其妙 | [types.ts:106](../src/hosts/dsh/types.ts#L106) | `guard?` 实际必需、`restrict?` 在 NativeContext 上无人读取、`stateOf?` 无人使用 | rewrite | P3 | 代码确证 |
| A5 | 莫名其妙 | [index.js:16](../integrations/deepseek-harness/index.js#L16) | `evofenceRuntime` 三路查找，第三路只为测试 mock 存在 | delete | P3 | 代码确证 |
| A6 | 莫名其妙 | [controls.ts:44](../src/hosts/dsh/controls.ts#L44) | 工具面在代码、README 表、`CONTROL_TOOLS` 三处各自维护 | justify | P3 | 代码确证 |
| A7 | 莫名其妙 | [README.md:35](../integrations/deepseek-harness/README.md#L35) | 文档与注释声称的行为与代码相反（`when` 谓词、logger 必然存在、factory 提供 loop bounds） | rewrite | P2 | 代码确证 |
| A8 | 莫名其妙 | [types.ts:78](../src/hosts/dsh/types.ts#L78) | 四个“无读者”字段是宿主 payload 的结构镜像（复核后改判保留） | keep | P3 | 代码确证 |
| A9 | 莫名其妙 | [composition.ts:15](../src/hosts/dsh/composition.ts#L15) | 工厂选项 `helpers`/`usageSource`/`onObservation` 从无调用者（已加注释说明它们只是测试/基座覆盖） | 已修 | P3 | 代码确证 |
| B1 | 无意义 | `delegation.ts:20` | 整条 legacy Team delegation 路径（810 行源码 + 384 行测试）在受支持配置下不可达 | move-out-of-scope → delete | **P1** | 代码确证 |
| B2 | 无意义 | [binding.ts:215](../src/hosts/dsh/binding.ts#L215) | `settle`/`session`/`projectBoard` 三个公开方法只有测试调用 | delete 或接回语义 | P2 | 代码确证 |
| B3 | 无意义 | [health.ts:33](../src/hosts/dsh/health.ts#L33) | `session.observations` 只写不读且无上限 | delete | P2 | 代码确证 |
| B4 | 无意义 | [composition.ts:192](../src/hosts/dsh/composition.ts#L192) | `maxPreSteps`/`allowMultiStepToolLoop` 仍被复制，但无人读取；测试仍在设置 | delete | P2 | 代码确证 |
| B5 | 无意义 | [index.ts:12](../src/hosts/dsh/index.ts#L12) | `readSessionReview` 再导出无生产消费者，只在测试里断言与 lib 恒等 | delete | P2 | 代码确证 |
| B6 | 无意义 | [composition.ts:45](../src/hosts/dsh/composition.ts#L45) | 默认组合的假实现（policy/defineTool/schema）随生产包发布，与 idle 空转绑定 | rewrite | P2 | 代码确证 |
| B7 | 无意义 | [index.ts:6](../src/hosts/dsh/index.ts#L6) | 17 个类型再导出在仓库外 0 导入（唯一外部引用是一个测试里的 `import type`） | rewrite | P3 | 代码确证 |
| C1 | 逻辑 | [index.js:25](../integrations/deepseek-harness/index.js#L25) | 注释声称“profile 可能先于 provider 加载”，而代码恰好不支持这一点（同一缺陷，不单独计数） | rewrite | **P0**（同 A1） | 已复现 |
| C2 | 逻辑 | [binding.ts:116](../src/hosts/dsh/binding.ts#L116) | resume 失败时 `sessions` 已写入且不回滚，调用方收到错误但会话仍可见 | rewrite | P2 | 代码确证 |
| C3 | 逻辑 | [port.ts:125](../src/hosts/dsh/port.ts#L125) / [binding.ts:280](../src/hosts/dsh/binding.ts#L280) | 同一个 `maxTokens` 事实在两处判定，错误码一处是 `EFK_BUDGET_NOT_AUTHORIZED`、一处是泛化 `Error` | rewrite | P2 | 代码确证 |
| C4 | 逻辑 | [binding.ts:308](../src/hosts/dsh/binding.ts#L308) | `guardTool` 两处调用，WeakMap 仅为让第二次通过（已加注释说明第二次只防“审批后参数被改”） | 已修 | P2 | 代码确证 |
| C5 | 逻辑 | [binding.ts:79](../src/hosts/dsh/binding.ts#L79) | 一次 attach 失败即永久 deny 该会话全部工具，不区分临时与永久（第 7 节已修：idle 重试，最多 3 次） | 已修 | P2 | 代码确证 |
| C6 | 逻辑 | [binding.ts:68](../src/hosts/dsh/binding.ts#L68) | `status().health` 与 `healthy()` 两套健康判定（已修：status 由 healthy 投影） | 已修 | P3 | 代码确证 |
| D1 | 冗余 | `delegation.ts` | delegation 与 binding/port/controls 是两套并行控制面，连内部函数都各写一遍 | delete | **P1** | 代码确证 |
| D2 | 冗余 | [binding.ts:45](../src/hosts/dsh/binding.ts#L45) / [port.ts:64](../src/hosts/dsh/port.ts#L64) | “会话是否仍为当前”有六个实现，条件包含关系不清（第 7 节已把注册表身份收敛为一个 helper） | 部分已修 | P3 | 代码确证 |
| D3 | 冗余 | [package.json:30](../integrations/deepseek-harness/package.json#L30) / [version.ts:2](../src/hosts/dsh/version.ts#L2) | 版本准入有 4 个实现，但 manifest 与常量之间有交叉断言（复核后降级，不会静默分叉） | keep | P3 | 测试确证 |
| D4 | 冗余 | [controls.ts:6](../src/hosts/dsh/controls.ts#L6) | `CONTROL_TOOLS` 与 `RESTRICTED_CONTROL_TOOLS` 两个列表，后者可由前者派生 | rewrite | P3 | 代码确证 |
| E1 | 防御 | [binding.ts:21](../src/hosts/dsh/binding.ts#L21) | 对 `inject` 已保证的 ctx 成员做 6 项 typeof 检查（文案已说明是宿主 API 漂移） | 已修 | P3 | 代码确证 |
| E2 | 防御 | [binding.ts:27](../src/hosts/dsh/binding.ts#L27) | 对 provider 提供的 composition 做 6 项 typeof 检查 | keep | P3 | 代码确证 |
| E3 | 防御 | [composition.ts:69](../src/hosts/dsh/composition.ts#L69) | 手写 `projectionSchema.parse` 校验持久化回读的形状 | keep | P3 | 代码确证 |
| E4 | 防御 | [composition.ts:54](../src/hosts/dsh/composition.ts#L54) | 默认工具定义的参数校验与宿主重复，且在 idle 下工具被隐藏后不可达 | move-out-of-scope | P3 | 代码确证 |
| E5 | 防御 | [binding.ts:62](../src/hosts/dsh/binding.ts#L62) | catch 围着 `canonical(exec.arguments)`，是宿主参数边界（复核后从“不可达”改判） | keep | P3 | 代码确证 |
| E6 | 防御 | [binding.ts:15](../src/hosts/dsh/binding.ts#L15) | 非空参数上的 null 守卫，实际是 JS 入口传入 null 时的边界（保留） | keep + comment | P3 | 代码确证 |
| O1 | 范围外 | [README.md:54](../integrations/deepseek-harness/README.md#L54) | README 仍把 legacy delegation 当能力介绍 | delete 段 | P2 | 代码确证 |
| O2 | 范围外 | [README.md:41](../integrations/deepseek-harness/README.md#L41) | “admin 工具只从模型 schema 移除、宿主仍保留能力”表述不准（已改为 agent 视图 + 另一 scope） | 已修 | P2 | 推断 |
| O3 | 范围外 | [composition.ts:88](../src/hosts/dsh/composition.ts#L88) | 默认组合同时扮演“provider 基座”与“idle 占位”，两个角色互相冲突 | justify | P2 | 代码确证 |

> 缺失面 M1–M5 不计入本表，见第 3 节。

## 2. 分类正文

### A. 莫名其妙的

#### A1（P0，已复现）激活时快照 provider，idle 模式空转

`apply()` 在激活瞬间读一次 `ctx.get('evofenceRuntime')`，读到 `undefined` 就构造默认组合（[index.js:25](../integrations/deepseek-harness/index.js#L25)）。默认组合的 `sessionFor` 恒为 `null`（[composition.ts:188](../src/hosts/dsh/composition.ts#L188)），所以：

- 之后任何 provider 出现都不会被使用——binding 拿的是构造时的对象，不是每次调用再查服务。
- 但 bundle 仍然完整加载：6 个工具全局注册、9 个 `ctx.on` 监听、1 个 guard、1 个 projection、每个 Agent 一条 deny-all restriction。
- 注释（[index.js:26](../integrations/deepseek-harness/index.js#L26)）写着“a profile may load the bundle before any runtime provider exists”，而这正是代码不支持的场景。

**场景**：profile 里 provider bundle 排在 integration 之后（把自定义 provider 后加进 profile 是最自然的顺序）。结果：插件“已安装、已启用”，会话从不被治理，除了一条没人看的 warn 之外没有任何信号。

**复现**（真实 Cordis，Electron-as-node；脚本为一次性，未入库）：

```text
after activation: tools registered = evofence_continue,evofence_evaluate,evofence_pause,evofence_reconcile,evofence_resume,evofence_status
after activation: ctx.get(evofenceRuntime) = undefined
after provider load: ctx.get(evofenceRuntime) is provider = true
provider.sessionFor calls after agent/created = 0
tools still registered = 6
```

**判定**：R1 被违背——不是“不接管”，而是“假装可以接管却永远不接管”。这不是纵深防御，是激活期缓存导致的逻辑错误。

**动作（三选一，需决策）**：

1. 把 `evofenceRuntime` 加进 `inject`：provider 不出现就不激活。最诚实，代价是“装了但没 provider”时插件不加载（正是 R1 想要的效果）。
2. 惰性解析：`agent/created` 时再 `ctx.get('evofenceRuntime')`，并按会话选择组合。支持后到 provider，但要处理“同一插件先后用两个组合”的一致性问题。
3. 保留 idle，但 idle 模式只注册空插件（不建 binding、不注册 hook/工具），并在 provider 出现时通过 Cordis 的 `inject` 回调重新激活。

推荐 1 + 2 的组合：默认必需（1），并在文档里保留惰性解析作为可选项（2）。无论选哪个，“捕获一次就永久”的现状都必须消失。

#### A2（P2）入口优先加载同级 checkout 的 dist

[index.js:3](../integrations/deepseek-harness/index.js#L3) 先判断 `../../package.json` 是否叫 `evofence`，是则 import `../../dist/hosts/dsh/index.js`。这行代码让插件的实际行为依赖安装目录的形状，并且在一个 checkout 形状的安装里静默绕过声明的 `evofence@0.5.1` 依赖。`dist/` 缺失时抛的是文件路径错误，不是“请先构建”。

**场景**：把仓库链接进 profile 后改了 `src/` 但忘了 `npm run build` → 插件加载的是上一次的 dist，且没有任何提示。README 的“先 build 再 link”是作者约定，不是机制。

**动作**：依赖优先（`evofence/hosts/dsh`），把 checkout 旁路收敛到一个显式开关（如 `EVOFENCE_DSH_DEV_DIST=1`），并在走旁路时校验 `dist` 存在且版本一致。

#### A3（P2，测试确证）版本门有两个门

`binding.ts:18` 允许 `composition.version === '0.2.0-rc.2'`，而 bundle 的 `engines.dsh` 是 `>=0.2.2-rc.5`。也就是说同一个适配器对“宿主版本”和“组合版本”给出两套准入。测试 [dsh-adaptation-fixes.test.js:1010](../test/dsh-adaptation-fixes.test.js#L1010) 正好在 rc.2 composition 上跑当前 binding，把后门固定成了“合法行为”。

**判定**：R1/R5 不依赖它；它只是让“rc.5 only”的声明在代码里不成立。要么承认支持 rc.2（那就把 engines 改回去），要么删掉后门。

#### A4（P3）类型契约与运行时要求不一致

- [types.ts:108](../src/hosts/dsh/types.ts#L108)：`tools.guard?` 可选，但 [binding.ts:23](../src/hosts/dsh/binding.ts#L23) 强制要求，缺失即抛。
- [types.ts:111](../src/hosts/dsh/types.ts#L111)：`NativeContext.tools.restrict?` 全仓库 0 读取——真正被调用的是 `agent.ctx?.tools?.restrict`（[controls.ts:24](../src/hosts/dsh/controls.ts#L24)）。测试 mock 仍在实现它，等于为不存在的契约写代码。
- [types.ts:120](../src/hosts/dsh/types.ts#L120)：`stateOf?` 0 读取，仅测试 mock 实现。

**动作**：`guard` 改必需；删 `restrict`/`stateOf` 两个成员与 mock 实现。

#### A5（P3）三路服务查找

[readOptionalRuntime](../integrations/deepseek-harness/index.js#L16) 依次试 `ctx.get(...)`、`'evofenceRuntime' in ctx`、返回 `undefined`。Cordis 上下文一定有 `get`；`in` 分支只为老 mock 存在。测试 mock 同时提供了两条路，等于两条都测不到真实差异。

**动作**：删 `in` 分支，测试用 `get`。

#### A6（P3）工具面三处维护

`controls.ts` 的 6 个操作表、README 的“Tool surface”表、`CONTROL_TOOLS` 列表描述同一组工具。任何一处改名要改三处，且没有交叉测试。**动作**：README 表保留（面向读者），代码侧由一个数组派生描述与名单；测试断言两者名字集合一致。

#### A7（P2）文档与注释在说反话

三条本轮确证的反向证据：

1. README 曾写 “all six are registered with a host activation predicate”（`when` 方案），而代码早已改成**无条件注册 + per-Agent restrict**。本轮已修正该句；问题本身说明“实现换方案、文档没跟上”是这里的高频失误。
2. [composition.ts:1](../src/hosts/dsh/composition.ts#L1) 的文件注释说 “and loop bounds”，但该文件只转发 `maxPreSteps`/`allowMultiStepToolLoop`（192-193），没有任何 loop bound 逻辑。
3. [types.ts:145](../src/hosts/dsh/types.ts#L145)-148 的 `@deprecated` 注释说 “Implicit follow-up requests require fresh authority”，而实际拒绝是无条件的（[binding.ts:266](../src/hosts/dsh/binding.ts#L266)），不存在“fresh authority”路径。

**判定**：注释描述的是一个已不存在的设计；读者会按注释推理，得到与代码相反的行为。**动作**：删/改这三处注释，并把“注释里出现未来时态（would/may/requires fresh）”视为坏味道。

#### A8（P3，复核后保留）只写不读的字段是宿主镜像

初稿建议删除四个“无读者”字段，复核后不成立：

- [types.ts:78](../src/hosts/dsh/types.ts#L78) `PreStep.startsRequestSeries`：DSH 的 `PreStepDecision` 本身带这个字段，测试 fixture 也在产出它。
- [types.ts:19](../src/hosts/dsh/types.ts#L19) `NativeEvent.data.step`、[types.ts:43](../src/hosts/dsh/types.ts#L43) `agent.options.provider/model`、[types.ts:67](../src/hosts/dsh/types.ts#L67) `NativeToolResult.error`：都是宿主 payload 的结构镜像。适配器的类型应当描述宿主可能给出的形状，而不是只描述自己当前读取的字段；删掉它们会让下一次读这些字段时被迫用 `any`。

**动作**：保留。判定标准是“是否镜像宿主契约”，不是“当前有没有读者”。

#### A9（P3）从未被使用的工厂扩展点

[composition.ts:15](../src/hosts/dsh/composition.ts#L15)-20 的 `helpers`、`usageSource`、`onObservation` 三个选项：调用 `createDefaultDshComposition` 的地方没有一个传它们（测试改为直接在组合字面量上设置字段）。也就是说“默认组合可被局部覆盖”这条扩展路径从未被走通，却增加了 3 个分支与 3 个可选类型。

**修复**：在 `DefaultDshCompositionOptions` 上写明它只是测试/基座覆盖，不是激活兜底。

### B. 无意义的

#### B1（P1）legacy delegation：810 行源码 + 384 行测试的不可达路径

`createDshDelegationBinding` 只在 `composition.version === '0.2.0-rc.2'` 时工作（`delegation.ts:21`），而 bundle 在任何 rc.2 宿主上会被 `engines.dsh` 拒绝加载。受支持配置里它 100% 抛错。

连“死代码内部”都有死代码：`delegation-evidence.ts:8 save()` 在 `src/`、`test/`、`scripts/` 中 0 调用点；`delegation-guards.ts:68` 检查 `plan.target.provider !== 'spawn'`，而 `DelegationPlan.target.provider` 的类型就是字面量 `'spawn'`，比较永远为假；`delegation.ts:16` 把 `delegation-types` 再导出一遍，与 [index.ts:7](../src/hosts/dsh/index.ts#L7)-10 重复。

**删除面**（后续执行时按此清单）：

- 源码：`delegation.ts`(301)、`delegation-hooks.ts`(210)、`delegation-guards.ts`(90)、`delegation-evidence.ts`(89)、`delegation-types.ts`(70)、`delegation-delivery.ts`(50)；`port.ts:41-44` 的 legacy 分支；`types.ts:108` 的 batch 联合臂；`binding.ts:18-19` 的 legacy 版本豁免；`version.ts` 的 `DSH_LEGACY_TEAM_VERSION`；`index.ts:4`、`:7-10` 的导出。
- 测试：`test/l3-dsh-delegation.test.js`(280)、`test/l3-dsh-delegation-fixtures.test.js`(104)、`dsh-adaptation-fixes.test.js:1234`、`l3-dsh-session.test.js:246-248`；fixture 的 `legacy` 分支（[l3-dsh-fixtures.test.js:158](../test/l3-dsh-fixtures.test.js#L158)）。
- 文档与脚本：README 第 54 段与 Native operations 里的 delegation 描述；`scripts/probes/dsh-probe-support.mjs:14` 的第二个 rc.2 字面量与 `EVOFENCE_DSH_LEGACY_PACKAGE_ROOT` 路径。

**判定**：与 R1–R5 无关，且不可达。保留它只会让“支持矩阵”看起来比实际宽。

#### B2（P2）三个公开方法只有测试在调用

`DshBinding` 的 `settle`、`session`、`projectBoard`：`src/` 内 0 调用（内部用的是局部 `session()` 函数），调用点全部在 `test/`。生产路径里 `continue` 排队后无人等待结果；排队作业的失败只能通过 `status` 的 paused 状态间接看到。

**动作（二选一）**：删掉这三个方法并把“queue 即成功”写进工具描述与文档；或把 `settle`/`projectBoard` 接成事件/工具的一部分（例如 continuation 完成时发一条 observation）。

#### B3（P2）`session.observations` 只写不读

[health.ts:33](../src/hosts/dsh/health.ts#L33) 每次观察都 push，全仓库没有任何读取点（测试读的是 composition 回调的数组）。会话越长内存越大，且这份数据永远没人看。

**动作**：删字段；观察只走 `composition.onObservation`。

#### B4（P2）废弃的多步选项仍在流通

`composition.ts:192-193` 仍把 `maxPreSteps`/`allowMultiStepToolLoop` 复制进 composition，但 binding 已经不读它们；`l3-dsh-session.test.js:259-260`、`dsh-adaptation-fixes.test.js:714` 仍在设置，测试名“legacy multi-step options”会让读者以为它们有效。

**动作**：删字段与设置点，测试改用“一个效果只能花一次请求”的语义命名。

#### B5（P2）`readSessionReview` 再导出

[index.ts:12](../src/hosts/dsh/index.ts#L12) 把 `readKernelView` 重命名为 `readSessionReview` 导出。CLI 直接从 `lib/report/kernel-view` 导入（[session.ts:13](../src/lib/cli/handlers/session.ts#L13)）。唯一消费者是 [l5-cli-views.test.js:31](../test/l5-cli-views.test.js#L31) 的恒等断言。

**动作**：删除导出与该断言；CLI 与宿主适配器的耦合本来就应该是零。

#### B6（P2）默认组合的假实现随生产包发布

`defaultPolicyPort`（[composition.ts:88](../src/hosts/dsh/composition.ts#L88)）对任何 seed 都放行第一个 grant；`defaultDefineTool`（45）自带一套参数校验；`defaultProjectionSchema`（69）手写 `.parse`。这三位只在 idle 模式与测试里运行，而 idle 模式按 A1 永远不会绑定任何会话。也就是说：生产包里最像“能干活”的代码，在受支持配置里一次也不会执行。

**动作**：把“惰性组合”改名并显式标注为测试/缺省基座（例如 `createInertDshComposition`），生产路径要求 provider 明确提供 `sessionFor`/`allowTool`；或者把默认实现移到 `test/` 的 fixture 里。

#### B7（P3）类型再导出面没有外部消费者

[index.ts:2](../src/hosts/dsh/index.ts#L2)-10 再导出 17 个类型（`DshComposition`、`NativeHelpers`、delegation 全家桶……）。全仓库计数：0 个外部导入；唯一的外部提及是 [l5-sdk-surface.test.js:198](../test/l5-sdk-surface.test.js#L198) 的 `import type { DshComposition }`，用来编译检查类型形状。

**判定**：这不是“无用类型”（provider 需要实现 `DshComposition`，但类型检查不需要这个再导出）。作为公共子路径的类型面，它应该由 `types.d.ts` 直接暴露，而不是在 index 里叠一层手写清单——每加一个类型要记得改这里，漏了也没有测试会发现（测试只 import type 一个）。

**动作**：`export type * from './types.js'` 或直接删清单；delegation 类型随 B1 删除。

### C. 逻辑错误

#### C1（P0，同 A1）

见 A1。这里只补一条：这不是“边界防御过度”，而是“把激活时刻当成稳定事实”。Cordis 的服务表是可变的，代码按不可变处理。

#### C2（P2）resume 失败不回滚会话表

[binding.ts:116](../src/hosts/dsh/binding.ts#L116) 先 `sessions.set(agent.id, s)`，随后 117–126 的恢复/暂停失败直接 `return`。调用方（`agent/created` 监听器）拿到错误，但 `binding.session(id)` / `binding.status(id)` 依然返回这个会话。

**场景**：恢复快照损坏（`mergeSnapshot` 返回 `EFK_EFFECT_UNKNOWN`）→ attach 报错；宿主随后通过 `evofence_status` 看到 `degraded`，并可能认为会话已绑定。期望：attach 失败即从表里移除（或标记 unbound），状态查询应返回“未绑定”。

#### C3（P2）`maxTokens` 两处判、两种错误

派发前：[port.ts:125](../src/hosts/dsh/port.ts#L125) 用 `EFK_BUDGET_NOT_AUTHORIZED` 拒绝，不动原生状态。请求 waterfall：[binding.ts:280](../src/hosts/dsh/binding.ts#L280) 再判一次同样的值，失败时 `agent.cancel(...)` + `throw new Error(...)`——不是带 code 的 `HostResult`，宿主日志里拿不到 EFK 码。

**场景**：宿主在 effect 派发后改了 agent options（目前没有钩子会触发，但 DSH 的 options 是可变对象）→ 请求门取消 agent 并抛泛化错误；排查者只看到 `EvoFence did not authorize this model request`。

**动作**：让请求门也产出 `EFK_*` 码（或把“请求门”降级为断言并保留派发门作为唯一判定）。同一事实只应有一个判定点。

#### C4（P2）guard 调两次，WeakMap 只为第二次开绿灯

`tools/pre-execute` 记录 approval；`ctx.tools.guard` 检查 approval（[binding.ts:308](../src/hosts/dsh/binding.ts#L308)）；`tools/execute` 再调一次 `guardTool` 并删除 approval（[binding.ts:312](../src/hosts/dsh/binding.ts#L312)）。第二次检查的价值是“审批后参数被改”这一窄场景，代价是一个对象键的 WeakMap 和两套拒绝理由。若宿主未来不触发 `tools/execute`（只 guard），approval 不会被清理；若顺序变化，第二次检查是误报来源。

**判定**：这是有意的纵深防御。第二轮已加注释说明：第二次检查只负责“审批后参数被改”与消耗 approval，不是第二个策略决定；ordering 变化的回归测试尚未补。

#### C5（已修复，P2）`shield` 不区分临时失败

原状：[shield](../src/hosts/dsh/binding.ts#L79) 在 `attach` 任何失败后执行：deny 全部 6 个工具、清理函数进 `agentCleanups`、无重试。临时故障（store 抖动、journal 尚未创建）与永久拒绝（未委派）得到同一处理。

**场景**：provider 的 `sessionFor` 返回了一个 seed，但 `runtime.create` 因 store 写失败返回错误 → 该会话此后永远没有工具；用户只能重启会话。

**修复**（第 7 节第二批之后的第三批）：失败时记录来源与错误、打一条 host 警告，并在该 Agent 下一次 `agent/status = idle` 时**重试原 open/create 意图**，最多 3 次；composition 明确拒绝（`sessionFor` 返回 null）的会话不记录来源，因此永不重试。重试成功会回收 shield 并换成 admin 限制。

#### C6（已修复，P3）两套健康判定

`status()` 曾用 `disposed ? 'disposed' : fault === null ? 'active' : 'degraded'`，`healthy()` 用 `disposed → EFK_HOST_SESSION_MISMATCH`、`fault → err`。两个表示本身合理（视图 vs 判定），但 `disposed` 在一边是字符串、一边是错误码，且新增健康条件会漏进 status。

**修复**：`status()` 现在调用 `healthy(s)` 再投影成 `active | degraded | disposed`，判定只剩一个来源。

### D. 冗余重复

#### D1（P1，同 B1）delegation 与主路径并行

`delegation.ts` 重写了 attach/status/continue/teardown，`delegation-hooks.ts` 重写了事件挂载与工具审批，`delegation-evidence.ts` 重写了 receipt 构造、hook 覆盖判定与 usage 汇总，`delegation-types.ts` 重写了类型。下列决策各有两份实现（左：主路径，右：delegation）：

| 决策 | 主路径 | delegation |
| --- | --- | --- |
| receipt 构造 | `port.ts:27-32` | `delegation-evidence.ts:49-56` |
| hook 覆盖判定 | `port.ts:33-38` | `delegation-evidence.ts:57-61` |
| 工具审批 + 签名 | `binding.ts:52-67,304-321` | `delegation-hooks.ts:43-44,134-153,168-180` |
| 幂等/重复派发 | `port.ts:106-113` | `delegation.ts:107-115` |
| 取消确认 | `port.ts:228-242` | `delegation.ts:244-252` |
| reconcile 映射 | `port.ts:247-252` | `delegation.ts:267-271` |
| usage 汇总 | `mapping.ts:27-37` | `delegation-evidence.ts:37-48` |
| 能力缺口判定 | `port.ts:17-18,101-102` | `delegation.ts:105-106` |
| 任务板所有权 | `mapping.ts:43-64` | `delegation-hooks.ts:184-207` |

任何一处修复都要记得改两遍。删除面见 B1。

#### D2（部分修复，P3）“会话是否仍为当前”曾有六个实现

1. attach 内联：`request.sessionId === agent.id === agent.session.id` + 注册表身份（[binding.ts:110](../src/hosts/dsh/binding.ts#L110)）
2. `current()`：`sessions.get(id)?.agent === agent`（[binding.ts:45](../src/hosts/dsh/binding.ts#L45)）
3. `isCurrent()`：再加注册表身份与 `!disposed`（49）
4. port `sessionFor()`：`request.sessionId` + 注册表身份（[port.ts:59](../src/hosts/dsh/port.ts#L59)）
5. 控制工具 caller：注册表身份（[controls.ts:39](../src/hosts/dsh/controls.ts#L39)）
6. 效果绑定：`effect.binding.hostSessionId !== session.agent.id`（[port.ts:98](../src/hosts/dsh/port.ts#L98)）

**修复**：注册表身份收敛为 `health.agentRegistered(ctx, agent)`，上述 1/3/4/5 都改用它；`current()`（映射表身份）与第 6 条（效果绑定）语义不同，保留。剩下的差异现在只在调用点注释里说明“防的是什么”，不再各写一遍 `ctx.agents.get`。

#### D3（P3，复核后降级）版本准入的重复实现

| 层 | 位置 | 被谁钉住 |
| --- | --- | --- |
| 1. 包清单 `engines.dsh` | [package.json:30](../integrations/deepseek-harness/package.json#L30) | [integrations.test.js:403](../test/integrations.test.js#L403) 与 [dsh-adaptation-fixes.test.js:407](../test/dsh-adaptation-fixes.test.js#L407) |
| 2. 自实现 semver | [version.ts:8](../src/hosts/dsh/version.ts#L8) | [dsh-adaptation-fixes.test.js:480](../test/dsh-adaptation-fixes.test.js#L480) |
| 3. binding 再判 composition.version | [binding.ts:18](../src/hosts/dsh/binding.ts#L18) | 同上 |
| 4. 探针自己的 `versionMatches`/`versionFailure` | [dsh-probe-support.mjs:15](../scripts/probes/dsh-probe-support.mjs#L15) | 探针测试 |

初稿说“两份字面量各自被钉住、可静默分叉”，复核后不成立：`dsh-adaptation-fixes.test.js:407` 直接断言 `pkg.engines.dsh === DSH_HOST_RANGE`，因此包清单与代码常量不可能只改一边还全绿。探针的 `legacyVersion` 已在第 7 节随 B1 删除。剩下的重复是“自实现 semver + binding 再判”两层，它们共享同一常量，不会漂移。

**动作**：保留现状；若要进一步收敛，把 `version.ts` 的常量改成由构建脚本从清单生成，而不是再加重试逻辑。

#### D4（P3）两个工具名单

`CONTROL_TOOLS`（6 个）与 `RESTRICTED_CONTROL_TOOLS`（4 个）在 [controls.ts:6](../src/hosts/dsh/controls.ts#L6) 并列。后者 = 前者减 `status`/`continue`。

**动作**：从 `CONTROL_TOOLS` 派生，或定义 `MODEL_VISIBLE_CONTROL_TOOLS` 再取差集。

### E. 防御性质（内部不变量）

这一节只列“不服务于外部边界”的检查。删掉它们不会改变 R1–R5，只会让编程错误更早暴露。

#### E1（P3）对 ctx 成员的 6 项 typeof 检查

[binding.ts:21](../src/hosts/dsh/binding.ts#L21)：`ctx.on`、`ctx.effect`、`agents.get/list`、`tools.guard/register/execute`、`sessionProjections.register`。其中只有 `tools.guard` 在类型上是可选的；其余 5 项类型非空、`inject` 也保证服务存在。方法缺失只可能是宿主 API 漂移。

**判定**：介于内部与外部之间。作为“宿主漂移诊断”有价值，但错误信息应说明是宿主契约变化，而不是笼统的 “requires native agents, guarded tools and session projections”。**修复**：错误文案已加上 “the host API does not match this bundle”。

#### E2（P3）对 composition 的 6 项检查

[binding.ts:27](../src/hosts/dsh/binding.ts#L27) 检查的是 provider 提供的外部对象。**保留**。唯一问题是 `ports == null` 这种弱检查与后面的深字段使用不成比例，建议补 `ports.store/clock/digest` 的存在性或在类型层收紧。

#### E3（P3）手写 projection schema

[composition.ts:69](../src/hosts/dsh/composition.ts#L69) 的 `.parse` 校验 `hostSessionId`/`lastSeq`/`requests`。宿主会对历史数据调用 `parse`，所以保留是合理的（防磁盘/跨版本数据），但应注明“校验的是持久化回读，不是内存形状”。

#### E4（P3）默认工具定义的参数校验

[composition.ts:54](../src/hosts/dsh/composition.ts#L54) 重复了宿主的工具参数校验；而 idle 模式下这 6 个工具被 `shield` 全量 deny，任何执行都会被宿主判为 UNKNOWN_TOOL，所以这段校验在受支持配置里不可达。**动作**：随 B6 一起移出生产路径。

#### E5（P3，复核后保留）catch 保护的是宿主参数

[binding.ts:62](../src/hosts/dsh/binding.ts#L62)-65 的 try/catch 不是围着 `WeakMap.get`（它确实不会抛），而是围着 `toolSignature(exec)` → `canonical(exec.arguments)`。`exec.arguments` 来自宿主的 ToolRuntime，可以对循环引用或其他不可序列化值抛错，所以这是外部边界检查。初稿把它判成“不可达”是错的，本轮复核后保留。

**动作**：保留；若要更直白，把 try 缩到 `toolSignature` 一行并注释“宿主参数不可序列化时拒绝执行”。

#### E6（P3）非空参数上的 null 守卫——保留

[binding.ts:15](../src/hosts/dsh/binding.ts#L15) 的 `composition === null` 守卫在类型上多余，但 JS 入口会把它不信任的 provider 值直接传进来（[index.js:38](../integrations/deepseek-harness/index.js#L38)），所以它是真实的边界检查。**判定**：保留，注释说明来源是入口而非内部调用。

## 3. 范围外残留与缺失面

### O. 范围外残留

- **O1**：README 仍把 legacy delegation 作为“支持的能力”介绍（[README.md:54](../integrations/deepseek-harness/README.md#L54)）。删代码时同步删段。
- **O2（已修复）**：README 原说 admin 工具“restricted from model schemas … the host/user keeps the capability”。DSH 的 `restrict` 会把工具从该 Agent 的整个视图移除，不是只从 schema 移除；现在表格改为 “withheld from this agent's view”，并注明另一个 host scope 才能调用。
- **O3（已修复）**：默认组合（B6）同时扮演“provider 基座”与“idle 占位”的两个角色，现已拆清：B1 删掉 idle 路径后，`createDefaultDshComposition` 只作为测试/基座，`DefaultDshCompositionOptions` 的注释与 README 都写明了这一点。

### M. 缺失面（不在五类）

- **M1**：没有真实 profile 的激活/卸载证据（VERSION-MATRIX 已列）。
- **M2（已修复）**：`sessionProjections.register` 的 rejection 曾不可观测——注册返回的是可调用 thenable，binding 只把它当 disposer，失败后继续在“没有投影”的状态下运行。现在 [projection.ts](../src/hosts/dsh/projection.ts) 接住 rejection：保留 disposer 语义，失败后在下一次 attach 时以一条 `projection/register-failed` observation 报告（只在有会话时报告一次），并打一条 host 警告；`DshStatus` 形状未改。
- **M3（P1，推断）**：子代理不在治理面。binding 只按 `exec.agent` 查 `sessions`；DSH rc.5 的 subagent 由 `subagents` 服务创建，`agent/created` 会触发，但 `sessionFor(child)` 通常返回 null → 未绑定 → 子代的模型请求与工具调用完全绕过 R2/R3。**这不是实现 bug，是能力缺口**：如果“每次工具调用可判定”包含子代，需要显式决定（拒绝子代？绑定子代？记录并声明不覆盖？）。至少 README 应写明不覆盖。
- **M4**：仓库里没有 `evofenceRuntime` provider 实现。A1 的根因是“provider 是外部假设”，而集成文档把 provider 当成已存在。**动作**：要么提供最小 provider（读 `.evofence/` 构造 seed），要么在 README 顶部写明“本集成单独安装不会治理任何会话”。
- **M5（已修复）**：排队的 continuation 曾没有完成信号。现在队列 job 结束后发一条 `continue/settled` observation（`isError` 表示这一轮成功或失败），`evofence_continue` 仍然立即返回“queued”。

## 4. 如果只保留本质任务需要的代码

一个最小核心，按职责（不是按文件）画：

1. **entry**（index.js）：只解析 provider（必需或惰性），构造 binding，注册清理。不再构造默认组合。
2. **binding**：会话表 + 9 个 `ctx.on` 监听 + guard + projection + 健康/暂停 + teardown。删除 legacy 版本豁免、shield 的永久化、observations、test-only 方法。
3. **port**：dispatch/receipt/usage/board + recovery 快照。删除 legacy 工具 API 分支。
4. **controls**：6 个工具表 + caller 校验 + 每 Agent 作用域。校验逻辑不越出这一层。
5. **composition**：接口 + 一个显式的惰性实现（测试/占位），生产要求 provider 供给。
6. **recovery / health / mapping**：保留；`mapping` 的 usage 归一化是 R2 的证据来源。
7. **version**：一个常量来源，删除手写 semver 与 legacy 常量。
8. **types**：删除未使用成员（`stateOf`、`restrict`（NativeContext 上的）、`maxPreSteps`、`allowMultiStepToolLoop`、`observations`、`startsRequestSeries`、`options.provider/model`、`NativeToolResult.error`）。

按这个草图，`src/hosts/dsh` 会从 1,953 行降到约 1,040 行（删除 810 行 delegation + ~100 行残余），DSH 相关测试从 2,195 行降到约 1,810 行（删 384 行 delegation 测试）。这不是目标本身，只是删除面的量级参考。

## 5. 证据与牵连

### 5.1 机械事实（全仓库引用计数）

- `settle(`、`projectBoard(`、`DshBinding.session` 的调用点全部在 `test/`；`src/` 内 0 调用。
- `stateOf`、`NativeContext.tools.restrict`：仅声明 + 测试 mock 实现，0 读取。
- `maxPreSteps`/`allowMultiStepToolLoop`：仅 `composition.ts:192-193` 复制与测试设置；`binding.ts` 无读取。
- `session.observations`：仅 `health.ts:33` 写入；0 读取。
- `readSessionReview`：仅 `index.ts:12` 导出 + `l5-cli-views.test.js:31` 断言；CLI 直接用 `lib/report/kernel-view`。
- `createDshDelegationBinding`：`index.ts:4` 导出、README、测试；0 生产调用者。
- `delegation-evidence.ts:8 save`：0 调用点（连 delegation 自己也不用）。
- 类型再导出：17 个，0 外部导入；唯一外部提及 `l5-sdk-surface.test.js:198` 的 `import type`。
- `usageSource`：`mapping.ts:32`、`delegation-evidence.ts:43` 读取——**不是**死字段，保留。
- 注释/代码比：`binding.ts` 9:334、`health.ts` 4:35、`index.ts` 1:11。整体不是“注释过多”，而是**少数注释在描述不存在的设计**（A7）。

### 5.2 会被牵连的测试（删除/改写时）

| 测试 | 牵连项 |
| --- | --- |
| `test/l3-dsh-delegation.test.js`、`l3-dsh-delegation-fixtures.test.js` | B1/D1 |
| `test/l3-dsh-fixtures.test.js:158`（`legacy` 分支） | B1/A3 |
| `test/dsh-adaptation-fixes.test.js:1234` | B1 |
| `test/l3-dsh-session.test.js:246-248` | B1（“legacy 拒绝 rc.5”断言） |
| `test/dsh-adaptation-fixes.test.js:480` | D3（字面量交叉） |
| `test/integrations.test.js:403` | D3 |
| `test/l3-dsh-session.test.js:259-260`、`dsh-adaptation-fixes.test.js:714,1010` | B4/A3 |
| `test/l5-cli-views.test.js:31` | B5 |
| `test/l3-dsh-session.test.js:202,210`、`dsh-adaptation-fixes.test.js:772` | B2 |
| `test/dsh-adaptation-fixes.test.js:386-390` | E6 / A1（null 与版本门） |
| 新增的 `control tools are withheld…` | C5（shield 语义） |

### 5.3 未验证

- 真实 profile 的激活/卸载（M1）。
- 子代理绕过（M3）：需要真实 subagent 会话才能确认“agent/created 触发但未绑定”的完整链路。
- projection 失败路径（M2）：需要人为让 register 失败。
- 任何 provider-live 运行（VERSION-MATRIX：`live-trace` 仍 `not-run`）。

## 6. 建议的处理顺序

1. **P0（A1/C1）先决策**：inject 必需 vs 惰性解析。无论选哪个，先删掉“捕获一次就永久”的假设，否则其它清理都在给一个空转的插件抛光。
2. **P1（B1/D1）一次性删除 delegation**：它最大、最独立、牵连面最清楚（见 5.2）。删除后 README 与支持矩阵同步收窄。
3. **P1（M3）出决策**：子代理覆盖与否写进 README；如果覆盖，那是新功能而不是清理。
4. **P2 批量**：C2/C3/C5/D2/D3 + B2/B3/B4/B5/B6 + A7（本文档已修正 README 两处，其余注释待改）。其中 D3（版本门单一来源）与 C5（shield 条件化）建议先做，因为它们会影响后续所有改动。
5. **P3 随手**：A2/A4/A5/A6/A8/A9/B7/D4/E1/E5/E6/O2。

第 0–6 节本身只做诊断（写这些章节时唯一的代码外改动是修正 README 中两处与实现相反的描述，见 A7）；用户确认后执行的修复见第 7 节。

## 7. 修复记录（2026-11-25）

用户确认后执行了 P0 与 P1 两项；下面是改动与验证，未列出的项一律未动。

### 已修复

| 项 | 改动 | 验证 |
| --- | --- | --- |
| A1/C1（P0） | `inject` 增加 `evofenceRuntime`，改为 Cordis 必需注入；删除 idle fallback、默认组合构造与三路查找；入口只做一次 `ctx.get`，缺失即抛错 | 真实 Cordis：无 provider 时 **0** 工具；provider 后到后 **6** 工具；卸载后 **0** 工具 |
| A3 | `binding.ts` 只按 `>=0.2.2-rc.5` 准入，不再豁免 0.2.0-rc.2 composition | 类型检查 + 现有版本门测试 |
| A5 | 三路服务查找收敛为 `ctx.get`（随 A1） | 代码 |
| B1/D1（P1） | 删除 6 个 delegation 源文件（810 行）、2 个测试文件（384 行）、`dsh-adaptation-fixes` 的 delegation 用例（约 300 行）；同时删除 `DSH_LEGACY_TEAM_VERSION`、binding 后门、port 的 legacy 工具 API 分支、types 的联合臂、fixture 的 `legacy` 分支、探针的 legacy 常量与 env | 构建、typecheck、src:policy、dep:check、core-imports、skip 门、全量测试、真实 rc.5 原生套件 **21/21** |
| 探针 | `dsh-native-probe.mjs` 改为探测受支持范围（`expectedRange`），不再固定 rc.2 | 导入与探针脚本运行路径 |

P0 的验证输出（Electron-as-node + 真实 Cordis）：

```text
without provider: tools registered = 0
without provider: inject list = ["tools","agents","sessionProjections","evofenceRuntime"]
after provider: tools registered = 6
after dispose: tools registered = 0
```

### 追加修复（第二批，同轮）

| 项 | 改动 | 验证 |
| --- | --- | --- |
| C2 | `attach` 在 resume 路径失败后回滚 `sessions` 表并记录 `attachErrors`，不再把“调用方收到失败、状态查询仍可见”的半绑定会话留在表里 | 类型检查 + 定向测试 + 真实 rc.5 21/21 |
| B3 | 删除只写不读且无上限的 `DshSession.observations` | 同上 |
| B4 | 删除 `maxPreSteps` / `allowMultiStepToolLoop`（类型、工厂选项、两处测试设置） | 同上 |
| A4 | 类型契约收紧：`tools.guard` 改为必需；删除无人读取的 `NativeContext.tools.restrict` 与 `sessionProjections.stateOf` | 同上 |
| A2 | 入口在偏好 checkout 的 `dist/` 前先确认它存在；缺失时回落到声明的 `evofence` 依赖，而不是抛路径错误 | 同上 |
| D4 | `RESTRICTED_CONTROL_TOOLS` 由 `CONTROL_TOOLS` 过滤派生 | 同上 |
| A6 | 新增守卫测试：README 工具表必须与已注册的 `CONTROL_TOOLS` 完全一致 | `integrations.test.js` 通过 |
| A7 | 删除 `composition.ts` 文件头里不存在的 “loop bounds”；`types.ts` 的两条 `@deprecated` 注释随 B4 一起消失（README 两处此前已修） | 代码 |
| A8 | 复核后改判保留：四个“无读者”字段是宿主 payload 的结构镜像，删掉只会让下次读取变成 `any` | 见正文 A8 |
| D3/E5 | 复核后改判：D3 的“可静默分叉”不成立（已有交叉断言）；E5 的 catch 围着 `canonical(exec.arguments)`，是宿主参数边界，保留 | 见正文 D3/E5 |

### 追加修复（第三批，同轮）

| 项 | 改动 | 验证 |
| --- | --- | --- |
| C5 | attach 失败改为：记录来源与错误、打 host 警告；该 Agent 下次 `idle` 时重试原 open/create，最多 3 次；composition 明确拒绝的会话永不重试；成功重试回收 shield 并换成 admin 限制 | 两个新测试（临时失败→idle 绑定；拒绝→不重试）+ 真实 rc.5 21/21 |
| D2 | 新增 `health.agentRegistered(ctx, agent)`，attach/`isCurrent`/port/caller 四处共用；`current()` 与效果绑定保持独立 | 类型检查 + 定向测试 + 真实 rc.5 21/21 |

### 追加修复（第四批，同轮）

| 项 | 改动 | 验证 |
| --- | --- | --- |
| M5 | 排队 continuation 结束后 emit `continue/settled` observation（`isError` 区分成功/失败）；工具仍立即返回“queued” | 新断言（mock）+ 定向测试 |
| C6 | `status()` 的健康态由 `healthy(s)` 投影，判定只剩一个来源 | 定向测试 + 真实 rc.5 21/21 |
| O2 | README 的 admin 工具行改为 “withheld from this agent's view”，并注明另一个 host scope 才能调用 | integrations 文档守卫 |
| A9 | `DefaultDshCompositionOptions` 注释说明它只是测试/基座覆盖，不是激活兜底 | 代码 |
| O1 | README 的 delegation 能力描述随 B1 删除，改为一句“不属于本版本”的限制说明 | 文档 |
| O3 | 默认组合的角色拆清：idle 路径删除后只作为测试/基座，代码注释与 README 均已说明 | 文档 + 代码 |
| C4 | `tools/execute` 的第二次 guard 检查加了注释：只负责“审批后参数被改”与消耗 approval；ordering 测试未补 | 代码 |
| E1 | 宿主契约检查的报错文案改为 “the host API does not match this bundle” | 代码 |

### 追加修复（第五批，同轮）

| 项 | 改动 | 验证 |
| --- | --- | --- |
| M2 | projection 注册整体拆到 [projection.ts](../src/hosts/dsh/projection.ts)：保留可调用 disposer，接住 rejection；失败后在下一次 attach 时发一次 `projection/register-failed` observation，并打 host 警告；未改 `DshStatus` | 新测试（注入 rejecting thenable）+ native 21/21 |
| 350 拆分 | M2 让 `binding.ts` 到 351 行，`src:policy` 再次拦下；projection 注册与故障上报因此独立成模块，`binding.ts` 回落到 328 行 | `src:policy` 通过（317 文件，最大仍是 catalog.ts 350） |

### 未执行

B2/B5/B6/B7、C3、E3/E4/E6、M3/M4 均未改动。子代理覆盖（M3）与最小 provider（M4）是同一个产品问题：适配器已经会对每个 `agent/created`（含子代理）调用 `sessionFor`，覆盖与否取决于 provider 是否给子会话发种子；这不是清理项，需要先定 provider 的种子/预算策略。
