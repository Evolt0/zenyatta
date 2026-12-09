# 实机代理（omp / agy）

指定单聊用户可以通过 `/work` 把任务交给宿主上的 `omp` 或 `agy`。容器没有 macOS 的这两个 CLI，因此执行通过宿主 HTTP 桥完成；容器只发任务和接收输出，不获得通用 shell。

## 前置条件

- 宿主已安装 `omp`、`agy`，并且对应账号已登录。`agy` 当前若未登录会返回认证链接，需先在宿主完成登录。
- 宿主桥运行在本机 `127.0.0.1:8791`，容器通过 `host.docker.internal` 访问。
- 宿主项目路径必须显式配置，脚本不再内置任何默认：设置 `ZEN_HOST_AGENT_PROJECTS` 环境变量，或写入 `~/.config/zenyatta/host-agent-projects.json`（JSON：`{"目录名":"宿主绝对路径"}`）。两者都缺省时脚本报错退出。示例：
  - `orders` → `/absolute/path/to/orders`

## 启动宿主桥

在正常桌面终端执行一次：

```sh
cd /path/to/zenyatta
mkdir -p ~/.local/state/zenyatta-host-agent
nohup sh ops/host-agent/start.sh >> ~/.local/state/zenyatta-host-agent/bridge.log 2>&1 &
```

检查：

```sh
TOKEN=$(cat ~/.config/zenyatta/host-agent-token)
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8791/health
```

桥脚本会生成 `~/.config/zenyatta/host-agent-token`（权限 `600`）；Compose 通过 `host_agent_token` secret 把它挂进容器。不要打印或提交该令牌。

让宿主桥随 macOS 登录启动：

```sh
cd /path/to/zenyatta
sh ops/host-agent/install.sh
```

脚本会写入 `~/Library/LaunchAgents/com.zenyatta.host-agent.plist` 并尝试加载。当前终端无法连接 `launchd`（`Reentrancy avoided`）时，plist 会在下次登录时由系统加载；也可以在正常的 Terminal.app 窗口再执行一次。容器不能启动宿主桥：`omp`/`agy` 是 macOS 可执行文件，必须由宿主 LaunchAgent 启动。

## 使用

先满足：

1. 在「单聊名单」中启用用户。
2. 打开「实机代理」，勾选允许使用 `/work` 的用户并保存。
3. 在「项目授权」启用项目；当前模型的启用项目可被所有已准入单聊查询。
4. 让宿主桥在 `ops/host-agent/start.sh` 的 `ZEN_HOST_AGENT_PROJECTS` 中拥有同名项目目录。

然后在该单聊发送：

```text
/work omp orders 分析支付回调最近失败的日志，找出原因并给出修复方案
```

提交后立即收到任务号和一张带「停止任务」按钮的进度卡，不占用单聊排队：

```text
/work list
/work status <任务ID>
/work logs <任务ID> [偏移]
/stop <本地任务号或宿主任务ID>
```

日志按字符偏移分页返回；每页会给出下一个偏移。输出在宿主桥内有界保存（默认 30,000 字符），更早部分淘汰时明确标记。管理台「实机代理 → 任务与日志」也可查看、读取和停止任务。

## 任务状态

| 状态 | 含义 |
| --- | --- |
| `queued` / `running` | 排队或执行中 |
| `succeeded` / `failed` / `timed_out` | 正常结束、非零退出或超时 |
| `canceled` | 已请求停止 |
| `unknown` | 宿主桥重启或连接中断；没有自动重跑，必须人工核对 |

宿主桥在 `$ZEN_HOST_AGENT_STATE`（默认 `~/.local/state/zenyatta-host-agent`）保存任务元数据和日志；其中的任务对象不保存完整提示词。重启桥会把未结束任务改为 `unknown`，不会恢复执行。并发和输出上限可用 `ZEN_HOST_AGENT_MAX_CONCURRENT`、`ZEN_HOST_AGENT_MAX_CONCURRENT_PER_USER`、`ZEN_HOST_AGENT_MAX_OUTPUT` 调整。

## 安全边界

- 只有「实机代理」中勾选的用户可用；群聊、其他单聊和未授权项目都拒绝。
- 任务在宿主项目目录内运行；发送即执行。
- 宿主桥使用一次性 Bearer 令牌，不把令牌写入日志；容器只调用 `/jobs`，没有通用 shell 接口。
- `omp` 使用 `--auto-approve`，`agy` 使用 `--dangerously-skip-permissions`：确认后宿主代理可能修改代码、运行命令或调用已配置的发布工具。不要把允许会话交给不受信任的人。
- 任务输出会回传到飞书；不要在其中放置密钥。
- 默认全局并发 2、每用户 1，超出后进入持久化队列；可用环境变量调整，不返回“正忙”拒绝。
- 提交后的任务不因容器断线、页面关闭或单聊停止而取消；只有显式 `/stop` 或取消接口会终止进程组。容器全局急停不会自动杀宿主任务，需要在管理台或 `/stop` 核对并停止。
