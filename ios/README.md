# Harness Hub iOS 客户端工程（三模态原生双核接入服务端）

本目录是 **Harness Hub iOS 原生双核客户端**（支持 iOS 17+，iPhone / iPad 通用）。后端与网关继续运行在 NAS 或自建节点上，iOS 客户端零侵入接入现有 `server/` 与 `web/` API，提供远超手机网页版的原生流畅度、局部文字/代码/Diff 引用回复与断连自动追平体验。

---

## 一、相比纯手机网页的核心体验升级

1. **三模态顶栏无缝切换（`会话` + `统一助手` + `网页台`）**
   - **原生会话台 (`NativeSessionConsoleView`)**：原生 SwiftUI 会话流、左滑置顶/重命名、SSE 实时流式生成卡片（实时展示正文增量、思考摘要与当前执行工具）、原生审批/提问确认卡片（支持一键预设按钮 + 自定义补充说明）、运行中动态引导追加与一键中断、底部多维操控条（工作区选择、模型切换、快捷指令抽屉、剪贴板一键引用、软键盘收起）。
   - **原生统一助手 (`NativeUnifiedAssistantView`)**：独立线程切换与新建、调度模式切换（`自动 / 直答 / 单引擎 / 蜂群`）、主控模型选择、待确认轮次一键「确认执行 / 升级蜂群 / 复核 / 停止」及局部文字引用回复。
   - **增强型网页工作台 (`WebWorkbenchView`)**：双向同步原生 `HTTPCookieStorage` 与 `WKWebsiteDataStore` 登录态，保留桌面级全量视图并叠加左边缘呼出侧栏手势、下拉刷新与外链 `SFSafariViewController` 隔离。
2. **全场景局部选中“引用回复”（正文 + 代码块 + Git Diff + 网页台）**
   - **原生气泡与代码块 (`SelectableQuoteTextView` + `RichMessageBodyView`)**：基于自定义 `UITextView` 与 Objective-C 编辑菜单桥接，长按拖选任意几行文字或代码，系统菜单首位直接出现 **`引用回复`**；Markdown 围栏代码块渲染为独立原生深色代码卡片，支持横向滚动、一键复制与一键整段引用。
   - **原生 Git Diff 逐行点选抽屉 (`WorkspaceGitDiffSheet`)**：在会话右上角一键拉取 `/api/workspace/diff`，支持按文件 Chip 切换与轻点多行变更一键生成带路径和行号的引用卡片。
   - **网页工作台 (`QuoteEnabledWKWebView` + `NativeBridgeUserScript`)**：在 `#messagesViewport`、`#astStream`、`#diffDrawer` 中划选任意局部文字即可压入输入框上方的引用卡片栈，支持多段叠加引用。
3. **Tailscale `utun*` 隧道感知与多线路毫秒级竞速切换**
   - 基于 C 层 `nw_path_monitor` 与网卡 `utun*` 的 `100.64.0.0/10` (RFC 6598) 地址检测，并发竞速探测 `Resources/Info.plist` 中配置的局域网 NAS、Tailscale、局域网节点与公网 HTTPS 入口，自动择优切换并保留当前 `#/session/<harness>/<id>` 路由。
4. **突破非 HTTPS 网页通知限制 + 锁屏增量补齐**
   - 将 HTTP 局域网/Tailscale 下的 `window.Notification` 桥接为 **iOS 系统本地通知**；App 从后台/锁屏恢复前台或经 `BGAppRefreshTask` 唤醒时自动比对会话序列号，弹出未读完成轮次提醒。
5. **Keychain 免重登、Face ID 锁与离线快照仓**
   - 账号密码加密存入 iOS Keychain，切换网络跨 Origin 时自动静默重登；支持离线阅读最近 80 条会话、30 份完整对话及未发送的引用草稿；内置免费证书 7 天到期倒计时与提前 36h/12h 本地提醒。

---

## 二、零 Xcode 一键构建 IPA 与 7 天无感自动续签

本工程支持**无需安装 30GB 完整 Xcode.app**：仅凭 macOS `CommandLineTools` 即可按需拉取轻量级 iOS SDK 交叉编译出真机 `arm64` 安装包 `HarnessHub.ipa`，并原子同步至 `iCloud Drive/HarnessHub-iOS/`。

### 1. 一键编译 IPA 并同步 iCloud Drive

```bash
cd ios
bash scripts/export-ipa.sh
```

预设连接地址统一配置在 `Resources/Info.plist` 的 `HarnessHubPresetEndpoints` 数组中（开源模板默认提供中性示例地址，自用环境可直接填入局域网 NAS / Tailscale 地址）。

### 2. 一键部署免费 Apple ID 7 天自动续签工具链

```bash
cd ios
bash scripts/setup-auto-sign.sh --enable-daemon
```

该脚本会自动完成两套零成本续签方案的准备（按需二选一）：

- **方案 A（推荐首选 · 仅占 1 个免费 App ID）：Sideloadly 局域网 Wi-Fi 无感自动续签**
  - 自动安装 `/Applications/Sideloadly.app` 并注册后台守护 `sideloadly-daemon`。
  - 首次用数据线连接 iPhone 并在 Finder 勾选「连接 Wi-Fi 时显示此 iPhone」，将 `iCloud Drive/HarnessHub-iOS/HarnessHub.ipa` 拖入 Sideloadly、勾选 **Auto-refresh** 安装一次后，后续只要在家连上同一 Wi-Fi 即自动在后台无线重签刷新，会话与 Keychain 完全保留。
- **方案 B（经常出差离家 >7 天）：SideStore 纯手机端异地自动续签**
  - 自动安装 `/Applications/AltServer.app` 并将官方最新 `SideStore.ipa` 与《安装与7天无感自动续签指南.html》同步至 `iCloud Drive/HarnessHub-iOS/`。
  - 配合手机端 StosVPN 与 iOS「快捷指令」每日定时自动化执行 `Refresh All Apps`，脱离电脑也可在任意网络下自动续期。
- **方案 C（若本机装有完整 Xcode.app）：`devicectl` 局域网定时静默续签**
  - 可使用 `scripts/install-renew-launchd.sh --load` 配合 `scripts/renew-personal-team.sh` 每 4 小时巡检无线续签。

---

## 三、本地验证命令

```bash
cd ios
swift run --scratch-path ~/.local/share/codex/task-artifacts/harness-hub-ios/spm harness-hub-ios-verify
node --test tests/test-ios-bridge-and-scripts.mjs
bash scripts/preflight-env.sh
```
