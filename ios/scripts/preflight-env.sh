#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ICLOUD_ROOT="${HOME}/Library/Mobile Documents/com~apple~CloudDocs"
DEFAULT_NAS_URL="$(/usr/bin/python3 - "${IOS_DIR}/Resources/Info.plist" <<'PY'
import plistlib, sys
url = "http://nas.local:18788"
try:
    with open(sys.argv[1], "rb") as fh:
        doc = plistlib.load(fh)
    for item in doc.get("HarnessHubPresetEndpoints", []):
        url = item.get("baseURL") or item.get("url") or ""
        if item.get("kind") in ("lan_nas", "lanNas") and url:
            url_out = url
            break
    else:
        url_out = url
    url = url_out
except Exception:
    pass
print(url)
PY
)"
NAS_URL="${HARNESS_HUB_NAS_URL:-${DEFAULT_NAS_URL}}"

echo "=== Harness Hub iOS 本地环境与签名体检 ==="
echo "[1/6] 工程路径检查: ${IOS_DIR}"
if [[ -f "${IOS_DIR}/HarnessHubIOS.xcodeproj/project.pbxproj" ]]; then
  /usr/bin/plutil -lint "${IOS_DIR}/HarnessHubIOS.xcodeproj/project.pbxproj" >/dev/null
  /usr/bin/plutil -lint "${IOS_DIR}/Resources/Info.plist" >/dev/null
  echo "  OK: Xcode 工程与 Info.plist 语法校验通过"
else
  echo "  FAIL: 缺少 HarnessHubIOS.xcodeproj"
  exit 1
fi

echo "[2/6] Xcode / iOS SDK 工具链检查:"
DEV_DIR="$(xcode-select -p 2>/dev/null || echo "missing")"
echo "  当前 developer dir: ${DEV_DIR}"
if [[ -d "/Applications/Xcode.app" ]] && /usr/bin/xcrun --sdk iphoneos --show-sdk-path >/dev/null 2>&1; then
  SDK_PATH="$(/usr/bin/xcrun --sdk iphoneos --show-sdk-path)"
  XCODE_VER="$(/usr/bin/xcodebuild -version | tr '\n' ' ')"
  echo "  OK: ${XCODE_VER}(SDK: ${SDK_PATH})"
else
  FREE_SPACE="$(df -Ph /System/Volumes/Data 2>/dev/null | awk 'NR==2 {print $4}' || df -Ph / | awk 'NR==2 {print $4}')"
  SDK_CACHE_A="${HOME}/.local/share/codex/task-artifacts/ios-sdk-cache/iOS-SDKs/iPhoneOS18.5.sdk"
  SDK_CACHE_B="${HOME}/.local/share/codex/task-artifacts/2026-12-20/harness-hub-ios/sdk-cache/iOS-SDKs/iPhoneOS18.5.sdk"
  if [[ -d "${SDK_CACHE_A}" || -d "${SDK_CACHE_B}" ]]; then
    echo "  OK: CommandLineTools + 本地独立 iPhoneOS18.5.sdk 已就绪（无需安装完整 Xcode 即可交叉编译 arm64 IPA）"
  else
    echo "  INFO: 当前仅安装 CommandLineTools；首次运行 export-ipa.sh 将自动按需拉取轻量级 iPhoneOS18.5.sdk（当前剩余空间: ${FREE_SPACE}）"
  fi
fi

echo "[3/6] 本机 Apple Development 签名证书检查:"
IDENTITIES="$(/usr/bin/security find-identity -v -p codesigning 2>/dev/null | grep "Apple Development" || true)"
if [[ -n "${IDENTITIES}" ]]; then
  echo "${IDENTITIES}" | sed 's/^/  /'
else
  echo "  INFO: 钥匙串暂未发现 Apple Development 证书（首次在 Xcode -> Settings -> Accounts 登录免费 Apple ID 后自动签发）"
fi

echo "[4/6] 已配对 iPhone 设备检查 (CoreDevice / devicectl):"
if /usr/bin/xcrun --find devicectl >/dev/null 2>&1; then
  /usr/bin/xcrun devicectl list devices 2>/dev/null | sed 's/^/  /' || echo "  INFO: devicectl 暂不可用（需完整 Xcode）"
else
  echo "  INFO: devicectl 需安装完整 Xcode 后可用"
fi

echo "[5/6] iCloud Drive 同步目录检查:"
if [[ -d "${ICLOUD_ROOT}" ]]; then
  echo "  OK: iCloud Drive 已就绪 (${ICLOUD_ROOT})"
else
  echo "  WARN: 未找到默认 iCloud Drive 目录 (${ICLOUD_ROOT})"
fi

echo "[6/6] NAS Harness Hub 服务端连通性检查 (${NAS_URL}):"
NAS_HOST="$(/usr/bin/python3 -c 'import sys, urllib.parse; print(urllib.parse.urlparse(sys.argv[1]).hostname or "")' "${NAS_URL}")"
if NO_PROXY="localhost,127.0.0.1,[::1],::1,${NAS_HOST}" /usr/bin/curl -fsS --max-time 3 "${NAS_URL}/api/bridge-health" >/dev/null 2>&1; then
  echo "  OK: NAS Harness Hub (${NAS_URL}/api/bridge-health) 响应正常"
else
  echo "  WARN: 无法连接 ${NAS_URL}/api/bridge-health，请检查 NAS 容器或局域网/Tailscale"
fi
