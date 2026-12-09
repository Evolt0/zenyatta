# 固定 lark-cli 的真实兼容验证

Zenyatta 在镜像中固定 `lark-cli 1.0.100`，安装脚本同时固定各架构的 SHA-256。默认测试使用本地假 CLI 验证参数形状和输出边界，**不能证明**真实二进制、飞书事件和 OAuth 仍然兼容。升级 CLI 前运行一次独立冒烟检查。

## 与普通测试的区别

| 项目 | 默认 `npm test` | 真实 CLI 冒烟 |
| --- | --- | --- |
| 网络 | 无 | 需要真实飞书 |
| 凭据 | 临时假 CLI | 专用测试应用和测试账号 |
| 覆盖 | 参数、错误边界、安全过滤 | 安装版本、事件长连接、回复/更新卡片、OAuth、日历、文档、任务 |
| 默认执行 | 是 | 否，必须显式开启 |

冒烟脚本不会接入 CI，也不会读取生产 `state` 或 `credentials` 卷。它创建一个临时凭据目录，结束后删除；任务和卡片使用专用测试账号。

## 运行

要求 Linux（与生产镜像一致）、已安装目标版本 `lark-cli`，并准备专用测试应用、测试用户和一篇测试文档：

```sh
export ZEN_SMOKE_LARK=1
export ZEN_SMOKE_APP_ID=cli_xxxxxxxx
export ZEN_SMOKE_APP_SECRET_FILE=/secure/test-app-secret
export ZEN_SMOKE_USER=ou_xxxxxxxx
export ZEN_SMOKE_TENANT=tenant_xxxxxxxx
export ZEN_SMOKE_DOC_URL='https://example.feishu.cn/docx/xxxxxxxx'
export ZEN_SMOKE_DOC_MARKER='仅测试文档中存在的一段文字'
export ZEN_LARK_BIN=/usr/local/bin/lark-cli
node ops/smoke-lark-cli.mjs
```

脚本会打印一个随机 nonce，要求配置的测试用户向测试机器人发送指定单聊消息；随后完成事件接收、卡片回复与 patch、读回校验、用户 OAuth、身份/租户核对、日历、文档、任务创建与完成，并验证结构化错误信封。它只打印步骤名，不打印令牌、设备码、上游诊断或消息 ID。

需要复用一个已完成 OAuth 的临时 CLI home 时，设置 `ZEN_SMOKE_USER_HOME`；此时不能同时设置 `ZEN_SMOKE_USER_GRANTS`。临时 home 必须是专用目录，不能是 `/credentials`、HOME 或根目录。

完整环境变量和限制见：

```sh
node ops/smoke-lark-cli.mjs --help
```

## 升级流程

1. 在临时 Linux 环境安装新版本，运行上面的冒烟检查。
2. 对照真实输出更新假 CLI 测试夹具；不要只改断言来“适配”新的危险输出。
3. 更新 `ops/install-cli.sh` 的版本号和三个架构的 SHA-256。
4. 重建镜像，检查管理台「飞书应用」版本展示、机器人验证、个人授权状态和撤销。
5. 在真实测试单聊验证 `/tasks`、`/brief` 和卡片送达回执，再逐步恢复生产使用。

事件、认证或 JSON 信封任一变化都可能让适配层静默失效。冒烟失败时不要升级版本，也不要用宽松解析掩盖差异。
