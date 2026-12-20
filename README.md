# AI-Manager MCP · Agent 与模型协作平台

**让不同 Agent 分工，让不同模型分别负责规划、开发和复核。**

客户端管理成员，工作台保存工单和验收证据。后台可通过 HTTP 调用已授权的云端或本地模型，也可以沿用 Codex CLI。

AI-Manager 通过 MCP 连接 Agent 客户端，用 SQLite 保存工作进度。简单任务可以交给一个 Agent；多人协作时，工作台根据文件范围和前后依赖安排分工，记录每位成员的实际执行结果。也可以把代码任务交给独立后台，在副本中修改和测试，最后导出补丁。

**版本 13.0.0** · Node.js ≥ 24.2.0 · TypeScript / JavaScript · 本机 stdio 通信

[安装部署](docs/installation.md) · [使用手册](docs/usage.md) · [Agent 与模型兼容性](docs/compatibility.md) · [技术架构](docs/architecture.md) · [11 张架构图 PDF](docs/diagrams/atlas.pdf)

## 快速开始

```sh
git clone https://github.com/luokeke-web/AI-Manager-MCP.git
cd AI-Manager-MCP
node -v
node aim.mjs check
node aim.mjs config
```

看到 `"ready":true`、`"profile":"portable"` 和 `"tools":["manager_team"]`，说明本地服务已通过握手和工具调用检查。把 `config` 输出的服务配置合并到支持本地 stdio 的 MCP 客户端中，再重新连接。最小便携模式只需要 Node.js。

## 选择接入方式

| 接入场景 | 入口 | 环境要求 |
| --- | --- | --- |
| 其他 Agent 客户端接入工单、消息和验收 | `node aim.mjs config` | 客户端支持本机 MCP stdio 和工具调用 |
| 启用 Codex 受管集成 | `npm ci --ignore-scripts`，再执行 `node aim.mjs install` | 可用的 Codex 环境，安装后重启客户端 |
| 让多个 Agent 分工 | `manager_team` 的 `dispatch`、`ack` 等操作 | 宿主能启动、通知、回收成员并报告真实配置 |
| 在后台生成候选代码并导出补丁 | `node src/cli.ts` | 使用 HTTP 模型服务或 Codex CLI；导出补丁还需 Git |

便携模式由客户端调用模型。后台支持 `chat`、`messages` 两种非流式 JSON 接口和 `codex exec`。

## 接入其他宿主和模型

按[模型配置与宿主接口](docs/compatibility.md)设置 `AIM_HOME` 和 `AIM_PROVIDERS`。用 `node src/cli.ts models` 核对角色绑定。需要将完整后台接入自己的客户端时，注册 `node src/mcp.ts`，无需安装 Codex 集成。后台会将所选文件发送给配置的模型服务，检查脚本在本机运行。详见[数据范围与运行权限](docs/installation.md#5-数据范围与运行权限)。

## 系统架构

![AI-Manager 单机部署、进程边界与通信接口](docs/diagrams/01-runtime.png)

| 架构图 | 重点 |
| --- | --- |
| [01 进程部署](docs/diagrams/01-runtime.svg) · [02 MCP 接口](docs/diagrams/02-mcp.svg) | 宿主、协作线程、命令子进程如何通信 |
| [03 协作时序](docs/diagrams/03-agents.svg) · [07 任务调度与选模](docs/diagrams/07-routing.svg) | 谁分配任务、谁启动成员、如何确认实际模型 |
| [04 后台引擎](docs/diagrams/04-engine.svg) · [08 故障恢复](docs/diagrams/08-recovery.svg) | 快照、验证、心跳和过期任务恢复 |
| [05 数据存储](docs/diagrams/05-storage.svg) · [09 验收机制](docs/diagrams/09-quality.svg) | 数据表、事务和交付版本如何关联 |
| [06 上下文与性能](docs/diagrams/06-context.svg) · [10 验证管线](docs/diagrams/10-pipeline.svg) | 源码复用、缓存计量和测试依赖 |
| [11 跨宿主与模型接入](docs/diagrams/11-platform.svg) | 成员生命周期、角色绑定、协议校验和分模型计量 |

[逐图阅读技术说明与源码](docs/architecture.md) · [下载或编辑图源](docs/diagrams/)

## 源码导航

| 路径 | 内容 |
| --- | --- |
| [aim.mjs](aim.mjs) | 便携启动、自检、安装和数据库迁移 |
| [src/](src/) | 协议、调度、模型适配、持久化和检查逻辑 |
| [integration/](integration/) | Codex 集成、技能说明、交接和工作集工具 |
