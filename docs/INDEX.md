# 项目文档

## 系统架构

- [运行全景、功能入口、启停范围与模块分工](architecture/overview.md)

## 管理台与部署

- [本机 Docker 部署、网页配置模型与飞书 CLI、授权与急停](runbooks/deployment.md)
- [飞书权限核对：通讯录选人、群 @ 和本机项目](reference/feishu-permissions.md)
- [管理台桌面预览（隔离验收环境截图）](reference/console-preview.png)
- [固定 lark-cli 真实兼容验证](runbooks/lark-cli-compatibility.md)

## 定时任务与数据口径

- [LiveChat 日报：取数逻辑、指标说明与复核 SQL](reference/livechat-daily-report.md)
- [每日生产错误巡检](runbooks/daily-audit.md)

## 研发工具与实机任务

- [实机代理(omp / agy)](runbooks/host-agent.md)
- [研发指令与资料目录](runbooks/research-commands.md)
- [GitHub 隔离修复与 PR（当前未开放 `/fix` 命令）](runbooks/fix-runner.md)

## 项目规划与验收

- [Zenyatta：飞书个人智能体助手项目规划](requirements/planned/personal-assistant-roadmap.md) — 本机 Docker 部署、本地网页管理、单聊准入、实时会话、全局急停与本机项目只读授权。
