# 本机部署与操作

## 启动管理台

运行 `docker compose up -d --build`，打开 `http://127.0.0.1:8787`。从本机终端运行 `docker compose exec -T assistant cat /data/admin-password` 获取初次生成的随机管理密码；不要粘贴到聊天或日志。`ZEN_PORT` 可调整宿主机端口。管理账号与飞书账号彼此独立。

`state` 卷保存管理密码、准入名单、聊天急停状态、会话线索、待确认动作和回执，`credentials` 卷单独保存 CLI 凭据。重建容器保留这两个卷；删除卷会丢失数据。已绑定的机器人默认自动连接，保留单聊名单与群聊策略。管理员明确急停后，重启不会解除急停。不要让不同租户共用数据卷。

## 接通飞书与模型

1. 在飞书自建应用中启用机器人、长连接消息事件；要使用修复卡，再在回调配置启用 `card.action.trigger` 长连接回调。基础权限为 `tenant:tenant:readonly`、`im:message.p2p_msg:readonly`、`im:message:send_as_bot`；读取引用和截图还需 `im:message:readonly`。群入口另开被 @ 的消息权限。启用可刷新的用户令牌，发布到需要的人员范围，不申请无关权限。
2. 登录本机管理台，打开左侧 **系统设置**（或从工作台的“服务连接”进入）。首次绑定前可以直接配置；运行中需要先全局急停，等状态为“已停止”。保存配置不会解除管理员设置的急停。
3. 在**模型配置**填写模型 ID、OpenAI 兼容服务的基础地址和可选 API Key。例如 Docker Desktop 上的宿主机服务可用 `http://host.docker.internal:11434/v1`；容器中的 `localhost` 指容器自身。仅受信的本机地址可声明为本地模型，远程服务必须是 HTTPS。“测试连接”只发送固定测试请求，不发送聊天或项目资料，也不保存草稿。测试通过后再保存。密钥不回显；留空表示保留，清除须显式选择。修改目的地址时不能把旧密钥自动带过去。更换模型、地址或本地信任范围会清除旧上下文，不会把旧资料转给新模型。
4. 在**飞书应用**只填 App ID 和 App Secret，点击“验证并保存”。服务用这套凭据向飞书查询企业信息并核验机器人；收到有效回执后，才保存配置并在内部固定所属企业。无需查找 `tenant_key`。缺少 `tenant:tenant:readonly` 时须在开放平台开通并发布；手工提供企业标识不能替代验证。原有绑定继续有效，换到其他企业或应用不能沿用本状态卷的授权。轮换同一应用密钥后，个人账号需要重新授权。
5. 在“单聊名单 → 添加用户”通过飞书通讯录或机器人所在群选择成员。返回的 `open_id` 自动用于授权，显示名只用于辨认；也可手工录入已知 ID。只有保存且启用后才获准单聊，不会因被接口列出、同群或同名而自动放行。如需个人资源，再从系统设置选择该用户和需要的日历、文档或任务权限，把临时授权链接只交给本人。只聊天或读取获准项目不必做个人 OAuth。
6. 首次绑定成功会自动开启聊天回复。若为修改设置或个人授权点过「全局急停」，请在完成后手动恢复。查看消息和卡片连接状态。名单中已启用的用户直接发送业务消息即可，无需先回复“同意”。管理台可实时查看并保留最近 30 天单聊历史。个人资源读取失败时仍需核对**该用户自己的飞书 OAuth**；单聊准入不能代替个人授权、项目读取许可或写入确认。

网页配置保存在受限的 `credentials` 卷，不在聊天、观察流或日志中回显。请限制宿主机和卷备份的访问权限。`ZEN_MODEL`、`ZEN_MODEL_URL`、`ZEN_MODEL_LOCAL`、`ZEN_MODEL_KEY_FILE` 可作为模型配置初值；`ZEN_ZONE` 默认 `Asia/Shanghai`。`ZEN_TENANT` 不是必填项；老部署可以保留它，在首次绑定时约束预期企业。需要从终端运维时仍可用：

```sh
docker compose exec -T assistant node src/bind.ts bot "$APP_ID" < "$APP_SECRET_FILE"
docker compose exec -T assistant node src/bind.ts user "$OPEN_ID" calendar,doc,task < "$APP_SECRET_FILE"
docker compose exec -T assistant node src/bind.ts verify "$OPEN_ID"
docker compose exec -T assistant node src/bind.ts scopes "$OPEN_ID"
docker compose exec -T assistant node src/bind.ts revoke "$OPEN_ID"
```

`scopes` 输出本人实际授权状态和 scope；`revoke` 删除本地凭据与绑定指针。固定版本的 `lark-cli` 会尝试上游登出但不报告失败，因此撤销后仍须在飞书授权管理中核对服务端状态；本地撤销成功不能当作上游已确认。

通过终端首次绑定也会自动识别并保存企业，不需要 `ZEN_TENANT`。在服务启动后用终端新建机器人绑定，请重启 `assistant` 加载绑定；通过网页保存则即时生效。原有网页绑定，以及仍使用部署初值的旧 CLI 绑定，继续按原配置工作。个人授权的 `calendar,doc,task` 分别对应 `calendar:calendar.event:read`、`docx:document:readonly`、`task:task:write`，可只选子集。

**群聊与单聊独立。** 在“单聊名单”的群聊策略中选择所有已加入的群、仅指定群或关闭。首次无旧限制时使用所有已加入群；非空的 `ZEN_MENTION_CHATS` 是旧部署的初始限定列表，之后以网页保存的策略为准。只有真实的人在允许的群里 @ 当前机器人时才原群回复。群问答结合本群最近两小时的问答记忆，可只读查询已启用项目，但不继承个人工具或单聊上下文；私密修复只转到获准用户已经实际建立的单聊。完整权限对照见[权限核对](../reference/feishu-permissions.md)。

## 只读开放一个项目

**需要先挂载，然后在网页授权。** 默认 Compose 没有任何项目挂载。管理台只列 `/projects/` 下的直接子目录，不会扫描宿主机，也不需要 Docker 套接字。最安全的做法是一次只挂一个明确的仓库。

1. 在 `compose.yaml` 同目录使用[只读挂载模板](../../compose.projects.example.yaml)。**没有** `compose.override.yaml` 时执行 `cp -n compose.projects.example.yaml compose.override.yaml`；已有覆盖文件时，只合并模板中的 `services.assistant.volumes` 条目，不要覆盖已有配置。
2. 在同目录 `.env` 中添加或更新两行，不要覆盖原文件。路径改为宿主机上**已经存在的项目目录**；名称使用单段、固定的文件夹名：

   ```dotenv
   ZEN_PROJECT_PATH=/absolute/path/to/orders
   ZEN_PROJECT_NAME=orders
   ```

3. 如助手正在工作，先在网页急停。然后执行 `docker compose config -q && docker compose up -d`。这里需要**重建容器以使用新挂载**，不需要重建镜像，也不要使用 `down -v`。模板将目录以 `read_only: true` 挂到 `/projects/orders`；`create_host_path: false` 防止路径写错时悄悄创建空目录。在 Docker Desktop 上，宿主目录还必须允许 Docker 访问。
4. 打开“项目授权”。看到 `orders` 只表示挂载成功；点击“添加项目”，选目录、启用并保存。启用后所有获准单聊用户和允许的群都可只读查询该项目。需要将片段发给云模型时再单独允许外发。如果重建前点过急停，核对后手动恢复。

排错时在宿主机执行：

```sh
docker inspect --format '{{range .Mounts}}{{println .Destination .RW}}{{end}}' "$(docker compose ps -q assistant)"
```

正确的单仓库结果包含 `/projects/orders false`（`false` 指 `RW=false`）。没有这行先检查 Compose 覆盖文件是否被加载；如果把单个仓库直接挂到 `/projects`，其中的 `src` 等子目录会被当作候选项目，而不是仓库本身。多个仓库可为每个增加独立的只读条目；也可把只含允许被容器看到的项目的父目录只读挂到 `/projects`。不要挂整个主目录、磁盘、凭据目录或 Docker 套接字。

发布镜像按 Linux 挂载信息检查目录：可写挂载、没有受认可的只读挂载或项目内另有嵌套挂载时不允许读取；保存过的授权也不绕过检查。原生非容器开发模式不证明宿主目录是只读挂载。文件过滤不是密钥保险箱，已经交给飞书/模型的内容不能追回。

如需目录资料或 `/fix`，分别配置 `ZEN_KNOWLEDGE_FILE`、`ZEN_FIX_TARGETS_FILE`、`ZEN_GITHUB_TOKEN_FILE`，均为显式挂入容器的文件路径。只读问答不需要 GitHub 权限。详见[研发指令](research-commands.md)和[隔离修复](fix-runner.md)。

LiveChat 日报的只读 SQL 模板通过 `ZEN_REPORT_QUERIES_FILE` 挂入，默认 `/run/secrets/report_queries`；仓库不包含业务库表结构。

## 通讯录加载与请求日志

“应用获准的通讯录”展示飞书返回的部门和成员，不是全公司姓名搜索。“已到末页”且只返回一人并不表示请求失败；如目标不在其中，核对飞书**应用通讯录数据范围**并发布，或改从机器人所在群选人。名称补全超时不会丢掉已经读到的成员标识；切换来源、关闭选人窗口会取消原请求。错误会区分权限、应用身份、频率限制和超时，不会当作空名单。

在宿主机运行 `docker compose logs --since 10m -f assistant`。定位目录请求可按 `http_start`、`http_end`、`feishu_end` 或页面上的请求号筛选，例如 `docker compose logs --since 10m assistant | grep '/api/directory'`。同一个 `requestId` 可串起管理请求、实际调用的飞书接口和返回状态；飞书消息处理与模型调用也有自己的请求号。日志只显示路由/操作名、状态、耗时及安全错误码，不包含查询参数、账号标识、聊天正文、联系人、CLI 原文、Cookie 或密钥。旧版本不会补写历史请求。默认 Docker 日志轮转为每个文件 10 MiB、最多 3 个文件。

## 观察和停止

在“实时会话”左侧选择用户会话，打开即加载最近 30 天历史并实时追加。只有获得飞书回执的消息显示为已发送；断线有缺口会提示。历史保存在容器 `/data/control.sqlite`（30 天、每会话最多 2000 条，`/new`、`/clear`、停用或移除用户会删除）；传给已授权用户的文档访问码不进观察流。`/new` 和 `/clear` 清理当前会话及待确认草案，不撤销已经完成的飞书或 GitHub 操作。

点击「全局急停」会停止聊天连接，取消本地队列、运行中的回复和未确认的草案。管理台仍可用，巡检和数据报表需在「定时任务」单独停止。已交给远端的操作可能继续，实机任务请在「实机代理」单独核对或取消。恢复后只接收新消息，不补跑停机期间的消息或旧确认。

管理员急停跨重启保持，直到点击「恢复运行」。首次升级时若留存的最近一次助手启停操作是急停，也会保持停止；没有启停记录的已绑定机器人默认开启。管理台不可用时可用 `docker compose stop assistant` 立即关闭容器，但普通停机本身不等于设置了急停，重新启动时会沿用上次的聊天开关。
