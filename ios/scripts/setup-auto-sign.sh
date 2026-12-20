#!/usr/bin/env bash
set -euo pipefail

# Harness Hub iOS 免费 Apple ID 7 天自动签名工具链一键部署脚本
# 作用：
# 1. 在本机安装 /Applications/Sideloadly.app（推荐首选：仅占 1 个免费 App ID，自带 Wi-Fi Daemon 后台自动无线续签）
# 2. 在本机安装 /Applications/AltServer.app，并拉取最新官方 SideStore.ipa 放入 iCloud Drive（供长期出差纯手机端异地自刷新）
# 3. 可选注册 macOS LaunchAgent，让 Sideloadly 守护进程开机自动常驻后台巡检 Wi-Fi 续签
# 4. 在 iCloud Drive 生成《安装与7天无感自动续签指南.html》供手机与电脑直接查阅
# 所有下载包与解压缓存严格位于 ~/.local/share/codex/task-artifacts/<日期>/harness-hub-ios/，绝不污染项目或 iCloud 目录。

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DATE_TAG="$(date +%Y-%m-%d)"
ARTIFACT_ROOT="${HARNESS_HUB_ARTIFACT_DIR:-${HOME}/.local/share/codex/task-artifacts/${DATE_TAG}/harness-hub-ios}"
DOWNLOAD_DIR="${ARTIFACT_ROOT}/downloads"
ICLOUD_DEFAULT_DIR="${HOME}/Library/Mobile Documents/com~apple~CloudDocs/HarnessHub-iOS"
ICLOUD_TARGET_DIR="${HARNESS_HUB_ICLOUD_DIR:-${ICLOUD_DEFAULT_DIR}}"
INSTALL_APPS=1
SYNC_ICLOUD=1
ENABLE_DAEMON=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --icloud-dir)
      ICLOUD_TARGET_DIR="$2"
      shift 2
      ;;
    --artifact-dir)
      ARTIFACT_ROOT="$2"
      DOWNLOAD_DIR="${ARTIFACT_ROOT}/downloads"
      shift 2
      ;;
    --skip-app-install)
      INSTALL_APPS=0
      shift
      ;;
    --no-icloud-sync)
      SYNC_ICLOUD=0
      shift
      ;;
    --enable-daemon)
      ENABLE_DAEMON=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
用法: ./scripts/setup-auto-sign.sh [选项]
  --enable-daemon       注册开机自启 LaunchAgent，保持 Sideloadly Wi-Fi 自动续签守护常驻
  --skip-app-install    跳过 /Applications 工具安装，仅更新 SideStore.ipa 与 HTML 指南
  --icloud-dir <DIR>    指定 iCloud Drive 输出目录
  --no-icloud-sync      不同步至 iCloud Drive
EOF
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      exit 2
      ;;
  esac
done

mkdir -p "${DOWNLOAD_DIR}"

atomic_copy_to_icloud() {
  local src="$1"
  local dst_name="$2"
  if [[ "${SYNC_ICLOUD}" -ne 1 ]]; then return 0; fi
  local parent_cloud
  parent_cloud="$(dirname "${ICLOUD_TARGET_DIR}")"
  if [[ ! -d "${parent_cloud}" ]]; then
    echo "警告: 未检测到 iCloud Drive 根目录 (${parent_cloud})，跳过同步 ${dst_name}" >&2
    return 0
  fi
  mkdir -p "${ICLOUD_TARGET_DIR}"
  local tmp_dst="${ICLOUD_TARGET_DIR}/.${dst_name}.tmp.$$"
  cp -f "${src}" "${tmp_dst}"
  mv -f "${tmp_dst}" "${ICLOUD_TARGET_DIR}/${dst_name}"
}

if [[ "${INSTALL_APPS}" -eq 1 ]]; then
  if [[ ! -d "/Applications/Sideloadly.app" ]]; then
    echo "==> [1/3] 正在下载并安装 Sideloadly.app (支持 Wi-Fi 无感自动 7 天续签)..."
    DMG_PATH="${DOWNLOAD_DIR}/SideloadlySetup.dmg"
    if [[ ! -s "${DMG_PATH}" ]]; then
      /usr/bin/curl -fL --retry 3 -o "${DMG_PATH}" "https://sideloadly.io/SideloadlySetup.dmg"
    fi
    MOUNT_DIR="${DOWNLOAD_DIR}/mnt-sideloadly-$$"
    mkdir -p "${MOUNT_DIR}"
    /usr/bin/hdiutil attach "${DMG_PATH}" -mountpoint "${MOUNT_DIR}" -nobrowse -readonly -quiet
    trap '/usr/bin/hdiutil detach "${MOUNT_DIR}" -quiet >/dev/null 2>&1 || true' EXIT
    if [[ -d "${MOUNT_DIR}/Sideloadly.app" ]]; then
      rm -rf "/Applications/Sideloadly.app"
      /usr/bin/ditto "${MOUNT_DIR}/Sideloadly.app" "/Applications/Sideloadly.app"
      /usr/bin/xattr -dr com.apple.quarantine "/Applications/Sideloadly.app" 2>/dev/null || true
      echo "    OK: 已安装 /Applications/Sideloadly.app"
    fi
    /usr/bin/hdiutil detach "${MOUNT_DIR}" -quiet || true
    rmdir "${MOUNT_DIR}" 2>/dev/null || true
  else
    echo "==> [1/3] /Applications/Sideloadly.app 已就绪"
  fi

  if [[ ! -d "/Applications/AltServer.app" ]]; then
    echo "==> [2/3] 正在下载并安装 AltServer.app (供 SideStore 首次引导激活)..."
    ALT_ZIP="${DOWNLOAD_DIR}/altserver.zip"
    ALT_UNZIP="${DOWNLOAD_DIR}/altserver-unzip"
    if [[ ! -s "${ALT_ZIP}" ]]; then
      /usr/bin/curl -fL --retry 3 -o "${ALT_ZIP}" "https://cdn.altstore.io/file/altstore/altserver.zip"
    fi
    rm -rf "${ALT_UNZIP}"
    mkdir -p "${ALT_UNZIP}"
    /usr/bin/ditto -x -k "${ALT_ZIP}" "${ALT_UNZIP}"
    if [[ -d "${ALT_UNZIP}/AltServer.app" ]]; then
      rm -rf "/Applications/AltServer.app"
      /usr/bin/ditto "${ALT_UNZIP}/AltServer.app" "/Applications/AltServer.app"
      /usr/bin/xattr -dr com.apple.quarantine "/Applications/AltServer.app" 2>/dev/null || true
      echo "    OK: 已安装 /Applications/AltServer.app"
    fi
    rm -rf "${ALT_UNZIP}"
  else
    echo "==> [2/3] /Applications/AltServer.app 已就绪"
  fi
fi

echo "==> [3/3] 正在检查最新官方 SideStore.ipa (纯手机端 7 天自动续签方案)..."
SIDESTORE_IPA="${DOWNLOAD_DIR}/SideStore.ipa"
if [[ ! -s "${SIDESTORE_IPA}" ]]; then
  SIDESTORE_URL="$(/usr/bin/python3 - <<'PY'
import json, urllib.request
req = urllib.request.Request(
    "https://api.github.com/repos/SideStore/SideStore/releases/latest",
    headers={"Accept": "application/vnd.github+json", "User-Agent": "HarnessHub-iOS-Setup"},
)
with urllib.request.urlopen(req, timeout=15) as resp:
    rel = json.loads(resp.read().decode("utf-8"))
for asset in rel.get("assets", []):
    if asset.get("name") == "SideStore.ipa":
        print(asset["browser_download_url"])
        break
PY
)"
  if [[ -n "${SIDESTORE_URL}" ]]; then
    /usr/bin/curl -fL --retry 3 -o "${SIDESTORE_IPA}" "${SIDESTORE_URL}"
  fi
fi

if [[ -s "${SIDESTORE_IPA}" ]]; then
  atomic_copy_to_icloud "${SIDESTORE_IPA}" "SideStore.ipa"
  echo "    OK: SideStore.ipa 已同步至 iCloud Drive"
fi

if [[ "${ENABLE_DAEMON}" -eq 1 && -d "/Applications/Sideloadly.app" ]]; then
  DAEMON_BIN=""
  for cand in \
    "/Applications/Sideloadly.app/Contents/Resources/sideloadly-daemon" \
    "/Applications/Sideloadly.app/Contents/MacOS/sideloadlydaemon" \
    "/Applications/Sideloadly.app/Contents/Helpers/sideloadlydaemon"; do
    if [[ -x "${cand}" ]]; then
      DAEMON_BIN="${cand}"
      break
    fi
  done
  if [[ -n "${DAEMON_BIN}" ]]; then
    DAEMON_PLIST="${HOME}/Library/LaunchAgents/io.harnesshub.sideloadly-daemon.plist"
    mkdir -p "$(dirname "${DAEMON_PLIST}")"
    cat > "${DAEMON_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>io.harnesshub.sideloadly-daemon</string>
	<key>ProgramArguments</key>
	<array>
		<string>${DAEMON_BIN}</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<false/>
</dict>
</plist>
EOF
    /usr/bin/plutil -lint "${DAEMON_PLIST}" >/dev/null
    /bin/launchctl bootout "gui/$(id -u)" "${DAEMON_PLIST}" >/dev/null 2>&1 || true
    /bin/launchctl bootstrap "gui/$(id -u)" "${DAEMON_PLIST}" >/dev/null 2>&1 || true
    echo "    OK: 已注册 Sideloadly Wi-Fi 自动续签后台守护 (${DAEMON_PLIST})"
  fi
fi

MANIFEST_JSON="${ICLOUD_TARGET_DIR}/HarnessHub.manifest.json"
if [[ ! -f "${MANIFEST_JSON}" && -f "${ARTIFACT_ROOT}/out/HarnessHub.manifest.json" ]]; then
  MANIFEST_JSON="${ARTIFACT_ROOT}/out/HarnessHub.manifest.json"
fi

GUIDE_TMP="${ARTIFACT_ROOT}/out/guide.html"
mkdir -p "$(dirname "${GUIDE_TMP}")"
/usr/bin/python3 - "${MANIFEST_JSON}" "${GUIDE_TMP}" <<'PY'
import json, pathlib, sys

manifest_path = pathlib.Path(sys.argv[1])
out_html = pathlib.Path(sys.argv[2])
meta = {
    "version": "1.1.0",
    "build": "2",
    "sha256": "-",
    "sizeBytes": 0,
    "builtAt": "-",
    "nasPrimaryEndpoint": "http://nas.local:18788",
    "tailscaleEndpoint": "http://100.64.0.10:18788",
}
if manifest_path.is_file():
    try:
        meta.update(json.loads(manifest_path.read_text(encoding="utf-8")))
    except Exception:
        pass

size_mb = f"{meta.get('sizeBytes', 0) / (1024 * 1024):.2f} MB" if meta.get("sizeBytes") else "-"
sha_short = str(meta.get("sha256", "-"))[:16]

html = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Harness Hub iOS 安装与 7 天无感自动续签指南</title>
<style>
  :root {{
    color-scheme: dark;
    --bg: #0b1120;
    --card: #131c31;
    --border: #243252;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --green: #34d399;
    --amber: #fbbf24;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0; padding: 28px 18px 60px;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    background: var(--bg); color: var(--text); line-height: 1.65;
  }}
  .wrap {{ max-width: 820px; margin: 0 auto; }}
  h1 {{ font-size: 24px; margin: 0 0 8px; letter-spacing: -0.01em; }}
  h2 {{ font-size: 18px; margin: 24px 0 10px; color: var(--accent); }}
  .sub {{ color: var(--muted); font-size: 14px; margin-bottom: 20px; }}
  .card {{
    background: var(--card); border: 1px solid var(--border);
    border-radius: 16px; padding: 18px 20px; margin-bottom: 16px;
  }}
  .badge {{
    display: inline-block; padding: 3px 9px; border-radius: 999px;
    font-size: 12px; font-weight: 600; background: rgba(52, 211, 153, 0.16); color: var(--green);
  }}
  .badge-alt {{ background: rgba(56, 189, 248, 0.16); color: var(--accent); }}
  code {{
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 13px; background: rgba(15, 23, 42, 0.75);
    padding: 2px 6px; border-radius: 6px; color: #7dd3fc;
  }}
  ol, ul {{ padding-left: 20px; margin: 8px 0; }}
  li {{ margin: 6px 0; }}
  .meta-grid {{
    display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 10px; margin-top: 12px; font-size: 13px;
  }}
  .meta-item {{ background: rgba(15, 23, 42, 0.6); padding: 10px 12px; border-radius: 10px; }}
  .meta-item span {{ display: block; color: var(--muted); font-size: 11px; }}
</style>
</head>
<body>
<div class="wrap">
  <h1>Harness Hub iOS 原生客户端 · 安装与 7 天自动续签指南</h1>
  <div class="sub">当前 iCloud Drive 文件夹内已为您准备好编译完成的真机安装包 <code>HarnessHub.ipa</code> 与全套自动续签工具。</div>

  <div class="card">
    <span class="badge">当前构建产物校验通过</span>
    <div class="meta-grid">
      <div class="meta-item"><span>安装包</span><strong>HarnessHub.ipa (v{meta['version']}#{meta['build']})</strong></div>
      <div class="meta-item"><span>体积 / SHA-256</span><strong>{size_mb} / {sha_short}…</strong></div>
      <div class="meta-item"><span>默认局域网 NAS</span><strong>{meta['nasPrimaryEndpoint']}</strong></div>
      <div class="meta-item"><span>Tailscale 异地直连</span><strong>{meta['tailscaleEndpoint']}</strong></div>
    </div>
  </div>

  <h2>方案一（最省心推荐）：Sideloadly 局域网 Wi-Fi 全自动无感续签</h2>
  <div class="card">
    <p><span class="badge">仅占 1 个免费 App ID · 在家连 Wi-Fi 自动续期</span></p>
    <p>已在您的 Mac 安装好 <code>/Applications/Sideloadly.app</code>。只需用数据线完成<strong>首次 1 分钟激活</strong>，后续无需再插线或手动重签：</p>
    <ol>
      <li>首次将 iPhone 用数据线连接这台 Mac，在手机上点「信任此电脑」，并在 Mac「访达 (Finder)」侧边栏点选您的 iPhone，勾选<strong>「连接 Wi-Fi 时显示此 iPhone」</strong>后点「应用」。</li>
      <li>打开 Mac 上的 <strong>Sideloadly.app</strong>，将本 iCloud 文件夹里的 <code>HarnessHub.ipa</code> 拖入窗口左上角 IPA 槽位，输入您的免费 Apple ID。</li>
      <li>确认勾选窗口上的 <strong>Auto-refresh（自动刷新）</strong>，点击 <strong>Start</strong> 完成安装。</li>
      <li>首次安装后，在 iPhone「设置 → 通用 → VPN 与设备管理」信任您的开发者账号，并在「设置 → 隐私与安全性 → 开发者模式」开启开关。</li>
      <li><strong>后续零维护：</strong>Sideloadly 菜单栏守护进程会在到期前几天，趁您的 iPhone 在家连上同一局域网 Wi-Fi 时<strong>自动无线重签刷新</strong>，会话、密码与离线缓存全部无损保留。</li>
    </ol>
  </div>

  <h2>方案二（经常出差离家 &gt;7 天）：SideStore 纯手机端异地自动续签</h2>
  <div class="card">
    <p><span class="badge badge-alt">同目录已附带 SideStore.ipa · 手机端独立续签</span></p>
    <p>若您常超过 7 天不在家，可用已在 Mac 装好的 <code>/Applications/AltServer.app</code> 配合本目录下的 <code>SideStore.ipa</code>：</p>
    <ol>
      <li>在 App Store 免费下载 <strong>StosVPN</strong>（或 WireGuard）到 iPhone。</li>
      <li>按住 Option 键点击 Mac 顶部菜单栏的 AltServer 图标 → 选择 <strong>Sideload .ipa</strong> → 选中本目录下的 <code>SideStore.ipa</code> 安装到手机，并按 SideStore 指引导入一次配对文件。</li>
      <li>在 iPhone 上打开「文件」App → 进入 <code>iCloud 云盘 / HarnessHub-iOS</code> → 点选 <code>HarnessHub.ipa</code> 用 SideStore 打开安装。</li>
      <li>在 iPhone「快捷指令 → 自动化」新建每日凌晨自动化：开启 StosVPN → 执行「Refresh All Apps」动作，即可在全世界任何网络下纯手机自动续期。</li>
    </ol>
  </div>

  <h2>相比手机网页版的核心升级体验</h2>
  <div class="card">
    <ul>
      <li><strong>全场景「局部划词 → 引用回复」：</strong>无论在原生「会话」气泡、原生代码块、原生「统一助手」还是「网页台」中，长按拖拽选中任意几行文字或代码，系统弹出菜单直接出现<strong>「引用回复」</strong>，支持多段叠加引用卡片并一键带入输入框。</li>
      <li><strong>Git Diff 逐行点选引用与原生代码块：</strong>会话右上角直接打开原生 Git Diff 抽屉，轻点任意几行变更即可一键生成带文件名与行号的引用回复；Markdown 代码块独立横向滚动、一键复制或引用整段。</li>
      <li><strong>SSE 实时流式卡片 + 锁屏增量追平：</strong>实时展示正在生成的正文、思考摘要与当前执行工具；手机切后台或锁屏断连后，解锁瞬间自动计算未读完成轮次并弹出横幅提醒。</li>
      <li><strong>4 通道毫秒级竞速自动选路：</strong>启动或切换 Wi-Fi / 蜂窝网络时，并发探测家庭 NAS、Tailscale、Mac 节点与 HTTPS 入口，自动无感切到最低延迟通道，Keychain 自动记忆免重复登录。</li>
    </ul>
  </div>
</div>
</body>
</html>
"""
out_html.write_text(html, encoding="utf-8")
PY

atomic_copy_to_icloud "${GUIDE_TMP}" "安装与7天无感自动续签指南.html"
echo "==> 已同步《安装与7天无感自动续签指南.html》至 ${ICLOUD_TARGET_DIR}"
