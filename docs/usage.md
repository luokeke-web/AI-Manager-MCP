# 使用手册

[首页](../README.md) · [安装与备份](installation.md) · [兼容性](compatibility.md) · [技术架构](architecture.md)

从仓库根目录执行以下命令。**在聊天里组织工作**用 `manager_team`；**让独立进程修改一份代码副本**用后台任务。两种方式使用不同的编号和交付条件。

## 启动自检

在仓库根目录运行 `node aim.mjs check`。返回 `ready: true` 表示本地服务已完成握手、工具发现和诊断调用；此命令不向模型发出推理请求。

## 在聊天中使用

### 已安装 Codex 受管集成

新任务以“工作台，”开头，写清目标、允许改动的范围和判断完成的方法。同一任务的后续消息直接补充要求即可。需要多人分工时明确允许委派，说明可并行部分、禁止触碰的文件及预算。需要暂停时说明停在哪一步、保留哪些结果；恢复时指定原项目和待办，避免重复开单。

### 其他本地 MCP 客户端

按[便携安装](installation.md)接入后，选择 `manager_team`，传入下面的工具参数。这里给出的是参数对象，不是终端命令。

```json
{"op":"doctor"}
```

检查 `ready` 和 `connectedMcp`。用 `plan` 预览工作范围，`work.decision.action` 设为 `read` 时仅做只读分析。确认用户授权执行后，再将决策设为 `execute`，补齐成果和验收要求后开单。

## 工单状态和交付

| 阶段 | `manager_team` 操作 | 如何判断下一步 |
| --- | --- | --- |
| 建立目标 | `plan` → `start` | 通用单沿用 `work` 并传入 `estimate`；文件工程单提供 `project` 和 `quality`。保存本人票据，领取后保存 `lease`。 |
| 执行 | `board`、`share`、`submitResult` | 工作进度查 `board`，共识和来源记入 `share`。内联成果按约定 ID 提交；文件成果直接核对登记的路径。 |
| 核验 | `quality` → `assess` | 取当前 `revision`，对原始需求 W 和各条目标分别给出本版证据与反例。通用单还需说明证据是否支持目标，并提供实际试用结果或绑定检查。 |
| 修订 | `amend`、`reflect` | 用户改口才追加更正；验证失败要记录原因、修改策略和复测方法。成果或目标改变后重新取版本并复测。 |
| 结束 | `finish` | 单人可携带 `lease`、`ok:true`、`closeAfter:true` 和说明结单。只有 `delivered:true` 表示交付。出现 `review_required` 或 `semantic_pending` 时按返回提示补充复核。 |

`pause` 记录暂停原因，`resume` 使用最新的 `control.revision` 恢复。跨聊天前用 `checkpoint` 保存交接信息，续办时用 `brief` 核对原目标、文件版本及待办。不要把工单票据、租约或含私有路径的完整响应提交到仓库。

## 多 Agent 如何分工

1. 主导者获准委派后，用 `dispatch` 提供任务 ID、文件范围、前置任务 `after`、复杂度和并发上限。首次调度需声明当前宿主实际可用的 `hostModels`。
2. 工作台返回待执行动作。宿主负责创建、唤醒、通知或回收成员，用 `ack` 确认结果。新建时核对实际 `model` 和 `reasoning_effort`，失败则如实回报。
3. 成员凭自己的票据用 `next` 取任务，按租约 `finish`。多人共用的检查先 `claim`，由领取者回填结果。
4. 主导者用 `board` 查看依赖与阻塞，整合后对同一版本进行验收。成员完成不等于整单交付。

[协作时序图](diagrams/03-agents.png) · [调度与选模图](diagrams/07-routing.png) · [宿主需要实现的接口](compatibility.md)

## 后台代码任务：从检查配置到导出补丁

在仓库根目录新建本地 `jobs` 目录，将自己的任务保存成 UTF-8 JSON 文件。此目录已由 Git 忽略。命令行只接受文件名，不接受路径。任务结构以 [spec.ts](../src/spec.ts) 为准。

| 字段 | 用途 |
| --- | --- |
| `project` | 项目目录，使用绝对路径或相对工作台根目录的路径。 |
| `wish`、`criteria` | 需求原文和非空验收条件数组。 |
| `write`、`read` | 可写文件和可选的只读输入，均为项目相对路径。 |
| `checks` | 独立检查数组，每项包括唯一 `id`、`script` 和非空值 `expected`。 |
| `modules` | 分层执行时定义模块分工、写入范围与前置依赖。 |

把下表中的 `<文件名.json>` 替换为本地文件名，不保留尖括号。

| 命令 | 用途 |
| --- | --- |
| `node src/cli.ts validate <文件名.json>` | 解析任务，核实写入范围和检查编号。不会运行检查或调用模型。 |
| `node src/cli.ts list-brief` | 检查已有队列。 |
| `node src/cli.ts submit <文件名.json>` | 配好 HTTP 服务或 Codex CLI、审核脚本并确认允许发送所选文件后，提交任务。 |

可先用 `node src/cli.ts route <文件名.json>` 查看每个已知步骤的模型与档位。HTTP 模式下，`roles` 锁定服务，指定档位不足时不会切换到其他供应商。

`submit` 可能启动后台，返回任务 `id`。将下表的 `<id>` 替换为实际 UUID，不要带尖括号。

| 命令 | 用途 |
| --- | --- |
| `node src/cli.ts status <id>` | 查看进度、检查结果及是否有可交付的候选版本。 |
| `node src/cli.ts cancel <id>` | 不再需要该任务时请求取消，再用 `status` 确认。 |
| `node src/cli.ts patch <id>` | 仅在 `passed` 且交付版本有效时导出 `changes.patch`，返回文件路径、版本和目标项目。 |

导出器会执行 `git apply --check`，不会替你修改原项目。先阅读补丁，再决定是否在目标项目中应用和复测。如果基线已经改变，应重新核对差异，不要强行覆盖。详见[补丁导出实现](../src/report.ts)。
