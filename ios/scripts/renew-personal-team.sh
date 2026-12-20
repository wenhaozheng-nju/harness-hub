#!/usr/bin/env bash
set -euo pipefail

# 免费 Apple ID (Personal Team) 7 天有效期局域网无线自动重签与覆盖安装脚本
# 原理与安全边界（不绕过任何 Apple 安全机制）：
# 1. 首次用 USB 在 Xcode 配对 iPhone 并开启无线连接后，只要 Mac 与 iPhone 在同一局域网 Wi-Fi，
#    `xcrun devicectl` 即可无线发现设备并覆盖安装同 Bundle ID 应用（Keychain、离线缓存、会话草稿完全保留）。
# 2. Apple 安全机制要求：`devicectl device install app` 安装瞬间 iPhone 屏幕必须处于【已解锁】状态。
#    若手机当前锁屏或不在家，本脚本记录 DEFERRED 状态并正常返回 0，由 launchd 每 4 小时自动重试。

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_ENV="${HARNESS_HUB_SIGNING_ENV:-${HOME}/.config/harness-hub-ios/signing.env}"
if [[ -f "${CONFIG_ENV}" ]]; then
  # shellcheck disable=SC1090
  source "${CONFIG_ENV}"
fi

STATE_DIR="${HARNESS_HUB_STATE_DIR:-${HOME}/.local/share/codex/task-artifacts/harness-hub-ios-state}"
STATE_FILE="${STATE_DIR}/last-renew.json"
MIN_INTERVAL_HOURS="${HARNESS_HUB_RENEW_INTERVAL_HOURS:-96}" # 默认满 4 天（96h）即触发续签，留足 3 天缓冲
TEAM_ID="${HARNESS_HUB_TEAM_ID:-}"
BUNDLE_ID="${HARNESS_HUB_BUNDLE_ID:-io.harnesshub.ios}"
DEVICE_UDID="${HARNESS_HUB_DEVICE_UDID:-}"
SYNC_ICLOUD="${HARNESS_HUB_RENEW_SYNC_ICLOUD:-0}"
XCODEBUILD_BIN="${XCODEBUILD_BIN:-/usr/bin/xcodebuild}"
XC_BIN="${XC_BIN:-/usr/bin/xcrun}"
FORCE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force)
      FORCE=1
      shift
      ;;
    --team-id)
      TEAM_ID="$2"
      shift 2
      ;;
    --bundle-id)
      BUNDLE_ID="$2"
      shift 2
      ;;
    --device-udid)
      DEVICE_UDID="$2"
      shift 2
      ;;
    --state-dir)
      STATE_DIR="$2"
      STATE_FILE="${STATE_DIR}/last-renew.json"
      shift 2
      ;;
    *)
      echo "未知参数: $1" >&2
      exit 2
      ;;
  esac
done

mkdir -p "${STATE_DIR}"

if [[ -z "${TEAM_ID}" || -z "${DEVICE_UDID}" ]]; then
  echo "[ERROR] 请配置 HARNESS_HUB_TEAM_ID 与 HARNESS_HUB_DEVICE_UDID（可写入 ${CONFIG_ENV}）" >&2
  exit 2
fi

NOW_EPOCH="$(date +%s)"
if [[ "${FORCE}" -eq 0 && -f "${STATE_FILE}" ]]; then
  LAST_EPOCH="$(/usr/bin/python3 - "${STATE_FILE}" <<'PY'
import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        data = json.load(fh)
    print(int(data.get("lastRenewEpoch", 0)))
except Exception:
    print(0)
PY
)"
  ELAPSED_HOURS=$(( (NOW_EPOCH - LAST_EPOCH) / 3600 ))
  if (( LAST_EPOCH > 0 && ELAPSED_HOURS < MIN_INTERVAL_HOURS )); then
    echo "[SKIP] 距上次续签仅过去 ${ELAPSED_HOURS}h (< ${MIN_INTERVAL_HOURS}h)，当前签名仍在有效期内。"
    exit 0
  fi
fi

DEVICES_JSON="${STATE_DIR}/devices-probe.json"
LOCK_JSON="${STATE_DIR}/lockstate-probe.json"

if ! "${XC_BIN}" devicectl list devices --json-output "${DEVICES_JSON}" >/dev/null 2>&1; then
  echo "[DEFERRED_TOOL] devicectl 不可用（请确认已安装完整 Xcode），稍后重试。"
  exit 0
fi

REACHABLE="$(/usr/bin/python3 - "${DEVICES_JSON}" "${DEVICE_UDID}" <<'PY'
import json, sys
path, target = sys.argv[1], sys.argv[2].lower()
try:
    doc = json.load(open(path, "r", encoding="utf-8"))
    devices = doc.get("result", {}).get("devices", [])
    for d in devices:
        ids = [
            str(d.get("identifier", "")).lower(),
            str(d.get("hardwareProperties", {}).get("udid", "")).lower(),
        ]
        if target in ids:
            pairing = d.get("connectionProperties", {}).get("pairingState", "")
            tunnel = d.get("connectionProperties", {}).get("tunnelState", "")
            transport = d.get("connectionProperties", {}).get("transportType", "")
            visibility = d.get("visibilityClass", "")
            if pairing == "paired" and tunnel not in ("unavailable",):
                print(f"yes:{transport or visibility}")
                sys.exit(0)
    print("no")
except Exception:
    print("no")
PY
)"

if [[ "${REACHABLE}" != yes:* ]]; then
  echo "[DEFERRED_OFFLINE] 目标 iPhone (${DEVICE_UDID}) 当前未出现在同一局域网 Wi-Fi，等待下次窗口自动重试。"
  exit 0
fi

if "${XC_BIN}" devicectl device info lockState --device "${DEVICE_UDID}" --json-output "${LOCK_JSON}" >/dev/null 2>&1; then
  LOCKED="$(/usr/bin/python3 - "${LOCK_JSON}" <<'PY'
import json, sys
try:
    doc = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    res = doc.get("result", {})
    if res.get("passcodeRequired") is True or res.get("isLocked") is True:
        print("locked")
    else:
        print("unlocked")
except Exception:
    print("unknown")
PY
)"
  if [[ "${LOCKED}" == "locked" ]]; then
    echo "[DEFERRED_LOCKED] iPhone 在线但当前处于锁屏状态，Apple 要求解锁状态下安装；等待用户解锁期间的下一个定时窗口。"
    exit 0
  fi
fi

EXPORT_ARGS=(
  --mode personal-team
  --team-id "${TEAM_ID}"
  --bundle-id "${BUNDLE_ID}"
  --device-udid "${DEVICE_UDID}"
)
if [[ "${SYNC_ICLOUD}" != "1" ]]; then
  EXPORT_ARGS+=(--no-icloud-sync)
fi

XCODEBUILD_BIN="${XCODEBUILD_BIN}" DEVICECTL_BIN="${XC_BIN}" "${SCRIPT_DIR}/export-ipa.sh" "${EXPORT_ARGS[@]}"

EXPIRES_EPOCH=$(( NOW_EPOCH + 7 * 86400 ))
RENEWED_ISO="$(date -u -r "${NOW_EPOCH}" +%Y-%m-%dT%H:%M:%SZ)"
EXPIRES_ISO="$(date -u -r "${EXPIRES_EPOCH}" +%Y-%m-%dT%H:%M:%SZ)"

cat > "${STATE_FILE}" <<EOF
{
  "bundleId": "${BUNDLE_ID}",
  "teamId": "${TEAM_ID}",
  "deviceUdid": "${DEVICE_UDID}",
  "lastRenewEpoch": ${NOW_EPOCH},
  "lastRenewAt": "${RENEWED_ISO}",
  "estimatedExpiresEpoch": ${EXPIRES_EPOCH},
  "estimatedExpiresAt": "${EXPIRES_ISO}"
}
EOF

echo "[OK] 无线重签并覆盖安装成功！新 7 天有效期至: ${EXPIRES_ISO}"
