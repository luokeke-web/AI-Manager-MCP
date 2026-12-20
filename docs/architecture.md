# AI-Manager 13.0 技术架构

[11 张技术详图 · 可搜索矢量 PDF](diagrams/atlas.pdf)　·　[绘图源文件](diagrams/render.py)

AI-Manager 是运行在本机的 Node.js 服务。它通过标准输入输出连接 MCP 客户端，用 SQLite 保存协作状态。**原生 Agent 由客户端管理，后台快照由独立工作进程执行。** 两者共用存储实现，任务调度和执行方式各自独立。

| 视图 | 主要组件 | 关键接口或数据 |
| --- | --- | --- |
| [01 部署架构](diagrams/01-runtime.png) · [SVG](diagrams/01-runtime.svg) | 宿主、MCP 进程、协作线程、后台进程 | stdio、Worker 消息、子进程、SQLite |
| [02 接口架构](diagrams/02-mcp.png) · [SVG](diagrams/02-mcp.svg) | JSON-RPC 解析、工具路由、目录缓存 | 工单、模型、后台任务三条通道 |
| [03 多 Agent 调度](diagrams/03-agents.png) · [SVG](diagrams/03-agents.svg) | 任务池、调度策略、模型匹配、宿主代理接口 | 任务依赖、分配动作、宿主回执 |
| [04 执行引擎](diagrams/04-engine.png) · [SVG](diagrams/04-engine.svg) | 后台调度、模型适配、候选检查、补丁导出 | 快照、结构化结果、文件副本 |
| [05 数据存储](diagrams/05-storage.png) · [SVG](diagrams/05-storage.svg) | 工单表、成员表、任务表、事件表 | 主键、逻辑关联、事务边界 |
| [06 上下文与性能](diagrams/06-context.png) · [SVG](diagrams/06-context.svg) | 源码分区、计数线程、会话事件分析 | 版本摘要、计数缓存、Token 用量 |
| [07 调度策略](diagrams/07-routing.png) · [SVG](diagrams/07-routing.svg) | 任务依赖、模型选择、成员复用 | 并发限制、档位、任务预留 |
| [08 中断恢复](diagrams/08-recovery.png) · [SVG](diagrams/08-recovery.svg) | 进程心跳、任务租约、检查进度 | nonce、token、lease、检查摘要 |
| [09 版本验收](diagrams/09-quality.png) · [SVG](diagrams/09-quality.svg) | 目标版本、成果快照、证据与复核 | revision、findings、gate、delivered |
| [10 测试依赖](diagrams/10-pipeline.png) · [SVG](diagrams/10-pipeline.svg) | 预检、阶段版本、选取范围、结果 | pin、affected、blocked、baseline |
| [11 跨宿主与模型接入](diagrams/11-platform.png) · [SVG](diagrams/11-platform.svg) | 宿主适配器、模型后端、计量与隔离 | dispatchOnce、roles、byModel |

## 01　进程部署与通信

![进程部署与通信](diagrams/01-runtime.png)

客户端启动 MCP 服务，通过 `stdin` 和 `stdout` 交换逐行 JSON-RPC 消息。主线程处理协议，协作工作线程持有独立的数据库连接。任务队列把命令行进程和长期运行的后台进程连接起来：CLI 写入任务，后台从数据库领取任务。

| 接入方式 | 服务入口 | 默认数据目录 | 提供的能力 |
| --- | --- | --- | --- |
| 便携 | [aim.mjs](../aim.mjs) 加载 [mcp.ts](../src/mcp.ts) | `~/.ai-manager` | 原生工单与协作 |
| 受管 | [global.ts](../src/global.ts) 注册 `src/mcp.ts` | 安装目录的 `data/` | 原生工单、模型目录、路由与后台任务 |

`AIM_HOME` 指定数据根目录。同一目录下的进程共享 `manager.sqlite`。HTTP 模式使用 `profiles/<配置摘要>/` 子目录。受管入口在连接时和运行期间检查后台状态；[recovery.ts](../src/recovery.ts) 负责启动、心跳及进程退出。

## 02　接口分发与并发控制

![MCP 工具路由及通信通道](diagrams/02-mcp.png)

[协议入口](../src/mcp.ts)处理握手、探活和工具列表。工具调用先经过 `cliArgs()` 校验，再由 `execute()` 按类别分发。[运行时](../src/mcp-runtime.ts)将有状态的请求分开排队，避免后台命令占用工单通道。

- **工单通道**：`manager_team` 在同一连接内有序执行。首次请求创建 [工作线程](../src/team-worker.ts)，后续请求通过 `postMessage` 复用它。
- **模型通道**：`manager_models` 和 `manager_route` 通过 [运行时入口](../src/agent.ts)读取本地角色目录或 Codex 模型目录。同时到达的读取共享一次查询，成功且有效的目录可缓存 30 秒。显式列出模型时请求刷新。Codex 受管派单也会读取目录。HTTP 模式下原生成员调度只看宿主清单。
- **后台通道**：`manager_submit`、`manager_list`、`manager_status` 和 `manager_cancel` 启动 [CLI](../src/cli.ts) 子进程，解析它返回的 JSON。长期运行的后台进程独立于这批短命令。

## 03　原生 Agent 的调度与执行边界

![多 Agent 调度与回执时序](diagrams/03-agents.png)

[工单协调器](../src/team-board.ts)维护成员身份、任务状态与验收版本。[任务池](../src/swarm.ts)根据上游完成情况、可用成员和预算筛出可执行任务。调度器与宿主之间用一对数据结构交换信息：**待执行动作**描述要创建或复用哪个成员，**回执**记录宿主实际执行了什么。`actionId` 把两者对应起来。

| 模块 | 输入 | 输出 |
| --- | --- | --- |
| [strategy.ts](../src/strategy.ts) | 任务依赖、执行反馈、并发限制 | 就绪任务顺序和并发建议 |
| [assignment.ts](../src/assignment.ts) | 任务复杂度、能力需求、宿主提供的模型 | 符合条件的模型与推理档位 |
| [budget.ts](../src/budget.ts) | 可用额度、预计用量、执行记录 | 预留、结算与余额 |
| [quality.ts](../src/quality.ts) | 用户要求、当前成果版本、检查证据 | 分项验收结果和待补信息 |

`slots[].pending` 随工单保存。成员用自己的身份领取分工；租约标明谁在执行、何时到期。消息按 `mailbox.seq` 增量读取。批量确认可以同时带回新消息，从而减少单独查询信箱的次数。

## 04　后台执行引擎与候选目录

![后台进程调用关系、候选目录和补丁模块](diagrams/04-engine.png)

[任务定义](../src/spec.ts)把输入文件、可写范围和检查项组成快照。[执行引擎](../src/engine.ts)持有任务状态，调用[执行策略](../src/execution-policy.ts)安排开发任务，通过[上下文预算](../src/prompt-budget.ts)控制每次请求包含的资料。

[模型适配器](../src/agent.ts)选择 `codex exec` 或 [HTTP 模型后端](../src/providers.ts)，接收结构化结果。引擎将候选版本写到 `runs/` 下的独立目录。[检查调度](../src/check-recovery.ts)确定哪些结果仍然有效，[检查执行器](../src/verify.ts)启动 Node.js 子进程核对实际输出。模型复核通过后，[补丁模块](../src/report.ts)能从数据库中的原始内容和候选内容生成 `changes.patch`。

## 05　持久化模型与事务

![SQLite 核心表与逻辑关联](diagrams/05-storage.png)

[存储层](../src/store.ts)使用 `node:sqlite`，启用 WAL 和 `synchronous=FULL`。写事务以 `BEGIN IMMEDIATE` 开始。后台任务提交状态时会核对租约，把新状态和对应事件写入同一事务。

原生工单以 `rooms.id` 为中心。`rooms.state` 保存当前工单的 JSON 状态，[历史草稿](../src/room-state.ts)以工单和内容摘要为联合主键单独保存。后台任务以 `jobs.id` 为中心，`events.seq` 保留事件顺序。`daemon` 记录进程心跳，`daemon_runtime` 记录运行版本。[迁移模块](../src/migrate.ts)通过 `quick_check` 校验数据库，以 `VACUUM INTO` 生成独立副本。

## 06　上下文复用、测试依赖和性能统计

![源码分区、本地计数缓存与会话用量统计](diagrams/06-context.png)

源码分区、本地 Token 计数、上游模型用量分别来自项目文件、计数线程和客户端会话记录。

- [源码分区](../src/sections.ts)按查询和内容生成版本标识。调用方传回已知标识后，未变分区只返回 `unchanged` 标记。
- [短链验证](../src/cycle.ts)和[阶段验证](../src/pipeline.ts)共用[本地测试执行器](../src/batch.ts)。一个阶段的版本包含公共输入、本阶段文件、引用分区及上游版本。上游变化会传到依赖它的阶段。`pin` 锁定一次预检的输入，`baseline` 记录完整验证通过的各阶段版本。
- [会话分析](../src/performance.ts)通过 [flow.ts](../src/flow.ts) 和 [timing.ts](../src/timing.ts) 分别统计模型请求、工具调用窗口和时间。模型缓存用量来自会话中的用量记录。目录缓存、源码复用和模型缓存各有自己的统计口径。

### 三种复用如何区分

| 层次 | 判定依据 | 复用范围及失效方式 |
| --- | --- | --- |
| 源码分区 | 项目、分区 ID、查询、字节上限、父分区标识、文件摘要和查询结果 | `ifKey` 匹配时省去重复正文。当前分区或上游截断时，`key` 为 `null`。 |
| 本地计数 | 模型、编码、文本摘要、线程生命周期 | [tokenizer.ts](../src/tokenizer.ts) 在当前线程生命周期内保留至多 512 条计数。文本去重后只发送未命中部分给 [token-worker.mjs](../src/token-worker.mjs)。 |
| 模型输入缓存 | 服务商返回的缓存输入用量 | `cacheObservations` 按零命中、部分命中、全命中、无输入分组。与本地文件和计数缓存分开统计。 |

`perf rounds` 从会话尾部 2 MiB 提取上一完整轮。`requests` 是模型请求数，`tools.rounds` 是工具调用窗口数，多个相互重叠的调用可以落在同一窗口。`firstTokenMs` 表示整轮首响应；`clientHeadersMs` 由可配对的本地步骤与响应头计算。上游处理时长和实际账单缺少来源时保留空值。

## 07　任务依赖、并发与模型选择

![任务依赖、模型能力和成员占用如何共同决定派单](diagrams/07-routing.png)

调度器要同时找到三个条件的交集：任务现在能做、宿主有合适模型、成员有空且符合分工要求。任一条件变化，都可能改变本批分配结果。

1. **依赖和冲突。** [dispatchQueue](../src/strategy.ts) 先取已完成任务集合，检查 `after` 中每个上游 ID。并发任务不能占用同一负责人；只要一方写文件，文件范围重叠就分开安排。自适应策略另看风险、近期失败与并发上限。
2. **复杂度下限。** [assignModel](../src/assignment.ts) 以单项任务判断为起点。独立复核、风险标记、至少两个上游、至少五个文件、首次重试都能把最低复杂度抬到 `complex`。已有两次尝试后，下限升到 `critical`。
3. **模型和成员。** [host.ts](../src/host.ts) 处理模型能力、档位、生命周期与探测记录。配置比较同时检查模型 ID 和推理档位。任务池会考虑空闲成员已读资料，减少重复传输。`single_use` 限定单次使用；达到轮换上限的空闲成员进入回收候选。
4. **预留和领取。** 分配时创建租约并设置 `started=false`。`next` 成功领取后才设置开始时间、累加尝试次数，写任务同时登记修改者。成员租约为 10 分钟，可续期。

宿主实际配置与派单不一致返回 `mismatch`，缺少实际配置返回 `unverified`。两者都使对应成员进入 `lost`，释放该任务的预留并记录失败。`await_event` 是调度器给组长的等待建议，包含最早到期时间。

## 08　后台启动、中断与恢复

![进程登记、任务租约和中断恢复](diagrams/08-recovery.png)

[进程管理](../src/recovery.ts)与[任务执行](../src/engine.ts)各有自己的心跳。[Store](../src/store.ts)分别检查这两类记录，避免旧进程在任务被重新领取后写回旧结果。

| 对象 | 标识 | 时限与处理 |
| --- | --- | --- |
| 启动占位 | `daemon_start.nonce` | 标识一次启动请求。登记时核对占位和运行状态，防止两个启动者同时占用后台。 |
| 进程心跳 | `daemon.pid`、`until_ms` | 每秒检查，心跳期限为 12 秒。进程失去执行权时通知引擎中止。 |
| 任务租约 | `jobs.id`、`token`、`lease` | 每秒续租，期限为 12 秒。每次重新领取都生成新的令牌。 |
| 检查进度 | 当前轮次、候选版本、检查结果摘要及事件 | 完整结果命中时复用；允许断点恢复且记录匹配时，从连续通过的前缀之后继续。 |

自动启动遇到手动停机、旧队列或可疑进程时，分别返回 `manual_stop`、`review_jobs` 或 `review_worker`。显式启动允许恢复状态有效但租约过期的任务。恢复时累计失败次数，超过 3 次则记录 `blocked`。检查脚本没有成功启动与脚本实际运行后断言失败走不同的处理路径，见 [check-recovery.ts](../src/check-recovery.ts)。

## 09　成果版本与验收证据

![工单版本、验收记录和阻断状态](diagrams/09-quality.png)

[quality.ts](../src/quality.ts) 的 `current()` 将交付文件和公共检查依赖的文件合并去重。文件快照与当前要求版本共同决定 `revision`；通用单另计成果摘要。用户修改要求、文件内容变化或内联成果换版，都会影响证据可用范围。

| 模块 | 主要输入 | 判断或输出 |
| --- | --- | --- |
| `inspect()` | 当前文件、基线、保留项、明确预期 | 缺失文件、退化项、未命中的预期、版本摘要 |
| `assess()` | 成员、版本、分项目标、实测引文与反例 | 检查引文和成果是否一致，按版本保存评审记录 |
| `gate()` | 当前成果、有效记录、检查项与复核要求 | 找出缺项、过时证据和需要补充复核的部分；满足要求后返回 `verified` |
| `delivered()` | 通过验收的版本与当前版本 | 确认通过的版本仍是当前交付版本 |

原生工单的交付状态和后台快照的候选状态分别保存在 `rooms.state` 与 `jobs.status`。前者回答工单成果是否已验收，后者回答候选代码是否已通过检查和复核。

## 10　测试管线和失效传播

![阶段版本计算、测试范围和失败处理](diagrams/10-pipeline.png)

[pipeline.ts](../src/pipeline.ts) 根据声明的输入建立依赖图。下列 `H` 表示对组合内容计算摘要，括号中列出主要字段。

```text
plan        = H(项目路径, Node 版本, 平台, 架构, 模板)
common      = H(plan, 共享文件摘要, 全局资料层版本)
versions[i] = H(common, 阶段 ID, 测试与输入文件摘要, 引用分区版本, 各直接上游版本)
pin         = H(plan, 全部输入文件摘要, 各阶段版本)
```

计划发生变化或旧基线缺失时，全部阶段进入受影响集合。计划一致时，按阶段版本逐项比较。共享输入会影响所有阶段；局部输入只影响引用它的阶段及其下游。`after` 只能指向已声明的阶段，执行器沿模板顺序处理，由此也能确定哪些下游应该被阻断。

默认执行在首个错误处停止。仅当非发行 `full` 显式选择 `independent` 且各阶段都声明 `after` 时，才继续收集其他独立分支的结果。`stages` 保存实际执行项，`blocked` 记录阻断关系，`remaining` 表示尚未处理，`omitted` 表示未选入范围。完整通过后生成 `baseline`。

## 11　跨宿主调度和模型执行

![宿主成员控制与模型请求分流](diagrams/11-platform.png)

**成员控制。** [宿主适配器](../src/host-adapter.ts)将任务池的一批动作分发到宿主接口，回执按 `actionId` 与动作对应。调用异常时，主导者先向宿主核实真实状态。原生 Agent 用自己的票据领取任务，宿主目录和后台 HTTP 模型目录相互独立。

**模型执行。** [配置入口](../src/provider-config.ts)在进程启动时读取本机配置。配置摘要决定数据目录，并由 MCP 进程传给子进程核对。未配置时仍使用原始数据库和 Codex 运行时。启用时，[路由器](../src/routing.ts)由角色定位唯一模型，避免任务重试时跨服务披露快照。角色的 JSON 结构约束在提示计数前加入，响应经结构和业务校验后才可进入候选目录。

**计量。** 通过 `instance` 关联 `dispatch` 与 `agent_finished`。按模型统计已测输入、缓存、输出和未取得有效用量的请求数。模型名称未回报、缓存口径不明时不估价。详见[协议和计量约定](compatibility.md)。

## 原图与生成方式

[制图约定](diagrams/design.md) · [绘图源码](diagrams/render.py) · [可搜索的 PDF 合集](diagrams/atlas.pdf)

SVG 保留文本与线条，PNG 为 3360 × 2304 像素的灰度预览。重绘使用 Python 3 和 PyMuPDF 的内置中文字体，直接在仓库根目录运行 `python docs/diagrams/render.py`。绘图依赖独立于工作台的 Node.js 运行环境。
