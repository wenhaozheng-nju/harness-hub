#!/usr/bin/env bash
set -euo pipefail

# Harness Hub iOS 本地打包导出 IPA 并原子同步至 iCloud Drive 脚本
# 说明：
# - 免费 Apple ID (Personal Team) 无法使用付费账号专属的 `xcodebuild -exportArchive` (Apple QA1915)。
# - 本脚本支持两种合规打包路径：
#   1) --mode unsigned（默认）：构建无签名 Release iOS .app 并封装标准 Payload/HarnessHub.ipa，供 SideStore / AltStore 在手机端用免费 Apple ID 签名与自动刷新。
#   2) --mode personal-team：调用本机 Xcode Automatic Signing (Personal Team) 签名构建 .app，封装已签 IPA，并可选通过 `xcrun devicectl` 局域网无线直装。
# - 所有 DerivedData、临时 Payload 与构建日志严格存放在 ~/.local/share/codex/task-artifacts/<日期>/harness-hub-ios/，
#   仅最终干净的 .ipa 与 .manifest.json 同步至 iCloud Drive。

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DATE_TAG="$(date +%Y-%m-%d)"
ARTIFACT_ROOT="${HARNESS_HUB_ARTIFACT_DIR:-${HOME}/.local/share/codex/task-artifacts/${DATE_TAG}/harness-hub-ios}"
ICLOUD_DEFAULT_DIR="${HOME}/Library/Mobile Documents/com~apple~CloudDocs/HarnessHub-iOS"

MODE="unsigned"
TEAM_ID="${HARNESS_HUB_TEAM_ID:-}"
BUNDLE_ID="${HARNESS_HUB_BUNDLE_ID:-io.harnesshub.ios}"
APP_VERSION="$(awk '$1 == "MARKETING_VERSION" && $2 == "=" { print $3 }' "${IOS_DIR}/AppVersion.xcconfig")"
APP_BUILD="$(awk '$1 == "CURRENT_PROJECT_VERSION" && $2 == "=" { print $3 }' "${IOS_DIR}/AppVersion.xcconfig")"
DEVICE_UDID="${HARNESS_HUB_DEVICE_UDID:-}"
CONFIGURATION="Release"
ICLOUD_TARGET_DIR="${HARNESS_HUB_ICLOUD_DIR:-${ICLOUD_DEFAULT_DIR}}"
SYNC_ICLOUD=1
EXISTING_APP_BUNDLE=""
XCODEBUILD_BIN="${XCODEBUILD_BIN:-/usr/bin/xcodebuild}"
DEVICECTL_BIN="${DEVICECTL_BIN:-/usr/bin/xcrun}"
SWIFTC_BIN="${SWIFTC_BIN:-/Library/Developer/CommandLineTools/usr/bin/swiftc}"

usage() {
  cat <<'EOF'
用法:
  ./scripts/export-ipa.sh [选项]

选项:
  --mode <unsigned|personal-team>  打包模式：unsigned 供 SideStore/AltStore（默认）；personal-team 使用本机免费证书签名
  --team-id <TEAM_ID>              Personal Team ID（personal-team 模式必填，10 位字母数字）
  --bundle-id <BUNDLE_ID>          唯一 Bundle ID（默认 io.harnesshub.ios，免费号自签工具会自动附加个人后缀）
  --device-udid <UDID>             可选：构建后直接通过局域网 Wi-Fi (devicectl) 无线安装到指定 iPhone
  --icloud-dir <DIR>               自定义 iCloud Drive 输出目录（默认 ~/Library/Mobile Documents/com~apple~CloudDocs/HarnessHub-iOS）
  --no-icloud-sync                 仅在本地 artifact 目录生成 IPA，不同步 iCloud Drive
  --app-bundle <PATH>              使用已构建好的 HarnessHub.app 直接封装 IPA（用于测试或重打包）
  --artifact-dir <DIR>             自定义本地构建缓存与中间产物目录
  -h, --help                       查看帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="$2"
      shift 2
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
    --icloud-dir)
      ICLOUD_TARGET_DIR="$2"
      shift 2
      ;;
    --no-icloud-sync)
      SYNC_ICLOUD=0
      shift
      ;;
    --app-bundle)
      EXISTING_APP_BUNDLE="$2"
      shift 2
      ;;
    --artifact-dir)
      ARTIFACT_ROOT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "${MODE}" != "unsigned" && "${MODE}" != "personal-team" ]]; then
  echo "错误: --mode 仅支持 unsigned 或 personal-team（收到: ${MODE}）" >&2
  exit 2
fi

if [[ "${MODE}" == "personal-team" && -z "${EXISTING_APP_BUNDLE}" && -z "${TEAM_ID}" ]]; then
  echo "错误: --mode personal-team 需要提供 --team-id <TEAM_ID>（或设置 HARNESS_HUB_TEAM_ID）" >&2
  exit 2
fi

if [[ ! "${APP_VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || ! "${APP_BUILD}" =~ ^[1-9][0-9]*$ ]]; then
  echo "错误: AppVersion.xcconfig 需要有效的三段版本号和正整数构建号。" >&2
  exit 2
fi

CAN_USE_XCODE=0
if [[ -z "${EXISTING_APP_BUNDLE}" ]]; then
  if /usr/bin/xcrun --sdk iphoneos --show-sdk-path >/dev/null 2>&1 || [[ "${XCODEBUILD_BIN}" != "/usr/bin/xcodebuild" ]]; then
    CAN_USE_XCODE=1
  elif [[ "${MODE}" == "personal-team" ]]; then
    echo "错误: --mode personal-team 需要完整 Xcode.app 及 iphoneos SDK 以进行 Personal Team 自动签名，当前环境未检测到 iphoneos SDK；若只需供 SideStore/AltStore 自签的包，请改用 --mode unsigned。" >&2
    exit 3
  fi
fi

mkdir -p "${ARTIFACT_ROOT}/logs" "${ARTIFACT_ROOT}/out"
if [[ -z "${EXISTING_APP_BUNDLE}" ]]; then
  NATIVE_QA_LOG="${ARTIFACT_ROOT}/logs/native-release-${APP_VERSION}-${APP_BUILD}-$$.log"
  echo "==> 原生回归验收日志: ${NATIVE_QA_LOG}"
  HARNESS_HUB_MATH_TEST_CACHE="${HARNESS_HUB_MATH_TEST_CACHE:-${ARTIFACT_ROOT}/NativeQA/SwiftMath}" \
    bash "${SCRIPT_DIR}/verify-native-release.sh" 2>&1 | tee "${NATIVE_QA_LOG}"
fi
DERIVED_DATA_DIR="${ARTIFACT_ROOT}/DerivedData"
STAGING_DIR="${ARTIFACT_ROOT}/staging-$$"
trap 'rm -rf "${STAGING_DIR}"' EXIT

# 确保 1024x1024 与 SpringBoard 多尺寸图标资源存在
if [[ ! -f "${IOS_DIR}/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png" || ! -f "${IOS_DIR}/Resources/Icons/AppIcon60x60@3x.png" ]]; then
  /usr/bin/python3 "${IOS_DIR}/scripts/generate-icon.py"
fi

resolve_standalone_ios_sdk() {
  if [[ -n "${HARNESS_HUB_IOS_SDK:-}" && -d "${HARNESS_HUB_IOS_SDK}" ]]; then
    echo "${HARNESS_HUB_IOS_SDK}"
    return 0
  fi
  local candidates=(
    "${HOME}/.local/share/codex/task-artifacts/ios-sdk-cache/iOS-SDKs/iPhoneOS18.5.sdk"
    "${HOME}/.local/share/codex/task-artifacts/2026-12-20/harness-hub-ios/sdk-cache/iOS-SDKs/iPhoneOS18.5.sdk"
    "${ARTIFACT_ROOT}/sdk-cache/iOS-SDKs/iPhoneOS18.5.sdk"
  )
  for c in "${candidates[@]}"; do
    if [[ -d "${c}" ]]; then
      echo "${c}"
      return 0
    fi
  done
  local sdk_repo="${HOME}/.local/share/codex/task-artifacts/ios-sdk-cache/iOS-SDKs"
  echo "==> 未检测到完整 Xcode.app，正在按需拉取轻量级 iPhoneOS18.5.sdk 至本地构建缓存 (${sdk_repo})..." >&2
  mkdir -p "$(dirname "${sdk_repo}")"
  rm -rf "${sdk_repo}"
  git clone --depth 1 --filter=blob:none --sparse https://github.com/xybp888/iOS-SDKs.git "${sdk_repo}" >&2
  git -C "${sdk_repo}" sparse-checkout set iPhoneOS18.5.sdk >&2
  echo "${sdk_repo}/iPhoneOS18.5.sdk"
}

APP_PATH=""
if [[ -n "${EXISTING_APP_BUNDLE}" ]]; then
  if [[ ! -d "${EXISTING_APP_BUNDLE}" ]]; then
    echo "错误: 指定的 --app-bundle 不存在: ${EXISTING_APP_BUNDLE}" >&2
    exit 1
  fi
  APP_PATH="${EXISTING_APP_BUNDLE}"
elif [[ "${CAN_USE_XCODE}" -eq 1 ]]; then
  BUILD_LOG="${ARTIFACT_ROOT}/logs/xcodebuild-${MODE}-$(date +%H%M%S).log"
  echo "==> 正在通过 xcodebuild 编译 HarnessHubIOS (mode=${MODE}, bundleId=${BUNDLE_ID})..."
  if [[ "${MODE}" == "unsigned" ]]; then
    "${XCODEBUILD_BIN}" \
      -project "${IOS_DIR}/HarnessHubIOS.xcodeproj" \
      -scheme "HarnessHubIOS" \
      -configuration "${CONFIGURATION}" \
      -destination "generic/platform=iOS" \
      -derivedDataPath "${DERIVED_DATA_DIR}" \
      PRODUCT_BUNDLE_IDENTIFIER="${BUNDLE_ID}" \
      CODE_SIGNING_ALLOWED=NO \
      CODE_SIGNING_REQUIRED=NO \
      CODE_SIGN_IDENTITY="" \
      AD_HOC_CODE_SIGNING_ALLOWED=NO \
      build | tee "${BUILD_LOG}"
  else
    DEST_ARG="generic/platform=iOS"
    if [[ -n "${DEVICE_UDID}" ]]; then
      DEST_ARG="id=${DEVICE_UDID}"
    fi
    "${XCODEBUILD_BIN}" \
      -project "${IOS_DIR}/HarnessHubIOS.xcodeproj" \
      -scheme "HarnessHubIOS" \
      -configuration "${CONFIGURATION}" \
      -destination "${DEST_ARG}" \
      -derivedDataPath "${DERIVED_DATA_DIR}" \
      -allowProvisioningUpdates \
      DEVELOPMENT_TEAM="${TEAM_ID}" \
      PRODUCT_BUNDLE_IDENTIFIER="${BUNDLE_ID}" \
      CODE_SIGN_STYLE=Automatic \
      build | tee "${BUILD_LOG}"
  fi

  APP_PATH="${DERIVED_DATA_DIR}/Build/Products/${CONFIGURATION}-iphoneos/HarnessHub.app"
  if [[ ! -d "${APP_PATH}" ]]; then
    echo "错误: 编译完成但未找到产物 ${APP_PATH}" >&2
    exit 1
  fi
else
  if [[ ! -x "${SWIFTC_BIN}" ]]; then
    SWIFTC_BIN="$(command -v swiftc || true)"
  fi
  if [[ -z "${SWIFTC_BIN}" || ! -x "${SWIFTC_BIN}" ]]; then
    echo "错误: 未找到 swiftc 编译器，请安装 Xcode Command Line Tools (xcode-select --install)" >&2
    exit 3
  fi

  IOS_SDK_PATH="$(resolve_standalone_ios_sdk)"
  BUILD_LOG="${ARTIFACT_ROOT}/logs/swiftc-arm64-${MODE}-$(date +%H%M%S).log"
  APP_PATH="${ARTIFACT_ROOT}/Build/${CONFIGURATION}-iphoneos/HarnessHub.app"
  rm -rf "${APP_PATH}"
  mkdir -p "${APP_PATH}"

  echo "==> 正在使用无 Xcode 原生交叉编译管线构建 arm64 iOS 应用 (SDK=$(basename "${IOS_SDK_PATH}"), bundleId=${BUNDLE_ID})..."
  MATH_BUILD_DIR="${ARTIFACT_ROOT}/SwiftMath"
  bash "${IOS_DIR}/scripts/build-swift-math.sh" \
    "${SWIFTC_BIN}" "${IOS_SDK_PATH}" arm64-apple-ios17.0 "${MATH_BUILD_DIR}" "${APP_PATH}"
  "${SWIFTC_BIN}" \
    -sdk "${IOS_SDK_PATH}" \
    -target arm64-apple-ios17.0 \
    -swift-version 6 \
    -O \
    -module-name HarnessHub \
    -parse-as-library \
    -I "${MATH_BUILD_DIR}" -L "${MATH_BUILD_DIR}" -lSwiftMath \
    "${IOS_DIR}"/Sources/HarnessHubCore/*.swift \
    "${IOS_DIR}"/Sources/HarnessHubApp/*.swift \
    -o "${APP_PATH}/HarnessHub" 2>&1 | tee "${BUILD_LOG}"

  chmod 755 "${APP_PATH}/HarnessHub"
  printf 'APPL????' > "${APP_PATH}/PkgInfo"

  cp -f "${IOS_DIR}"/Resources/Icons/*.png "${APP_PATH}/"
  cp -f "${IOS_DIR}/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png" "${APP_PATH}/AppIcon-1024.png"

  SDK_VER="$(xcrun --sdk iphoneos --show-sdk-version 2>/dev/null || true)"
  if [[ -z "${SDK_VER}" ]]; then
    SDK_VER="$(basename "${IOS_SDK_PATH}" | sed -nE 's/^iPhoneOS([0-9]+(\.[0-9]+)*)\.sdk$/\1/p')"
  fi
  SDK_VER="${SDK_VER:-18.5}"

  /usr/bin/python3 - "${IOS_DIR}/Resources/Info.plist" "${APP_PATH}/Info.plist" "${BUNDLE_ID}" "${APP_VERSION}" "${APP_BUILD}" "${SDK_VER}" <<'PY'
import plistlib, sys

src_plist, dst_plist, bundle_id, short_ver, build_ver, sdk_ver = sys.argv[1:7]
with open(src_plist, "rb") as fh:
    doc = plistlib.load(fh)

replacements = {
    "$(EXECUTABLE_NAME)": "HarnessHub",
    "$(PRODUCT_BUNDLE_IDENTIFIER)": bundle_id,
    "$(PRODUCT_NAME)": "HarnessHub",
    "$(PRODUCT_BUNDLE_PACKAGE_TYPE)": "APPL",
    "$(MARKETING_VERSION)": short_ver,
    "$(CURRENT_PROJECT_VERSION)": build_ver,
}

def expand(val):
    if isinstance(val, str):
        for k, v in replacements.items():
            val = val.replace(k, v)
        return val
    if isinstance(val, list):
        return [expand(x) for x in val]
    if isinstance(val, dict):
        return {k: expand(v) for k, v in val.items()}
    return val

doc = expand(doc)
doc["DTPlatformName"] = "iphoneos"
doc["DTPlatformVersion"] = sdk_ver
doc["DTSDKName"] = f"iphoneos{sdk_ver}"
doc["MinimumOSVersion"] = "17.0"
doc["UIDeviceFamily"] = [1, 2]
doc["CFBundleSupportedPlatforms"] = ["iPhoneOS"]

with open(dst_plist, "wb") as fh:
    plistlib.dump(doc, fh, fmt=plistlib.FMT_BINARY)
PY

  /usr/bin/codesign --force --sign - --timestamp=none "${APP_PATH}"
fi

# Read the actual bundle before writing the IPA or manifest, including when repackaging.
BUNDLE_PLIST="${APP_PATH}/Info.plist"
SHORT_VER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${BUNDLE_PLIST}" 2>/dev/null || true)"
BUILD_VER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "${BUNDLE_PLIST}" 2>/dev/null || true)"
if [[ "${SHORT_VER}" != "${APP_VERSION}" || "${BUILD_VER}" != "${APP_BUILD}" ]]; then
  echo "错误: App 包版本 ${SHORT_VER:-缺失} (${BUILD_VER:-缺失}) 与 AppVersion.xcconfig 的 ${APP_VERSION} (${APP_BUILD}) 不一致。" >&2
  exit 1
fi
BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${BUNDLE_PLIST}")"

IPA_BASENAME="HarnessHub.ipa"
if [[ "${MODE}" == "personal-team" ]]; then
  IPA_BASENAME="HarnessHub-signed.ipa"
fi
LOCAL_IPA_PATH="${ARTIFACT_ROOT}/out/${IPA_BASENAME}"
LOCAL_MANIFEST_PATH="${ARTIFACT_ROOT}/out/${IPA_BASENAME%.ipa}.manifest.json"

if [[ "${SYNC_ICLOUD}" -eq 1 ]]; then
  /usr/bin/python3 - "${ICLOUD_TARGET_DIR}/${IPA_BASENAME%.ipa}.manifest.json" "${SHORT_VER}" "${BUILD_VER}" <<'PY'
import json
import sys
from pathlib import Path

manifest = Path(sys.argv[1])
if manifest.is_file():
    old = json.loads(manifest.read_text())
    old_version = tuple(map(int, old["version"].split(".")))
    version = tuple(map(int, sys.argv[2].split(".")))
    old_build = int(old["build"])
    build = int(sys.argv[3])
    same_release = version == old_version and build == old_build
    if not same_release and (version <= old_version or build <= old_build):
        sys.exit(
            f"Cannot publish iOS {sys.argv[2]} ({build}) over {old['version']} ({old_build}) in {manifest}. "
            "Both marketing version and build number must increase for a new release."
        )
PY
fi

mkdir -p "${STAGING_DIR}/Payload"
/usr/bin/ditto --norsrc --noextattr "${APP_PATH}" "${STAGING_DIR}/Payload/HarnessHub.app"
xattr -cr "${STAGING_DIR}/Payload/HarnessHub.app" 2>/dev/null || true
rm -f "${LOCAL_IPA_PATH}"
(
  cd "${STAGING_DIR}"
  /usr/bin/ditto -c -k --norsrc --noextattr --keepParent "Payload" "${LOCAL_IPA_PATH}"
)

SHA256="$(/usr/bin/shasum -a 256 "${LOCAL_IPA_PATH}" | awk '{print $1}')"
SIZE_BYTES="$(stat -f%z "${LOCAL_IPA_PATH}")"
BUILT_AT_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

read -r PRIMARY_ENDPOINT TAILSCALE_ENDPOINT < <(/usr/bin/python3 - "${IOS_DIR}/Resources/Info.plist" <<'PY'
import plistlib, sys
lan_url = "http://nas.local:18788"
ts_url = "http://100.64.0.10:18788"
try:
    with open(sys.argv[1], "rb") as fh:
        doc = plistlib.load(fh)
    for item in doc.get("HarnessHubPresetEndpoints", []):
        kind = item.get("kind", "")
        url = item.get("baseURL") or item.get("url") or ""
        if kind in ("lan_nas", "lanNas") and url:
            lan_url = url
        elif kind in ("tailscale_nas", "tailscaleNas", "tailscale") and url:
            ts_url = url
except Exception:
    pass
print(f"{lan_url} {ts_url}")
PY
)

cat > "${LOCAL_MANIFEST_PATH}" <<EOF
{
  "name": "Harness Hub iOS",
  "ipaFileName": "${IPA_BASENAME}",
  "mode": "${MODE}",
  "bundleId": "${BUNDLE_ID}",
  "version": "${SHORT_VER}",
  "build": "${BUILD_VER}",
  "sizeBytes": ${SIZE_BYTES},
  "sha256": "${SHA256}",
  "builtAt": "${BUILT_AT_ISO}",
  "nasPrimaryEndpoint": "${PRIMARY_ENDPOINT}",
  "tailscaleEndpoint": "${TAILSCALE_ENDPOINT}"
}
EOF

echo "==> 本地 IPA 已生成: ${LOCAL_IPA_PATH} (${SIZE_BYTES} bytes, sha256=${SHA256:0:16}...)"

if [[ "${SYNC_ICLOUD}" -eq 1 ]]; then
  PARENT_CLOUD="$(dirname "${ICLOUD_TARGET_DIR}")"
  if [[ ! -d "${PARENT_CLOUD}" ]]; then
    echo "警告: iCloud 父目录不存在 (${PARENT_CLOUD})，跳过同步；IPA 保留在 ${LOCAL_IPA_PATH}" >&2
  else
    mkdir -p "${ICLOUD_TARGET_DIR}"
    TMP_CLOUD_IPA="${ICLOUD_TARGET_DIR}/.${IPA_BASENAME}.tmp.$$"
    TMP_CLOUD_MANIFEST="${ICLOUD_TARGET_DIR}/.${IPA_BASENAME%.ipa}.manifest.json.tmp.$$"
    cp -f "${LOCAL_IPA_PATH}" "${TMP_CLOUD_IPA}"
    cp -f "${LOCAL_MANIFEST_PATH}" "${TMP_CLOUD_MANIFEST}"
    mv -f "${TMP_CLOUD_IPA}" "${ICLOUD_TARGET_DIR}/${IPA_BASENAME}"
    mv -f "${TMP_CLOUD_MANIFEST}" "${ICLOUD_TARGET_DIR}/${IPA_BASENAME%.ipa}.manifest.json"
    echo "==> 已原子同步至 iCloud Drive:"
    echo "    IPA:      ${ICLOUD_TARGET_DIR}/${IPA_BASENAME}"
    echo "    Manifest: ${ICLOUD_TARGET_DIR}/${IPA_BASENAME%.ipa}.manifest.json"
  fi
fi

if [[ "${MODE}" == "personal-team" && -n "${DEVICE_UDID}" ]]; then
  echo "==> 正在通过局域网 CoreDevice (devicectl) 安装到 iPhone (${DEVICE_UDID})..."
  "${DEVICECTL_BIN}" devicectl device install app --device "${DEVICE_UDID}" "${APP_PATH}"
  echo "==> 局域网真机安装完成！"
fi
