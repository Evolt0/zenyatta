# Zenyatta

**跑在你自己机器上的飞书私人助理。** 一个 Docker 容器 + 一个本机管理台：你在飞书里提问、查项目代码、让实机代理干活；谁能用、能看什么、能不能动手，全部由你在网页上控制。

管理台：

![Zenyatta 本机管理台](docs/reference/console-preview.png)

---

## 能做什么

| 在飞书里发 | 助手做什么 |
| --- | --- |
| 直接提问，或 `/ask <问题>` | 读取**你获准的本机项目代码**与资料库回答，附来源 |
| 「我今天有什么日程」 | 用**你本人的飞书授权**查日历；发云文档链接可总结 |
| 「记个待办：周五前交周报」 | 只出草案，回复 `确认 编号` 才真的创建 |
| 群里 @机器人 | 只回答通用问题，**不读任何单聊资料和项目文件** |
| `/work omp <项目> <任务>` | 提交到宿主后台执行，立即返回任务号 |
| `/work list` / `status <ID>` / `logs <ID> [偏移]` | 查看本人任务、状态和分页日志 |
| `/stop [任务ID]` | 停止本地任务或宿主任务 |
| `/projects` | 列出已启用项目与实机执行能力 |
| `/tasks`、`/task done`、`/task due` | 查询本人在飞书任务；写操作需要二次确认 |
| `/brief 08:30` / `/brief off` | 订阅或关闭本人日程与未完成任务晨报 |
| `/new` 或 `/clear` | 清掉当前会话上下文和未确认草案 |
| `/help` | 在飞书里查看完整指令 |
生产排障也能问：prod 的 Grafana/Loki 错误样本、Sentry 未解决 Issue，以及每天定时的自动巡检报告。

在「定时任务 → LiveChat 数据报表」选择机构和接收会话。日报默认回看触发前 24 小时。飞书摘要和 HTML 统计全部进线、客户需求、响应速度和服务成效。客户提出明确需求就计入有效咨询，确认恢复后仍保留在需求统计中，不再列为待跟进问题。致谢或关闭会话不代表问题已解决。没有会话或缺少可分析的消息时会单独说明。

## 两分钟跑起来

要求：本机装好 Docker（Docker Desktop 或 OrbStack）。日常只用容器；直接开发再装 Node.js 24.12+，见[开发](#开发)。

```sh
docker compose up -d --build
```

```sh
# 首次启动自动生成随机管理密码（base64url，43 位）
docker compose exec -T assistant cat /data/admin-password
```

打开 **http://127.0.0.1:8787**，用上面的密码登录。管理端口只绑 `127.0.0.1`；改端口用 `ZEN_PORT`。

**聊天回复默认开启。** 首次使用先配置模型，再绑定飞书机器人。未绑定时只启动管理台和调度器；绑定成功后自动连接，不需要每次重启都点「恢复运行」。

| 步骤 | 在哪里 | 做什么 |
| --- | --- | --- |
| 1 | 飞书开放平台 | 自建应用开机器人、长连接消息事件、可刷新用户令牌；开通 `tenant:tenant:readonly`、`im:message.p2p_msg:readonly`、`im:message:send_as_bot`，发布到需要的人员范围 |
| 2 | 管理台 → 系统设置 | 填模型 ID 和 OpenAI 兼容基础地址，「测试连接」通过后保存；本机模型可用 `http://host.docker.internal:11434/v1` |
| 3 | 管理台 → 系统设置 → 飞书应用 | 填 App ID、App Secret，「验证并保存」；**所属企业自动识别，不用找 tenant_key** |
| 4 | 管理台 → 单聊名单 → 添加用户 | 从飞书通讯录选人，或手工填 `open_id`，保存并启用 |
| 5 | 管理台 → 工作台 → 服务连接 | 查看飞书通道；名单里的人直接发消息，获准群聊里 @ 机器人即可。若之前点过「全局急停」，需手动恢复。 |

需要读某人的日历、文档、任务时，在系统设置里给该用户单独发个人 OAuth 授权链接；**只聊天、读项目不需要个人授权**。管理台可查看实际 scope、有效期状态并撤销本地绑定。完整权限和群聊边界见[飞书权限核对](docs/reference/feishu-permissions.md)。

## 让助手读你的本机项目

**先挂载，再授权，两步缺一不可。** 默认 Compose 不挂任何项目，也不会扫描你的磁盘或要 Docker socket。

```sh
# 1. 没有 override 才复制；已有则只合并 volumes 条目
cp -n compose.projects.example.yaml compose.override.yaml
```

```dotenv
# 2. .env：宿主机上已存在的目录 + 单段固定名字
ZEN_PROJECT_PATH=/absolute/path/to/orders
ZEN_PROJECT_NAME=orders
```

```sh
# 3. 重建容器使挂载生效（不用 down -v）
docker compose config -q && docker compose up -d
```

```text
4. 管理台 → 项目授权：选目录、启用并保存
```

挂载是只读的（`read_only: true`）。`挂载 ≠ 启用`：挂载只让目录成为候选，启用后才对所有已准入单聊和允许的群开放只读查询。需要把片段发给云模型时再单独允许外发。

## 边界：什么不会做

- **全局急停会停止聊天并保留到下次手动恢复**，即使重启也不会自行接收消息。管理台、巡检和数据报表不受影响；已提交的实机任务需单独取消。
- 本机项目**只读**；已启用项目对所有已准入单聊可查询。要改代码走 `/work`（实机代理，需单独开通用户）或 `/fix`（GitHub 隔离 PR，默认未开放）。
- 单聊准入 ≠ 个人 OAuth ≠ 实机执行授权，三者独立；个人资源失败时查的是**当事人自己的**授权。
- 换模型、换地址或改本地信任范围会清掉旧上下文，不把旧资料带给新模型；密钥不回显，改地址不会带走旧密钥。
- 容器只读根文件系统、无 capabilities、`no-new-privileges`；凭据单独存 `credentials` 卷，不进聊天和日志。
- 管理台保留最近 30 天单聊历史供查看；不关闭管理台也能随时急停。

## 数据与升级

```sh
docker compose up -d --build   # 更新：重建镜像，数据保留
docker compose down            # 停止：卷保留
```

| Docker 卷 | 内容 |
| --- | --- |
| `state` | SQLite：名单、项目授权、会话线索、单聊历史、待确认动作、巡检报告 |
| `credentials` | 模型密钥、飞书 CLI 凭据 |

**不要 `down -v`**——删卷即丢全部配置；不同飞书企业不要共用数据卷。常用环境变量：`ZEN_PORT`、`ZEN_ZONE`（默认 `Asia/Shanghai`）、`ZEN_MODEL` / `ZEN_MODEL_URL` / `ZEN_MODEL_KEY_FILE`（模型初值）。

## 开发

```sh
npm ci
npm run check    # tsc --noEmit
npm test         # node --test test/*.test.ts
npm start        # 裸跑：仅监听本机，状态写 .runtime/；飞书 CLI 完整环境在容器里
```

技术栈：TypeScript，Node.js ≥24.12 原生执行 `.ts` 源码；`@earendil-works/pi-agent-core` 驱动模型工具调用；SQLite 存储；管理台用原生 HTTP + 无构建前端；飞书消息走容器内的 `lark-cli` 长连接。

```text
src/main.ts        装配：设置、存储、飞书、模型、审计、实机代理 → HTTP 管理台
src/pi.ts          模型调用与工具白名单（list_files / read_file / agenda …）
src/control.ts     准入、项目授权、会话、急停
src/web.ts         管理台 HTTP API（含 /api/history 分页）
web/               管理台前端
ops/               宿主桥、GitHub Actions 修复模板、CLI 安装
docs/              部署、权限、巡检、实机代理等手册
```

## 文档

- [部署、绑定飞书、挂载项目、恢复与故障排查](docs/runbooks/deployment.md)
- [飞书权限核对与群聊边界](docs/reference/feishu-permissions.md)
- [实机代理 omp / agy（/work）](docs/runbooks/host-agent.md)
- [固定 lark-cli 的真实兼容验证](docs/runbooks/lark-cli-compatibility.md)
- [每日生产错误巡检](docs/runbooks/daily-audit.md)
- [研发指令、资料来源和访问码](docs/runbooks/research-commands.md)
- [给指定仓库启用隔离修复和 GitHub PR](docs/runbooks/fix-runner.md)
- [项目规划与验收](docs/requirements/planned/personal-assistant-roadmap.md) · [文档索引](docs/INDEX.md)
