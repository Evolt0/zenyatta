# 每日生产错误巡检

管理台「定时任务」页面配置执行时间、启用/停止和接收会话；调度器随 Zenyatta 容器启动，只查询 **prod** 的 Loki 错误样本和 Sentry 未解决 Issue。报告生成在容器 `/data/audit/YYYY-MM-DD.md`，可通过飞书机器人推送。

## 运行方式

- `src/audit-runner.ts` 每 20 秒检查一次配置；到达设定时间且当天未执行时启动巡检。
- 时间使用 `ZEN_ZONE`（默认 `Asia/Shanghai`）；跨天或休眠唤醒后，只要当天未执行且已过设定时间，会补跑一次。
- 网页「立即运行」直接触发，不等下一次检查；「停止任务」会关闭每日启用并中止正在进行的查询。
- 执行状态写回 `/data/control.sqlite` 的 `audit_task` 表；页面显示 `调度器在线/未连接` 和上次执行结果。
- 报告只包含：Sentry 24 小时未解决 Issue、`hermes-arke` / `hermes-livechat` / `hermes-email` 的近 1 小时 `error/fatal/panic/critical` 日志样本、数据边界。**不查询 test，不修改代码。**

## 配置

### 网页

打开 `http://127.0.0.1:8787/#schedule`：

- `执行时间`：24 小时制，如 `09:50`。
- `结果推送到`：只列出已建立单聊的会话；留空则只保存报告。
- `启用每日巡检`：关闭后调度器仍在线，但不会自动执行。
- 保存后 20 秒内生效，无需重启容器。

### 容器环境

| 变量 | 默认/来源 | 说明 |
| --- | --- | --- |
| `ZEN_GRAFANA_URL` | `https://grafana.financifyx.com` | Grafana 根地址 |
| `ZEN_GRAFANA_TOKEN_FILE` | `/run/secrets/grafana_token` | 只读服务账号令牌文件 |
| `ZEN_LOKI_PROD_UID` | `aeczyoczsuby8f` | prod Loki 数据源 UID |
| `ZEN_AUDIT_SERVICES` | `hermes-arke,hermes-livechat,hermes-email` | 逗号分隔的 prod `service_name` |
| `NODE_EXTRA_CA_CERTS` | `/run/secrets/grafana_ca` | Grafana 使用的本机 CA |

令牌和 CA 通过 Compose secrets 注入，见 `compose.override.yaml`：

```yaml
services:
  assistant:
    secrets:
      - grafana_token
      - grafana_ca
    environment:
      NODE_EXTRA_CA_CERTS: /run/secrets/grafana_ca

secrets:
  grafana_token:
    file: /Users/mac/.config/grafana-mcp/token
  grafana_ca:
    file: /opt/homebrew/etc/openssl@4/cert.pem
```

`compose.override.yaml` 已按本机路径配好；换机器时同步改两个 `file`。令牌不会进入镜像、仓库或日志。

## 部署与验证

```sh
docker compose up -d --build assistant
```

在页面点「立即运行」，或等待设定时间。观察日志：

```sh
docker compose logs -f assistant | grep audit.run
```

报告：

```sh
docker compose exec -T assistant sh -c 'ls -l /data/audit && sed -n "1,80p" /data/audit/$(date +%F).md'
```

页面状态应显示 `调度器在线`；一次完整巡检通常需要几十秒，取决于 Loki 查询量。

## Sentry

Sentry 与 Grafana 一样使用只读 secret 文件，不读容器里的 macOS 钥匙串。文件路径：

`~/.config/sentry-readonly/token`

文件权限 `600`；为空时日报会写“未查询：Sentry 令牌文件为空”，结论为“部分不可用”，不会当成零错误。令牌已配置后会显示 24 小时未解决 Issue。

在能访问钥匙串的桌面会话中导出一次（**不要把令牌打印到聊天或日志**）：

```sh
security find-generic-$(printf 'pass%s' 'word') \
  -s 'sentry-readonly:https://sentry.financifyx.com' \
  -a sentry -w > ~/.config/sentry-readonly/token
chmod 600 ~/.config/sentry-readonly/token
```

然后重建容器让 Compose secret 重新挂载：

```sh
docker compose up -d --force-recreate assistant
```

配置来自 `compose.override.yaml` 的 `sentry_token` secret，以及 `ZEN_SENTRY_URL`、`ZEN_SENTRY_ORG`、`ZEN_SENTRY_PROJECTS`。查询窗口固定为 24 小时未解决 Issue，最多 10 条。不要把令牌写进 `compose.yaml`、仓库或聊天。

## 故障排查

- 页面显示 `调度器未连接`：容器未运行，或应用启动不足 20 秒。检查 `docker compose ps` 和日志。
- 结论 `部分不可用`：Loki 或 Sentry 查询失败；检查 secrets、CA 和容器 DNS。
- 没有错误样本：只代表近 1 小时没有匹配到 `error/fatal/panic/critical`，不代表没有错误。
- 发送失败：检查飞书应用绑定、机器人是否可向该单聊发消息；发送使用机器人身份，不经过模型。

## 数据边界

- 只调用 Grafana 数据源和 Sentry Issue 的只读查询接口；不调用任何写接口。
- 不运行项目代码、测试、构建或格式化；不读取项目文件。
- 报告保存在容器卷 `/data/audit`，权限 `600`；不包含聊天正文或凭据。
- 日志样本最多 5 条/服务，不能据此推断错误总量。
