# 实机代理（omp / agy）

指定单聊用户可以通过 `/work` 把任务交给宿主上的 `omp` 或 `agy`。容器没有 macOS 的这两个 CLI，因此执行通过宿主 HTTP 桥完成；容器只发任务和接收输出，不获得通用 shell。

## 前置条件

- 宿主已安装 `omp`、`agy`，并且对应账号已登录。`agy` 当前若未登录会返回认证链接，需先在宿主完成登录。
- 宿主桥运行在本机 `127.0.0.1:8791`，容器通过 `host.docker.internal` 访问。
- 宿主项目路径在 `ops/host-agent/start.sh` 的 `ZEN_HOST_AGENT_PROJECTS` 中显式列出，默认：
  - `hermes` → `/Users/mac/work/hermes`
  - `hermes-arke` → `/Users/mac/work/hermes-arke`

## 启动宿主桥

在正常桌面终端执行一次：

```sh
cd /Users/mac/work/zenyatta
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
cd /Users/mac/work/zenyatta
sh ops/host-agent/install.sh
```

脚本会写入 `~/Library/LaunchAgents/com.zenyatta.host-agent.plist` 并尝试加载。当前终端无法连接 `launchd`（`Reentrancy avoided`）时，plist 会在下次登录时由系统加载；也可以在正常的 Terminal.app 窗口再执行一次。容器不能启动宿主桥：`omp`/`agy` 是 macOS 可执行文件，必须由宿主 LaunchAgent 启动。

## 使用

先满足：

1. 在「单聊名单」中启用用户。
2. 打开「实机代理」，勾选允许使用 `/work` 的用户并保存。
3. 在「项目授权」中给该用户授权至少一个项目。

然后在该单聊发送：

```text
/work omp hermes-arke 分析支付回调最近失败的日志，找出原因并给出修复方案
```

或：

```text
/work agy hermes 处理这个需求：……
```

发送后立即执行；完成后返回退出码、耗时和输出（最多 5200 字符）。仅限「实机代理」勾选的用户和已授权项目。

正在执行或排队时可发送 `/stop` 停止当前单聊的所有任务，或 `/stop <任务ID>` 停止指定任务；任务号会出现在提交回执里；执行期间还会发送一张带「停止任务」按钮的进度卡，按钮等同于 `/stop <任务ID>`。

## 安全边界

- 只有「实机代理」中勾选的用户可用；群聊、其他单聊和未授权项目都拒绝。
- 任务在宿主项目目录内运行；发送即执行。
- 宿主桥使用一次性 Bearer 令牌，不把令牌写入日志；容器只调用 `/work`，没有通用 shell 接口。
- `omp` 使用 `--auto-approve`，`agy` 使用 `--dangerously-skip-permissions`：确认后宿主代理可能修改代码、运行命令或调用已配置的发布工具。不要把允许会话交给不受信任的人。
- 任务输出会回传到飞书；不要在其中放置密钥。
- 当前宿主桥是单并发；忙时返回“正忙”，不会排队。
- 容器停止或超时会中断 HTTP 请求；宿主桥会尝试终止对应子进程。
