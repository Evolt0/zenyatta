# Zenyatta 系统架构

**一个助手服务，三个入口：飞书收消息、管理台发操作、定时器跑任务。** 它们在同一个 Node.js 主进程里协作，但不共用一个运行开关。看系统是否正常，要分别看聊天连接、任务执行和消息送达。

## 现状：谁调用谁

[Compose](../../compose.yaml) 启动 `assistant`，默认管理地址是 `127.0.0.1:8787`。[main.ts](../../src/main.ts) 装配依赖，启动管理台和三个调度器。首次绑定机器人和正常重启时，聊天默认开启。管理员点过「全局急停」后，即使重启也要手动恢复。聊天开关不改变单聊名单和群聊策略。

```mermaid
flowchart TB
    Admin[管理台] -->|HTTP| Web[管理接口 web.ts]
    Web -->|配置与授权| Settings[Settings]
    Web -->|聊天启停与准入| Control[Control]
    Web -->|计划与手动执行| Plans[定时任务管理]
    Web -->|授权与任务管理| Work[实机任务管理]
    Feishu[飞书消息与卡片] -->|已绑定且未急停| Control
    Control -->|准入、去重、排队| Chat[Conversations]
    Chat -->|问答| Pi[Pi 模型子进程]
    Pi -->|请求调用工具| Chat
    Chat -->|按场景授权| Tools[问答工具]
    Chat -->|获准的单聊 /work| Host[宿主机代理]
    Work --> Host
    Tools -->|限巡检接收单聊| Logs[监控查询]
    Tools -->|只读样本| Holo[Hologres]
    Plans --> Scheduler[每日调度：每类任务独立运行]
    Scheduler --> Audit[生产巡检]
    Scheduler --> Report[运营日报]
    Audit --> Logs
    Report -->|内部明细| Holo
    Control -->|聊天运行时检查个人订阅| Brief[个人晨报]
    Audit -->|配置了接收会话| Send[report-send.ts]
    Report -->|配置了接收会话| Send
    Send --> Push[飞书推送]
    Brief -->|个人单聊| Push
```

图中箭头表示调用或触发，不是部署单元。为便于阅读，省略了聊天回复、实时观察和共享存储的连线。`Pi` 和 `report-send.ts` 是按需启动的子进程。宿主机代理在容器外单独运行，普通问答和日报都不依赖它。

## 从功能找代码

| 要看什么 | 从哪里看 | 谁负责最后一步 |
|---|---|---|
| 管理台与系统设置 | [管理台](../../web/console.js) · [HTTP 入口](../../src/web.ts) · [功能路由](../../src/server/) | [Settings](../../src/settings.ts) 管模型、飞书绑定和个人授权。聊天、计划和实机任务分别有自己的管理入口。 |
| 飞书如何收到并回复消息 | [飞书适配器](../../src/feishu.ts) · [卡片事件](../../src/feishu-media.ts) · [Control](../../src/control.ts) | [会话入口](../../src/modules/chat/conversation.ts) 分流[命令](../../src/modules/chat/commands.ts)和[问答](../../src/modules/chat/questions.ts)，通过飞书适配器回复。 |
| 模型如何调用工具 | [pi.ts](../../src/pi.ts) · [pi-worker.ts](../../src/pi-worker.ts) · [工具执行](../../src/modules/agent/tools.ts) | 子进程负责模型交互。主进程检查工具名、场景、参数和权限；聊天与巡检分别调用[监控查询](../../src/integrations/observability.ts)。 |
| 管理台如何显示聊天 | [LiveFeed](../../src/live.ts) · [历史与订阅接口](../../src/web.ts) | 打开会话先查历史，再用 SSE 接收新事件。观察记录与模型上下文分开保存。 |
| 代码任务在哪里运行 | [单聊 `/work`](../../src/modules/chat/work.ts) · [实机任务管理](../../src/modules/workspace/admin.ts) · [宿主机接口](../../src/integrations/host-agent.ts) | [宿主机桥接服务](../../ops/host-agent/bridge.mjs) 在自己的项目目录启动 `omp` 或 `agy`。容器只负责提交、查状态、取日志和请求取消。 |
| 日报如何生成和投递 | [计划管理](../../src/modules/schedules/admin.ts) · [业务执行](../../src/modules/reports/runner.ts) · [模板](../../web/reports/livechat-template.html) | 先保存报告，再通过[共享投递](../../src/core/scheduler/send.ts)启动[发送进程](../../src/report-send.ts)。改指标不需要改飞书或模型。 |

### 单聊、群聊和实机任务的权限不同

- **单聊**要求用户已启用。个人日历、文档和待办使用本人授权，待办写入要确认。日志和 Sentry 查询只在巡检接收单聊开放。
- **群聊**要求真人在允许的群里 @ 机器人。群问答只开放已启用项目和已配置的 Hologres 只读查询，不继承个人工具或单聊上下文。群记忆按群共享；消息排队按「发言人 + 会话」区分，不能把它理解成全群共用一条串行队列。
- **项目外发**对单聊和群聊使用同一规则：外部模型只可查询已启用且允许外发的项目。收窄项目范围或切换模型时会清除旧问答上下文，不会撤回已经送达的消息。
- **实机任务**还要求单独开通代理权限、启用目标项目并配置宿主桥。能读项目不等于能在宿主机执行任务。当前文本命令 [`/fix`](../../src/modules/chat/commands.ts) 明确提示未开放，不要把仓库里的隔离修复代码当作当前默认执行路径。
- **自进化**复用实机代理用户名单，仅本人单聊可提出和确认。回复设置按版本保存，代码需求由宿主桥在助手仓库执行，不需要将其开放为群聊资料。自进化与实机指令的内容不进入实时会话和历史记录，任务日志在实机代理页面单独查看。

## 哪个开关管什么

巡检与运营日报共用[每日调度逻辑](../../src/core/scheduler/daily.ts)，各自持有定时器和执行状态。个人晨报按用户订阅独立检查。三者每 20 秒检查一次，不是每 20 秒发送一次。

| 功能 | 「全局急停」后 | 数据来源与结果 |
|---|---|---|
| 飞书问答 | 断开事件监听，取消本地排队和执行中的会话工作。管理台仍可用。 | 用户消息、模型、获准工具；回复原会话。 |
| [个人晨报](../../src/modules/briefing/runner.ts) | 不发起新一轮。检查聊天状态、个人订阅和单聊资格。 | 本人日历和未完成待办；直接发到订阅单聊。 |
| [生产巡检](../../src/modules/audit/runner.ts) | 自动调度继续按巡检自己的开关和时间运行。 | Grafana/Loki 错误样本、Sentry 未解决问题；保存 Markdown，可推送到飞书。 |
| [LiveChat 日报](../../src/modules/reports/runner.ts) | 自动调度继续按日报自己的开关、机构和时间运行。 | Hologres → 文本规则统计 → HTML 和摘要。**不经过模型**。详见[指标与取数说明](../reference/livechat-daily-report.md)。 |
| 已提交的实机任务 | 本地停止跟踪，不代表宿主机任务已结束。 | 到实机任务列表核对远端状态，必要时单独取消。 |

**停止一次和关闭计划有区别。** 巡检和日报各自的「停止」操作会请求中止当前执行，同时关闭后续自动调度。「立即运行」直接请求执行，不要求自动开关为开启；同一类任务已有实例运行时，不会再排第二个。手动运行也会更新最近执行时间，当天的自动检查会据此跳过。

排查“没收到日报”时，按顺序核对：任务心跳和最近执行时间、报告文件、接收会话、飞书发送结果。没有配置接收会话时，文件生成成功也会记为成功。配置了接收会话时，摘要与附件分别发送，收到摘要不能证明附件送达。

## 状态存在哪里

| 位置 | 保存内容 | 对使用的影响 |
|---|---|---|
| 主进程内存 | 会话队列、最近两小时的对话记忆、实时事件缓冲、运行中的任务句柄 | 重启后不续跑内存队列。管理台还能看到历史，不代表模型仍记得全文。 |
| [Store](../../src/store.ts) · `/data/control.sqlite` | 用户、群策略、项目、单聊线索、去重记录、待确认操作、聊天历史、任务配置与最近结果、实机任务编号映射 | 巡检和日报各有一条计划记录，个人晨报按用户订阅。配置多个机构并行出报不能只改前端。 |
| [Research](../../src/research.ts) · `/data/research.sqlite` | 隔离修复流程的任务状态 | 与普通会话、宿主机任务分开。 |
| `/data/audit` 和 `/data/reports` | 巡检文件、日报 HTML 和 Markdown | 日报按机构和调度时区日期命名，同日重跑会替换当天同名文件，不会更新已经发出的附件。 |
| `/credentials` 与 `/projects` | 前者保存应用配置与授权资料；后者是可选的项目只读挂载 | 项目文件不存入 SQLite。重建容器时应保留 `state` 和 `credentials` 两个卷。 |

[数据访问模块](../../src/core/database/)共用同一个控制库连接。急停标志独立于本次进程的接收时间，正常关机不会写成急停。聊天和日报共用 [HoloClient](../../src/integrations/hologres.ts)，但聊天只读查询限制展示量，日报用内部查询读明细。不要拿聊天样本行数对账整份日报。

## 改一份日报要碰哪些地方？

| 需求 | 负责模块 |
|---|---|
| 调整取数 SQL 和时间条件 | [取数](../../src/modules/reports/livechat/query.ts)与本机查询模板文件 |
| 补充业务主题、识别客户恢复 | [文本规则](../../src/modules/reports/livechat/rules.ts) |
| 改统计分母、去重或响应计时 | [指标计算](../../src/modules/reports/livechat/analyze.ts) |
| 改飞书摘要与 HTML 的展示 | [内容渲染](../../src/modules/reports/livechat/render.ts)和[页面模板](../../web/reports/livechat-template.html) |
| 改计划设置和手动运行入口 | [定时任务页面](../../web/schedule.js)和[管理接口](../../src/server/schedule.ts) |
