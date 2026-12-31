# Harness Hub iOS

100% 原生 iOS SwiftUI 客户端（零 WebView），完整复刻 Harness Hub 网页版全量功能并针对手机单手操作深度优化。

## 五大原生 Tab 架构

1. **会话**：7 大引擎（Codex / OpenClaw / Copilot / 反重力 / Muse / Claude Win / Gemini 桌面）新开工作台与实时流式对话、5 种会话分组与自定义分组管理、左滑置顶/未读/分组/删除、4 类交互审批/多题表单、中途引导与自动排队、相册传图、`/` `@` `$` 补全与快捷指令、局部选词引用回复、原生 Markdown / GFM 表格 / 横滑代码块与全屏缩放图库。
2. **助手**：全功能统一助手，多对话管理、主控健康与 4 宫格配额脉冲、自动/先审后派（`auto`/`plan`）与内联改派确认、子会话跳转、4 项修复证据与验收卡片、模型评分矩阵、相册传图与幂等排空重试。
3. **运行**：8 张订阅额度卡片、9 引擎探活、Mac 主机资源水位、OpenClaw 定时任务看板与桥接诊断。
4. **技能**：跨端技能矩阵（筛选、Unified Diff、`SKILL.md` 预览与一键软链接）以及 Copilot API 统一模型目录。
5. **记忆**：统一记忆 SIM v2 五子页（演化问题库 + 新增/核验记录、常驻红线、五端原生记忆、跨端规范分页文档、每日错题只读复盘扫描）。

全局配套快速跳转（⌘K）、待办提醒箱（含一键审批）、Git Diff 行内批注、跨端交接与提问带回、多通道竞速与 Keychain / Face ID 控制中心、深浅色自适应外观以及离线快照库。

## 打包与 iCloud 无线更新

```bash
bash scripts/verify-native-release.sh
node --test tests/test-ios-bridge-and-scripts.mjs
bash scripts/export-ipa.sh
```

从源码构建 IPA 时，导出脚本会自动执行 `verify-native-release.sh`。它用 Swift 和 Mac Catalyst 检查长历史重开、实时转录、选项提交、Markdown 清理、原生滚动、流式输出期间的输入和拼音，以及慢请求期间的标签页切换。用例失败时，导出脚本会保留 iCloud 上的发布物，并把原生测试日志写入本机构建目录的 `logs/`。手机和平板的实际触控和滚动可在安装后复测。

发版时在 `AppVersion.xcconfig` 更新版本号并递增构建号。Xcode 和命令行打包共用该文件，导出时核对 IPA 内的版本并写入安装清单。在 App 内打开「连接与控制中心」的「关于」查看当前安装版本。

后续更新无需连 Mac 数据线，在手机上打开 **LiveContainer → `+` → iCloud 云盘 → `HarnessHub-iOS/HarnessHub.ipa`** 覆盖安装即可。
