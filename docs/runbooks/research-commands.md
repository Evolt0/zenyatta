# 飞书研发助手：从查证到修复 PR

## 在哪里发指令

单聊名单中的已启用用户可直接发业务消息，不需要回复“同意”。个人日历、文档和任务仍须绑定自己的飞书身份。`/help` 查看指令与会话处理说明；`/new` 或 `/clear` 清除当前单聊上下文及待确认草案，不会撤回已经派发的工作流或 PR。在允许的群里真实 @ 机器人可获得原群普通问答，不借用任何人的项目、历史或个人资源。私密修复只转到获准发言人已经实际建立的单聊，访问码、修复材料和确认卡不发给整个群。

- **查证**：`/ask 支付接口如何处理超时？`。回答可引用获准项目的代码、OpenAPI 或设计资料。目录条目可用 `file` 关联项目内的规范正文，检索时按文件读取实际片段并引用行号；也可读取获准的飞书云文档。没有正文镜像的外部网页只提供管理员登记的描述和链接，不假装已读全文。
- **初诊**：`/fix checkout 提交订单时报错`。可附图片或引用报错消息；请先遮盖令牌、账号和客户数据。只有一个已授权且配置了远端目标的项目时可省略目录名；有多个则必须指定。截图、引用和当前代码仅供只读初诊，不能发起修改。云模型还需要该项目单独开启外发许可；本地模型也**不意味着**后续 GitHub 工作流在本机执行。
- **确认**：核对私聊卡片上的范围、仓库与分支，15 分钟内点击确认/取消，或在原单聊发送 `/fix 确认 <编号>` / `/fix 取消 <编号>`。转发卡片、换账号、换聊天、授权撤销、重复确认都不能派发。确认后重新读取所选项目并生成一个不超过 **48 KiB** 的统一 diff；只将候选补丁送到明确配置的 GitHub Actions 工作流，并不写本地工作区。机器人不合并 PR。
- **核对**：`/fix 状态` 显示本人原单聊最近 10 条可见记录；`/fix 状态 <编号>` 查询指定记录。仅有匹配目标仓库的已核实 PR 链接才表示开 PR 成功。远端结果不明时，请管理员在目标仓库 Actions 中按编号核对工作流、测试与关联 PR；未核对前不要新建相同请求。重启不重派已认领操作；停用、清除或撤权不会撤回已交给远端的操作。

最多同时执行 4 个请求、每人 1 个；待确认卡最多 64 张、每人 4 张。只持久化范围摘要（最多 800 字符）、归属、目标、编号、到期时间和状态/PR 回执，不存原始图片、引用消息或补丁。认领或作废时清除摘要；后续请求清理已过期卡及超过卡片到期后 7 天的记录。最多保留 512 条状态记录、每人 64 条，满额会拒绝新请求而不挤掉待核对的结果。飞书及远端平台的独立留存不由本机清理。

## 配置资料目录（可选）

`ZEN_KNOWLEDGE_FILE` 是**容器内路径**，内容为 UTF-8 JSON 数组。未设置或数组为 `[]` 即无资料；显式路径不可读、文件不合法或条目重复时启动失败，不回退到内置样例。目录不是爬虫：不会扫描项目、密码库或网络来补齐资料。

```json
[
  {
    "id": "checkout-timeouts",
    "project": "checkout",
    "title": "订单提交超时",
    "url": "https://docs.example.org/openapi/checkout",
    "kind": "openapi",
    "description": "提交接口超时后先按订单号查询状态，不重复提交。"
  },
  {
    "id": "checkout-design",
    "project": "checkout",
    "title": "订单加载状态设计",
    "url": "https://design.example.org/checkout/states",
    "kind": "design",
    "description": "列出加载、超时和重试状态的交互约定。"
  }
]
```

- 不超过 1 MiB、512 条。不接受额外字段。`id` 全目录唯一，1–64 个 ASCII 字母、数字、点、下划线或短横线，首字符为字母或数字。`project` 是**准确的已授权本地目录名**（最多 160 字符，不能以点开头、包含 `/`、`\` 或 `:`）。`kind` 只能是小写 `openapi`、`design`。
- 可选 `file` 是项目内相对路径，如 `docs/openapi.yaml`。为需要全文查证的门户资料，把获准使用的规范导出到只读项目并登记此路径。它与所有项目工具共用文件、用户、模型外发和撤权限制；不会用访问码登录任意网站。
- `title`、`description` 分别最多 160、800 字符，均为单行非空纯文本；所有字段禁止控制字符、首尾空白。`url` 为不超过 2048 字符的普通永久 HTTPS 链接，不含用户信息、查询参数或片段。不要把签名 URL、私钥、令牌或访问码放在任何可见字段里。
- 可选的 **`password`** 仅表示*该文档允许向当前项目授权者转发的共享访问码*，4–64 个 ASCII 字母、数字、短横线或下划线。填写即明确允许向相应用户本人单聊交付。不填则不发；不得填写账号密码、会话凭据、API/SSH 密钥。码值不能重复出现在任何条目的公开字段中。检索不索引码，代码只进入单聊消息的私密附注，不进入模型、回复历史或管理台实时记录。飞书收件人仍然能复制；撤权不追回已发出的消息。

## 配置远端修复目标（仅显式启用）

`ZEN_FIX_TARGETS_FILE` 指向独立 JSON 对象；键与授权列表中的本地**目录名**完全相同，值为目标 GitHub `owner/repository` 和管理员固定的受保护默认分支。不给用户选择任意远程、分支或 shell 命令。没有映射即禁止该项目 `/fix`。

```json
{"checkout":{"repo":"example-org/checkout","ref":"main"}}
```

安装并审核[隔离修复工作流与权限要求](fix-runner.md)。`ZEN_GITHUB_TOKEN_FILE` 仅供本机控制器调用 GitHub，不要放进目录、提示词、仓库或补丁。不要挂载 Docker socket，不要授予助手宿主项目写权限。

以下为可选的 Compose 覆盖片段。把宿主文件放在仓库和 `/projects` 之外的仅管理员可读目录，使用实际的绝对路径替换 `/srv/zenyatta-config/`；环境中传的是文件路径而不是内容。只启用知识检索时只需 `knowledge_catalog`。完成更改后重启助手使新配置生效。

```yaml
services:
  assistant:
    environment:
      ZEN_KNOWLEDGE_FILE: /run/secrets/knowledge_catalog
      ZEN_FIX_TARGETS_FILE: /run/secrets/fix_targets
      ZEN_GITHUB_TOKEN_FILE: /run/secrets/github_token
    secrets: [knowledge_catalog, fix_targets, github_token]
secrets:
  knowledge_catalog:
    file: /srv/zenyatta-config/knowledge.json
  fix_targets:
    file: /srv/zenyatta-config/fix-targets.json
  github_token:
    file: /srv/zenyatta-config/github-token
```

参考：[Docker Compose：按服务挂载 secret 文件](https://docs.docker.com/compose/how-tos/use-secrets/)。
