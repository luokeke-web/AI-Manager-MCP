# 接入 Agent 宿主与模型服务

[首页](../README.md) · [安装部署](installation.md) · [使用手册](usage.md) · [技术架构](architecture.md)

**宿主管理 Agent，后台执行器调用模型。** 两套接口可以分开使用。接入一个聊天模型，不会让它自动获得读写文件或创建成员的权限。

| 接入方式 | 谁发出模型请求 | 工作台提供什么 |
| --- | --- | --- |
| 便携 MCP：`node aim.mjs stdio` | 客户端 | `manager_team`，包括工单、多人调度、验收与交接。无须安装 Codex。 |
| 完整 MCP：`node src/mcp.ts` | 客户端管理成员，独立后台处理代码快照 | 工单以及模型目录、路由、提交、状态、列表、取消等七个工具。使用 HTTP 后台时须向该进程提供本地配置。 |
| 命令行：`node src/cli.ts` | 后台 | 不依赖聊天客户端，可通过 `models`、`route`、`submit`、`status` 和 `patch` 管理代码任务。 |
| 受管安装：`node aim.mjs install` | 默认走 Codex | 为 Codex 安装唤醒规则和技能。其他宿主直接配置 MCP，不需要这一步。 |

## 一、配置 HTTP 模型后台

在工作台目录和业务项目**之外**准备本机专用的 UTF-8 JSON 文件，限制读取权限。根对象只有两个字段：`models` 为 1 至 64 个模型条目的数组；`roles` 为角色到模型别名的映射。配置仅引用环境变量名。**不要把密钥写进文件、URL、聊天、命令行参数或仓库。**

### models 数组中的每一项

| 字段 | 必填 | 约束与用途 |
| --- | --- | --- |
| `id` | 是 | 工作台模型别名，全局唯一。以字母或数字开头，长度至多 96，可包含点、下划线及连字符。 |
| `provider` | 是 | 自定的服务商标识，格式同别名。回执和成本报告中会显示它。 |
| `protocol` | 是 | `chat` 或 `messages`，两者的请求和回执格式见下节。 |
| `url` | 是 | 完整的 POST 接口地址，不自动补路径。仅允许 HTTPS；本机回环地址也允许 HTTP。拒绝 URL 中的账号、查询串、片段和重定向。 |
| `model` | 是 | 传给上游的实际模型名，可包含 `/` 和 `:`。若服务回报模型名，应与配置完全一致。 |
| `keyEnv` | 远程必填 | 保存凭据的环境变量**名称**，以 `AIM_KEY_` 开头，后接大写字母、数字或下划线。本地匿名服务可省略。 |
| `maxOutput` | 是 | 单次响应的 `max_tokens`，正整数，上限 1,000,000。还要满足所选服务的实际限制。 |
| `efforts` | 否 | 仅供接受 `reasoning_effort` 的 `chat` 服务使用。数组可选 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`。不要填写未经确认的档位。 |
| `rates` | 否 | 对象含 `currency`（三位大写货币码）、`input`、`cached`、`output`。后三项为每百万未缓存输入、缓存读取、输出 Token 的价格。没有可靠费率就省略。 |

### roles 对象

下列四个键都必须填写，值必须是 `models` 中已有的 `id`。可以共用同一模型，也可以将开发和复核分给不同服务。没有授权的服务不可作为候选。

| 键 | 执行内容 | 可能收到的信息 |
| --- | --- | --- |
| `lead` | 全单规划 | 需求、约束、模块划分所需的快照 |
| `owner` | 模块与步骤规划 | 所负责的输入及允许写入的文件范围 |
| `developer` | 生成文件内容 | 当前文件、前置结果、返工意见 |
| `review` | 独立核对候选 | 原始内容、候选版本、检查结果、需求和更正 |

HTTP 的 `thread` 是本地为每次独立请求生成的标识，不是服务端返回的会话 ID。同一服务的不同角色使用独立请求，不转发历史对话。使用外部复核模型前，要确认它也有权接收原始文件和检查结果。模型回执不等于人工复核。

### 启动与切换

使用单独终端，先由操作系统或本机密钥管理工具提供 `keyEnv` 所指的变量。以下 PowerShell 命令会询问配置文件和数据根目录，不读取或打印密钥：

```powershell
$env:AIM_HOME = [IO.Path]::GetFullPath((Read-Host '工作台数据根目录'))
$env:AIM_PROVIDERS = (Resolve-Path -LiteralPath (Read-Host '本地模型配置文件')).Path
node src/cli.ts models
node src/cli.ts list-brief
```

`models` 只解析本地目录，不发起推理。`doctor` 返回 `credentials_missing` 表示此进程缺少角色绑定所需的凭据变量。核对角色映射和旧队列后，按[使用手册](usage.md)验证并提交自己的工单。手动启动后台用 `node src/cli.ts start`，随后用 `node src/cli.ts health` 确认 `source` 为 `AIM_PROVIDERS`。就绪表示后台已注册，不代表供应商已接受请求。

若要从 MCP 客户端使用完整后台，将 Node 可执行文件设为命令，参数为 `src/mcp.ts` 的绝对路径；在该客户端的进程环境中提供同一组路径和凭据变量。不要设置 `AIM_PROFILE=portable`。完整模式可以提交本机任务，只应开放给可信客户端。

配置内容决定数据目录 `AIM_HOME/profiles/<配置摘要>/`。切换前先用原配置 `stop`，确认 `health` 已停止，再修改配置并重启客户端及后台。配置改变会得到不同的队列，**不会把旧任务转发给新服务**。保留原配置才能按原目录恢复。轮换凭据值也要重启进程。取消设置 `AIM_PROVIDERS` 后恢复默认 Codex 后台。

## 二、支持的协议范围

| 协议 | 请求 | 接受的响应 |
| --- | --- | --- |
| `chat` | Bearer 认证，单条用户消息、`stream:false`、`response_format.type=json_object`、可选推理档位 | 单个 `choices` 项，`finish_reason=stop`，`message.role=assistant`，内容是一个 JSON 文本。 |
| `messages` | `x-api-key`、`anthropic-version: 2023-06-01`、单条用户消息、`stream:false` | `type=message`、`role=assistant`、`stop_reason=end_turn`，仅一个 `text` 内容块。 |

两种模式都把角色输出结构写入提示，并在本地逐字段检查。拒绝工具调用、截断、错误类型、额外字段和超大响应。请求失败或上游报告的模型名不一致时停止该次交付，不隐式切换供应商。未回报名称时记入 `unreported`，不能用请求名证明实际运行的模型。

兼容性取决于模型服务的请求和响应格式。仅支持流式输出、返回额外思考块或要求其他认证方式的服务，需要先通过网关转换为上述格式。

## 三、接入原生多 Agent 宿主

宿主可以直接使用 `manager_team`，也可从 [host-adapter.ts](../src/host-adapter.ts) 导入 `dispatchOnce(call, host, options)`。`call` 是已绑定主导者身份的工具客户端，接收参数对象，返回解析后的业务对象，工具错误应抛出异常。不要把主导者票据交给成员。

| 宿主方法 | 对应动作 | 必须返回的信息 |
| --- | --- | --- |
| `models()` | 声明 `hostModels` | 实际能创建的模型 ID、推理档位，可选能力与生命周期 |
| `create(command)` | `spawn_agent` | 新成员 UUID、实际模型与实际档位 |
| `resume(command)` / `notify(command)` | `resume_agent` / `send_input` | 同一成员 UUID、实际模型与实际档位 |
| `close(command)` | `close_agent` | 确认已回收的成员 UUID |

每次调用显式指定 `options.limit`（1 至 6），可附 `tasks`。成功回执含 `ok:true`、`agentId`，执行动作还要提供 `model`、`reasoning_effort`。宿主内部 ID 不是 UUID 时，宿主需维护稳定映射。成员收到确认后凭自己的票据领取工作。明确未执行才返回 `ok:false`；结果未知则抛出异常，用 `pending` 和 `board` 对账，不自动重发。若批量确认异常，保留 `unconfirmed` 并核实原动作。

## 四、读懂用量与成本

`status` 的 `byModel` 按服务商和模型别名列出派单次数、完成回执数、累计调用耗时、输入、缓存读取、输出及未知用量。并行调用的耗时之和不等于任务墙钟时间。`messages` 输入包含普通输入、缓存读取与缓存写入。缓存读取是总输入的一部分，不重复计费。

`cost.calculated` 是按本地费率计算的估价，`partial` 表示用量不完整。缺少缓存明细、模型身份、费率或存在需要单独定价的缓存写入时返回 `null`，不代表免费。Token 预算使用本地估算预留和回执结算，不保证与服务商账单完全一致。
