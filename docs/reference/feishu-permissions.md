# 飞书权限核对：私聊、群 @ 和本机项目

开放平台的 scope 回答“这套应用凭据最多可以调用哪些接口”；Zenyatta 的名单、挂载和工具权限回答“允许这次请求做什么”。两者不能互相替代。以下对照的是管理员提供的申请清单，不是对已发布租户的在线授权证明。

| 能力 | 身份与最小要求 | 与申请清单的关系 |
| --- | --- | --- |
| 自动识别并核验机器人所属企业 | **tenant**：`tenant:tenant:readonly`，凭 App ID 和 App Secret 查询企业信息，无需手填 `tenant_key`；应用启用机器人 | **清单未列出此项。** `application:bot.basic_info:read` 或用户身份权限不能代替。请按需补开、审批并发布。 |
| 收私聊、回复原消息 | **tenant**：`im:message.p2p_msg:readonly`、`im:message:send_as_bot`，订阅「接收消息」长连接事件 | 均已列。只有本地名单启用的用户可使用单聊；直接处理其首条消息，不额外要求对方确认观察。 |
| 群内仅响应人对机器人的 @ | **tenant**：`im:message.group_at_msg:readonly`，机器人已在群内，事件订阅已生效 | 已列。为此不必开 `im:message.group_msg`、`im:message.group_msg.include_bot:read` 或接收机器人 @ 的权限。已有更宽权限时，飞书仍可能推送更多事件，应用会丢弃未 @ 的消息。 |
| 从通讯录选人 | **tenant**：`contact:contact.base:readonly`；用户基本字段 `contact:user.base:readonly`，还取决于应用通讯录数据范围 | 两项已列。先从应用获准的部门/人员开始；不强制申请全员范围。部门名称若受字段权限限制，可显示部门 ID，按需核对 `contact:department.base:readonly`。 |
| 从所在群选成员 | **tenant**：`im:chat:readonly` 可查询机器人所在群及其成员；返回用户 ID 使用 `open_id` | 已列。适合通讯录范围较小的情况。不会借用某位用户的 `contact:user:search` 令牌做全员搜索。 |
| 查询本人日程、读取本人云文档、确认后建任务 | **user**：按需授予 `calendar:calendar.event:read`、`docx:document:readonly`、`task:task:write`；需要可续期的个人绑定 | 清单已列相应用户权限和 `offline_access`。这只是应用可申请的范围，每个人还要完成自身 OAuth；机器人身份不代替个人身份。 |
| 引用消息、报错截图与修复确认卡 | **tenant**：按功能开机器人消息读取（`im:message:readonly`）和回复权限，配置 `card.action.trigger` 长连接回调 | 清单包含消息读取与回复。scope 列表本身不能证明回调已订阅或某条消息对机器人可见。 |

## 哪些能力没有自动放开

- **被 API 找到 ≠ 获准私聊。** 浏览目录只返回标识与显示名称。管理员必须选人、保存并启用；同名用户不会按名称合并。`open_id` 是这一个飞书应用内的稳定标识，不是让管理员必须事先收集的字段。
- **在群里 @ ≠ 借用发言人的个人权限。** 群回答结合当前 @ 消息和本群最近问答，可只读查询已启用项目；不读任何人的单聊历史、日程或文档访问码，也不在群中确认写入。请勿把敏感信息写在群里；若配置了外部模型，当前提问可能送往该模型。需要限制人群或模型开销时，改为指定群或关闭群响应。
- **看得见目录 ≠ 可以读项目。** 宿主机先显式只读挂载、管理台再启用项目；启用即对所有获准单聊用户和允许的群开放只读查询，不再按用户分配。云模型处理还需要项目独立外发许可（仅约束单聊；群问答使用当前配置的模型）。运行在 Docker 内并不代表代码不会出机；已经发出的内容不能通过停用追回。项目以容器内目录名为键，替换仓库前先停用旧项目，或使用新目录名。
- **权限清单越长，不代表设计越安全。** Zenyatta 不因为拿到 scope 就提供对应工具。群发、加急电话/短信、撤回消息、删除空间文档、表格/多维表格写入等并非本次能力所需。若此应用专供 Zenyatta 使用，建议移除未用权限；若还服务其他业务，先核对调用方。应用密钥本身被盗时，本地名单不能约束持密钥者在其他客户端使用它。
- **无法从 JSON 证明权限完备。** 最后须在真实租户核对已发布版本、可用人员范围、通讯录数据范围、机器人入群、事件/回调订阅以及个人 OAuth。用两个测试账号分别验证“可发现但未放行”“未启用的项目不可读”“未 @ 不说话”“@ 后原群回复”。

官方依据：[企业信息与所需 scope](https://open.feishu.cn/document/server-docs/tenant-v2/query)、[接收消息及不同 @ 权限](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive)、[通讯录授权范围](https://open.feishu.cn/document/server-docs/contact-v3/scope/list)、[部门直属用户](https://open.feishu.cn/document/server-docs/contact-v3/user/find_by_department)、[子部门及字段权限](https://open.feishu.cn/document/server-docs/contact-v3/department/children)、[群成员接口](https://open.feishu.cn/document/server-docs/group/chat-member/get)。
