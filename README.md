# Zenyatta

在本机 Docker 运行的飞书助手。管理员在网页配置单聊名单和项目权限，可实时查看已建立的单聊或立即急停。名单用户从第一条消息起即可使用，不必回复“同意”；访问个人日程、文档和任务仍使用提问者自己的飞书授权。

```sh
docker compose up -d --build
docker compose exec -T assistant cat /data/admin-password
```

在本机打开 **http://127.0.0.1:8787**，用本机生成的管理密码登录。在 **系统设置** 配置并测试模型，再用飞书自建应用的 App ID 和 App Secret 验证机器人，所属企业自动识别。初始单聊名单为空、助手停用。只读挂载只提供候选项目，不会自动授予用户访问权限。

- [部署、绑定飞书、挂载项目和恢复](docs/runbooks/deployment.md)
- [只读挂载一个本机项目的 Compose 模板](compose.projects.example.yaml) · [飞书权限核对与群聊边界](docs/reference/feishu-permissions.md)
- [研发指令、资料来源和访问码](docs/runbooks/research-commands.md)
- [给指定仓库启用隔离修复和 GitHub PR](docs/runbooks/fix-runner.md)
- [每日生产错误巡检](docs/runbooks/daily-audit.md)
- [实机代理（omp / agy）](docs/runbooks/host-agent.md)
- [文档索引](docs/INDEX.md)

开发环境使用 Node.js 24.12 或以上：`npm ci`、`npm run check`、`npm test`。`npm start` 默认仅监听本机，状态写入 `.runtime/`；完整飞书 CLI 运行环境在容器中。
