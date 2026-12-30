#if os(iOS)
import Foundation
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit

// MARK: - Wrapping Pill Flow Layout

private typealias AssistantFlowLayout = HubFlowLayout

// MARK: - Pure-Native JPEG Image Encoder (<= 4 MiB)

private enum AssistantImageEncoder {
    static let maxImages = 4
    static let maxBytes = 4 * 1024 * 1024

    nonisolated static func encodeJPEG(from rawData: Data, index: Int) -> HubImageUploadItem? {
        guard let sourceImage = UIImage(data: rawData) else { return nil }
        var working = downscaleIfNeeded(sourceImage, maxDimension: 2048)

        for scaleAttempt in 0..<4 {
            for quality in [CGFloat(0.86), 0.72, 0.56, 0.42] {
                if let jpeg = working.jpegData(compressionQuality: quality), jpeg.count <= maxBytes {
                    return HubImageUploadItem(
                        name: "assistant-photo-\(index).jpg",
                        mimeType: "image/jpeg",
                        base64Data: jpeg.base64EncodedString(),
                        byteCount: jpeg.count
                    )
                }
            }
            let nextMax = max(640, Int(max(working.size.width, working.size.height) * 0.7))
            if scaleAttempt < 3 {
                working = downscaleIfNeeded(working, maxDimension: CGFloat(nextMax))
            }
        }
        return nil
    }

    nonisolated private static func downscaleIfNeeded(_ image: UIImage, maxDimension: CGFloat) -> UIImage {
        let size = image.size
        let longest = max(size.width, size.height)
        guard longest > maxDimension, longest > 0 else { return image }
        let ratio = maxDimension / longest
        let targetSize = CGSize(width: floor(size.width * ratio), height: floor(size.height * ratio))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        return renderer.image { _ in
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
    }
}

// MARK: - Domain Display Helpers

private enum AssistantDisplayMeta {
    static let orderedHarnesses: [String] = [
        "codex", "antigravity", "copilot", "openclaw", "claude", "claude-mac", "gemini", "muse"
    ]

    struct StarterItem: Identifiable {
        let id: String
        let tag: String
        let icon: String
        let color: Color
        let prompt: String
    }

    static let starters: [StarterItem] = [
        StarterItem(
            id: "code",
            tag: "代码排查与修复",
            icon: "hammer.fill",
            color: HubTheme.harnessColor("codex"),
            prompt: "帮我检查最近修改的项目代码和测试状态，发现报错就直接定位修复并验证"
        ),
        StarterItem(
            id: "continue",
            tag: "延续已有会话",
            icon: "arrow.triangle.2.circlepath",
            color: HubTheme.accent,
            prompt: "继续刚才那个未完成的工作，顺便帮我核对一下前端和后端的运行健康状态"
        ),
        StarterItem(
            id: "research",
            tag: "联网深度调研",
            icon: "globe.asia.australia.fill",
            color: HubTheme.harnessColor("antigravity"),
            prompt: "帮我联网整理本周主流大模型的最新能力与价格变化，用清晰表格对比"
        ),
        StarterItem(
            id: "ops",
            tag: "OpenClaw / 运维",
            icon: "cpu.fill",
            color: HubTheme.harnessColor("openclaw"),
            prompt: "查看 OpenClaw 今日定时任务与各专职 Agent 的运行和交付状态"
        ),
    ]

    static func shortMasterModelLabel(
        id: String,
        masterModels: [AssistantMasterModel]
    ) -> String {
        if let spec = masterModels.first(where: { $0.id == id }) {
            if let dotPart = spec.label.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespacesAndNewlines),
               !dotPart.isEmpty {
                return dotPart
            }
            return spec.label
        }
        let cleaned = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return "默认主控" }
        let formatted = HubTheme.cleanModelDisplayLabel(cleaned)
        if let dotPart = formatted.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespacesAndNewlines),
           !dotPart.isEmpty {
            return dotPart
        }
        return formatted
    }

    static func fullMasterModelLabel(
        id: String,
        masterModels: [AssistantMasterModel]
    ) -> String {
        if let spec = masterModels.first(where: { $0.id == id }) {
            return spec.label
        }
        return id.isEmpty ? "主 Agent" : HubTheme.cleanModelDisplayLabel(id)
    }

    static func threadStatusBadge(_ status: String) -> (label: String, color: Color) {
        switch status.lowercased() {
        case "running":
            return ("执行中", HubTheme.accent)
        case "native_running":
            return ("原会话执行中", HubTheme.accent)
        case "awaiting_confirm":
            return ("待确认", HubTheme.warn)
        case "awaiting_cutover":
            return ("待切换核验", HubTheme.warn)
        case "waiting_input":
            return ("待回复", HubTheme.warn)
        case "needs_escalation":
            return ("建议升级", HubTheme.danger)
        case "partial":
            return ("部分完成", HubTheme.warn)
        case "interrupted":
            return ("已停止", HubTheme.textSecondary)
        case "failed", "error":
            return ("未达成", HubTheme.danger)
        case "needs_review":
            return ("待复核", HubTheme.warn)
        case "completed":
            return ("已完成", HubTheme.ok)
        default:
            return ("空闲", HubTheme.textSecondary)
        }
    }

    static func routingActionMeta(_ action: String) -> (label: String, color: Color, icon: String) {
        switch action.lowercased() {
        case "continue_session":
            return ("延续已有会话", HubTheme.accent, "arrow.uturn.forward.circle.fill")
        case "direct_reply":
            return ("主 Agent 直答", HubTheme.ok, "sparkles")
        default:
            return ("新建子会话", Color(red: 0.66, green: 0.44, blue: 0.98), "plus.bubble.fill")
        }
    }

    static func difficultyMeta(_ difficulty: String) -> (label: String, color: Color) {
        switch difficulty.lowercased() {
        case "simple": return ("难度：简单", HubTheme.ok)
        case "medium": return ("难度：中等", HubTheme.accent)
        case "hard": return ("难度：困难", HubTheme.warn)
        case "expert": return ("难度：专家级", HubTheme.danger)
        default: return (difficulty.isEmpty ? "" : "难度：\(difficulty)", HubTheme.textSecondary)
        }
    }

    static func workflowLabel(_ workflow: String) -> String {
        switch workflow.lowercased() {
        case "repair", "bugfix", "fix": return "修复闭环"
        case "research": return "深度调研"
        case "review", "audit": return "代码审查"
        case "ops", "maintenance": return "运维排查"
        case "feature", "build": return "功能实现"
        default: return workflow
        }
    }

    static func masterTierLabel(_ tier: String) -> String {
        switch tier.lowercased() {
        case "flagship", "tier1": return "旗舰"
        case "deep": return "深度推理"
        case "balanced", "tier2": return "均衡"
        case "fast", "tier3": return "极速"
        default: return tier
        }
    }

    static func masterHealthStatus(
        health: AssistantMasterHealth?,
        preferences: AssistantPreferences,
        masterModels: [AssistantMasterModel]
    ) -> (label: String, color: Color) {
        guard let health else {
            return ("主控检测中", HubTheme.textSecondary)
        }
        let spec = masterModels.first(where: { $0.id == preferences.masterModel })
        let isGemini = spec == nil || spec?.provider == "gemini-app"
        if isGemini {
            if health.geminiOk {
                return ("Gemini 就绪", HubTheme.ok)
            }
            if health.geminiCaptchaBlocked && health.copilotOk && preferences.autoFallbackMaster {
                return ("需人机验证 · 回退 Copilot", HubTheme.warn)
            }
            if health.geminiCaptchaBlocked {
                return ("Gemini 需人机验证", HubTheme.danger)
            }
            if health.copilotOk && preferences.autoFallbackMaster {
                return ("Gemini 离线 · 回退 Copilot", HubTheme.warn)
            }
            return ("Gemini 不可用", HubTheme.danger)
        } else {
            return health.copilotOk
                ? ("Copilot 就绪", HubTheme.ok)
                : ("Copilot 不可用", HubTheme.danger)
        }
    }

    static func acceptanceVerdictMeta(
        dispatch: AssistantDispatchSummary,
        acceptance: AssistantAcceptance
    ) -> (label: String, color: Color, icon: String) {
        switch dispatch.outcome {
        case "completed":
            let label = acceptance.hasCutoverReceipt ? "已完成切换 · 双端核验通过" : "已达验收"
            return (label, HubTheme.ok, "checkmark.seal.fill")
        case "awaiting_cutover":
            let label = dispatch.pendingCutoverImmediate == true ? "已请求直接切换" : "等待生产切换"
            return (label, HubTheme.warn, "clock.arrow.2.circlepath")
        case "partial":
            return ("部分完成", HubTheme.warn, "circle.lefthalf.filled")
        case "interrupted":
            return ("已停止", HubTheme.textSecondary, "stop.circle.fill")
        case "needs_review":
            return ("未能自动验收", HubTheme.warn, "eye.trianglebadge.exclamationmark")
        case "needs_escalation":
            return ("未达成 · 建议升级重试", HubTheme.danger, "bolt.trianglebadge.exclamationmark.fill")
        default:
            return ("未达成", HubTheme.danger, "xmark.octagon.fill")
        }
    }

    static func formatAcceptanceForCopy(_ acceptance: AssistantAcceptance) -> String {
        var lines: [String] = []
        if !acceptance.summary.isEmpty {
            lines.append(acceptance.summary)
        }
        if !acceptance.unmetGaps.isEmpty {
            lines.append(contentsOf: acceptance.unmetGaps.map { "- \($0)" })
        }
        if let rows = acceptance.repairEvidence?.orderedRows, !rows.isEmpty {
            lines.append(contentsOf: rows.map { "\($0.label)：\($0.value)" })
        }
        return lines.joined(separator: "\n")
    }

    static func formatElapsed(startMs: Double, endMs: Double = 0) -> String {
        guard startMs > 0 else { return "" }
        let effectiveEnd = endMs > 0 ? endMs : (Date().timeIntervalSince1970 * 1000.0)
        let seconds = max(0, Int(((effectiveEnd - startMs) / 1000.0).rounded()))
        return HubTheme.formatDuration(seconds: seconds)
    }
}

// MARK: - Native Unified Assistant View (Tab 2)

public struct NativeUnifiedAssistantView: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var composerFocusRequestToken: Int = 0
    @State private var showThreadsSheet: Bool = false
    @State private var showIPadSidebar: Bool = true
    @State private var showModelScoresSheet: Bool = false
    @State private var showPreferencesSheet: Bool = false
    @State private var showQuotaStrip: Bool = true

    @State private var showPhotoPicker: Bool = false
    @State private var isEncodingImages: Bool = false

    private static let initialVisibleTurnWindow = 16
    private static let expandTurnWindowStep = 20

    @State private var isNearBottom: Bool = true
    @State private var followBottomIntent: Bool = true
    @State private var assistantScrollActivity = NativeTranscriptScrollActivity()
    @State private var shouldScrollAfterSend: Bool = false
    @State private var selectedTranscriptMessageId: String?
    @State private var visibleTurnWindow: Int = Self.initialVisibleTurnWindow

    private let bottomAnchorId = "assistant-stream-bottom-anchor"

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    private var activeThreadTitle: String {
        let raw = coordinator.assistantState.activeThread?.title.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? "统一助手" : raw
    }

    private var hasOnlineImageHarness: Bool {
        let explicit = coordinator.assistantState.imageHarnesses
        if !explicit.isEmpty {
            return explicit.contains { coordinator.assistantState.harnessOnline[$0] != false }
        }
        if coordinator.capabilities.isEmpty { return true }
        return coordinator.capabilities.values.contains { cap in
            cap.supportsImageInput && (coordinator.assistantState.harnessOnline[cap.id] ?? cap.online)
        }
    }

    private func hasComposerContentSnapshot() -> Bool {
        coordinator.assistantComposer.hasText
            || !coordinator.assistantQuotes.isEmpty
            || !coordinator.assistantImages.isEmpty
    }

    private func requestComposerFocus() {
        composerFocusRequestToken &+= 1
    }

    private var isRegularIPadWidth: Bool {
        horizontalSizeClass == .regular
    }

    private var assistantMainStageColumn: some View {
        VStack(spacing: 0) {
            if !coordinator.authenticated {
                unauthenticatedBanner
            }

            masterHealthAndQuotaHeader

            turnsStreamArea

            assistantComposerDock
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                HubTheme.canvas.ignoresSafeArea()

                if isRegularIPadWidth {
                    HStack(spacing: 0) {
                        if showIPadSidebar {
                            AssistantThreadsSidebarPanel(coordinator: coordinator)
                                .frame(width: 300)
                            Divider().overlay(HubTheme.border)
                        }
                        assistantMainStageColumn
                    }
                } else {
                    assistantMainStageColumn
                }
            }
            .navigationTitle(activeThreadTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        coordinator.triggerHaptic(.light)
                        if isRegularIPadWidth {
                            withAnimation(.easeInOut(duration: 0.2)) {
                                showIPadSidebar.toggle()
                            }
                        } else {
                            showThreadsSheet = true
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "sidebar.left")
                                .font(.system(size: 15, weight: .semibold))
                            if !coordinator.assistantState.threads.isEmpty {
                                Text("\(coordinator.assistantState.threads.count)")
                                    .font(.system(size: 11, weight: .bold).monospacedDigit())
                                    .foregroundStyle(
                                        coordinator.assistantAttentionCount > 0
                                            ? Color.white
                                            : HubTheme.textSecondary
                                    )
                                    .padding(.horizontal, 5.5)
                                    .padding(.vertical, 1.5)
                                    .background(
                                        Capsule().fill(
                                            coordinator.assistantAttentionCount > 0
                                                ? HubTheme.accent
                                                : HubTheme.surfaceSubtle
                                        )
                                    )
                            }
                        }
                    }
                    .accessibilityLabel("助手对话列表")
                }

                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        coordinator.triggerHaptic(.light)
                        showModelScoresSheet = true
                    } label: {
                        Image(systemName: "chart.bar.doc.horizontal")
                            .font(.system(size: 15, weight: .medium))
                    }
                    .accessibilityLabel("模型性价比评分")

                    Button {
                        coordinator.triggerHaptic(.light)
                        showPreferencesSheet = true
                    } label: {
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 15, weight: .medium))
                    }
                    .accessibilityLabel("助手偏好设置")

                    Button {
                        handleNewThreadTap()
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 16, weight: .semibold))
                    }
                    .accessibilityLabel("新建助手对话")
                }
            }
            .sheet(isPresented: $showThreadsSheet) {
                AssistantThreadsSheet(coordinator: coordinator)
            }
            .sheet(isPresented: $showModelScoresSheet) {
                AssistantModelScoresSheet(coordinator: coordinator)
            }
            .sheet(isPresented: $showPreferencesSheet) {
                AssistantPreferencesSheet(coordinator: coordinator)
            }

            .sheet(isPresented: $showPhotoPicker) {
                let remaining = max(1, AssistantImageEncoder.maxImages - coordinator.assistantImages.count)
                HubNativePhotoPickerSheet(maxSelectionCount: remaining) { rawDatas in
                    guard !rawDatas.isEmpty else { return }
                    Task {
                        await importPickedPhotos(rawDatas)
                    }
                }
            }
        }
    }

    // MARK: - Unauthenticated Banner

    private var unauthenticatedBanner: some View {
        HStack(spacing: 10) {
            Image(systemName: "lock.shield.fill")
                .font(.system(size: 16))
                .foregroundStyle(HubTheme.warn)
            VStack(alignment: .leading, spacing: 2) {
                Text("尚未登录 Harness Hub")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                Text("登录后可使用统一助手自动路由、查看实时配额与跟踪验收。")
                    .font(.system(size: 11.5))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(2)
            }
            Spacer(minLength: 6)
            Button("去登录") {
                coordinator.triggerHaptic(.light)
                coordinator.showControlSheet = true
            }
            .font(.system(size: 12.5, weight: .semibold))
            .buttonStyle(.borderedProminent)
            .tint(HubTheme.accent)
            .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(HubTheme.warn.opacity(0.12))
        .overlay(alignment: .bottom) {
            Divider().overlay(HubTheme.border)
        }
    }

    // MARK: - Master Health + 4-Tile Quota Pulse Strip

    private var masterHealthAndQuotaHeader: some View {
        let healthMeta = AssistantDisplayMeta.masterHealthStatus(
            health: coordinator.assistantState.masterHealth,
            preferences: coordinator.assistantState.preferences,
            masterModels: coordinator.assistantState.masterModels
        )
        let shortModel = AssistantDisplayMeta.shortMasterModelLabel(
            id: coordinator.assistantState.preferences.masterModel,
            masterModels: coordinator.assistantState.masterModels
        )
        let isPlanMode = coordinator.assistantState.preferences.dispatchMode == "plan"

        return VStack(spacing: 8) {
            HStack(spacing: 7) {
                Button {
                    coordinator.triggerHaptic(.light)
                    showPreferencesSheet = true
                } label: {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(healthMeta.color)
                            .frame(width: 7, height: 7)
                            .fixedSize()
                        Text(healthMeta.label)
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Text("·")
                            .foregroundStyle(HubTheme.textTertiary)
                            .fixedSize()
                        Text(shortModel)
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    .frame(minWidth: 0)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(
                        Capsule()
                            .fill(HubTheme.surface)
                            .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
                    )
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .layoutPriority(-1)

                HubPillTag(
                    isPlanMode ? "先审后派" : "自动派活",
                    color: isPlanMode ? HubTheme.warn : HubTheme.accent,
                    icon: isPlanMode ? "checklist" : "bolt.fill"
                )
                .fixedSize()

                Spacer(minLength: 4)

                Button {
                    coordinator.triggerHaptic(.light)
                    Task {
                        if await coordinator.refreshAssistantState(probe: true, fresh: true, quiet: false) {
                            coordinator.showToast("已刷新主控健康状态与实时配额")
                        }
                    }
                } label: {
                    if coordinator.isLoadingAssistant {
                        ProgressView()
                            .controlSize(.mini)
                            .frame(width: 24, height: 24)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HubTheme.textSecondary)
                            .frame(width: 24, height: 24)
                            .background(Circle().fill(HubTheme.surfaceSubtle))
                    }
                }
                .buttonStyle(.plain)
                .fixedSize()
                .disabled(coordinator.isLoadingAssistant || !coordinator.authenticated)
                .accessibilityLabel("刷新主控与配额")

                Button {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        showQuotaStrip.toggle()
                    }
                } label: {
                    Image(systemName: showQuotaStrip ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(HubTheme.textTertiary)
                        .frame(width: 24, height: 24)
                        .background(Circle().fill(HubTheme.surfaceSubtle))
                }
                .buttonStyle(.plain)
                .fixedSize()
                .accessibilityLabel(showQuotaStrip ? "收起配额脉冲条" : "展开配额脉冲条")
            }

            if showQuotaStrip {
                quotaPulseGrid
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(HubTheme.surfaceElevated.opacity(0.65))
        .overlay(alignment: .bottom) {
            Divider().overlay(HubTheme.border)
        }
    }

    private var quotaPulseGrid: some View {
        let q = coordinator.assistantState.quotaPulse
        let h = coordinator.assistantState.masterHealth

        let copilotValue: String = q?.copilotRemainingPct.map { "\(Int($0.rounded()))%" } ?? "--"
        let copilotColor: Color = HubTheme.quotaColor(pct: q?.copilotRemainingPct)

        let agyValue: String = {
            guard let q else { return "--" }
            if let weekly = q.antigravityWeeklyMinPct, let fiveHour = q.antigravityFiveHourMinPct {
                return "周\(Int(weekly.rounded()))% · 5h\(Int(fiveHour.rounded()))%"
            }
            if let minPct = q.antigravityMinPct {
                return "\(Int(minPct.rounded()))%"
            }
            return "--"
        }()
        let agySubtext: String? = {
            guard let s = q?.antigravityGroupsSummary, !s.isEmpty else { return nil }
            return s
        }()
        let agyColor: Color = HubTheme.quotaColor(pct: q?.antigravityMinPct ?? q?.antigravityWeeklyMinPct)

        let azureValue: String = q?.azureRemainingUsd.map { String(format: "$%.0f", $0) } ?? "--"
        let azureSubtext: String? = q?.azureRemainingPct.map { "剩余 \(Int($0.rounded()))%" }
        let azureColor: Color = HubTheme.quotaColor(pct: q?.azureRemainingPct)

        let effectiveGeminiStatus: String = {
            if let h {
                if h.geminiCaptchaBlocked { return "captcha" }
                if !h.geminiSignedIn || !h.geminiOk {
                    if let qs = q?.geminiStatus, qs != "unknown" { return qs }
                    return "offline"
                }
                if !h.geminiModeCooldowns.isEmpty { return "cooldown" }
                return "available"
            }
            return q?.geminiStatus ?? "unknown"
        }()
        let geminiValue: String = {
            if effectiveGeminiStatus == "captcha" {
                if let pct = q?.geminiRemainingPct {
                    return "需人机验证 · \(Int(pct.rounded()))%"
                }
                return "需人机验证"
            }
            if let label = q?.geminiLabel, !label.isEmpty, label != "额度未知" {
                return label
            }
            switch effectiveGeminiStatus {
            case "available": return "可用 · 额度未知"
            case "cooldown": return "模式冷却"
            case "offline": return "离线/未登录"
            default: return "额度未知"
            }
        }()
        let geminiSubtext: String? = {
            if let detail = q?.geminiCooldownDetail, !detail.isEmpty {
                return detail
            }
            if let cooldowns = h?.geminiModeCooldowns, !cooldowns.isEmpty {
                return cooldowns.keys.sorted().compactMap { key -> String? in
                    guard let sec = cooldowns[key] else { return nil }
                    return "\(key) 冷却 \(HubTheme.formatDuration(seconds: sec))"
                }.joined(separator: " · ")
            }
            return nil
        }()
        let geminiColor: Color = {
            if let pct = q?.geminiRemainingPct {
                return HubTheme.quotaColor(pct: pct)
            }
            switch effectiveGeminiStatus {
            case "available": return HubTheme.ok
            case "captcha", "offline": return HubTheme.danger
            case "cooldown": return HubTheme.warn
            default: return HubTheme.textSecondary
            }
        }()

        return LazyVGrid(
            columns: [
                GridItem(.flexible(), spacing: 7),
                GridItem(.flexible(), spacing: 7),
            ],
            spacing: 7
        ) {
            quotaTileButton(
                title: "Copilot 池",
                value: copilotValue,
                subtext: nil,
                valueColor: copilotColor,
                accentColor: HubTheme.harnessColor("copilot")
            )
            quotaTileButton(
                title: "Antigravity (周/5h)",
                value: agyValue,
                subtext: agySubtext,
                valueColor: agyColor,
                accentColor: HubTheme.harnessColor("antigravity")
            )
            quotaTileButton(
                title: "Azure 赠金",
                value: azureValue,
                subtext: azureSubtext,
                valueColor: azureColor,
                accentColor: HubTheme.harnessColor("azure")
            )
            quotaTileButton(
                title: "Gemini App",
                value: geminiValue,
                subtext: geminiSubtext,
                valueColor: geminiColor,
                accentColor: HubTheme.harnessColor("gemini")
            )
        }
    }

    private func quotaTileButton(
        title: String,
        value: String,
        subtext: String?,
        valueColor: Color,
        accentColor: Color
    ) -> some View {
        Button {
            coordinator.triggerHaptic(.light)
            coordinator.selectedTab = .runtime
        } label: {
            VStack(alignment: .leading, spacing: 2.5) {
                HStack(spacing: 4) {
                    Circle()
                        .fill(accentColor)
                        .frame(width: 5.5, height: 5.5)
                    Text(title)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                        .lineLimit(1)
                    Spacer(minLength: 2)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textTertiary)
                }

                Text(value)
                    .font(.system(size: 12.5, weight: .bold).monospacedDigit())
                    .foregroundStyle(valueColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.82)

                if let subtext, !subtext.isEmpty {
                    Text(subtext)
                        .font(.system(size: 10))
                        .foregroundStyle(HubTheme.textTertiary)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10)
                    .fill(HubTheme.surface)
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(HubTheme.border, lineWidth: 1))
            )
        }
        .buttonStyle(.plain)
    }

    // MARK: - Turns Stream & Welcome State

    private var turnsStreamArea: some View {
        let activeThread = coordinator.assistantState.activeThread
        let turns = activeThread?.turns ?? []
        let lastTurnId = turns.last.map { "\(activeThread?.id ?? ""):\($0.id)" }
        let lastTurnProgressSig: String = {
            guard let t = turns.last else { return "" }
            let dispatchSig = t.dispatches.map { d in
                "\(d.attempt):\(d.status):\(d.replyPreview.utf16.count):\(d.acceptance?.verdict ?? "")"
            }.joined(separator: ",")
            return "\(t.id)|\(t.status)|\(t.assistantReply.utf16.count)|\(dispatchSig)"
        }()

        return ScrollViewReader { proxy in
            ZStack(alignment: .bottomTrailing) {
                NativeTranscriptViewport(
                    transcriptID: activeThread?.id ?? "__welcome__",
                    hasRows: !turns.isEmpty,
                    bottomID: bottomAnchorId,
                    spacing: 14,
                    bottomPadding: 12,
                    maxContentWidth: isRegularIPadWidth ? 960 : .infinity,
                    scrollActivity: assistantScrollActivity,
                    onProximityChange: { isNear in
                        if isNear {
                            assistantScrollActivity.markNearBottom()
                            if !isNearBottom { isNearBottom = true }
                            if !followBottomIntent { followBottomIntent = true }
                        } else if assistantScrollActivity.isUserScrolling {
                            if isNearBottom { isNearBottom = false }
                            if followBottomIntent { followBottomIntent = false }
                            assistantScrollActivity.cancelFollow()
                        } else if !followBottomIntent {
                            if isNearBottom { isNearBottom = false }
                        } else if selectedTranscriptMessageId == nil {
                            if assistantScrollActivity.canAutoFollowFromNonNear {
                                assistantScrollActivity.requestFollow(fromNonNearProximity: true) {
                                    scrollToBottom(proxy, animated: false, preserveSelection: true)
                                }
                            } else {
                                if isNearBottom { isNearBottom = false }
                            }
                        } else {
                            if isNearBottom { isNearBottom = false }
                        }
                    }
                ) {
                    assistantTurnsStackContent(activeThread: activeThread)
                }
                .onDisappear {
                    selectedTranscriptMessageId = nil
                    assistantScrollActivity.cancelFollow()
                }
                .scrollDismissesKeyboard(.interactively)
                .refreshable {
                    await coordinator.refreshAssistantState(probe: false, fresh: true, quiet: false)
                }
                .onChange(of: activeThread?.id) { _, _ in
                    visibleTurnWindow = Self.initialVisibleTurnWindow
                }
                .onChange(of: lastTurnId) { previous, latest in
                    guard let latest, let threadId = activeThread?.id else { return }
                    assistantScrollActivity.resetFollowBackoff()
                    if previous?.hasPrefix("\(threadId):") != true {
                        // The new populated viewport handles its own initial position.
                        shouldScrollAfterSend = false
                        isNearBottom = true
                        followBottomIntent = true
                    } else if previous != latest,
                              shouldScrollAfterSend || ((isNearBottom || followBottomIntent) && selectedTranscriptMessageId == nil && !assistantScrollActivity.isUserScrolling) {
                        shouldScrollAfterSend = false
                        assistantScrollActivity.requestFollow {
                            scrollToBottom(proxy, animated: false, preserveSelection: true)
                        }
                    }
                }
                .onChange(of: lastTurnProgressSig) { previous, latest in
                    guard !previous.isEmpty, previous != latest,
                          (isNearBottom || followBottomIntent),
                          selectedTranscriptMessageId == nil,
                          !assistantScrollActivity.isUserScrolling else { return }
                    assistantScrollActivity.resetFollowBackoff()
                    assistantScrollActivity.requestFollow {
                        scrollToBottom(proxy, animated: false, preserveSelection: true)
                    }
                }

                if !turns.isEmpty && !isNearBottom && selectedTranscriptMessageId == nil {
                    Button {
                        assistantScrollActivity.cancelFollow()
                        coordinator.triggerHaptic(.light)
                        followBottomIntent = true
                        isNearBottom = true
                        scrollToBottom(proxy, animated: true)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.down")
                                .font(.system(size: 11.5, weight: .bold))
                            Text("回到底部")
                                .font(.system(size: 11.5, weight: .semibold))
                        }
                        .foregroundStyle(HubTheme.textPrimary)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 7)
                        .background(
                            Capsule()
                                .fill(HubTheme.surfaceElevated)
                                .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
                                .shadow(color: Color.black.opacity(0.18), radius: 8, y: 3)
                        )
                    }
                    .buttonStyle(.plain)
                    .padding(.trailing, 14)
                    .padding(.bottom, 12)
                    .transition(.opacity.combined(with: .scale(scale: 0.92)))
                }
            }
        }
    }

    @ViewBuilder
    private func assistantTurnsStackContent(activeThread: AssistantThreadDetail?) -> some View {
        let turns = activeThread?.turns ?? []
        if let thread = activeThread, !turns.isEmpty {
            let windowLimit = max(Self.initialVisibleTurnWindow, visibleTurnWindow)
            let visibleTurns = turns.count > windowLimit ? Array(turns.suffix(windowLimit)) : turns
            let hiddenEarlierCount = max(0, turns.count - visibleTurns.count)
            let masterModels = coordinator.assistantState.masterModels
            let isSendingAssistant = coordinator.isSendingAssistant
            let latestLiveSession: HubSessionSummary? = {
                guard let lastTurn = visibleTurns.last,
                      let lastDispatch = lastTurn.dispatches.last,
                      !lastDispatch.sessionId.isEmpty else { return nil }
                return coordinator.sessions.first {
                    $0.harness == lastDispatch.harness && $0.sessionId == lastDispatch.sessionId
                }
            }()

            if hiddenEarlierCount > 0 {
                HStack(spacing: 8) {
                    Button {
                        visibleTurnWindow += Self.expandTurnWindowStep
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.up.circle")
                                .font(.system(size: 12))
                            Text("加载更早对话（剩余 \(hiddenEarlierCount) 轮）")
                                .font(.system(size: 12, weight: .medium))
                        }
                        .foregroundStyle(HubTheme.accent)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(HubTheme.accent.opacity(0.10)))
                    }
                    .buttonStyle(.plain)

                    if hiddenEarlierCount > Self.expandTurnWindowStep {
                        Button {
                            visibleTurnWindow = turns.count
                        } label: {
                            Text("全部展开")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(HubTheme.textSecondary)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(Capsule().fill(HubTheme.surfaceElevated))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 2)
            }

            ForEach(Array(visibleTurns.enumerated()), id: \.element.id) { index, turn in
                let isLatest = index == visibleTurns.count - 1
                AssistantTurnCardView(
                    coordinator: coordinator,
                    threadId: thread.id,
                    turn: turn,
                    isLatestTurn: isLatest,
                    masterModels: masterModels,
                    isSendingAssistant: isLatest ? isSendingAssistant : false,
                    latestLiveSession: isLatest ? latestLiveSession : nil,
                    onFocusComposer: {
                        requestComposerFocus()
                    },
                    onSelectionChange: updateTranscriptSelection
                )
                .id(turn.id)
            }
        } else {
            VStack(spacing: 14) {
                welcomeEmptyStateView
            }
        }
    }

    private func updateTranscriptSelection(messageId: String, selection: QuoteReplyItem?) {
        if selection != nil, selectedTranscriptMessageId != messageId {
            selectedTranscriptMessageId = messageId
        } else if selection == nil, selectedTranscriptMessageId == messageId {
            selectedTranscriptMessageId = nil
        }
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy, animated: Bool, preserveSelection: Bool = false) {
        guard let threadId = coordinator.assistantState.activeThread?.id else { return }
        DispatchQueue.main.async {
            guard coordinator.assistantState.activeThread?.id == threadId,
                  !preserveSelection || selectedTranscriptMessageId == nil else { return }
            if animated {
                withAnimation(.easeOut(duration: 0.22)) {
                    proxy.scrollTo(bottomAnchorId, anchor: .bottom)
                }
            } else {
                proxy.scrollTo(bottomAnchorId, anchor: .bottom)
            }
        }
    }

    // MARK: - Empty Thread Welcome State

    private var welcomeEmptyStateView: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: "sparkles")
                        .font(.system(size: 20, weight: .semibold))
                        .foregroundStyle(HubTheme.accent)
                        .frame(width: 36, height: 36)
                        .background(Circle().fill(HubTheme.accent.opacity(0.14)))

                    VStack(alignment: .leading, spacing: 2) {
                        Text("统一助手 · 智能派活与结果验收")
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Text("结合任务难度、实时配额与上下文自动选引擎，结束后自动验收")
                            .font(.system(size: 12))
                            .foregroundStyle(HubTheme.textSecondary)
                    }
                }

                AssistantFlowLayout(horizontalSpacing: 6, verticalSpacing: 6) {
                    ForEach(AssistantDisplayMeta.orderedHarnesses, id: \.self) { harness in
                        let online = coordinator.assistantState.harnessOnline[harness]
                            ?? coordinator.capabilities[harness]?.online
                            ?? true
                        HStack(spacing: 5) {
                            Circle()
                                .fill(online ? HubTheme.ok : HubTheme.danger)
                                .frame(width: 6.5, height: 6.5)
                            Text(HubTheme.harnessTitle(harness))
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(online ? HubTheme.textPrimary : HubTheme.textTertiary)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4.5)
                        .background(
                            Capsule()
                                .fill(HubTheme.surfaceSubtle)
                                .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
                        )
                    }
                }
                .padding(.top, 4)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 16)
                    .fill(HubTheme.surface)
                    .overlay(RoundedRectangle(cornerRadius: 16).stroke(HubTheme.border, lineWidth: 1))
            )

            VStack(alignment: .leading, spacing: 8) {
                Text("快速开始")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textSecondary)
                    .padding(.horizontal, 2)

                LazyVGrid(
                    columns: [
                        GridItem(.flexible(), spacing: 10),
                        GridItem(.flexible(), spacing: 10),
                    ],
                    spacing: 10
                ) {
                    ForEach(AssistantDisplayMeta.starters) { starter in
                        Button {
                            handleStarterTap(starter)
                        } label: {
                            VStack(alignment: .leading, spacing: 7) {
                                HStack(spacing: 5) {
                                    Image(systemName: starter.icon)
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(starter.color)
                                    Text(starter.tag)
                                        .font(.system(size: 11.5, weight: .semibold))
                                        .foregroundStyle(starter.color)
                                        .lineLimit(1)
                                }

                                Text(starter.prompt)
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(HubTheme.textPrimary)
                                    .multilineTextAlignment(.leading)
                                    .lineLimit(4)

                                Spacer(minLength: 0)
                            }
                            .padding(11)
                            .frame(maxWidth: .infinity, minHeight: 104, alignment: .topLeading)
                            .background(
                                RoundedRectangle(cornerRadius: 14)
                                    .fill(HubTheme.surface)
                                    .overlay(RoundedRectangle(cornerRadius: 14).stroke(HubTheme.border, lineWidth: 1))
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(coordinator.isSendingAssistant)
                    }
                }
            }
        }
        .padding(.top, 4)
    }

    // MARK: - Native Assistant Composer Dock

    private var assistantComposerDock: some View {
        VStack(spacing: 7) {
            // Isolated Assistant Quote chips
            if !coordinator.assistantQuotes.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 7) {
                        ForEach(coordinator.assistantQuotes) { quote in
                            HStack(spacing: 6) {
                                Image(systemName: "quote.opening")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(HubTheme.accent)
                                Text("\(quote.sourceLabel)：\(quote.collapsedPreview)")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(HubTheme.textPrimary)
                                    .lineLimit(1)
                                Button {
                                    coordinator.removeAssistantQuote(id: quote.id)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 13))
                                        .foregroundStyle(HubTheme.textTertiary)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                Capsule()
                                    .fill(HubTheme.accent.opacity(0.13))
                                    .overlay(Capsule().stroke(HubTheme.accent.opacity(0.28), lineWidth: 1))
                            )
                        }
                    }
                    .padding(.horizontal, 12)
                }
            }

            // Pending Image Preview Strip
            if !coordinator.assistantImages.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(coordinator.assistantImages) { item in
                            AssistantUploadThumbnailView(item: item) {
                                coordinator.assistantImages.removeAll { $0.id == item.id }
                            }
                        }
                        Text("\(coordinator.assistantImages.count)/\(AssistantImageEncoder.maxImages)")
                            .font(.system(size: 11, weight: .semibold).monospacedDigit())
                            .foregroundStyle(HubTheme.textTertiary)
                            .padding(.leading, 2)
                    }
                    .padding(.horizontal, 12)
                    .padding(.top, 2)
                }
            }

            // Mode toggle pill + Master Model quick menu
            HStack(spacing: 8) {
                dispatchModeTogglePill
                    .fixedSize()
                masterModelQuickMenu
                    .layoutPriority(-1)
                Spacer(minLength: 4)
                if isEncodingImages {
                    HStack(spacing: 4) {
                        ProgressView().controlSize(.mini)
                        Text("处理图片…")
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(1)
                    }
                    .fixedSize()
                } else if coordinator.assistantState.preferences.autoEscalate {
                    Button {
                        coordinator.triggerHaptic(.light)
                        Task {
                            await coordinator.updateAssistantPreferences(autoEscalate: false)
                            coordinator.showToast("已关闭失败自动升级")
                        }
                    } label: {
                        HubPillTag("自动升级", color: HubTheme.warn, icon: "bolt.fill")
                    }
                    .buttonStyle(.plain)
                    .fixedSize()
                }
            }
            .padding(.horizontal, 12)

            // Main input row
            AssistantComposerInputRowView(
                coordinator: coordinator,
                composer: coordinator.assistantComposer,
                quotesCount: coordinator.assistantQuotes.count,
                imagesCount: coordinator.assistantImages.count,
                isSendingAssistant: coordinator.isSendingAssistant,
                hasOnlineImageHarness: hasOnlineImageHarness,
                isEncodingImages: isEncodingImages,
                focusRequestToken: composerFocusRequestToken,
                onOpenPhotoPicker: { showPhotoPicker = true },
                onWillSend: { shouldScrollAfterSend = true }
            )
        }
        .padding(.top, 7)
        .background(HubTheme.surface)
        .overlay(alignment: .top) {
            Divider().overlay(HubTheme.border)
        }
    }

    private var dispatchModeTogglePill: some View {
        let currentMode = coordinator.assistantState.preferences.dispatchMode
        return HStack(spacing: 2) {
            modeSegmentButton(id: "auto", title: "自动派活", active: currentMode != "plan")
            modeSegmentButton(id: "plan", title: "先审后派", active: currentMode == "plan")
        }
        .padding(2)
        .background(
            Capsule()
                .fill(HubTheme.surfaceSubtle)
                .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
        )
    }

    private func modeSegmentButton(id: String, title: String, active: Bool) -> some View {
        Button {
            guard coordinator.assistantState.preferences.dispatchMode != id else { return }
            coordinator.triggerHaptic(.light)
            Task {
                await coordinator.updateAssistantPreferences(dispatchMode: id)
            }
        } label: {
            Text(title)
                .font(.system(size: 11, weight: active ? .semibold : .medium))
                .foregroundStyle(active ? Color.white : HubTheme.textSecondary)
                .padding(.horizontal, 8.5)
                .padding(.vertical, 4)
                .background(
                    Capsule().fill(
                        active
                            ? (id == "plan" ? HubTheme.warn : HubTheme.accent)
                            : Color.clear
                    )
                )
        }
        .buttonStyle(.plain)
    }

    private var masterModelQuickMenu: some View {
        let shortLabel = AssistantDisplayMeta.shortMasterModelLabel(
            id: coordinator.assistantState.preferences.masterModel,
            masterModels: coordinator.assistantState.masterModels
        )
        return Menu {
            if coordinator.assistantState.masterModels.isEmpty {
                Text("暂无可选主调度模型")
            } else {
                ForEach(coordinator.assistantState.masterModels) { model in
                    Button {
                        coordinator.triggerHaptic(.light)
                        Task {
                            await coordinator.updateAssistantPreferences(masterModel: model.id)
                        }
                    } label: {
                        let poolHint = model.consumesCopilotPool ? " · Copilot池" : " · 独立额度"
                        let badgePart = model.badge.isEmpty ? "" : "（\(model.badge)）"
                        if coordinator.assistantState.preferences.masterModel == model.id {
                            Label("\(model.label)\(badgePart)\(poolHint)", systemImage: "checkmark")
                        } else {
                            Text("\(model.label)\(badgePart)\(poolHint)")
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "cpu")
                    .font(.system(size: 10.5, weight: .semibold))
                    .fixedSize()
                Text(shortLabel)
                    .font(.system(size: 11, weight: .semibold))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(minWidth: 0)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 8.5, weight: .bold))
                    .fixedSize()
            }
            .foregroundStyle(HubTheme.accent)
            .padding(.horizontal, 8.5)
            .padding(.vertical, 4.5)
            .background(
                Capsule()
                    .fill(HubTheme.accent.opacity(0.12))
                    .overlay(Capsule().stroke(HubTheme.accent.opacity(0.28), lineWidth: 1))
            )
            .clipShape(Capsule())
        }
    }

    // MARK: - Actions

    private func handleNewThreadTap() {
        coordinator.triggerHaptic(.light)
        if coordinator.assistantState.activeThread == nil && hasComposerContentSnapshot() {
            coordinator.showToast("当前草稿尚未发送，发送后会创建助手对话")
            requestComposerFocus()
            return
        }
        Task {
            await coordinator.createAssistantThread()
        }
    }

    private func handleStarterTap(_ starter: AssistantDisplayMeta.StarterItem) {
        if hasComposerContentSnapshot() {
            coordinator.showToast("输入框已有待发送内容，请先发送或清空草稿")
            requestComposerFocus()
            return
        }
        coordinator.triggerHaptic(.light)
        shouldScrollAfterSend = true
        Task {
            await coordinator.sendAssistantMessage(explicitPrompt: starter.prompt)
        }
    }

    private func importPickedPhotos(_ rawDatas: [Data]) async {
        guard !rawDatas.isEmpty else { return }
        if !hasOnlineImageHarness {
            coordinator.showToast("当前没有可接收图片的在线执行引擎", isError: true)
            return
        }
        isEncodingImages = true
        defer { isEncodingImages = false }

        let availableSlots = max(0, AssistantImageEncoder.maxImages - coordinator.assistantImages.count)
        let slice = Array(rawDatas.prefix(availableSlots))
        var addedCount = 0
        var failedCount = 0
        let baseIndex = coordinator.assistantImages.count + 1

        for (offset, rawData) in slice.enumerated() {
            let photoIndex = baseIndex + offset
            let encoded = await Task.detached(priority: .userInitiated) {
                AssistantImageEncoder.encodeJPEG(from: rawData, index: photoIndex)
            }.value
            if let encoded {
                coordinator.assistantImages.append(encoded)
                addedCount += 1
            } else {
                failedCount += 1
            }
        }

        if addedCount > 0 {
            coordinator.triggerHaptic(.light)
        }
        if failedCount > 0 {
            coordinator.showToast("有 \(failedCount) 张图片无法编码或超过 4 MiB 限制", isError: true)
        }
    }
}

// MARK: - Isolated Assistant Composer Row (IME-Safe)

private struct AssistantComposerInputRowView: View {
    let coordinator: AppCoordinator
    let composer: HubComposerState
    let quotesCount: Int
    let imagesCount: Int
    let isSendingAssistant: Bool
    let hasOnlineImageHarness: Bool
    let isEncodingImages: Bool
    let focusRequestToken: Int
    let onOpenPhotoPicker: () -> Void
    let onWillSend: () -> Void

    @State private var composerFocused: Bool = false
    @State private var voiceController = HubVoiceInputController()

    private var hasComposerContent: Bool {
        composer.hasText
            || quotesCount > 0
            || imagesCount > 0
    }

    private func toggleVoiceInput() {
        NativeComposerTextView.flushActiveMarkedText()
        coordinator.triggerHaptic(.light)
        voiceController.toggle(
            currentText: composer.text,
            transcribe: { audioData, mimeType, locale in
                try await coordinator.transcribeVoiceAudio(audioData: audioData, mimeType: mimeType, locale: locale)
            },
            onTextUpdate: { next in
                composer.text = next
                coordinator.persistAssistantDraftDebounced()
            },
            onCommitComplete: { _ in
                coordinator.triggerHaptic(.light)
                coordinator.persistAssistantDraftDebounced()
            },
            onNotify: { msg, isError in
                coordinator.showToast(msg, isError: isError)
            }
        )
    }

    private func submitMessage() {
        voiceController.stopSilentlyIfNeeded()
        NativeComposerTextView.flushActiveMarkedText()
        let liveHasContent = composer.hasText || !coordinator.assistantQuotes.isEmpty || !coordinator.assistantImages.isEmpty
        guard !coordinator.isSendingAssistant, !isEncodingImages, liveHasContent else { return }
        composerFocused = false
        onWillSend()
        Task {
            await coordinator.sendAssistantMessage()
        }
    }

    var body: some View {
        VStack(spacing: 6) {
            if voiceController.isActive || voiceController.hasPermissionAlert {
                HubVoiceRecordingBar(controller: voiceController)
                    .padding(.horizontal, 10)
            }

            HStack(alignment: .bottom, spacing: 8) {
                let remainingSlots = max(0, AssistantImageEncoder.maxImages - imagesCount)
                Button {
                    coordinator.triggerHaptic(.light)
                    onOpenPhotoPicker()
                } label: {
                    Image(systemName: "photo.badge.plus")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(
                            remainingSlots == 0 || !hasOnlineImageHarness
                                ? HubTheme.textTertiary
                                : HubTheme.textSecondary
                        )
                        .frame(width: 34, height: 34)
                        .background(Circle().fill(HubTheme.surfaceSubtle))
                }
                .buttonStyle(.plain)
                .disabled(remainingSlots == 0 || isEncodingImages || isSendingAssistant)
                .accessibilityLabel("添加图片")

                HubVoiceInputButton(
                    controller: voiceController,
                    style: .circleInput,
                    isDisabled: isSendingAssistant
                ) {
                    toggleVoiceInput()
                }

            NativeObservedAssistedComposer(
                coordinator: coordinator,
                harness: "codex",
                cwd: "",
                isChat: false,
                isRunning: false,
                insertOnly: true,
                placeholder: "描述问题（/ 技能和模板，@ 引用）…",
                composer: composer,
                isFocused: $composerFocused,
                minHeight: 38,
                maxHeight: 140,
                focusRequestToken: focusRequestToken,
                canSubmit: {
                    let liveHasContent = composer.hasText || !coordinator.assistantQuotes.isEmpty || !coordinator.assistantImages.isEmpty
                    return !coordinator.isSendingAssistant && !isEncodingImages && liveHasContent
                },
                onSubmit: {
                    submitMessage()
                },
                onTextChanged: { _ in
                    coordinator.persistAssistantDraftDebounced()
                },
                onSlashAction: { _ in false }
            )
            .padding(.horizontal, 4)
            .background(
                RoundedRectangle(cornerRadius: 16)
                    .fill(HubTheme.surfaceElevated)
                    .overlay(
                        RoundedRectangle(cornerRadius: 16)
                            .stroke(composerFocused ? HubTheme.accent.opacity(0.65) : HubTheme.border, lineWidth: 1)
                    )
            )

            if composerFocused {
                Button {
                    composerFocused = false
                } label: {
                    Image(systemName: "keyboard.chevron.compact.down")
                        .font(.system(size: 16))
                        .foregroundStyle(HubTheme.textSecondary)
                        .frame(width: 30, height: 34)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("收起键盘")
            }

            Button {
                submitMessage()
            } label: {
                Group {
                    if isSendingAssistant {
                        ProgressView()
                            .controlSize(.small)
                            .frame(width: 34, height: 34)
                            .background(Circle().fill(HubTheme.accent.opacity(0.16)))
                    } else {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 32))
                            .foregroundStyle(
                                hasComposerContent ? HubTheme.accent : HubTheme.textTertiary.opacity(0.5)
                            )
                    }
                }
            }
            .buttonStyle(.plain)
            .disabled(isSendingAssistant || isEncodingImages || !hasComposerContent)
            .accessibilityLabel("发送消息")
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 8)
        }
        .onChange(of: coordinator.assistantState.activeThread?.id ?? "") { _, _ in
            voiceController.stopSilentlyIfNeeded()
        }
        .onDisappear {
            voiceController.stopSilentlyIfNeeded()
        }
    }
}

// MARK: - Pending Upload Image Thumbnail

private struct AssistantUploadThumbnailView: View {
    let item: HubImageUploadItem
    let onRemove: () -> Void

    private var formattedSize: String {
        let kb = Double(item.byteCount) / 1024.0
        if kb >= 1024 {
            return String(format: "%.1fM", kb / 1024.0)
        }
        return "\(max(1, Int(kb.rounded())))K"
    }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            ZStack(alignment: .bottomLeading) {
                if let uiImage = HubUploadThumbnailCache.shared.thumbnail(for: item) {
                    Image(uiImage: uiImage)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 58, height: 58)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                } else {
                    RoundedRectangle(cornerRadius: 10)
                        .fill(HubTheme.surfaceSubtle)
                        .frame(width: 58, height: 58)
                        .overlay {
                            Image(systemName: "photo")
                                .foregroundStyle(HubTheme.textTertiary)
                        }
                }

                Text(formattedSize)
                    .font(.system(size: 9, weight: .bold).monospacedDigit())
                    .foregroundStyle(.white)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1.5)
                    .background(Capsule().fill(Color.black.opacity(0.62)))
                    .padding(3)
            }
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(HubTheme.border, lineWidth: 1)
            )

            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 16))
                    .foregroundStyle(.white, Color.black.opacity(0.75))
            }
            .buttonStyle(.plain)
            .offset(x: 4, y: -4)
        }
        .padding(.top, 4)
        .padding(.trailing, 4)
    }
}

// MARK: - Rich Turn Card

private struct AssistantTurnCardView: View {
    let coordinator: AppCoordinator
    let threadId: String
    let turn: AssistantTurnItem
    let isLatestTurn: Bool
    let masterModels: [AssistantMasterModel]
    let isSendingAssistant: Bool
    let latestLiveSession: HubSessionSummary?
    let onFocusComposer: () -> Void
    let onSelectionChange: (String, QuoteReplyItem?) -> Void

    @State private var userPromptExpanded: Bool = false
    @State private var routeDetailsExpanded: Bool
    @State private var showCustomEscalateForm: Bool = false
    @State private var isSubmittingAction: Bool = false

    init(
        coordinator: AppCoordinator,
        threadId: String,
        turn: AssistantTurnItem,
        isLatestTurn: Bool,
        masterModels: [AssistantMasterModel],
        isSendingAssistant: Bool,
        latestLiveSession: HubSessionSummary?,
        onFocusComposer: @escaping () -> Void,
        onSelectionChange: @escaping (String, QuoteReplyItem?) -> Void
    ) {
        self.coordinator = coordinator
        self.threadId = threadId
        self.turn = turn
        self.isLatestTurn = isLatestTurn
        self.masterModels = masterModels
        self.isSendingAssistant = isSendingAssistant
        self.latestLiveSession = latestLiveSession
        self.onFocusComposer = onFocusComposer
        self.onSelectionChange = onSelectionChange
        self._routeDetailsExpanded = State(initialValue: turn.isAwaitingConfirm)
    }

    private var masterLabel: String {
        let modelId = turn.masterModelUsed.isEmpty ? turn.masterModelRequested : turn.masterModelUsed
        return AssistantDisplayMeta.fullMasterModelLabel(
            id: modelId,
            masterModels: masterModels
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            userPromptBubble
            assistantBlock
        }
        .onChange(of: turn.isAwaitingConfirm) { _, awaiting in
            if awaiting {
                routeDetailsExpanded = true
            }
        }
    }

    // MARK: User Prompt Bubble

    private static func containsMoreThanTenNewlines(_ text: String) -> Bool {
        var newlines = 0
        for byte in text.utf8 where byte == UInt8(ascii: "\n") {
            newlines += 1
            if newlines > 10 { return true }
        }
        return false
    }

    private static func collapsedPromptPreview(_ text: String) -> String {
        var newlines = 0
        var endIndex = text.endIndex
        for idx in text.indices where text[idx] == "\n" {
            newlines += 1
            if newlines == 8 {
                endIndex = idx
                break
            }
        }
        return String(text[..<endIndex].prefix(420)) + "…"
    }

    private var userPromptBubble: some View {
        let parsed = MarkdownBlockParser.parseUserQuotedPrefixDetailed(turn.userPrompt)
        let displayBody = parsed.body.isEmpty && parsed.quotes.isEmpty ? turn.userPrompt : parsed.body
        let isLongPrompt = displayBody.utf16.count > 420 || Self.containsMoreThanTenNewlines(displayBody)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Label("你的指令", systemImage: "person.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(HubTheme.accent)
                Spacer()
                if turn.createdAtMs > 0 {
                    Text(HubTheme.relativeTime(fromMs: turn.createdAtMs))
                        .font(.system(size: 10.5))
                        .foregroundStyle(HubTheme.textTertiary)
                }
                if !turn.userPrompt.isEmpty {
                    Button {
                        UIPasteboard.general.string = turn.userPrompt
                        coordinator.triggerHaptic(.light)
                        coordinator.showToast("已复制指令")
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 11.5))
                            .foregroundStyle(HubTheme.textSecondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("复制指令")
                }
            }

            if !parsed.quotes.isEmpty {
                UserQuoteCardView(quotes: parsed.quotes)
            }

            if !displayBody.isEmpty {
                let collapsed = isLongPrompt && !userPromptExpanded
                let selectionText = collapsed ? Self.collapsedPromptPreview(displayBody) : displayBody
                Text(verbatim: selectionText)
                    .font(.system(size: 14.5))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineSpacing(3.5)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if isLongPrompt {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            userPromptExpanded.toggle()
                        }
                    } label: {
                        Text(userPromptExpanded ? "收起长指令 ▴" : "展开全文（\(displayBody.count) 字）▾")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(HubTheme.accent)
                    }
                    .buttonStyle(.plain)
                }
            }

            if !turn.images.isEmpty {
                HubMessageImageGrid(
                    images: turn.images,
                    loadImage: { path in
                        await coordinator.loadAuthenticatedMediaData(path: path)
                    }
                )
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 14)
                .fill(HubTheme.accent.opacity(0.11))
                .overlay(
                    RoundedRectangle(cornerRadius: 14)
                        .stroke(HubTheme.accent.opacity(0.28), lineWidth: 1)
                )
        )
    }

    // MARK: Assistant Block (Master Reply + Routing + Dispatches + Actions)

    private var assistantBlock: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Master header
            HStack(spacing: 6) {
                Image(systemName: "sparkles")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(HubTheme.accent)
                    .fixedSize()
                Text("主 Agent · \(masterLabel)")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(minWidth: 0)
                    .layoutPriority(-1)

                if turn.masterFallbackUsed {
                    HubPillTag("已自动回退", color: HubTheme.warn, icon: "arrow.triangle.branch")
                        .fixedSize()
                }

                Spacer(minLength: 4)

                if turn.isBusy {
                    HStack(spacing: 4) {
                        ProgressView().controlSize(.mini)
                        Text(busyStatusLabel(turn.status))
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(HubTheme.accent)
                            .lineLimit(1)
                    }
                    .fixedSize()
                } else if turn.isAwaitingConfirm {
                    HubPillTag("待你确认", color: HubTheme.warn, icon: "hand.tap.fill")
                        .fixedSize()
                }
            }

            if turn.masterFallbackUsed && !turn.masterFallbackReason.isEmpty {
                Text("主控回退原因：\(turn.masterFallbackReason)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(HubTheme.warn)
            }

            // Live routing / dispatching indicator
            if turn.status == "routing" {
                busyStatusBanner("主 Agent 正在评估任务难度、实时配额与已有会话上下文，生成派活方案…")
            } else if turn.status == "dispatching" {
                busyStatusBanner("正在启动目标执行会话 / 自动恢复重试…")
            }

            // Error banner + Retry when empty dispatches
            if !turn.errorText.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .top, spacing: 7) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(HubTheme.danger)
                            .padding(.top, 1)
                        Text("调度异常：\(turn.errorText)")
                            .font(.system(size: 12.5))
                            .foregroundStyle(HubTheme.danger)
                            .textSelection(.enabled)
                    }

                    if turn.dispatches.isEmpty && !turn.userPrompt.isEmpty && !turn.isBusy {
                        Button {
                            coordinator.triggerHaptic(.medium)
                            Task {
                                await coordinator.sendAssistantMessage(explicitPrompt: turn.userPrompt)
                            }
                        } label: {
                            Label("重新派发", systemImage: "arrow.clockwise")
                                .font(.system(size: 12.5, weight: .semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(HubTheme.accent)
                        .controlSize(.small)
                        .disabled(isSendingAssistant)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 11)
                        .fill(HubTheme.danger.opacity(0.10))
                        .overlay(
                            RoundedRectangle(cornerRadius: 11)
                                .stroke(HubTheme.danger.opacity(0.28), lineWidth: 1)
                        )
                )
            }

            // Assistant Reply Bubble
            if !turn.assistantReply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                assistantReplyCard
            }

            // Routing Decision Card + Inline Plan Confirmation Form
            if let routing = turn.routing {
                routingDecisionCard(routing)
            }

            // Worker Dispatches Timeline
            ForEach(Array(turn.dispatches.enumerated()), id: \.element.id) { idx, dispatch in
                dispatchTimelineCard(
                    dispatch,
                    isLastDispatch: idx == turn.dispatches.count - 1
                )
            }

            // Turn-level Stop Button while busy
            if turn.isBusy {
                HStack {
                    Button(role: .destructive) {
                        Task {
                            isSubmittingAction = true
                            defer { isSubmittingAction = false }
                            await coordinator.stopAssistantTurn(threadId: threadId, turnId: turn.id)
                        }
                    } label: {
                        Label("停止派活", systemImage: "stop.circle.fill")
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.danger)
                    .controlSize(.small)
                    .disabled(isSubmittingAction)
                    Spacer()
                }
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 15)
                .fill(HubTheme.surface)
                .overlay(RoundedRectangle(cornerRadius: 15).stroke(HubTheme.border, lineWidth: 1))
        )
    }

    private func busyStatusLabel(_ status: String) -> String {
        switch status.lowercased() {
        case "routing": return "评估路由中"
        case "dispatching": return "启动会话中"
        case "worker_running": return "引擎执行中"
        case "verifying": return "结果验收中"
        default: return "处理中"
        }
    }

    private func busyStatusBanner(_ text: String) -> some View {
        HStack(spacing: 8) {
            ProgressView()
                .controlSize(.small)
            Text(text)
                .font(.system(size: 12.5))
                .foregroundStyle(HubTheme.textSecondary)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(HubTheme.accent.opacity(0.08))
        )
    }

    // MARK: Assistant Reply Card

    private var resolvedTurnCwd: String {
        if let dispCwd = turn.dispatches.reversed()
            .map({ $0.cwd.trimmingCharacters(in: .whitespacesAndNewlines) })
            .first(where: { !$0.isEmpty && !$0.hasPrefix("__") }) {
            return dispCwd
        }
        if let routeCwd = turn.routing?.projectCwd.trimmingCharacters(in: .whitespacesAndNewlines),
           !routeCwd.isEmpty && !routeCwd.hasPrefix("__") {
            return routeCwd
        }
        return ""
    }

    private var assistantReplyCard: some View {
        let messageId = "ast-reply:\(turn.id)"
        let turnCwd = resolvedTurnCwd
        return VStack(alignment: .leading, spacing: 8) {
            RichMarkdownView(
                text: turn.assistantReply,
                sourceLabel: "统一助手",
                messageId: messageId,
                allowPartialQuote: true,
                loadImage: { path in
                    await coordinator.loadAuthenticatedMediaData(path: path)
                },
                onQuoteReply: { item in
                    coordinator.appendAssistantQuote(roleLabel: item.sourceLabel, text: item.selectedText)
                    onFocusComposer()
                },
                onSelectionDraftChange: { onSelectionChange(messageId, $0) }
            )
            .environment(\.hubOpenArtifact) { req in
                coordinator.presentArtifactPreview(req, preferredCwd: turnCwd)
            }
            .environment(\.openURL, OpenURLAction { url in
                coordinator.handleIncomingArtifactURL(url, preferredCwd: turnCwd) ? .handled : .systemAction
            })
            .onDisappear { onSelectionChange(messageId, nil) }

            HStack(spacing: 8) {
                if !turn.masterModelUsed.isEmpty {
                    HubPillTag(
                        AssistantDisplayMeta.shortMasterModelLabel(
                            id: turn.masterModelUsed,
                            masterModels: masterModels
                        ),
                        color: turn.masterFallbackUsed ? HubTheme.warn : HubTheme.textSecondary,
                        icon: turn.masterFallbackUsed ? "arrow.triangle.branch" : "cpu"
                    )
                }
                Spacer()
                Button {
                    coordinator.appendAssistantQuote(roleLabel: "统一助手", text: turn.assistantReply)
                    onFocusComposer()
                } label: {
                    Label("引用", systemImage: "quote.bubble")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                }
                .buttonStyle(.plain)

                Button {
                    UIPasteboard.general.string = turn.assistantReply
                    coordinator.triggerHaptic(.light)
                    coordinator.showToast("已复制助手回复")
                } label: {
                    Label("复制回复", systemImage: "doc.on.doc")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(11)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(HubTheme.surfaceElevated)
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(HubTheme.border, lineWidth: 1))
        )
    }

    // MARK: Routing Decision Card

    private func routingDecisionCard(_ routing: AssistantRoutingDecision) -> some View {
        let actionMeta = AssistantDisplayMeta.routingActionMeta(routing.action)
        let diffMeta = AssistantDisplayMeta.difficultyMeta(routing.difficulty)
        let hasDetails = !routing.rationale.isEmpty
            || !routing.quotaRationale.isEmpty
            || routing.modelScoreTotal != nil
            || routing.modelScoreCapability != nil
            || routing.modelScoreCost != nil
            || !(routing.tokenPriceSummary ?? "").isEmpty
            || !routing.outcomeCriteria.isEmpty
            || !routing.guardrailAdjustments.isEmpty

        return VStack(alignment: .leading, spacing: 10) {
            // Pill row: action, difficulty, harness, projectName, model, reasoningEffort, workflow
            AssistantFlowLayout(horizontalSpacing: 6, verticalSpacing: 6) {
                HubPillTag(actionMeta.label, color: actionMeta.color, icon: actionMeta.icon)

                if !diffMeta.label.isEmpty {
                    HubPillTag(diffMeta.label, color: diffMeta.color)
                }

                if !routing.harness.isEmpty {
                    HubHarnessBadge(routing.harness)
                }

                if !routing.projectName.isEmpty {
                    HubPillTag(routing.projectName, color: HubTheme.textSecondary, icon: "folder.fill")
                }

                if !routing.model.isEmpty {
                    let cleanModel = HubTheme.cleanModelDisplayLabel(
                        routing.model,
                        options: coordinator.resolvedModelOptions(for: routing.harness)
                    )
                    HubPillTag(cleanModel, color: HubTheme.textPrimary, icon: "cpu")
                }

                if !routing.reasoningEffort.isEmpty {
                    HubPillTag("推理：\(routing.reasoningEffort)", color: HubTheme.accent, icon: "dial.medium")
                }

                if !routing.workflow.isEmpty {
                    HubPillTag(
                        AssistantDisplayMeta.workflowLabel(routing.workflow),
                        color: Color(red: 0.66, green: 0.44, blue: 0.98),
                        icon: "flowchart.fill"
                    )
                }
            }

            // Context-hit banner when continuing an existing session
            if routing.action == "continue_session" && !routing.targetSessionId.isEmpty {
                HStack(alignment: .center, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("命中已有上下文：\(routing.targetSessionTitle.isEmpty ? routing.targetSessionId : routing.targetSessionTitle)")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                            .lineLimit(2)
                        if !routing.contextMatchReason.isEmpty {
                            Text(routing.contextMatchReason)
                                .font(.system(size: 11.5))
                                .foregroundStyle(HubTheme.textSecondary)
                                .lineLimit(2)
                        }
                    }
                    Spacer(minLength: 4)
                    Button {
                        coordinator.triggerHaptic(.light)
                        Task {
                            await coordinator.jumpToSessionFromAnywhere(
                                harness: routing.harness,
                                sessionId: routing.targetSessionId,
                                title: routing.targetSessionTitle
                            )
                        }
                    } label: {
                        Text("查看原会话 ↗")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(HubTheme.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(
                                Capsule()
                                    .fill(HubTheme.accent.opacity(0.14))
                                    .overlay(Capsule().stroke(HubTheme.accent.opacity(0.32), lineWidth: 1))
                            )
                    }
                    .buttonStyle(.plain)
                }
                .padding(9)
                .background(
                    RoundedRectangle(cornerRadius: 10)
                        .fill(HubTheme.accent.opacity(0.08))
                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(HubTheme.accent.opacity(0.22), lineWidth: 1))
                )
            }

            // Collapsible DisclosureGroup: rationale, quotaRationale, modelScore, outcomeCriteria, guardrailAdjustments
            if hasDetails {
                DisclosureGroup(isExpanded: $routeDetailsExpanded) {
                    VStack(alignment: .leading, spacing: 9) {
                        if !routing.rationale.isEmpty {
                            routingDetailBlock(title: "选型依据", body: routing.rationale)
                        }

                        if !routing.quotaRationale.isEmpty {
                            routingDetailBlock(title: "Token 与配额协同", body: routing.quotaRationale)
                        }

                        if let scoreSummary = formatRoutingScoreLine(routing) {
                            routingDetailBlock(title: "本轮模型评分", body: scoreSummary)
                        }

                        if !routing.outcomeCriteria.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("验收标准")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(HubTheme.textSecondary)
                                ForEach(Array(routing.outcomeCriteria.enumerated()), id: \.offset) { _, criterion in
                                    HStack(alignment: .top, spacing: 6) {
                                        Text("•")
                                            .font(.system(size: 12, weight: .bold))
                                            .foregroundStyle(HubTheme.accent)
                                        Text(criterion)
                                            .font(.system(size: 12))
                                            .foregroundStyle(HubTheme.textPrimary)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                            }
                            .padding(9)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(RoundedRectangle(cornerRadius: 9).fill(HubTheme.surfaceSubtle))
                        }

                        if !routing.guardrailAdjustments.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                Label("能力底线护栏已自动修正", systemImage: "shield.lefthalf.filled.badge.checkmark")
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(HubTheme.warn)
                                ForEach(Array(routing.guardrailAdjustments.enumerated()), id: \.offset) { _, adj in
                                    HStack(alignment: .top, spacing: 5) {
                                        Text("•")
                                            .font(.system(size: 11.5, weight: .bold))
                                            .foregroundStyle(HubTheme.warn)
                                        Text(adj)
                                            .font(.system(size: 12))
                                            .foregroundStyle(HubTheme.textPrimary)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                            }
                            .padding(9)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 9)
                                    .fill(HubTheme.warn.opacity(0.11))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 9)
                                            .stroke(HubTheme.warn.opacity(0.28), lineWidth: 1)
                                    )
                            )
                        }
                    }
                    .padding(.top, 8)
                } label: {
                    HStack(spacing: 6) {
                        Text("调度依据与验收标准")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                        if !routing.guardrailAdjustments.isEmpty {
                            HubPillTag("护栏 \(routing.guardrailAdjustments.count)", color: HubTheme.warn)
                        }
                    }
                }
                .tint(HubTheme.accent)
            }

            // Inline Plan-Mode Confirmation Override Form (exact status == "awaiting_confirm")
            if turn.isAwaitingConfirm {
                AssistantOverrideFormView(
                    coordinator: coordinator,
                    hasImages: !turn.images.isEmpty,
                    initialHarness: routing.harness.isEmpty ? "codex" : routing.harness,
                    initialProjectCwd: routing.projectCwd,
                    initialAgentId: routing.agentId.isEmpty ? "main" : routing.agentId,
                    initialModel: routing.model,
                    initialEffort: routing.reasoningEffort,
                    submitTitle: "确认并派发",
                    submitIcon: "checkmark.circle.fill",
                    onSubmit: { overrides in
                        await coordinator.confirmAssistantTurn(
                            threadId: threadId,
                            turnId: turn.id,
                            overrides: overrides
                        )
                    }
                )
                .id("confirm-form-\(turn.id)")
            }
        }
        .padding(11)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(HubTheme.surfaceElevated)
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(HubTheme.border, lineWidth: 1))
        )
    }

    private func routingDetailBlock(title: String, body: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(HubTheme.textSecondary)
            Text(body)
                .font(.system(size: 12))
                .foregroundStyle(HubTheme.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        }
        .padding(9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 9).fill(HubTheme.surfaceSubtle))
    }

    private func formatRoutingScoreLine(_ routing: AssistantRoutingDecision) -> String? {
        var parts: [String] = []
        if !routing.model.isEmpty {
            let clean = HubTheme.cleanModelDisplayLabel(
                routing.model,
                options: coordinator.resolvedModelOptions(for: routing.harness)
            )
            if clean != routing.model {
                parts.append("ID \(routing.model)")
            }
        }
        if let total = routing.modelScoreTotal {
            parts.append("综合 \(String(format: "%.1f", total))")
        }
        if let cap = routing.modelScoreCapability {
            parts.append("能力 \(String(format: "%.1f", cap))")
        }
        if let cost = routing.modelScoreCost {
            parts.append("成本分 \(String(format: "%.1f", cost))")
        }
        if let price = routing.tokenPriceSummary, !price.isEmpty {
            parts.append(price)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    // MARK: Worker Dispatches Timeline Card

    private func dispatchTimelineCard(
        _ dispatch: AssistantDispatchSummary,
        isLastDispatch: Bool
    ) -> some View {
        let liveSession: HubSessionSummary? = (isLastDispatch && isLatestTurn)
            ? (latestLiveSession?.harness == dispatch.harness && latestLiveSession?.sessionId == dispatch.sessionId ? latestLiveSession : nil)
            : nil
        let effectiveRunning = dispatch.isRunning
            || (isLastDispatch && isLatestTurn && (dispatch.liveSessionStatus == "running" || liveSession?.isRunning == true))
        let effectiveWaiting = dispatch.status == "waiting_input"
            || dispatch.liveSessionStatus == "waiting_input"
            || (isLastDispatch && isLatestTurn && liveSession?.isWaitingInput == true)
        let hasValidSession = !dispatch.sessionId.isEmpty && !dispatch.sessionId.hasPrefix("pending")

        let prefixBadge: (text: String, color: Color) = {
            if !dispatch.infraRecoveryReason.isEmpty {
                return ("🔄 自动恢复 #\(dispatch.attempt)", HubTheme.warn)
            }
            if dispatch.repairContinuation {
                return ("🔁 自动补齐 #\(dispatch.attempt)", HubTheme.accent)
            }
            if dispatch.escalatedFromAttempt != nil {
                return ("⚡ 升级 #\(dispatch.attempt)", Color(red: 0.66, green: 0.44, blue: 0.98))
            }
            return ("派活 #\(dispatch.attempt)", HubTheme.textSecondary)
        }()

        let statusChip: (text: String, color: Color) = {
            if effectiveWaiting {
                return ("等待回复确认", HubTheme.warn)
            }
            if effectiveRunning {
                let elapsed = AssistantDisplayMeta.formatElapsed(startMs: dispatch.startedAtMs)
                return (elapsed.isEmpty ? "运行中" : "运行中 · \(elapsed)", HubTheme.accent)
            }
            if dispatch.status == "completed" {
                let elapsed = AssistantDisplayMeta.formatElapsed(startMs: dispatch.startedAtMs, endMs: dispatch.finishedAtMs)
                let emptyOut = dispatch.replyPreview.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && dispatch.replyImagesCount == 0
                if emptyOut {
                    return (elapsed.isEmpty ? "空回复" : "空回复 · \(elapsed)", HubTheme.warn)
                }
                return (elapsed.isEmpty ? "已完成" : "已完成 · \(elapsed)", HubTheme.ok)
            }
            if dispatch.status == "interrupted" {
                return ("已手动停止", HubTheme.textSecondary)
            }
            return ("执行出错", HubTheme.danger)
        }()

        let liveProgress = (!dispatch.progressText.isEmpty ? dispatch.progressText : (liveSession?.progressText ?? ""))

        return VStack(alignment: .leading, spacing: 9) {
            // Header row
            HStack(alignment: .center, spacing: 6) {
                HubPillTag(prefixBadge.text, color: prefixBadge.color)
                HubHarnessBadge(dispatch.harness)
                Spacer(minLength: 4)
                HStack(spacing: 4) {
                    if effectiveRunning {
                        ProgressView().controlSize(.mini)
                    }
                    HubPillTag(statusChip.text, color: statusChip.color)
                }
            }

            // Session title & jump button
            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(dispatch.sessionTitle.isEmpty ? (dispatch.sessionId.isEmpty ? "子会话" : dispatch.sessionId) : dispatch.sessionTitle)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .lineLimit(2)
                }
                Spacer(minLength: 4)

                if hasValidSession {
                    Button {
                        coordinator.triggerHaptic(.light)
                        Task {
                            await coordinator.jumpToSessionFromAnywhere(
                                harness: dispatch.harness,
                                sessionId: dispatch.sessionId,
                                title: dispatch.sessionTitle
                            )
                        }
                    } label: {
                        Text(effectiveWaiting ? "去回复确认 ↗" : "打开原会话 ↗")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(effectiveWaiting ? Color.white : HubTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5.5)
                            .background(
                                Capsule()
                                    .fill(effectiveWaiting ? HubTheme.warn : HubTheme.accent.opacity(0.14))
                                    .overlay(
                                        Capsule().stroke(
                                            effectiveWaiting ? HubTheme.warn : HubTheme.accent.opacity(0.32),
                                            lineWidth: 1
                                        )
                                    )
                            )
                    }
                    .buttonStyle(.plain)
                }
            }

            // Metadata pills: project, model, effort, escalation reason
            if !dispatch.projectName.isEmpty || !dispatch.model.isEmpty || !dispatch.reasoningEffort.isEmpty || !dispatch.escalationReason.isEmpty {
                AssistantFlowLayout(horizontalSpacing: 6, verticalSpacing: 5) {
                    if !dispatch.projectName.isEmpty {
                        HubPillTag(dispatch.projectName, color: HubTheme.textSecondary, icon: "folder.fill")
                    }
                    if !dispatch.model.isEmpty {
                        let cleanModel = HubTheme.cleanModelDisplayLabel(
                            dispatch.model,
                            options: coordinator.resolvedModelOptions(for: dispatch.harness)
                        )
                        HubPillTag(cleanModel, color: HubTheme.textPrimary, icon: "cpu")
                    }
                    if !dispatch.reasoningEffort.isEmpty {
                        HubPillTag("推理：\(dispatch.reasoningEffort)", color: HubTheme.accent)
                    }
                    if !dispatch.escalationReason.isEmpty {
                        HubPillTag("原因：\(dispatch.escalationReason)", color: HubTheme.warn)
                    }
                }
            }

            // Live progress & latest tool
            if effectiveRunning || !liveProgress.isEmpty || !dispatch.latestTool.isEmpty {
                HStack(spacing: 6) {
                    if effectiveRunning {
                        Circle()
                            .fill(HubTheme.accent)
                            .frame(width: 6, height: 6)
                    }
                    Text(liveProgress.isEmpty ? "正在执行…" : liveProgress)
                        .font(.system(size: 12))
                        .foregroundStyle(HubTheme.textSecondary)
                        .lineLimit(3)
                    Spacer(minLength: 4)
                    if !dispatch.latestTool.isEmpty {
                        HubPillTag(dispatch.latestTool, color: HubTheme.accent, icon: "wrench.and.screwdriver")
                    }
                }
            }

            if !dispatch.errorText.isEmpty {
                Text("执行错误：\(dispatch.errorText)")
                    .font(.system(size: 12))
                    .foregroundStyle(HubTheme.danger)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 8).fill(HubTheme.danger.opacity(0.10)))
            }

            // Expandable replyPreview via RichMarkdownView
            if !dispatch.replyPreview.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                AssistantDispatchReplyDisclosure(
                    coordinator: coordinator,
                    turnId: turn.id,
                    dispatch: dispatch,
                    isStreaming: effectiveRunning,
                    defaultExpanded: isLastDispatch,
                    onFocusComposer: onFocusComposer,
                    onSelectionChange: onSelectionChange
                )
            } else if dispatch.status == "completed" && !effectiveRunning && !effectiveWaiting && dispatch.replyImagesCount == 0 {
                Text("子会话已结束但未输出正文内容")
                    .font(.system(size: 12))
                    .foregroundStyle(HubTheme.warn)
                    .padding(.vertical, 2)
            }

            if dispatch.replyImagesCount > 0 {
                HubPillTag(
                    "包含 \(dispatch.replyImagesCount) 张输出图片（点打开原会话查看）",
                    color: HubTheme.accent,
                    icon: "photo.on.rectangle"
                )
            }

            // Verifying state
            if dispatch.acceptance == nil && turn.status == "verifying" && isLastDispatch {
                busyStatusBanner("子会话已结束，主 Agent 正在对照验收标准核验结果…")
            }

            // Acceptance & 4-Row Repair Evidence Card + Action Buttons
            if let acc = dispatch.acceptance {
                acceptanceCard(acc, dispatch: dispatch, isLastDispatch: isLastDispatch)
            } else if isLastDispatch && !turn.isBusy {
                latestDispatchActionsRow(dispatch: dispatch, acceptance: nil)
            }
        }
        .padding(11)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(HubTheme.surfaceElevated)
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(HubTheme.border, lineWidth: 1))
        )
    }

    // MARK: Acceptance & 4-Row Repair Evidence Card

    private func acceptanceCard(
        _ acc: AssistantAcceptance,
        dispatch: AssistantDispatchSummary,
        isLastDispatch: Bool
    ) -> some View {
        let verdict = AssistantDisplayMeta.acceptanceVerdictMeta(dispatch: dispatch, acceptance: acc)
        let evidenceRows = acc.repairEvidence?.orderedRows ?? []

        return VStack(alignment: .leading, spacing: 9) {
            // Verdict header + verifier model + copy button
            HStack(spacing: 6) {
                HubPillTag(verdict.label, color: verdict.color, icon: verdict.icon)
                if !acc.verifierModel.isEmpty {
                    HubPillTag(
                        "验收：\(AssistantDisplayMeta.shortMasterModelLabel(id: acc.verifierModel, masterModels: masterModels))",
                        color: HubTheme.textSecondary
                    )
                }
                Spacer(minLength: 4)
                Button {
                    UIPasteboard.general.string = AssistantDisplayMeta.formatAcceptanceForCopy(acc)
                    coordinator.triggerHaptic(.light)
                    coordinator.showToast("已复制验收结论")
                } label: {
                    Label("复制验收", systemImage: "doc.on.doc")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                }
                .buttonStyle(.plain)
            }

            // Cutover receipt/summary badge
            if let cutover = acc.cutoverSummary, !cutover.isEmpty {
                HubPillTag(
                    "生产切换：\(cutover)",
                    color: acc.hasCutoverReceipt ? HubTheme.ok : HubTheme.warn,
                    icon: acc.hasCutoverReceipt ? "checkmark.shield.fill" : "clock.arrow.2.circlepath"
                )
            }

            // Acceptance summary
            if !acc.summary.isEmpty {
                Text(acc.summary)
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            // Unmet gaps list
            if !acc.unmetGaps.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("未满足项")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(HubTheme.danger)
                    ForEach(Array(acc.unmetGaps.enumerated()), id: \.offset) { _, gap in
                        HStack(alignment: .top, spacing: 5) {
                            Text("•")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(HubTheme.danger)
                            Text(gap)
                                .font(.system(size: 12))
                                .foregroundStyle(HubTheme.textPrimary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 8).fill(HubTheme.danger.opacity(0.08)))
            }

            // 4-Row Repair Evidence (实际改动, 同类路径排查, 针对性测试, 正常入口读回)
            if !evidenceRows.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("修复四要素证据")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(HubTheme.textSecondary)

                    VStack(spacing: 5) {
                        ForEach(evidenceRows) { row in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(row.label)
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(HubTheme.accent)
                                Text(row.value)
                                    .font(.system(size: 12))
                                    .foregroundStyle(HubTheme.textPrimary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(RoundedRectangle(cornerRadius: 8).fill(HubTheme.surface))
                        }
                    }
                }
            }

            // Action buttons on latest inactive dispatch
            if isLastDispatch && !turn.isBusy {
                latestDispatchActionsRow(dispatch: dispatch, acceptance: acc)
            }
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: 11)
                .fill(verdict.color.opacity(0.07))
                .overlay(
                    RoundedRectangle(cornerRadius: 11)
                        .stroke(verdict.color.opacity(0.26), lineWidth: 1)
                )
        )
    }

    // MARK: Latest Inactive Dispatch Action Buttons & Custom Escalation Form

    @ViewBuilder
    private func latestDispatchActionsRow(
        dispatch: AssistantDispatchSummary,
        acceptance: AssistantAcceptance?
    ) -> some View {
        let outcome = dispatch.outcome
        let isSatisfied = outcome == "completed" || outcome == "awaiting_cutover"
        let suggestedPlan: AssistantEscalationPlan? = {
            guard !isSatisfied,
                  outcome != "interrupted",
                  outcome != "needs_review",
                  let acc = acceptance,
                  acc.shouldEscalate,
                  let plan = acc.escalationPlan else { return nil }
            return plan
        }()
        let canContinuePartial = outcome == "partial"
            && dispatch.status == "completed"
            && !dispatch.sessionId.isEmpty
            && !dispatch.sessionId.hasPrefix("pending")

        VStack(alignment: .leading, spacing: 8) {
            if let plan = suggestedPlan {
                VStack(alignment: .leading, spacing: 3) {
                    let cleanPlanModel = plan.model.isEmpty
                        ? ""
                        : HubTheme.cleanModelDisplayLabel(
                            plan.model,
                            options: coordinator.resolvedModelOptions(for: plan.harness)
                        )
                    let targetSummary = [
                        HubTheme.harnessTitle(plan.harness),
                        plan.projectName.isEmpty ? plan.projectCwd : plan.projectName,
                        cleanPlanModel,
                        plan.reasoningEffort.isEmpty ? "" : "(\(plan.reasoningEffort))",
                    ]
                    .filter { !$0.isEmpty }
                    .joined(separator: " · ")

                    Text("建议升级方案：\(targetSummary)")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                    if !plan.reason.isEmpty {
                        Text(plan.reason)
                            .font(.system(size: 11.5))
                            .foregroundStyle(HubTheme.textSecondary)
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 8).fill(HubTheme.surface))
            }

            AssistantFlowLayout(horizontalSpacing: 7, verticalSpacing: 7) {
                if canContinuePartial {
                    Button {
                        Task {
                            isSubmittingAction = true
                            defer { isSubmittingAction = false }
                            let overrides = AssistantTurnOverrides(
                                harness: dispatch.harness,
                                projectCwd: dispatch.cwd.isEmpty ? nil : dispatch.cwd,
                                agentId: dispatch.agentId.isEmpty ? nil : dispatch.agentId,
                                model: dispatch.model.isEmpty ? nil : dispatch.model,
                                reasoningEffort: dispatch.reasoningEffort.isEmpty ? nil : dispatch.reasoningEffort,
                                reason: "在同一原生会话继续补齐未满足的验收项"
                            )
                            await coordinator.escalateAssistantTurn(
                                threadId: threadId,
                                turnId: turn.id,
                                overrides: overrides
                            )
                        }
                    } label: {
                        Label("在原会话手动补跑", systemImage: "arrow.triangle.2.circlepath")
                            .font(.system(size: 12, weight: .semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.accent)
                    .controlSize(.small)
                    .disabled(isSubmittingAction)
                }

                if suggestedPlan != nil {
                    Button {
                        Task {
                            isSubmittingAction = true
                            defer { isSubmittingAction = false }
                            await coordinator.escalateAssistantTurn(
                                threadId: threadId,
                                turnId: turn.id,
                                overrides: AssistantTurnOverrides()
                            )
                        }
                    } label: {
                        Text("⚡ 按建议升级重试")
                            .font(.system(size: 12, weight: .semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(canContinuePartial ? HubTheme.warn : HubTheme.accent)
                    .controlSize(.small)
                    .disabled(isSubmittingAction)
                }

                Button {
                    coordinator.triggerHaptic(.light)
                    withAnimation(.easeInOut(duration: 0.2)) {
                        showCustomEscalateForm.toggle()
                    }
                } label: {
                    Text(showCustomEscalateForm ? "收起自定义方案" : (isSatisfied ? "仍不满意 · 自定义方案" : "自定义方案"))
                        .font(.system(size: 12, weight: .medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isSubmittingAction)

                Button {
                    Task {
                        isSubmittingAction = true
                        defer { isSubmittingAction = false }
                        await coordinator.reverifyAssistantTurn(
                            threadId: threadId,
                            turnId: turn.id,
                            allowAutoEscalate: false
                        )
                    }
                } label: {
                    if isSubmittingAction {
                        HStack(spacing: 5) {
                            ProgressView()
                                .controlSize(.mini)
                            Text("验收中…")
                                .font(.system(size: 12, weight: .medium))
                        }
                    } else {
                        Label("重新验收", systemImage: "checkmark.arrow.trianglehead.counterclockwise")
                            .font(.system(size: 12, weight: .medium))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isSubmittingAction)
            }

            if showCustomEscalateForm {
                AssistantOverrideFormView(
                    coordinator: coordinator,
                    hasImages: !turn.images.isEmpty,
                    initialHarness: suggestedPlan?.harness.isEmpty == false
                        ? suggestedPlan!.harness
                        : (dispatch.harness.isEmpty ? "codex" : dispatch.harness),
                    initialProjectCwd: suggestedPlan?.projectCwd.isEmpty == false
                        ? suggestedPlan!.projectCwd
                        : dispatch.cwd,
                    initialAgentId: suggestedPlan?.agentId.isEmpty == false
                        ? suggestedPlan!.agentId
                        : (dispatch.agentId.isEmpty ? "main" : dispatch.agentId),
                    initialModel: suggestedPlan?.model.isEmpty == false
                        ? suggestedPlan!.model
                        : dispatch.model,
                    initialEffort: suggestedPlan?.reasoningEffort.isEmpty == false
                        ? suggestedPlan!.reasoningEffort
                        : (isSatisfied ? "xhigh" : "high"),
                    submitTitle: "按自定义方案派活重试",
                    submitIcon: "bolt.circle.fill",
                    onSubmit: { overrides in
                        await coordinator.escalateAssistantTurn(
                            threadId: threadId,
                            turnId: turn.id,
                            overrides: overrides
                        )
                        showCustomEscalateForm = false
                    }
                )
                .id("escalate-form-\(turn.id)-\(dispatch.attempt)")
            }
        }
    }
}

// MARK: - Expandable Dispatch Output Preview

private struct AssistantDispatchReplyDisclosure: View {
    let coordinator: AppCoordinator
    let turnId: String
    let dispatch: AssistantDispatchSummary
    let isStreaming: Bool
    let onFocusComposer: () -> Void
    let onSelectionChange: (String, QuoteReplyItem?) -> Void

    @State private var isExpanded: Bool

    init(
        coordinator: AppCoordinator,
        turnId: String,
        dispatch: AssistantDispatchSummary,
        isStreaming: Bool,
        defaultExpanded: Bool,
        onFocusComposer: @escaping () -> Void,
        onSelectionChange: @escaping (String, QuoteReplyItem?) -> Void
    ) {
        self.coordinator = coordinator
        self.turnId = turnId
        self.dispatch = dispatch
        self.isStreaming = isStreaming
        self.onFocusComposer = onFocusComposer
        self.onSelectionChange = onSelectionChange
        self._isExpanded = State(initialValue: defaultExpanded)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                isExpanded.toggle()
            } label: {
                HStack(spacing: 6) {
                    Text("子会话输出预览")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(HubTheme.textSecondary)
                    Spacer()
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10.5, weight: .bold))
                        .foregroundStyle(HubTheme.textTertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                let messageId = "ast-dispatch:\(turnId):\(dispatch.attempt)"
                let dispatchCwd = dispatch.cwd
                VStack(alignment: .leading, spacing: 8) {
                    RichMarkdownView(
                        text: dispatch.replyPreview,
                        sourceLabel: "子会话 #\(dispatch.attempt)",
                        messageId: messageId,
                        allowPartialQuote: true,
                        isStreaming: isStreaming,
                        loadImage: { path in
                            await coordinator.loadAuthenticatedMediaData(path: path)
                        },
                        onQuoteReply: { item in
                            coordinator.appendAssistantQuote(roleLabel: item.sourceLabel, text: item.selectedText)
                            onFocusComposer()
                        },
                        onSelectionDraftChange: { onSelectionChange(messageId, $0) }
                    )
                    .environment(\.hubOpenArtifact) { req in
                        coordinator.presentArtifactPreview(req, preferredCwd: dispatchCwd)
                    }
                    .environment(\.openURL, OpenURLAction { url in
                        coordinator.handleIncomingArtifactURL(url, preferredCwd: dispatchCwd) ? .handled : .systemAction
                    })
                    .onDisappear { onSelectionChange(messageId, nil) }

                    HStack(spacing: 10) {
                        Spacer()
                        Button {
                            coordinator.appendAssistantQuote(roleLabel: "子会话 #\(dispatch.attempt)", text: dispatch.replyPreview)
                            onFocusComposer()
                        } label: {
                            Label("引用", systemImage: "quote.bubble")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                        .buttonStyle(.plain)

                        Button {
                            UIPasteboard.general.string = dispatch.replyPreview
                            coordinator.triggerHaptic(.light)
                            coordinator.showToast("已复制子会话输出")
                        } label: {
                            Label("复制输出", systemImage: "doc.on.doc")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(9)
                .background(
                    RoundedRectangle(cornerRadius: 10)
                        .fill(HubTheme.surface)
                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(HubTheme.border, lineWidth: 1))
                )
            }
        }
    }
}

// MARK: - Reusable 4-Picker Cascading Override Form (Plan Confirm & Custom Escalation)

private struct AssistantOverrideFormView: View {
    @ObservedObject var coordinator: AppCoordinator
    let hasImages: Bool
    let submitTitle: String
    let submitIcon: String
    let onSubmit: (AssistantTurnOverrides) async -> Void
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var selectedHarness: String
    @State private var selectedProject: String
    @State private var selectedModel: String
    @State private var selectedEffort: String
    @State private var isSubmitting: Bool = false

    init(
        coordinator: AppCoordinator,
        hasImages: Bool,
        initialHarness: String,
        initialProjectCwd: String,
        initialAgentId: String,
        initialModel: String,
        initialEffort: String,
        submitTitle: String,
        submitIcon: String,
        onSubmit: @escaping (AssistantTurnOverrides) async -> Void
    ) {
        self.coordinator = coordinator
        self.hasImages = hasImages
        self.submitTitle = submitTitle
        self.submitIcon = submitIcon
        self.onSubmit = onSubmit

        let choices = Self.computeHarnessChoices(coordinator: coordinator, hasImages: hasImages)
        let validHarness: String
        if choices.contains(initialHarness) {
            validHarness = initialHarness
        } else {
            validHarness = choices.first ?? initialHarness
        }
        let initialProj = validHarness == "openclaw"
            ? (initialAgentId.isEmpty ? "main" : initialAgentId)
            : initialProjectCwd

        self._selectedHarness = State(initialValue: validHarness)
        self._selectedProject = State(initialValue: initialProj)
        self._selectedModel = State(initialValue: initialModel)
        self._selectedEffort = State(initialValue: initialEffort)
    }

    private static func computeHarnessChoices(coordinator: AppCoordinator, hasImages: Bool) -> [String] {
        if hasImages {
            let explicit = coordinator.assistantState.imageHarnesses
            let candidates: [String]
            if !explicit.isEmpty {
                candidates = explicit
            } else {
                candidates = AssistantDisplayMeta.orderedHarnesses.filter {
                    coordinator.capabilities[$0]?.supportsImageInput == true
                }
            }
            return candidates.filter { coordinator.assistantState.harnessOnline[$0] != false }
        }
        return AssistantDisplayMeta.orderedHarnesses
    }

    private var harnessChoices: [String] {
        Self.computeHarnessChoices(coordinator: coordinator, hasImages: hasImages)
    }

    private var projectOptions: [(value: String, label: String)] {
        var opts = rawProjectOptions(for: selectedHarness)
        if !selectedProject.isEmpty && !opts.contains(where: { $0.value == selectedProject }) {
            let display: String
            if selectedHarness == "openclaw" {
                display = selectedProject
            } else {
                let short = (selectedProject as NSString).lastPathComponent
                display = short.isEmpty ? selectedProject : short
            }
            opts.insert((selectedProject, display), at: 0)
        }
        if opts.isEmpty {
            opts.append((selectedHarness == "openclaw" ? "main" : "", selectedHarness == "openclaw" ? "main" : "默认工作空间"))
        }
        return opts
    }

    private func rawProjectOptions(for harness: String) -> [(value: String, label: String)] {
        if harness == "openclaw" {
            let opts = coordinator.openclawAgents.map { ($0.id, $0.name.isEmpty ? $0.id : $0.name) }
            return opts.isEmpty ? [("main", "main")] : opts
        }
        var seen: Set<String> = []
        var opts: [(String, String)] = []
        let primary = harness == "codex" && !coordinator.codexProjects.isEmpty
            ? coordinator.codexProjects
            : coordinator.workspaces
        for ws in primary.prefix(35) {
            if seen.insert(ws.path).inserted {
                opts.append((ws.path, ws.name.isEmpty ? ws.path : ws.name))
            }
        }
        return opts
    }

    private var modelOptions: [HubModelOption] {
        var list = rawModelOptions(for: selectedHarness)
        if !selectedModel.isEmpty && !list.contains(where: { $0.id == selectedModel }) {
            list.insert(
                HubModelOption(
                    id: selectedModel,
                    label: HubTheme.cleanModelDisplayLabel(selectedModel)
                ),
                at: 0
            )
        }
        if list.isEmpty {
            list.append(HubModelOption(id: "", label: "默认模型"))
        }
        return list
    }

    private func rawModelOptions(for harness: String) -> [HubModelOption] {
        coordinator.resolvedModelOptions(for: harness)
    }

    private var effortOptions: [(value: String, label: String)] {
        let efforts = rawEfforts(for: selectedHarness, modelId: selectedModel)
        if efforts.isEmpty {
            return [("", "随模式自动")]
        }
        var opts = efforts.map { ($0, $0) }
        if !selectedEffort.isEmpty && !efforts.contains(selectedEffort) {
            opts.insert((selectedEffort, selectedEffort), at: 0)
        }
        return opts
    }

    private func rawEfforts(for harness: String, modelId: String) -> [String] {
        let modelObj = rawModelOptions(for: harness).first(where: { $0.id == modelId })
        if let modelEfforts = modelObj?.efforts, !modelEfforts.isEmpty {
            return modelEfforts
        }
        return coordinator.capabilities[harness]?.efforts ?? []
    }

    private var selectedProjectDisplayLabel: String {
        if let matched = projectOptions.first(where: { $0.value == selectedProject }) {
            return matched.label
        }
        if selectedProject.isEmpty {
            return selectedHarness == "openclaw" ? "main" : "默认工作空间"
        }
        let leaf = (selectedProject as NSString).lastPathComponent
        return leaf.isEmpty ? selectedProject : leaf
    }

    private var selectedModelDisplayLabel: String {
        if selectedModel.isEmpty {
            if let def = coordinator.capabilities[selectedHarness]?.defaultModel, !def.isEmpty {
                return "默认 · \(HubTheme.cleanModelDisplayLabel(def, options: modelOptions))"
            }
            return "默认模型"
        }
        return HubTheme.cleanModelDisplayLabel(selectedModel, options: modelOptions)
    }

    private var selectedEffortDisplayLabel: String {
        if let matched = effortOptions.first(where: { $0.value == selectedEffort }) {
            return matched.label
        }
        return selectedEffort.isEmpty ? "随模式自动" : selectedEffort
    }

    private var harnessMenuField: some View {
        overrideMenuField(
            title: "目标引擎",
            selectedText: HubTheme.harnessTitle(selectedHarness)
        ) {
            ForEach(harnessChoices, id: \.self) { h in
                Button {
                    selectedHarness = h
                } label: {
                    if selectedHarness == h {
                        Label(HubTheme.harnessTitle(h), systemImage: "checkmark")
                    } else {
                        Text(HubTheme.harnessTitle(h))
                    }
                }
            }
        }
    }

    private var projectMenuField: some View {
        overrideMenuField(
            title: selectedHarness == "openclaw" ? "OpenClaw Agent" : "项目目录",
            selectedText: selectedProjectDisplayLabel
        ) {
            ForEach(projectOptions, id: \.value) { opt in
                Button {
                    selectedProject = opt.value
                } label: {
                    if selectedProject == opt.value {
                        Label(opt.label, systemImage: "checkmark")
                    } else {
                        Text(opt.label)
                    }
                }
            }
        }
    }

    private var modelMenuField: some View {
        overrideMenuField(
            title: "执行模型",
            selectedText: selectedModelDisplayLabel
        ) {
            ForEach(modelOptions) { m in
                let cleanTitle = m.id.isEmpty ? m.label : HubTheme.cleanModelDisplayLabel(m.id, options: [m])
                let suffix = m.quotaText.isEmpty ? "" : " · \(m.quotaText)"
                Button {
                    selectedModel = m.id
                } label: {
                    if selectedModel == m.id {
                        Label("\(cleanTitle)\(suffix)", systemImage: "checkmark")
                    } else {
                        Text("\(cleanTitle)\(suffix)")
                    }
                }
            }
        }
    }

    private var effortMenuField: some View {
        overrideMenuField(
            title: "推理复杂度",
            selectedText: selectedEffortDisplayLabel
        ) {
            ForEach(effortOptions, id: \.value) { opt in
                Button {
                    selectedEffort = opt.value
                } label: {
                    if selectedEffort == opt.value {
                        Label(opt.label, systemImage: "checkmark")
                    } else {
                        Text(opt.label)
                    }
                }
            }
        }
    }

    var body: some View {
        if harnessChoices.isEmpty {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(HubTheme.warn)
                Text("当前没有可接收图片的在线执行引擎。")
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.warn)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 10).fill(HubTheme.warn.opacity(0.12)))
        } else {
            VStack(alignment: .leading, spacing: 10) {
                if horizontalSizeClass == .regular {
                    LazyVGrid(
                        columns: [
                            GridItem(.flexible(), spacing: 8),
                            GridItem(.flexible(), spacing: 8),
                        ],
                        spacing: 8
                    ) {
                        harnessMenuField
                        projectMenuField
                        modelMenuField
                        effortMenuField
                    }
                } else {
                    VStack(spacing: 8) {
                        HStack(spacing: 8) {
                            harnessMenuField
                            effortMenuField
                        }
                        projectMenuField
                        modelMenuField
                    }
                }

                Button {
                    Task {
                        isSubmitting = true
                        defer { isSubmitting = false }
                        let overrides = AssistantTurnOverrides(
                            harness: selectedHarness,
                            projectCwd: selectedHarness == "openclaw" ? nil : (selectedProject.isEmpty ? nil : selectedProject),
                            agentId: selectedHarness == "openclaw" ? (selectedProject.isEmpty ? nil : selectedProject) : nil,
                            model: selectedModel.isEmpty ? nil : selectedModel,
                            reasoningEffort: selectedEffort.isEmpty ? nil : selectedEffort
                        )
                        await onSubmit(overrides)
                    }
                } label: {
                    HStack(spacing: 6) {
                        if isSubmitting {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: submitIcon)
                        }
                        Text(submitTitle)
                            .font(.system(size: 13.5, weight: .semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 4)
                }
                .buttonStyle(.borderedProminent)
                .tint(HubTheme.accent)
                .disabled(isSubmitting)
            }
            .padding(10)
            .background(
                RoundedRectangle(cornerRadius: 11)
                    .fill(HubTheme.surface)
                    .overlay(RoundedRectangle(cornerRadius: 11).stroke(HubTheme.accent.opacity(0.32), lineWidth: 1))
            )
            .onAppear {
                reconcileAllSelections(preserveExisting: true)
            }
            .task(id: selectedHarness) {
                await coordinator.ensureModelsLoaded(for: selectedHarness)
                reconcileAllSelections(preserveExisting: true)
            }
            .onChange(of: selectedHarness) { _, _ in
                reconcileAllSelections(preserveExisting: false)
            }
            .onChange(of: selectedModel) { _, _ in
                reconcileEffortSelection()
            }
        }
    }

    private func overrideMenuField<MenuItems: View>(
        title: String,
        selectedText: String,
        @ViewBuilder items: () -> MenuItems
    ) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(HubTheme.textSecondary)
                .lineLimit(1)
            Menu {
                items()
            } label: {
                HStack(spacing: 4) {
                    Text(selectedText)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(HubTheme.textTertiary)
                        .fixedSize()
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6.5)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(HubTheme.surfaceSubtle)
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(HubTheme.border, lineWidth: 1))
                )
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            .buttonStyle(.plain)
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
    }

    private func reconcileAllSelections(preserveExisting: Bool) {
        let rawProjects = rawProjectOptions(for: selectedHarness)
        if !preserveExisting {
            if selectedHarness == "openclaw" {
                if !rawProjects.contains(where: { $0.value == selectedProject }) {
                    selectedProject = rawProjects.first(where: { $0.value == "main" })?.value
                        ?? rawProjects.first?.value
                        ?? "main"
                }
            } else if !rawProjects.contains(where: { $0.value == selectedProject }) {
                selectedProject = rawProjects.first?.value ?? ""
            }
        } else if selectedProject.isEmpty, let first = rawProjects.first {
            selectedProject = first.value
        }

        let cap = coordinator.capabilities[selectedHarness]
        let rawModels = rawModelOptions(for: selectedHarness)
        if !preserveExisting || selectedModel.isEmpty {
            let defModel = cap?.defaultModel ?? ""
            if !defModel.isEmpty && (rawModels.isEmpty || rawModels.contains(where: { $0.id == defModel })) {
                selectedModel = defModel
            } else if !rawModels.contains(where: { $0.id == selectedModel }) {
                selectedModel = rawModels.first?.id ?? ""
            }
        }

        reconcileEffortSelection(preserveExisting: preserveExisting)
    }

    private func reconcileEffortSelection(preserveExisting: Bool = false) {
        let efforts = rawEfforts(for: selectedHarness, modelId: selectedModel)
        if efforts.isEmpty {
            if !preserveExisting {
                selectedEffort = ""
            }
            return
        }
        if !efforts.contains(selectedEffort) {
            if let high = efforts.first(where: { $0 == "high" }) {
                selectedEffort = high
            } else {
                selectedEffort = efforts.first ?? ""
            }
        }
    }
}

// MARK: - Assistant Threads Sheet

private extension View {
    func assistantThreadDeletionAlert(
        _ thread: Binding<AssistantThreadSummary?>,
        coordinator: AppCoordinator
    ) -> some View {
        alert("删除助手对话？", isPresented: Binding(
            get: { thread.wrappedValue != nil },
            set: { if !$0 { thread.wrappedValue = nil } }
        ), presenting: thread.wrappedValue) { target in
            Button("取消", role: .cancel) {}
            Button("删除", role: .destructive) {
                Task { await coordinator.deleteAssistantThread(threadId: target.id) }
            }
        } message: { target in
            Text(target.title)
        }
    }
}

private struct AssistantThreadsSidebarPanel: View {
    @ObservedObject var coordinator: AppCoordinator

    @State private var searchText: String = ""
    @State private var renamingThread: AssistantThreadSummary? = nil
    @State private var deletingThread: AssistantThreadSummary? = nil
    @State private var renameDraft: String = ""

    private var filteredThreads: [AssistantThreadSummary] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return coordinator.assistantState.threads }
        return coordinator.assistantState.threads.filter {
            $0.title.lowercased().contains(q) || $0.preview.lowercased().contains(q)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 8) {
                HStack(spacing: 8) {
                    Label("助手对话", systemImage: "sparkles")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(HubTheme.textPrimary)
                    Text("\(coordinator.assistantState.threads.count)")
                        .font(.system(size: 11.5, weight: .bold).monospacedDigit())
                        .foregroundStyle(HubTheme.textSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(HubTheme.surfaceSubtle))
                    Spacer(minLength: 4)
                    Button {
                        coordinator.triggerHaptic(.light)
                        Task { await coordinator.createAssistantThread() }
                    } label: {
                        Label("新建", systemImage: "plus")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(HubTheme.accent))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("新建助手对话")
                }

                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(HubTheme.textTertiary)
                    TextField("搜索对话标题或摘要…", text: $searchText)
                        .font(.system(size: 13))
                        .foregroundStyle(HubTheme.textPrimary)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if !searchText.isEmpty {
                        Button {
                            searchText = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 13))
                                .foregroundStyle(HubTheme.textTertiary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(HubTheme.surfaceElevated)
                        .overlay(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .stroke(HubTheme.border, lineWidth: 1)
                        )
                )
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(HubTheme.surface)

            Divider().overlay(HubTheme.border)

            List {
                ForEach(filteredThreads) { thread in
                    sidebarRow(thread)
                        .listRowBackground(
                            coordinator.assistantState.activeThread?.id == thread.id
                                ? HubTheme.accent.opacity(0.12)
                                : HubTheme.surface
                        )
                        .listRowSeparatorTint(HubTheme.border)
                        .listRowInsets(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            Button {
                                deletingThread = thread
                            } label: {
                                Label("删除", systemImage: "trash")
                            }
                            .tint(HubTheme.danger)
                            Button {
                                renamingThread = thread
                                renameDraft = thread.title
                            } label: {
                                Label("重命名", systemImage: "pencil")
                            }
                            .tint(HubTheme.accent)
                        }
                        .contextMenu {
                            Button {
                                renamingThread = thread
                                renameDraft = thread.title
                            } label: {
                                Label("重命名", systemImage: "pencil")
                            }
                            Button(role: .destructive) {
                                deletingThread = thread
                            } label: {
                                Label("删除对话", systemImage: "trash")
                            }
                        }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(HubTheme.surface)
            .refreshable {
                await coordinator.refreshAssistantState(probe: false, fresh: false, quiet: false)
            }
            .overlay {
                if coordinator.assistantState.threads.isEmpty {
                    ContentUnavailableView {
                        Label("还没有助手对话", systemImage: "sparkles")
                            .font(.system(size: 15, weight: .semibold))
                    } description: {
                        Text("点击「新建」，或在右侧直接发送任务。")
                            .font(.system(size: 12.5))
                    }
                }
            }
        }
        .background(HubTheme.surface)
        .alert("重命名助手对话", isPresented: Binding(
            get: { renamingThread != nil },
            set: { if !$0 { renamingThread = nil } }
        )) {
            TextField("输入新标题", text: $renameDraft)
            Button("取消", role: .cancel) { renamingThread = nil }
            Button("保存") {
                if let target = renamingThread {
                    let nextTitle = renameDraft
                    renamingThread = nil
                    Task { await coordinator.renameAssistantThread(threadId: target.id, title: nextTitle) }
                }
            }
        } message: {
            Text("修改当前统一助手对话的显示标题。")
        }
        .assistantThreadDeletionAlert($deletingThread, coordinator: coordinator)
    }

    private func sidebarRow(_ thread: AssistantThreadSummary) -> some View {
        let isActive = coordinator.assistantState.activeThread?.id == thread.id
        let badge = AssistantDisplayMeta.threadStatusBadge(thread.status)
        return Button {
            coordinator.triggerHaptic(.light)
            Task { await coordinator.selectAssistantThread(thread.id) }
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    Text(thread.title.isEmpty ? "新助手对话" : thread.title)
                        .font(.system(size: 13.5, weight: isActive ? .bold : .semibold))
                        .foregroundStyle(isActive ? HubTheme.accent : HubTheme.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if thread.updatedAtMs > 0 {
                        Text(HubTheme.relativeTime(fromMs: thread.updatedAtMs))
                            .font(.system(size: 10.5))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                }
                if !thread.preview.isEmpty {
                    Text(thread.preview)
                        .font(.system(size: 12))
                        .foregroundStyle(HubTheme.textSecondary)
                        .lineLimit(2)
                }
                HStack(spacing: 6) {
                    HubPillTag(badge.label, color: badge.color)
                    Text("\(thread.turnCount) 轮")
                        .font(.system(size: 10.5))
                        .foregroundStyle(HubTheme.textTertiary)
                    if thread.linkedSessionCount > 0 {
                        Text("· \(thread.linkedSessionCount) 会话")
                            .font(.system(size: 10.5))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                    Spacer(minLength: 0)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

public struct AssistantThreadsSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss

    @State private var searchText: String = ""
    @State private var renamingThread: AssistantThreadSummary? = nil
    @State private var deletingThread: AssistantThreadSummary? = nil
    @State private var renameDraft: String = ""

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    private var filteredThreads: [AssistantThreadSummary] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return coordinator.assistantState.threads }
        return coordinator.assistantState.threads.filter {
            $0.title.lowercased().contains(q) || $0.preview.lowercased().contains(q)
        }
    }

    public var body: some View {
        NavigationStack {
            List {
                ForEach(filteredThreads) { thread in
                    threadRow(thread)
                        .listRowBackground(HubTheme.surface)
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            Button {
                                deletingThread = thread
                            } label: {
                                Label("删除", systemImage: "trash")
                            }
                            .tint(HubTheme.danger)

                            Button {
                                renamingThread = thread
                                renameDraft = thread.title
                            } label: {
                                Label("重命名", systemImage: "pencil")
                            }
                            .tint(HubTheme.accent)
                        }
                        .contextMenu {
                            Button {
                                renamingThread = thread
                                renameDraft = thread.title
                            } label: {
                                Label("重命名", systemImage: "pencil")
                            }

                            Button(role: .destructive) {
                                deletingThread = thread
                            } label: {
                                Label("删除对话", systemImage: "trash")
                            }
                        }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(HubTheme.canvas)
            .refreshable {
                await coordinator.refreshAssistantState(probe: false, fresh: false, quiet: false)
            }
            .overlay {
                if coordinator.assistantState.threads.isEmpty {
                    ContentUnavailableView {
                        Label("还没有助手对话", systemImage: "sparkles")
                    } description: {
                        Text("点击新建对话，或在主界面直接发送任务自动创建。")
                    } actions: {
                        Button {
                            Task {
                                await coordinator.createAssistantThread()
                                dismiss()
                            }
                        } label: {
                            Label("新建对话", systemImage: "plus")
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(HubTheme.accent)
                    }
                }
            }
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle("助手对话")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(
                text: $searchText,
                placement: .navigationBarDrawer(displayMode: .automatic),
                prompt: "搜索对话标题或摘要"
            )
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("完成") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task {
                            await coordinator.createAssistantThread()
                            dismiss()
                        }
                    } label: {
                        Label("新建对话", systemImage: "plus")
                    }
                    .fontWeight(.semibold)
                }
            }
            .alert("重命名助手对话", isPresented: Binding(
                get: { renamingThread != nil },
                set: { if !$0 { renamingThread = nil } }
            )) {
                TextField("输入新标题", text: $renameDraft)
                Button("取消", role: .cancel) {
                    renamingThread = nil
                }
                Button("保存") {
                    if let target = renamingThread {
                        let nextTitle = renameDraft
                        renamingThread = nil
                        Task {
                            await coordinator.renameAssistantThread(threadId: target.id, title: nextTitle)
                        }
                    }
                }
            } message: {
                Text("修改当前统一助手对话的显示标题。")
            }
            .assistantThreadDeletionAlert($deletingThread, coordinator: coordinator)
        }
    }

    private func threadRow(_ thread: AssistantThreadSummary) -> some View {
        let isActive = coordinator.assistantState.activeThread?.id == thread.id
        let badge = AssistantDisplayMeta.threadStatusBadge(thread.status)

        return Button {
            coordinator.triggerHaptic(.light)
            dismiss()
            Task {
                await coordinator.selectAssistantThread(thread.id)
            }
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text(thread.title.isEmpty ? "新助手对话" : thread.title)
                        .font(.system(size: 14.5, weight: isActive ? .bold : .semibold))
                        .foregroundStyle(isActive ? HubTheme.accent : HubTheme.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if isActive {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 14))
                            .foregroundStyle(HubTheme.accent)
                    }
                }

                if !thread.preview.isEmpty {
                    Text(thread.preview)
                        .font(.system(size: 12.5))
                        .foregroundStyle(HubTheme.textSecondary)
                        .lineLimit(2)
                }

                HStack(spacing: 8) {
                    HubPillTag(badge.label, color: badge.color)

                    Label("\(thread.turnCount) 轮", systemImage: "text.bubble")
                        .font(.system(size: 11))
                        .foregroundStyle(HubTheme.textTertiary)

                    if thread.linkedSessionCount > 0 {
                        Label("\(thread.linkedSessionCount) 会话", systemImage: "link")
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textTertiary)
                    }

                    Spacer(minLength: 4)

                    if thread.updatedAtMs > 0 {
                        Text(HubTheme.relativeTime(fromMs: thread.updatedAtMs))
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                }
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Assistant Preferences & Master Health Diagnostics Sheet

public struct AssistantPreferencesSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @State private var isProbing: Bool = false

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    private var dispatchModeBinding: Binding<String> {
        Binding(
            get: { coordinator.assistantState.preferences.dispatchMode },
            set: { newMode in
                coordinator.triggerHaptic(.light)
                Task { await coordinator.updateAssistantPreferences(dispatchMode: newMode) }
            }
        )
    }

    private var autoEscalateBinding: Binding<Bool> {
        Binding(
            get: { coordinator.assistantState.preferences.autoEscalate },
            set: { newValue in
                coordinator.triggerHaptic(.light)
                Task { await coordinator.updateAssistantPreferences(autoEscalate: newValue) }
            }
        )
    }

    private var autoFallbackBinding: Binding<Bool> {
        Binding(
            get: { coordinator.assistantState.preferences.autoFallbackMaster },
            set: { newValue in
                coordinator.triggerHaptic(.light)
                Task { await coordinator.updateAssistantPreferences(autoFallbackMaster: newValue) }
            }
        )
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section {
                    if coordinator.assistantState.masterModels.isEmpty {
                        HStack(spacing: 8) {
                            Image(systemName: "info.circle")
                                .foregroundStyle(HubTheme.textSecondary)
                            Text("暂未拉取到主调度模型列表，请刷新后重试。")
                                .font(.system(size: 13))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                    } else {
                        ForEach(coordinator.assistantState.masterModels) { model in
                            masterModelRow(model)
                        }
                    }
                } header: {
                    Text("主调度模型（\(coordinator.assistantState.masterModels.count)）")
                } footer: {
                    Text("主调度模型负责理解指令、检索上下文、挑选执行引擎与模型，并在子会话结束后验收结果。")
                }

                Section("派活与容错策略") {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("派活模式")
                            .font(.system(size: 13.5, weight: .medium))
                        Picker("派活模式", selection: dispatchModeBinding) {
                            Text("自动派活").tag("auto")
                            Text("先审后派").tag("plan")
                        }
                        .pickerStyle(.segmented)
                        Text(
                            coordinator.assistantState.preferences.dispatchMode == "plan"
                                ? "主 Agent 先生成路由与验收方案，等待你在卡片中确认或微调后再启动子会话。"
                                : "主 Agent 给出路由方案后立即派发到最合适的执行引擎并自动跟进验收。"
                        )
                        .font(.system(size: 11.5))
                        .foregroundStyle(HubTheme.textSecondary)
                    }
                    .padding(.vertical, 2)

                    Toggle(isOn: autoEscalateBinding) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("失败自动升级重试")
                                .font(.system(size: 14))
                            Text("子会话报错或未达验收标准时，自动按更强模型/引擎升级重试 1 次。")
                                .font(.system(size: 11.5))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                    }
                    .tint(HubTheme.accent)

                    Toggle(isOn: autoFallbackBinding) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("主控通道自动回退 Copilot")
                                .font(.system(size: 14))
                            Text("Gemini App 离线或触发人机验证时，自动切换至 Copilot API 完成调度。")
                                .font(.system(size: 11.5))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                    }
                    .tint(HubTheme.accent)
                }

                Section("主控健康诊断") {
                    if let health = coordinator.assistantState.masterHealth {
                        healthDiagnosticsView(health)
                    } else {
                        Text("尚未获取到主控健康快照，点击下方按钮立即探测。")
                            .font(.system(size: 13))
                            .foregroundStyle(HubTheme.textSecondary)
                    }

                    Button {
                        Task {
                            isProbing = true
                            defer { isProbing = false }
                            await coordinator.refreshAssistantState(probe: true, fresh: true, quiet: false)
                            coordinator.showToast("已完成主控健康探测")
                        }
                    } label: {
                        HStack(spacing: 8) {
                            if isProbing {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "stethoscope")
                            }
                            Text("立即探测主控健康并刷新配额")
                                .font(.system(size: 14, weight: .semibold))
                        }
                    }
                    .disabled(isProbing || !coordinator.authenticated)
                }
            }
            .scrollContentBackground(.hidden)
            .background(HubTheme.canvas)
            .navigationTitle("助手偏好")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
    }

    private func masterModelRow(_ model: AssistantMasterModel) -> some View {
        let selected = coordinator.assistantState.preferences.masterModel == model.id
        let tierText = AssistantDisplayMeta.masterTierLabel(model.tier)

        return Button {
            coordinator.triggerHaptic(.light)
            Task {
                await coordinator.updateAssistantPreferences(masterModel: model.id)
            }
        } label: {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 5) {
                    Text(model.label)
                        .font(.system(size: 14, weight: selected ? .bold : .semibold))
                        .foregroundStyle(selected ? HubTheme.accent : HubTheme.textPrimary)

                    AssistantFlowLayout(horizontalSpacing: 5, verticalSpacing: 4) {
                        if !tierText.isEmpty {
                            HubPillTag(tierText, color: HubTheme.accent)
                        }
                        if !model.badge.isEmpty {
                            HubPillTag(model.badge, color: HubTheme.textSecondary)
                        }
                        HubPillTag(
                            model.consumesCopilotPool ? "占用 Copilot 池" : "独立额度",
                            color: model.consumesCopilotPool ? HubTheme.warn : HubTheme.ok,
                            icon: model.consumesCopilotPool ? "flame.fill" : "checkmark.shield.fill"
                        )
                    }
                }
                Spacer(minLength: 6)
                if selected {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 18))
                        .foregroundStyle(HubTheme.accent)
                } else {
                    Image(systemName: "circle")
                        .font(.system(size: 18))
                        .foregroundStyle(HubTheme.textTertiary)
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func healthDiagnosticsView(_ health: AssistantMasterHealth) -> some View {
        let geminiStatus: (label: String, color: Color) = {
            if health.geminiOk { return ("就绪", HubTheme.ok) }
            if health.geminiCaptchaBlocked { return ("需人机验证", HubTheme.danger) }
            if !health.geminiSignedIn { return ("未登录", HubTheme.danger) }
            return ("不可用", HubTheme.danger)
        }()

        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Gemini App Proxy")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                Spacer()
                HubPillTag(geminiStatus.label, color: geminiStatus.color)
            }
            HStack(spacing: 12) {
                Text("登录态：\(health.geminiSignedIn ? "已登录" : "未登录")")
                    .font(.system(size: 12))
                    .foregroundStyle(HubTheme.textSecondary)
                if let ms = health.geminiLatencyMs {
                    Text("延迟：\(ms) ms")
                        .font(.system(size: 12).monospacedDigit())
                        .foregroundStyle(HubTheme.textSecondary)
                }
            }
            if !health.geminiError.isEmpty {
                Text(health.geminiError)
                    .font(.system(size: 11.5))
                    .foregroundStyle(HubTheme.danger)
            }
            if !health.geminiModeCooldowns.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    Text("模式冷却")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(HubTheme.warn)
                    ForEach(health.geminiModeCooldowns.keys.sorted(), id: \.self) { mode in
                        if let sec = health.geminiModeCooldowns[mode] {
                            Text("• \(mode)：剩余 \(HubTheme.formatDuration(seconds: sec))")
                                .font(.system(size: 11.5).monospacedDigit())
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                    }
                }
            }
        }
        .padding(.vertical, 2)

        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Copilot API")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                Spacer()
                HubPillTag(health.copilotOk ? "就绪" : "不可用", color: health.copilotOk ? HubTheme.ok : HubTheme.danger)
            }
            HStack(spacing: 12) {
                Text("可用模型：\(health.copilotModelCount)")
                    .font(.system(size: 12).monospacedDigit())
                    .foregroundStyle(HubTheme.textSecondary)
                if let ms = health.copilotLatencyMs {
                    Text("延迟：\(ms) ms")
                        .font(.system(size: 12).monospacedDigit())
                        .foregroundStyle(HubTheme.textSecondary)
                }
            }
            if !health.copilotError.isEmpty {
                Text(health.copilotError)
                    .font(.system(size: 11.5))
                    .foregroundStyle(HubTheme.danger)
            }
        }
        .padding(.vertical, 2)

        if health.checkedAtMs > 0 {
            HStack {
                Text("上次探测")
                    .font(.system(size: 12))
                    .foregroundStyle(HubTheme.textSecondary)
                Spacer()
                Text("\(HubTheme.clockTime(fromMs: health.checkedAtMs))（\(HubTheme.relativeTime(fromMs: health.checkedAtMs))）")
                    .font(.system(size: 12))
                    .foregroundStyle(HubTheme.textTertiary)
            }
        }
    }
}
#endif
