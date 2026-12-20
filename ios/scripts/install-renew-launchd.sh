#!/usr/bin/env bash
set -euo pipefail

# 安装 macOS launchd 后台自动续签任务（每 4 小时巡检一次；满 4 天且检测到 iPhone 在局域网解锁时静默无线续签）

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RENEW_SCRIPT="${SCRIPT_DIR}/renew-personal-team.sh"
LABEL="io.harnesshub.ios.renew"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"
STATE_DIR="${HOME}/.local/share/codex/task-artifacts/harness-hub-ios-state"
CONFIG_DIR="${HOME}/.config/harness-hub-ios"
CONFIG_ENV="${CONFIG_DIR}/signing.env"
LOAD_NOW=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --load)
      LOAD_NOW=1
      shift
      ;;
    --plist-path)
      PLIST_PATH="$2"
      shift 2
      ;;
    *)
      echo "未知参数: $1 (支持 --load, --plist-path <PATH>)" >&2
      exit 2
      ;;
  esac
done

mkdir -p "$(dirname "${PLIST_PATH}")" "${STATE_DIR}" "${CONFIG_DIR}"

if [[ ! -f "${CONFIG_ENV}" ]]; then
  cat > "${CONFIG_ENV}" <<'EOF'
# 填写您的免费 Apple ID Personal Team ID 与 iPhone UDID（可通过 xcrun devicectl list devices 查看）
HARNESS_HUB_TEAM_ID=""
HARNESS_HUB_BUNDLE_ID="io.harnesshub.ios"
HARNESS_HUB_DEVICE_UDID=""
HARNESS_HUB_RENEW_INTERVAL_HOURS="96"
HARNESS_HUB_RENEW_SYNC_ICLOUD="0"
EOF
  chmod 600 "${CONFIG_ENV}"
  echo "已创建配置模板: ${CONFIG_ENV}"
fi

cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/bash</string>
		<string>${RENEW_SCRIPT}</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>StartInterval</key>
	<integer>14400</integer>
	<key>StandardOutPath</key>
	<string>${STATE_DIR}/renew.log</string>
	<key>StandardErrorPath</key>
	<string>${STATE_DIR}/renew.err.log</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin</string>
	</dict>
</dict>
</plist>
EOF

/usr/bin/plutil -lint "${PLIST_PATH}" >/dev/null
echo "已生成并校验 LaunchAgent: ${PLIST_PATH}"

if [[ "${LOAD_NOW}" -eq 1 ]]; then
  /bin/launchctl bootout "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1 || true
  /bin/launchctl bootstrap "gui/$(id -u)" "${PLIST_PATH}"
  echo "已加载 LaunchAgent (${LABEL})，每 4 小时自动巡检局域网无线续签。"
else
  echo "提示: 填好 ${CONFIG_ENV} 后，执行以下命令启用后台自动续签："
  echo "  ${SCRIPT_DIR}/install-renew-launchd.sh --load"
fi
