# 安装、部署与维护

[返回首页](../README.md) · [使用手册](usage.md) · [兼容性](compatibility.md)

## 1. 环境与目录

使用 Node.js 24.2.0 或更高版本，直接运行仓库中的 TypeScript 文件，无需编译。最小便携入口使用内置 SQLite；本地 Token 计数需要按锁文件安装依赖。后台执行可使用[HTTP 模型服务](compatibility.md)或已配置的 Codex CLI，补丁导出还需要 Git。服务由客户端在本机启动，通过标准输入输出通信，无需开放监听端口。

```sh
git clone https://github.com/luokeke-web/AI-Manager-MCP.git
cd AI-Manager-MCP
node -v
node aim.mjs check
```

**选下面一种接入方式。** `check` 始终验证便携入口。即使已安装受管集成，它也只会列出 `manager_team`。

## 2A. 便携模式：接入本地 MCP 客户端

```sh
node aim.mjs config
```

程序会生成当前机器的绝对路径。将输出中的 `ai_manager` 服务项合并到客户端配置，保留已有服务。客户端若使用表单，按下表填写：

| 字段 | 值 |
| --- | --- |
| 传输 | stdio |
| Command | `config` 输出的 Node 可执行文件绝对路径 |
| Arguments | 两个独立参数：`aim.mjs` 的绝对路径、`stdio` |
| Environment | `AIM_HOME`，可写的绝对目录，默认 `~/.ai-manager` |

重新连接，确认客户端能列出 `manager_team`。调用它并传入 `{"op":"doctor"}`，查看 `ready` 与 `connectedMcp`。如果只想手工观察协议，可以执行 `node aim.mjs stdio`，它会等待客户端发 JSON-RPC 消息。

要隔离不同项目的数据，可先设置 `AIM_HOME` 再生成配置。例如在 PowerShell 中：

```powershell
$env:AIM_HOME = Join-Path $HOME 'aim-workspace-data'
node aim.mjs check
node aim.mjs config
```

便携模式卸载时移除客户端中的服务配置并重连即可。数据目录保留，方便迁移。

## 2B. 完整 MCP 与多模型后台

安装依赖 `npm ci --ignore-scripts`，按照[角色、接口与认证配置](compatibility.md)设置 `AIM_HOME` 和 `AIM_PROVIDERS`。使用命令行或将 `node src/mcp.ts` 注册为完整 MCP 服务。客户端必须能传入同一组环境变量。该模式不写入 Codex 配置。

## 2C. Codex 受管模式：当前用户安装

将仓库放到长期保留的目录，新开终端进入仓库。使用默认数据目录时，让 `AIM_HOME` 和 `AIM_PROFILE` 保持未设置。

```sh
npm ci --ignore-scripts
node aim.mjs status
node aim.mjs install
node aim.mjs status
```

`status` 返回 `registered` 和 `active`。检查 `skill`、`ui`、`mcp`、`rules`，并留意 `override` 是否表示存在优先级更高的用户指令。安装后重启客户端，在聊天中输入：

> 工作台，检查当前安装版本、MCP 连接和后台状态。

[安装器](../src/global.ts)维护以下当前用户文件。执行前建议备份已有配置。

| 文件 | 内容 |
| --- | --- |
| `~/.agents/skills/ai-manager/SKILL.md` 与 `agents/openai.yaml` | 工作台指令与技能显示信息 |
| `$CODEX_HOME/config.toml` | `ai_manager` MCP 服务配置 |
| `$CODEX_HOME/AGENTS.md` | 工作台触发规则区块 |
| `$CODEX_HOME/ai-manager-install.json` | 安装来源、版本和受管内容记录 |

`CODEX_HOME` 默认是 `~/.codex`；技能目录以用户主目录为准。安装器遇到同名服务、不同来源的安装或手改过的受管内容会停止，请先核对冲突。安装注册的是绝对路径，移动前先从原目录卸载。

## 3. 管理后台进程

```sh
node src/cli.ts doctor
node src/cli.ts health
node src/cli.ts list-brief
```

CLI 诊断只能显示本次进程所见的环境。当前聊天实际连接的 MCP 版本，以聊天内 `manager_team` 的 `doctor` 结果为准。受管模式在连接和运行期间检查后台。默认数据在安装目录的 `data/`；自定义 `AIM_HOME` 时请自行管理后台启动和停止。

| 命令 | 行为 |
| --- | --- |
| `node src/cli.ts stop` | 请求停止，随后用 `health` 确认已退出 |
| `node src/cli.ts recover` | 按自动恢复条件尝试启动，尊重手动停机标记和旧队列 |
| `node src/cli.ts start` | 显式启动，可能继续旧任务。先核对队列和外部模型用量 |
| `node src/cli.ts models` | 查询 HTTP 角色目录或默认 Codex 运行时的模型目录 |

如果运行时找不到 Codex，在启动客户端或后台前将 `AIM_CODEX` 设为实际可执行文件的绝对路径。Windows 下使用 `codex.exe`，解析器会跳过 `.cmd`、`.ps1` 包装脚本。详见 [runtime.ts](../src/runtime.ts)。

## 4. 离线备份、恢复和升级

先处理排队或在途任务、未完成交接和成员租约，退出连接该数据库的客户端，停止后台并确认已退出。备份只复制 SQLite 状态；需要保留的项目、候选目录和补丁请另外备份。

多模型环境先用 `health` 记下 `db` 目录，停机后在新终端中用该目录作为备份源，同时单独保留对应的模型配置。不要把配置文件、凭据和数据库上传到仓库。

以下为 PowerShell 示例，在独立终端中运行。受管安装备份时必须明确指定实际数据目录；便携用户将 `$source` 换成 `config` 中的 `AIM_HOME`。

```powershell
$source = (Resolve-Path ./data).Path
$backup = Join-Path $HOME ('aim-' + (Get-Date -Format yyyyMMdd-HHmmss) + '.sqlite')
$env:AIM_HOME = $source
node aim.mjs backup $backup
if ($LASTEXITCODE) { throw '备份失败，请核对目录和在途任务' }

# 恢复到新的空目录，先检查副本。
$env:AIM_HOME = Join-Path $HOME ('aim-restore-' + [guid]::NewGuid().ToString('N'))
node aim.mjs restore $backup
if ($LASTEXITCODE) { throw '恢复失败，保留原目录' }
node aim.mjs check
```

备份和恢复成功都返回 `verified: true`。程序拒绝覆盖已有数据库或其日志文件。恢复验证完成后，将客户端指到确认可用的目录；受管默认部署应在停机时保留原 `data/` 并把验证后的副本放到对应位置。迁移命令不会自动切换现有客户端。

升级前记录当前 Git 提交并保留数据库备份。确认没有本地代码冲突后更新到审核过的版本，重新运行 `npm ci --ignore-scripts` 和 `node aim.mjs check`。受管安装再执行 `node aim.mjs install` 并重启。回退时使用配套的旧代码和当时的数据库副本。卸载受管集成时先停后台，在原安装目录执行 `node aim.mjs uninstall`，然后重启客户端。

## 5. 数据范围与运行权限

- 只向可信客户端开放工作台。数据库可能保存工单原文、源文件快照、历史草稿、消息和验收结果。限制数据目录访问权限，备份同样处理。
- 便携模式的模型请求由客户端负责。后台模式会把选定文件内容发送给运行时配置的模型服务。任务使用最小必要的 `read`、`write` 和 `readScopes`，排除密钥、用户数据与生产配置。
- `jobs/*.json` 的检查脚本、项目测试及其依赖都是可执行代码。使用前请审阅，未知来源的项目在隔离环境中运行。
- 诊断 `review_jobs` 时先检查 `list-brief`；`review_worker` 时核对进程归属。版本不一致先重连或重启对应进程。详细判断见[中断恢复图](diagrams/08-recovery.png)。
