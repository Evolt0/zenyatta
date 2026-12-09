#!/bin/sh
# Installs the host-side omp/agy bridge as a macOS login agent.
# The bridge cannot run inside the Linux container: omp/agy are host binaries
# and need the host's credentials, projects, and Yunxiao environment.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
LABEL="com.zenyatta.host-agent"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
STATE="$HOME/.local/state/zenyatta-host-agent"
mkdir -p "$HOME/Library/LaunchAgents" "$STATE"
chmod 700 "$STATE"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>$ROOT/ops/host-agent/start.sh</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$STATE/launchd.out.log</string>
  <key>StandardErrPath</key><string>$STATE/launchd.err.log</string>
</dict>
</plist>
EOF
chmod 600 "$PLIST"
echo "已写入 $PLIST"
if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/$(id -u)/$LABEL" 2>/dev/null || true
  echo "已重新启动 $LABEL"
elif launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; then
  launchctl enable "gui/$(id -u)/$LABEL" 2>/dev/null || true
  echo "已加载 $LABEL"
else
  echo "当前终端无法连接 launchd（Reentrancy avoided）；plist 已就绪，下次登录会自动加载。"
  echo "也可以在一个正常的 Terminal.app 窗口执行：sh $ROOT/ops/host-agent/install.sh"
fi
echo "日志：$STATE/launchd.out.log / launchd.err.log"
