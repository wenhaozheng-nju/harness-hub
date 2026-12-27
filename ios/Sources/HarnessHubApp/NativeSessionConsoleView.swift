#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit

public typealias NativeSessionConsoleView = SessionsTabRootView

struct NativeTranscriptViewport<Rows: View>: View {
    let transcriptID: String
    let hasRows: Bool
    let bottomID: String
    let spacing: CGFloat
    let bottomPadding: CGFloat
    var maxContentWidth: CGFloat = .infinity
    var scrollActivity: NativeTranscriptScrollActivity? = nil
    var measuresInitialRows = false
    let onProximityChange: (Bool) -> Void
    @ViewBuilder var rows: () -> Rows

    private struct Identity: Hashable {
        let transcriptID: String
        let hasRows: Bool
    }

    private struct ProximitySnapshot: Equatable {
        let isNearBottom: Bool
        let contentHeight: Int
        let viewportHeight: Int
    }

    var body: some View {
        ScrollView {
            Group {
                if measuresInitialRows {
                    VStack(alignment: .leading, spacing: spacing, content: content)
                } else {
                    LazyVStack(alignment: .leading, spacing: spacing, content: content)
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 12)
            .frame(maxWidth: maxContentWidth)
            .frame(maxWidth: .infinity)
            .background {
                if let scrollActivity {
                    TranscriptScrollProbe(activity: scrollActivity)
                }
            }
            .onGeometryChange(for: ProximitySnapshot?.self) { [measuresInitialRows] geometry in
                let space = NamedCoordinateSpace.scrollView(axis: .vertical)
                guard let viewport = geometry.bounds(of: space),
                      viewport.height > 0, geometry.size.height > 0 else { return nil }
                let isNear = geometry.size.height - viewport.maxY <= 70
                return ProximitySnapshot(
                    isNearBottom: isNear,
                    contentHeight: isNear || !measuresInitialRows ? 0 : Int((geometry.size.height / 4.0).rounded()),
                    viewportHeight: isNear || !measuresInitialRows ? 0 : Int((viewport.height / 4.0).rounded())
                )
            } action: { snapshot in
                if let snapshot { onProximityChange(snapshot.isNearBottom) }
            }
        }
        .modifier(InitialTranscriptAnchor(hasRows: hasRows))
        // Loading/welcome UI can lay out before the first message. Give the populated
        // transcript its own initial layout so the platform applies the bottom anchor then.
        .id(Identity(transcriptID: transcriptID, hasRows: hasRows))
    }

    @ViewBuilder
    private func content() -> some View {
        rows()
        Color.clear.frame(height: 1)
            .padding(.bottom, bottomPadding)
            .id(bottomID)
            .accessibilityHidden(true)
    }
}

/// Keeps automatic following off the drag/deceleration path. UIKit's existing
/// scroll flags work on iOS 17 without a second gesture recognizer or observer.
@MainActor
final class NativeTranscriptScrollActivity {
    weak var scrollView: UIScrollView?
    private var pendingFollow: Task<Void, Never>?
    private var lastFollow: ContinuousClock.Instant?
    private var followGate = HubAutoFollowGate(maxNonNearRetries: 3)

    var isUserScrolling: Bool {
        guard let scrollView else { return false }
        return scrollView.isTracking || scrollView.isDragging || scrollView.isDecelerating
    }

    var canAutoFollowFromNonNear: Bool {
        followGate.canFollowFromNonNear
    }

    func markNearBottom() {
        followGate.markNearBottom()
    }

    func resetFollowBackoff() {
        followGate.resetBackoff()
    }

    func requestFollow(fromNonNearProximity: Bool = false, _ follow: @escaping @MainActor () -> Void) {
        guard !isUserScrolling, pendingFollow == nil else { return }
        guard followGate.consumePermission(fromNonNearProximity: fromNonNearProximity) else { return }
        let clock = ContinuousClock()
        let earliest = lastFollow?.advanced(by: .milliseconds(220)) ?? clock.now
        pendingFollow = Task { @MainActor [weak self] in
            // Hop out of the view update, and coalesce tool and text changes
            // that arrive while the same bottom request is pending.
            if earliest > clock.now {
                do { try await clock.sleep(until: earliest) } catch { return }
            }
            guard let self, !Task.isCancelled else { return }
            pendingFollow = nil
            guard !isUserScrolling else { return }
            lastFollow = clock.now
            follow()
        }
    }

    func cancelFollow() {
        pendingFollow?.cancel()
        pendingFollow = nil
    }
}

private struct TranscriptScrollProbe: UIViewRepresentable {
    let activity: NativeTranscriptScrollActivity

    func makeUIView(context: Context) -> ProbeView {
        let probe = ProbeView()
        probe.isUserInteractionEnabled = false
        probe.activity = activity
        return probe
    }

    func updateUIView(_ view: ProbeView, context: Context) {
        view.activity = activity
        view.resolveScrollView()
    }

    final class ProbeView: UIView {
        weak var activity: NativeTranscriptScrollActivity?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            resolveScrollView()
        }

        func resolveScrollView() {
            guard window != nil, let activity else { return }
            if let scrollView = activity.scrollView, isDescendant(of: scrollView) { return }
            var ancestor = superview
            while let view = ancestor {
                if let scrollView = view as? UIScrollView {
                    activity.scrollView = scrollView
                    return
                }
                ancestor = view.superview
            }
        }
    }
}

private struct InitialTranscriptAnchor: ViewModifier {
    let hasRows: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.defaultScrollAnchor(hasRows ? .bottom : nil, for: .initialOffset)
        } else {
            content.defaultScrollAnchor(hasRows ? .bottom : nil)
        }
    }
}

// MARK: - Shared Internal Helpers

internal enum HubSessionDisplayHelper {
    static let allHarnesses: [String] = HubHarnessDescriptor.allHarnessIds

    static func canDelete(_ session: HubSessionSummary) -> Bool {
        let h = session.harness.lowercased()
        return session.canDelete
            || session.origin.lowercased() == "hub"
            || h == "muse"
            || h == "gemini"
    }

    static func deriveProjectLabel(_ session: HubSessionSummary) -> String {
        let h = session.harness.lowercased()
        if h == "muse" { return "muse.ai 云端空间" }
        if h == "gemini" { return "Gemini 桌面" }
        if h == "openclaw" {
            let aid = session.agentId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return "Agent: \(aid.isEmpty ? "main" : aid)"
        }
        let cwd = session.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cwd.isEmpty && !cwd.hasPrefix("__") {
            let lowered = cwd.lowercased()
            if lowered.contains("claude-3p/scratch-workspaces") || lowered.contains("claude-3p\\scratch-workspaces") {
                return "Win · Claude 通用工作区"
            }
            let parts = cwd.split(whereSeparator: { $0 == "/" || $0 == "\\" }).map(String.init).filter { !$0.isEmpty }
            let leaf = parts.last ?? cwd
            return h == "claude" ? "Win · \(leaf)" : leaf
        }
        return "通用对话"
    }

    static func originTag(_ origin: String) -> String {
        switch origin.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "": return ""
        case "hub": return "Hub"
        case "desktop", "app", "native": return "桌面"
        case "cli": return "CLI"
        case "observer": return "原生同步"
        default: return origin
        }
    }

    static func permissionOptions(for harness: String, descriptor: HubHarnessDescriptor?) -> [(id: String, label: String)] {
        let h = harness.lowercased()
        let fallback: [(String, String)]
        switch h {
        case "codex":
            fallback = [
                ("danger-full-access", "全权限读写执行"),
                ("workspace-write", "工作区读写"),
                ("read-only", "只读安全排查"),
            ]
        case "copilot":
            fallback = [
                ("allow-all", "全自动执行"),
                ("sandbox", "系统隔离"),
            ]
        case "antigravity":
            fallback = [
                ("turbo", "Turbo 全权限"),
                ("auto", "Auto 智能自动"),
                ("default", "Default 沙箱"),
                ("request_review", "Review 逐次审批"),
            ]
        case "claude":
            fallback = [
                ("bypassPermissions", "Bypass 全自动"),
                ("auto", "Auto 智能自动"),
                ("acceptEdits", "AcceptEdits 自动编辑"),
                ("plan", "Plan 只读规划"),
                ("manual", "Manual 逐次审批"),
                ("dontAsk", "DontAsk 仅已授权"),
            ]
        default:
            fallback = []
        }

        guard let advertised = descriptor?.permissions, !advertised.isEmpty else {
            return fallback
        }
        let knownLabels = Dictionary(uniqueKeysWithValues: fallback)
        var out: [(String, String)] = []
        var seen = Set<String>()
        for id in advertised where seen.insert(id).inserted {
            out.append((id, knownLabels[id] ?? id))
        }
        for pair in fallback where seen.insert(pair.0).inserted {
            out.append(pair)
        }
        return out
    }

    static func modeOptions(for harness: String, descriptor: HubHarnessDescriptor?) -> [(id: String, label: String)] {
        let h = harness.lowercased()
        let fallback: [(String, String)]
        switch h {
        case "codex":
            fallback = [
                ("default", "Default 直接推进"),
                ("plan", "Plan 原生规划"),
            ]
        case "copilot":
            fallback = [
                ("standard", "Standard 标准"),
                ("fleet", "Fleet 多子代理"),
                ("plan", "Plan 交互规划"),
                ("autopilot", "Autopilot 自动落地"),
            ]
        case "antigravity":
            fallback = [
                ("cascade", "Cascade 标准"),
                ("swarm", "Swarm 蜂群协作"),
            ]
        case "muse":
            fallback = [
                ("chat", "Chat 深度研究"),
                ("artifact", "Artifact 交互看板"),
                ("scheduled_dashboard", "Scheduled 自动看板"),
            ]
        default:
            fallback = []
        }

        guard let advertised = descriptor?.modes, !advertised.isEmpty else {
            return fallback
        }
        let knownLabels = Dictionary(uniqueKeysWithValues: fallback)
        var out: [(String, String)] = []
        var seen = Set<String>()
        for id in advertised where seen.insert(id).inserted {
            out.append((id, knownLabels[id] ?? id))
        }
        for pair in fallback where seen.insert(pair.0).inserted {
            out.append(pair)
        }
        return out
    }

    @MainActor
    static func modelOptions(for harness: String, coordinator: AppCoordinator) -> [HubModelOption] {
        if let descModels = coordinator.capabilities[harness]?.models, !descModels.isEmpty {
            return descModels
        }
        if let opts = coordinator.modelOptionsByHarness[harness], !opts.isEmpty {
            return opts
        }
        if let rawIds = coordinator.modelsByHarness[harness], !rawIds.isEmpty {
            return rawIds.map { HubModelOption(id: $0) }
        }
        if harness.lowercased() == "gemini" {
            return [
                HubModelOption(id: "gemini-auto", label: "Gemini (自动/当前)"),
                HubModelOption(id: "gemini-fast", label: "Gemini 快速 (Fast)"),
                HubModelOption(id: "gemini-thinking", label: "Gemini 思考 (Thinking)"),
                HubModelOption(id: "gemini-pro", label: "Gemini Pro"),
            ]
        }
        return []
    }

    @MainActor
    static func effortOptions(for harness: String, modelId: String, coordinator: AppCoordinator) -> [String] {
        let models = modelOptions(for: harness, coordinator: coordinator)
        let selected = models.first(where: { $0.id == modelId })
        if let modelEfforts = selected?.efforts, !modelEfforts.isEmpty {
            return modelEfforts
        }
        if let descEfforts = coordinator.capabilities[harness]?.efforts, !descEfforts.isEmpty {
            return descEfforts
        }
        switch harness.lowercased() {
        case "codex": return ["low", "medium", "high", "xhigh", "ultra"]
        case "openclaw": return ["off", "low", "medium", "high"]
        case "claude": return ["low", "medium", "high", "xhigh", "max"]
        case "copilot", "antigravity": return ["low", "medium", "high"]
        default: return []
        }
    }

    static func effortLabel(_ raw: String) -> String {
        switch raw.lowercased() {
        case "": return "默认"
        case "off": return "Off"
        case "none": return "None"
        case "minimal": return "Minimal"
        case "low": return "Low"
        case "medium": return "Medium"
        case "high": return "High"
        case "xhigh": return "XHigh"
        case "max": return "Max"
        case "ultra": return "Ultra"
        default: return raw
        }
    }

    static func formatBytes(_ bytes: Int) -> String {
        if bytes >= 1_048_576 {
            return String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
        }
        if bytes >= 1_024 {
            return "\(max(1, bytes / 1_024)) KB"
        }
        return "\(bytes) B"
    }

    @MainActor
    static func isHarnessOnline(_ harness: String, coordinator: AppCoordinator) -> Bool {
        let h = harness.lowercased()
        if let gwList = coordinator.overviewSnapshot?.gateways, !gwList.isEmpty {
            let probeIds: [String]
            switch h {
            case "codex": probeIds = ["codexAppServer"]
            case "openclaw": probeIds = ["openclawGateway"]
            case "copilot": probeIds = ["copilotDesktop", "copilotApi"]
            case "antigravity": probeIds = ["antigravityHub"]
            case "muse": probeIds = ["museEngine"]
            case "claude": probeIds = ["claudeWin"]
            case "gemini": probeIds = ["geminiDesktop"]
            default: probeIds = []
            }
            let matched = gwList.filter { probeIds.contains($0.id) }
            if !matched.isEmpty {
                return matched.contains(where: { $0.ok })
            }
        }
        return coordinator.capabilities[h]?.online ?? true
    }
}

internal enum HubComposerImageProcessor {
    static let maxImages = 4
    static let maxByteCount = 4 * 1024 * 1024 // 4 MiB

    static func loadItems(
        from rawDatas: [Data],
        existingCount: Int
    ) async -> (items: [HubImageUploadItem], skippedCount: Int) {
        let remaining = max(0, maxImages - existingCount)
        guard remaining > 0 else { return ([], rawDatas.count) }
        let slice = Array(rawDatas.prefix(remaining))
        var loaded: [HubImageUploadItem] = []
        var skipped = max(0, rawDatas.count - remaining)

        for (index, rawData) in slice.enumerated() {
            if let upload = encodeJPEGUnderLimit(rawData: rawData, index: existingCount + index + 1) {
                loaded.append(upload)
            } else {
                skipped += 1
            }
        }
        return (loaded, skipped)
    }

    nonisolated static func encodeJPEGUnderLimit(rawData: Data, index: Int) -> HubImageUploadItem? {
        guard let original = UIImage(data: rawData) else { return nil }
        var working = resizeIfNeeded(original, maxDimension: 2048)

        let qualities: [CGFloat] = [0.85, 0.72, 0.58, 0.45, 0.32]
        for quality in qualities {
            if let jpeg = working.jpegData(compressionQuality: quality), jpeg.count <= maxByteCount {
                return HubImageUploadItem(
                    name: "image-\(index).jpg",
                    mimeType: "image/jpeg",
                    base64Data: jpeg.base64EncodedString(),
                    byteCount: jpeg.count
                )
            }
        }

        working = resizeIfNeeded(original, maxDimension: 1280)
        for quality in [CGFloat(0.65), 0.45, 0.28] {
            if let jpeg = working.jpegData(compressionQuality: quality), jpeg.count <= maxByteCount {
                return HubImageUploadItem(
                    name: "image-\(index).jpg",
                    mimeType: "image/jpeg",
                    base64Data: jpeg.base64EncodedString(),
                    byteCount: jpeg.count
                )
            }
        }
        return nil
    }

    nonisolated private static func resizeIfNeeded(_ image: UIImage, maxDimension: CGFloat) -> UIImage {
        let size = image.size
        let maxSide = max(size.width, size.height)
        guard maxSide > maxDimension, maxSide > 0 else { return image }
        let scale = maxDimension / maxSide
        let newSize = CGSize(width: (size.width * scale).rounded(), height: (size.height * scale).rounded())
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        let renderer = UIGraphicsImageRenderer(size: newSize, format: format)
        return renderer.image { _ in
            image.draw(in: CGRect(origin: .zero, size: newSize))
        }
    }
}

internal struct HubFlowLayout: Layout {
    var spacing: CGFloat = 6
    var lineSpacing: CGFloat = 6

    init(spacing: CGFloat = 6, lineSpacing: CGFloat = 6) {
        self.spacing = spacing
        self.lineSpacing = lineSpacing
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var curX: CGFloat = 0
        var curY: CGFloat = 0
        var rowHeight: CGFloat = 0
        var usedWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
            if curX > 0 && curX + size.width > maxWidth {
                curX = 0
                curY += rowHeight + lineSpacing
                rowHeight = 0
            }
            curX += size.width
            usedWidth = max(usedWidth, curX)
            curX += spacing
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: proposal.width ?? usedWidth, height: curY + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var curX = bounds.minX
        var curY = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
            if curX > bounds.minX && curX + size.width > bounds.maxX + 0.5 {
                curX = bounds.minX
                curY += rowHeight + lineSpacing
                rowHeight = 0
            }
            subview.place(
                at: CGPoint(x: curX, y: curY),
                proposal: ProposedViewSize(width: min(size.width, bounds.width), height: size.height)
            )
            curX += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

// MARK: - Section Grouping Model

private struct SessionDirectorySection: Identifiable {
    enum Kind {
        case running
        case pinned
        case custom
        case project
        case harness
        case time
        case ungrouped
        case flat
    }

    let id: String
    let label: String
    let systemIcon: String
    let customIcon: String?
    let accentColor: Color
    let kind: Kind
    let groupId: String?
    let items: [HubSessionSummary]
}

// MARK: - 1A. SessionsTabRootView

public struct SessionsTabRootView: View {
    @ObservedObject var coordinator: AppCoordinator

    @State private var selectedFilter: String = "all"
    @State private var searchQuery: String = ""

    @State private var showGroupManagerSheet = false
    @State private var groupPickerSession: HubSessionSummary?
    @State private var renamingSession: HubSessionSummary?
    @State private var renameDraft: String = ""
    @State private var deletingSession: HubSessionSummary?

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    private var waitingInteractionSessionKeys: Set<String> {
        Set(coordinator.pendingInteractions.map { "\($0.harness):\($0.sessionId)" })
    }

    private var hasAnyWaitingInteraction: Bool {
        !coordinator.pendingInteractions.isEmpty || coordinator.sessions.contains(where: { $0.isWaitingInput })
    }

    private func isAttentionRunning(_ session: HubSessionSummary) -> Bool {
        session.isRunning || session.isWaitingInput || waitingInteractionSessionKeys.contains(session.id)
    }

    private var filteredSessions: [HubSessionSummary] {
        let trimmedQuery = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return coordinator.sessions.filter { s in
            if selectedFilter == "running" {
                if !isAttentionRunning(s) { return false }
            } else if selectedFilter != "all" {
                if s.harness.lowercased() != selectedFilter { return false }
            }

            guard !trimmedQuery.isEmpty else { return true }
            let proj = HubSessionDisplayHelper.deriveProjectLabel(s).lowercased()
            return s.title.lowercased().contains(trimmedQuery)
                || s.preview.lowercased().contains(trimmedQuery)
                || s.cwd.lowercased().contains(trimmedQuery)
                || proj.contains(trimmedQuery)
                || s.harness.lowercased().contains(trimmedQuery)
                || s.groupName.lowercased().contains(trimmedQuery)
                || s.model.lowercased().contains(trimmedQuery)
                || s.waitingPrompt.lowercased().contains(trimmedQuery)
                || s.progressText.lowercased().contains(trimmedQuery)
                || s.sessionId.lowercased().contains(trimmedQuery)
        }
    }

    private var groupedSections: [SessionDirectorySection] {
        buildSections(from: filteredSessions)
    }

    private var collapsibleSectionIds: [String] {
        groupedSections.filter { $0.kind != .flat }.map(\.id)
    }

    private var allSectionsCollapsed: Bool {
        let ids = collapsibleSectionIds
        return !ids.isEmpty && ids.allSatisfy { coordinator.collapsedGroupIds.contains($0) }
    }

    public var body: some View {
        NavigationStack(path: $coordinator.sessionNavigationPath) {
            ZStack {
                HubTheme.canvas.ignoresSafeArea()
                directoryBody
            }
            .navigationTitle("会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    connectionStatusPill
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        coordinator.triggerHaptic(.light)
                        coordinator.showJumpPalette = true
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 15, weight: .semibold))
                    }
                    .accessibilityLabel("快速跳转")

                    Button {
                        coordinator.triggerHaptic(.light)
                        coordinator.showActivityInbox = true
                    } label: {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: "bell.fill")
                                .font(.system(size: 15, weight: .semibold))
                            if coordinator.totalActivityBadgeCount > 0 {
                                Text(coordinator.totalActivityBadgeCount > 99 ? "99+" : "\(coordinator.totalActivityBadgeCount)")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 4)
                                    .padding(.vertical, 1)
                                    .background(Capsule().fill(HubTheme.danger))
                                    .offset(x: 8, y: -6)
                            }
                        }
                    }
                    .accessibilityLabel("活动收件箱")

                    Button {
                        coordinator.triggerHaptic(.medium)
                        if selectedFilter != "all" && selectedFilter != "running" {
                            coordinator.launchpadInitialHarness = selectedFilter
                        }
                        coordinator.showLaunchpadSheet = true
                    } label: {
                        Image(systemName: "square.and.pencil")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(HubTheme.accent)
                    }
                    .accessibilityLabel("新开会话")
                }
            }
            .searchable(text: $searchQuery, prompt: "搜索标题、项目、路径或内容…")
            .navigationDestination(for: HubSessionSummary.self) { summary in
                SessionChatDetailView(coordinator: coordinator, initialSummary: summary)
            }
        }
        .onChange(of: coordinator.sessionNavigationPath) { oldPath, newPath in
            if !oldPath.isEmpty && newPath.isEmpty {
                coordinator.closeActiveSession()
            }
        }
        .sheet(isPresented: $showGroupManagerSheet) {
            SessionGroupManagerSheet(coordinator: coordinator)
        }
        .sheet(item: $groupPickerSession) { target in
            SessionGroupPickerSheet(coordinator: coordinator, session: target)
        }
        .alert("重命名会话", isPresented: Binding(
            get: { renamingSession != nil },
            set: { if !$0 { renamingSession = nil } }
        )) {
            TextField("新标题", text: $renameDraft)
            Button("取消", role: .cancel) { renamingSession = nil }
            Button("保存") {
                if let target = renamingSession {
                    let draft = renameDraft
                    Task { await coordinator.renameSession(target, newTitle: draft) }
                }
                renamingSession = nil
            }
        } message: {
            Text("更新该会话在列表与详情页的显示名称。")
        }
        .alert("删除会话", isPresented: Binding(
            get: { deletingSession != nil },
            set: { if !$0 { deletingSession = nil } }
        )) {
            Button("取消", role: .cancel) { deletingSession = nil }
            Button("删除", role: .destructive) {
                if let target = deletingSession {
                    Task { await coordinator.deleteSession(target) }
                }
                deletingSession = nil
            }
        } message: {
            if let target = deletingSession {
                Text("确定删除「\(target.title)」？此操作无法撤销。")
            }
        }
    }

    private var connectionStatusPill: some View {
        let dotColor: Color = {
            if coordinator.isOfflineFallback || !coordinator.authenticated { return HubTheme.warn }
            return coordinator.sseConnected ? HubTheme.ok : HubTheme.accent
        }()
        return Button {
            coordinator.triggerHaptic(.light)
            coordinator.showControlSheet = true
        } label: {
            HStack(spacing: 5) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 7, height: 7)
                Text(coordinator.statusCapsuleText)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(
                Capsule()
                    .fill(HubTheme.surfaceElevated)
                    .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
            )
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var directoryBody: some View {
        VStack(spacing: 0) {
            if !coordinator.authenticated && !coordinator.isOfflineFallback {
                unauthenticatedBanner
                    .padding(.horizontal, 14)
                    .padding(.top, 10)
                    .padding(.bottom, 6)
            }

            harnessFilterStrip
                .padding(.top, 8)
                .padding(.bottom, 6)

            groupingToolbarRow
                .padding(.horizontal, 14)
                .padding(.bottom, 8)

            Divider().overlay(HubTheme.border)

            if coordinator.isLoadingBootstrap && coordinator.sessions.isEmpty {
                VStack(spacing: 12) {
                    Spacer()
                    ProgressView()
                        .controlSize(.regular)
                    Text("正在同步会话目录…")
                        .font(.system(size: 13))
                        .foregroundStyle(HubTheme.textSecondary)
                    Spacer()
                }
                .frame(maxWidth: .infinity)
            } else if groupedSections.isEmpty
                || (filteredSessions.isEmpty && (!searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selectedFilter != "all"))
                || (groupedSections.count == 1 && groupedSections[0].items.isEmpty && coordinator.sessionGroupMode != .custom) {
                emptyDirectoryState
            } else {
                List {
                    ForEach(groupedSections) { section in
                        if section.kind == .flat {
                            ForEach(section.items) { session in
                                sessionRowContainer(session)
                            }
                        } else {
                            let isCollapsed = coordinator.collapsedGroupIds.contains(section.id)
                            Section {
                                if !isCollapsed {
                                    if section.items.isEmpty {
                                        HStack(spacing: 8) {
                                            Image(systemName: "tray")
                                                .font(.system(size: 12))
                                                .foregroundStyle(HubTheme.textTertiary)
                                            Text("该分组暂无会话，可在任意会话左滑或长按归入")
                                                .font(.system(size: 12))
                                                .foregroundStyle(HubTheme.textTertiary)
                                        }
                                        .listRowBackground(HubTheme.surface.opacity(0.65))
                                        .listRowSeparatorTint(HubTheme.border)
                                    } else {
                                        ForEach(section.items) { session in
                                            sessionRowContainer(session)
                                        }
                                    }
                                }
                            } header: {
                                sectionHeaderView(section, isCollapsed: isCollapsed)
                            }
                        }
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .refreshable {
                    await coordinator.refreshSessions(fresh: true)
                }
            }
        }
    }

    private var unauthenticatedBanner: some View {
        HStack(spacing: 12) {
            Image(systemName: "lock.shield.fill")
                .font(.system(size: 20))
                .foregroundStyle(HubTheme.warn)
            VStack(alignment: .leading, spacing: 2) {
                Text("尚未登录控制节点")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                Text("登录后可实时查看全部引擎会话、审批与流式输出")
                    .font(.system(size: 12))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(2)
            }
            Spacer(minLength: 8)
            Button("立即登录") {
                coordinator.showControlSheet = true
            }
            .font(.system(size: 12, weight: .semibold))
            .buttonStyle(.borderedProminent)
            .tint(HubTheme.accent)
            .controlSize(.small)
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(HubTheme.warn.opacity(0.4), lineWidth: 1)
                )
        )
    }

    private var harnessFilterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
                filterChip(
                    id: "all",
                    title: "全部",
                    count: coordinator.sessions.count,
                    accent: HubTheme.accent,
                    highlightWarn: false
                )

                let runCount = coordinator.sessions.filter(isAttentionRunning).count
                filterChip(
                    id: "running",
                    title: "运行中 (\(runCount))",
                    count: nil,
                    accent: hasAnyWaitingInteraction ? HubTheme.warn : HubTheme.ok,
                    highlightWarn: hasAnyWaitingInteraction
                )

                ForEach(HubSessionDisplayHelper.allHarnesses, id: \.self) { harness in
                    let hCount = coordinator.sessions.filter { $0.harness.lowercased() == harness }.count
                    filterChip(
                        id: harness,
                        title: HubTheme.harnessShortTitle(harness),
                        count: hCount > 0 ? hCount : nil,
                        accent: HubTheme.harnessColor(harness),
                        highlightWarn: false,
                        showDot: true
                    )
                }
            }
            .padding(.horizontal, 14)
        }
    }

    private func filterChip(
        id: String,
        title: String,
        count: Int?,
        accent: Color,
        highlightWarn: Bool,
        showDot: Bool = false
    ) -> some View {
        let isSelected = selectedFilter == id
        return Button {
            coordinator.triggerHaptic(.light)
            selectedFilter = id
        } label: {
            HStack(spacing: 5) {
                if highlightWarn {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(isSelected ? .white : HubTheme.warn)
                } else if showDot {
                    Circle()
                        .fill(isSelected ? Color.white : accent)
                        .frame(width: 6, height: 6)
                }
                Text(title)
                    .font(.system(size: 12, weight: isSelected ? .semibold : .medium))
                    .lineLimit(1)
                if let count {
                    Text("\(count)")
                        .font(.system(size: 10, weight: .semibold).monospacedDigit())
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(
                            Capsule()
                                .fill(isSelected ? Color.white.opacity(0.22) : HubTheme.surfaceSubtle)
                        )
                }
            }
            .foregroundStyle(isSelected ? .white : (highlightWarn ? HubTheme.warn : HubTheme.textPrimary))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                Capsule()
                    .fill(isSelected ? accent : (highlightWarn ? HubTheme.warn.opacity(0.14) : HubTheme.surface))
                    .overlay(
                        Capsule()
                            .stroke(
                                isSelected ? accent : (highlightWarn ? HubTheme.warn.opacity(0.45) : HubTheme.border),
                                lineWidth: 1
                            )
                    )
            )
        }
        .buttonStyle(.plain)
    }

    private var groupingToolbarRow: some View {
        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 5) {
                    ForEach(SessionGroupMode.allCases) { mode in
                        let selected = coordinator.sessionGroupMode == mode
                        Button {
                            coordinator.triggerHaptic(.light)
                            coordinator.setSessionGroupMode(mode)
                        } label: {
                            Text(mode.title)
                                .font(.system(size: 11, weight: selected ? .semibold : .medium))
                                .foregroundStyle(selected ? HubTheme.accent : HubTheme.textSecondary)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(selected ? HubTheme.accent.opacity(0.16) : HubTheme.surfaceSubtle)
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                                .stroke(selected ? HubTheme.accent.opacity(0.4) : Color.clear, lineWidth: 1)
                                        )
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            Button {
                coordinator.triggerHaptic(.light)
                showGroupManagerSheet = true
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: "folder.badge.plus")
                        .font(.system(size: 11, weight: .semibold))
                    Text("分组")
                        .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(HubTheme.textPrimary)
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(HubTheme.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(HubTheme.border, lineWidth: 1)
                        )
                )
            }
            .buttonStyle(.plain)

            if coordinator.sessionGroupMode != .flat {
                Button {
                    coordinator.triggerHaptic(.light)
                    coordinator.toggleAllGroupsCollapsed(allIds: collapsibleSectionIds)
                } label: {
                    Image(systemName: allSectionsCollapsed ? "chevron.up.chevron.down" : "arrow.up.and.down.text.horizontal")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(HubTheme.textSecondary)
                        .frame(width: 28, height: 26)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(HubTheme.surface)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .stroke(HubTheme.border, lineWidth: 1)
                                )
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(allSectionsCollapsed ? "全部展开" : "全部折叠")
            }
        }
    }

    private func sectionHeaderView(_ section: SessionDirectorySection, isCollapsed: Bool) -> some View {
        Button {
            coordinator.triggerHaptic(.light)
            withAnimation(.easeInOut(duration: 0.18)) {
                coordinator.toggleGroupCollapsed(section.id)
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(HubTheme.textTertiary)
                    .frame(width: 12)

                if let customIcon = section.customIcon, !customIcon.isEmpty {
                    Text(customIcon)
                        .font(.system(size: 12))
                } else {
                    Image(systemName: section.systemIcon)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(section.accentColor)
                }

                Text(section.label)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)

                Text("\(section.items.count)")
                    .font(.system(size: 10, weight: .semibold).monospacedDigit())
                    .foregroundStyle(section.accentColor)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(section.accentColor.opacity(0.14)))

                Spacer()
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .textCase(nil)
    }

    private func sessionRowContainer(_ session: HubSessionSummary) -> some View {
        let isUnread = coordinator.unreadSessionKeys.contains(session.id)
        let isWaiting = session.isWaitingInput || waitingInteractionSessionKeys.contains(session.id)
        let canDelete = HubSessionDisplayHelper.canDelete(session)

        return NavigationLink(value: session) {
            SessionDirectoryRowView(
                session: session,
                customGroup: resolvedGroup(for: session),
                isUnread: isUnread,
                isWaiting: isWaiting
            )
        }
        .listRowBackground(HubTheme.surface)
        .listRowSeparatorTint(HubTheme.border)
        .listRowInsets(EdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14))
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                Task { await coordinator.togglePin(session) }
            } label: {
                Label(session.pinned ? "取消置顶" : "置顶", systemImage: session.pinned ? "pin.slash.fill" : "pin.fill")
            }
            .tint(.orange)

            Button {
                coordinator.toggleSessionUnread(session.id)
                coordinator.triggerHaptic(.light)
            } label: {
                Label(isUnread ? "标为已读" : "标为未读", systemImage: isUnread ? "envelope.open.fill" : "envelope.badge.fill")
            }
            .tint(HubTheme.accent)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if canDelete {
                Button(role: .destructive) {
                    deletingSession = session
                } label: {
                    Label("删除", systemImage: "trash")
                }
            }
            Button {
                groupPickerSession = session
            } label: {
                Label("分组", systemImage: "folder.badge.plus")
            }
            .tint(HubTheme.groupColor("indigo"))
        }
        .contextMenu {
            Button {
                renameDraft = session.title
                renamingSession = session
            } label: {
                Label("重命名", systemImage: "pencil")
            }

            Button {
                Task { await coordinator.togglePin(session) }
            } label: {
                Label(session.pinned ? "取消置顶" : "置顶会话", systemImage: session.pinned ? "pin.slash" : "pin")
            }

            Button {
                groupPickerSession = session
            } label: {
                Label("归入分组", systemImage: "folder")
            }

            Button {
                Task {
                    await coordinator.openSession(session, pushIfNeeded: true)
                    coordinator.crossHarnessInitialTab = 0
                    coordinator.showCrossHarnessSheet = true
                }
            } label: {
                Label("跨端交接 (Handoff)", systemImage: "arrow.left.arrow.right")
            }

            Divider()

            Button {
                UIPasteboard.general.string = session.sessionId
                coordinator.triggerHaptic(.light)
                coordinator.showToast("已复制会话 ID")
            } label: {
                Label("复制会话 ID", systemImage: "doc.on.doc")
            }

            if !session.cwd.isEmpty && !session.cwd.hasPrefix("__") {
                Button {
                    UIPasteboard.general.string = session.cwd
                    coordinator.triggerHaptic(.light)
                    coordinator.showToast("已复制项目路径")
                } label: {
                    Label("复制路径", systemImage: "folder.badge.gearshape")
                }
            }

            if canDelete {
                Divider()
                Button(role: .destructive) {
                    deletingSession = session
                } label: {
                    Label("删除会话", systemImage: "trash")
                }
            }
        }
    }

    private func resolvedGroup(for session: HubSessionSummary) -> HubSessionGroup? {
        guard !session.groupId.isEmpty else { return nil }
        if let found = coordinator.groups.first(where: { $0.id == session.groupId }) {
            return found
        }
        guard !session.groupName.isEmpty else { return nil }
        return HubSessionGroup(
            id: session.groupId,
            name: session.groupName,
            color: session.groupColor.isEmpty ? "indigo" : session.groupColor,
            icon: session.groupIcon.isEmpty ? "📁" : session.groupIcon
        )
    }

    private var emptyDirectoryState: some View {
        let isFiltered = !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selectedFilter != "all"
        return ScrollView {
            ContentUnavailableView {
                Label(
                    isFiltered ? "没有匹配的会话" : "暂无会话",
                    systemImage: isFiltered ? "magnifyingglass" : "bubble.left.and.bubble.right"
                )
            } description: {
                Text(isFiltered ? "尝试切换引擎筛选或清空搜索关键词。" : "点击右上角按钮启动任意 7 引擎新会话。")
            } actions: {
                if isFiltered {
                    Button("清除筛选") {
                        selectedFilter = "all"
                        searchQuery = ""
                    }
                    .buttonStyle(.bordered)
                } else {
                    Button("新开会话") {
                        coordinator.showLaunchpadSheet = true
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.accent)
                }
            }
            .padding(.top, 48)
        }
        .refreshable {
            await coordinator.refreshSessions(fresh: true)
        }
    }

    private func buildSections(from list: [HubSessionSummary]) -> [SessionDirectorySection] {
        let mode = coordinator.sessionGroupMode
        if mode == .flat {
            return [
                SessionDirectorySection(
                    id: "flat:all",
                    label: "",
                    systemIcon: "list.bullet",
                    customIcon: nil,
                    accentColor: HubTheme.textSecondary,
                    kind: .flat,
                    groupId: nil,
                    items: list
                )
            ]
        }

        let customGroups = coordinator.groups
        let customById = Dictionary(uniqueKeysWithValues: customGroups.map { ($0.id, $0) })

        var runningItems: [HubSessionSummary] = []
        var pinnedItems: [HubSessionSummary] = []
        var rest: [HubSessionSummary] = []

        for s in list {
            if isAttentionRunning(s) {
                runningItems.append(s)
            } else if s.pinned {
                pinnedItems.append(s)
            } else {
                rest.append(s)
            }
        }

        var sections: [SessionDirectorySection] = []

        if !runningItems.isEmpty {
            let anyWaiting = runningItems.contains(where: { $0.isWaitingInput || waitingInteractionSessionKeys.contains($0.id) })
            sections.append(
                SessionDirectorySection(
                    id: "sys:running",
                    label: "运行中",
                    systemIcon: anyWaiting ? "exclamationmark.circle.fill" : "bolt.circle.fill",
                    customIcon: nil,
                    accentColor: anyWaiting ? HubTheme.warn : HubTheme.accent,
                    kind: .running,
                    groupId: nil,
                    items: runningItems
                )
            )
        }

        if !pinnedItems.isEmpty {
            sections.append(
                SessionDirectorySection(
                    id: "sys:pinned",
                    label: "已置顶",
                    systemIcon: "pin.fill",
                    customIcon: nil,
                    accentColor: HubTheme.warn,
                    kind: .pinned,
                    groupId: nil,
                    items: pinnedItems
                )
            )
        }

        switch mode {
        case .project:
            var customBuckets: [String: [HubSessionSummary]] = [:]
            var projectBuckets: [String: [HubSessionSummary]] = [:]
            for s in rest {
                if !s.groupId.isEmpty, customById[s.groupId] != nil {
                    customBuckets[s.groupId, default: []].append(s)
                } else {
                    let proj = HubSessionDisplayHelper.deriveProjectLabel(s)
                    projectBuckets[proj, default: []].append(s)
                }
            }
            for g in customGroups {
                if let items = customBuckets[g.id], !items.isEmpty {
                    sections.append(
                        SessionDirectorySection(
                            id: "custom:\(g.id)",
                            label: g.name,
                            systemIcon: "folder.fill",
                            customIcon: g.icon.isEmpty ? nil : g.icon,
                            accentColor: HubTheme.groupColor(g.color),
                            kind: .custom,
                            groupId: g.id,
                            items: items
                        )
                    )
                }
            }
            let projectRecency = projectBuckets.mapValues { sessions in
                sessions.lazy.map(\.updatedAtMs).max() ?? 0
            }
            let sortedProjects = projectBuckets.sorted { lhs, rhs in
                let maxA = projectRecency[lhs.key] ?? 0
                let maxB = projectRecency[rhs.key] ?? 0
                if maxA != maxB { return maxA > maxB }
                return lhs.key.localizedCompare(rhs.key) == .orderedAscending
            }
            for (projName, items) in sortedProjects {
                let icon: String = {
                    if projName.hasPrefix("Agent:") { return "cpu" }
                    if projName.contains("muse.ai") { return "wand.and.stars" }
                    if projName.contains("Gemini") { return "sparkle" }
                    if projName.hasPrefix("Win ·") { return "desktopcomputer" }
                    return "folder"
                }()
                sections.append(
                    SessionDirectorySection(
                        id: "proj:\(projName)",
                        label: projName,
                        systemIcon: icon,
                        customIcon: nil,
                        accentColor: HubTheme.textSecondary,
                        kind: .project,
                        groupId: nil,
                        items: items
                    )
                )
            }

        case .custom:
            var byCustom: [String: [HubSessionSummary]] = [:]
            for g in customGroups { byCustom[g.id] = [] }
            var ungrouped: [HubSessionSummary] = []
            for s in rest {
                if !s.groupId.isEmpty, byCustom[s.groupId] != nil {
                    byCustom[s.groupId, default: []].append(s)
                } else {
                    ungrouped.append(s)
                }
            }
            for g in customGroups {
                sections.append(
                    SessionDirectorySection(
                        id: "custom:\(g.id)",
                        label: g.name,
                        systemIcon: "folder.fill",
                        customIcon: g.icon.isEmpty ? nil : g.icon,
                        accentColor: HubTheme.groupColor(g.color),
                        kind: .custom,
                        groupId: g.id,
                        items: byCustom[g.id] ?? []
                    )
                )
            }
            if !ungrouped.isEmpty || customGroups.isEmpty {
                sections.append(
                    SessionDirectorySection(
                        id: "custom:ungrouped",
                        label: "未分组",
                        systemIcon: "tray",
                        customIcon: nil,
                        accentColor: HubTheme.textSecondary,
                        kind: .ungrouped,
                        groupId: nil,
                        items: ungrouped
                    )
                )
            }

        case .harness:
            var buckets: [String: [HubSessionSummary]] = [:]
            for s in rest {
                let key = s.harness.isEmpty ? "codex" : s.harness.lowercased()
                buckets[key, default: []].append(s)
            }
            var orderedHarnesses = HubSessionDisplayHelper.allHarnesses
            for h in buckets.keys.sorted() where !orderedHarnesses.contains(h) {
                orderedHarnesses.append(h)
            }
            for h in orderedHarnesses {
                guard let items = buckets[h], !items.isEmpty else { continue }
                sections.append(
                    SessionDirectorySection(
                        id: "harness:\(h)",
                        label: HubTheme.harnessTitle(h),
                        systemIcon: HubTheme.harnessIcon(h),
                        customIcon: nil,
                        accentColor: HubTheme.harnessColor(h),
                        kind: .harness,
                        groupId: nil,
                        items: items
                    )
                )
            }

        case .time:
            let cal = Calendar.current
            let startToday = cal.startOfDay(for: Date()).timeIntervalSince1970 * 1000.0
            let startYesterday = startToday - 86_400_000.0
            let startWeek = startToday - 6.0 * 86_400_000.0

            let bucketDefs: [(id: String, label: String)] = [
                ("time:today", "今天"),
                ("time:yesterday", "昨天"),
                ("time:week", "近 7 天"),
                ("time:older", "更早"),
            ]
            var buckets: [String: [HubSessionSummary]] = [:]
            for s in rest {
                let t = s.updatedAtMs
                let key: String
                if t <= 0 {
                    key = "time:older"
                } else if t >= startToday {
                    key = "time:today"
                } else if t >= startYesterday {
                    key = "time:yesterday"
                } else if t >= startWeek {
                    key = "time:week"
                } else {
                    key = "time:older"
                }
                buckets[key, default: []].append(s)
            }
            for def in bucketDefs {
                guard let items = buckets[def.id], !items.isEmpty else { continue }
                sections.append(
                    SessionDirectorySection(
                        id: def.id,
                        label: def.label,
                        systemIcon: "clock",
                        customIcon: nil,
                        accentColor: HubTheme.textSecondary,
                        kind: .time,
                        groupId: nil,
                        items: items
                    )
                )
            }

        case .flat:
            break
        }

        return sections
    }
}

// MARK: - Session Row View

private struct SessionDirectoryRowView: View {
    let session: HubSessionSummary
    let customGroup: HubSessionGroup?
    let isUnread: Bool
    let isWaiting: Bool

    private var subtitleInfo: (text: String, color: Color) {
        let waiting = session.waitingPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if isWaiting && !waiting.isEmpty {
            return (waiting.replacingOccurrences(of: "\n", with: " "), HubTheme.warn)
        }
        let progress = session.progressText.trimmingCharacters(in: .whitespacesAndNewlines)
        if session.isRunning && !progress.isEmpty {
            return (progress.replacingOccurrences(of: "\n", with: " "), HubTheme.accent)
        }
        if !waiting.isEmpty && session.status == "error" {
            return (waiting.replacingOccurrences(of: "\n", with: " "), HubTheme.danger)
        }
        let preview = session.preview
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (preview.isEmpty ? "暂无预览内容" : preview, HubTheme.textSecondary)
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            attentionGlyph
                .frame(width: 16, height: 18)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    HubHarnessBadge(session.harness, compact: true)

                    if let group = customGroup {
                        let color = HubTheme.groupColor(group.color)
                        HStack(spacing: 3) {
                            if !group.icon.isEmpty {
                                Text(group.icon).font(.system(size: 10))
                            }
                            Text(group.name)
                                .font(.system(size: 10, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(color)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(color.opacity(0.14)))
                    }

                    if session.pinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(HubTheme.warn)
                    }

                    Spacer(minLength: 4)

                    let rel = HubTheme.relativeTime(fromMs: session.updatedAtMs)
                    if !rel.isEmpty {
                        Text(rel)
                            .font(.system(size: 11).monospacedDigit())
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                }

                Text(session.title.isEmpty ? session.sessionId : session.title)
                    .font(.system(size: 15, weight: (isUnread || isWaiting) ? .bold : .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(2)

                let sub = subtitleInfo
                Text(sub.text)
                    .font(.system(size: 12.5))
                    .foregroundStyle(sub.color)
                    .lineLimit(1)

                HStack(spacing: 6) {
                    Image(systemName: "folder")
                        .font(.system(size: 10))
                        .foregroundStyle(HubTheme.textTertiary)
                    Text(HubSessionDisplayHelper.deriveProjectLabel(session))
                        .font(.system(size: 11))
                        .foregroundStyle(HubTheme.textTertiary)
                        .lineLimit(1)

                    let originLabel = HubSessionDisplayHelper.originTag(session.origin)
                    if !originLabel.isEmpty {
                        Text(originLabel)
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(HubTheme.textSecondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(
                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                    .fill(HubTheme.surfaceSubtle)
                            )
                    }

                    if !session.model.isEmpty {
                        Text("· \(session.model)")
                            .font(.system(size: 10.5))
                            .foregroundStyle(HubTheme.textTertiary)
                            .lineLimit(1)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var attentionGlyph: some View {
        if isWaiting {
            Text("!")
                .font(.system(size: 13, weight: .black))
                .foregroundStyle(HubTheme.warn)
        } else if isUnread {
            Text("●")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(HubTheme.accent)
        } else if session.isRunning {
            Text("◐")
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(.cyan)
        } else if session.status.lowercased() == "error" {
            Text("✕")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(HubTheme.danger)
        } else {
            Circle()
                .fill(HubTheme.textTertiary.opacity(0.45))
                .frame(width: 6, height: 6)
        }
    }
}

// MARK: - 1B. SessionChatDetailView

private enum TranscriptDisplayUnit: Identifiable {
    case message(HubMessageItem)
    case singleStep(HubMessageItem)
    case stepGroup(id: String, steps: [HubMessageItem])

    var id: String {
        switch self {
        case .message(let m): return "msg-\(m.id)"
        case .singleStep(let m): return "step-\(m.id)"
        case .stepGroup(let id, _): return id
        }
    }
}

public struct SessionChatDetailView: View {
    private static let initialVisibleUnitWindow = 16
    private static let expandUnitWindowStep = 24

    @ObservedObject var coordinator: AppCoordinator
    public let initialSummary: HubSessionSummary

    @Environment(\.openURL) private var openURL
    @State private var composerFocused = false

    // Per-session composer overrides
    @State private var showControlsBar = false
    @State private var selectedModel: String = ""
    @State private var selectedEffort: String = ""
    @State private var selectedPermission: String = ""
    @State private var selectedMode: String = ""

    // Scroll & bottom tracking (never hijack when scrolled up)
    @State private var isNearBottom: Bool = true
    @State private var hasNewProgressBelow: Bool = false
    @State private var followBottomIntent = true
    @State private var visibleUnitLimit = Self.initialVisibleUnitWindow
    @State private var transcriptScrollActivity = NativeTranscriptScrollActivity()
    @State private var pendingScrollTargetId: String? = nil
    @State private var pendingSteeringRevealId: String?

    // Sheets & alerts
    @State private var showRenameAlert = false
    @State private var renameDraft: String = ""
    @State private var showDeleteAlert = false
    @State private var showGroupPickerSheet = false
    @State private var showArtifactsSheet = false
    @State private var showPromptJumpSheet = false
    @State private var showQuickCommandsSheet = false
    @State private var showSlashAssistSheet = false
    @State private var showMentionAssistSheet = false
    @State private var showPhotoPicker = false
    @State private var showPendingInteractions = false

    // UI expansion state
    @State private var extractedPlan: HubPlanSummary?
    @State private var isPlanExpanded = false
    @State private var isQueueExpanded = true
    @State private var expandedUserMessageIds: Set<String> = []
    @State private var expandedStepGroupIds: Set<String> = []
    @State private var copiedMessageId: String? = nil
    @State private var selectedTranscriptMessageId: String?

    public init(coordinator: AppCoordinator, initialSummary: HubSessionSummary) {
        self.coordinator = coordinator
        self.initialSummary = initialSummary
    }

    private var activeDetail: HubSessionDetailPayload? {
        if let d = coordinator.activeDetail, d.session.id == initialSummary.id {
            return d
        }
        return nil
    }

    private var session: HubSessionSummary {
        activeDetail?.session
            ?? coordinator.sessions.first(where: { $0.id == initialSummary.id })
            ?? initialSummary
    }

    private var matchesLiveStream: Bool {
        let stream = coordinator.liveStreamState
        guard stream.targetHarness == session.harness,
              stream.targetSessionId == session.sessionId else {
            return false
        }
        return stream.isStreaming
            || !stream.liveText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !stream.reasoningText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !stream.liveCommentary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !stream.commentaries.isEmpty
            || stream.activeToolTitle != nil
            || stream.progressText != nil
            || stream.errorText != nil
    }

    private var isSessionBusy: Bool {
        (activeDetail?.liveRunActive == true)
            || session.isRunning
            || (matchesLiveStream && coordinator.liveStreamState.isStreaming)
    }

    private var sessionInteractions: [HubPendingInteraction] {
        var combined: [HubPendingInteraction] = []
        var seen = Set<String>()
        for item in coordinator.pendingInteractions {
            if item.belongs(to: session), seen.insert(item.requestId).inserted {
                combined.append(item)
            }
        }
        if let detailItems = activeDetail?.pendingInteractions {
            for item in detailItems where seen.insert(item.requestId).inserted {
                combined.append(item)
            }
        }
        return combined
    }

    private var lineageLinks: [HubSessionLink] {
        guard let detail = activeDetail else { return [] }
        var seen = Set<String>()
        return (detail.links + detail.incomingLinks + detail.outgoingLinks).filter {
            seen.insert($0.id).inserted
        }
    }

    private var planTexts: [String] {
        let recentMessages = (activeDetail?.messages ?? [])
            .reversed()
            .lazy
            .filter { $0.role != "user" }
            .prefix(PlanChecklistExtractor.maxScanMessages)
        var texts = Array(recentMessages.reversed().map(\.text))
        if matchesLiveStream && !coordinator.liveStreamState.liveText.isEmpty {
            texts.append(coordinator.liveStreamState.liveText)
        }
        return texts
    }

    private var userMessages: [HubMessageItem] {
        visibleTranscriptMessages.filter { $0.role == "user" }
    }

    private var visibleTranscriptMessages: [HubMessageItem] {
        activeDetail.map { coordinator.transcriptMessages($0) } ?? []
    }

    private var latestSteeringId: String? {
        userMessages.last { $0.id.hasPrefix("optimistic-user-") }?.id
    }

    private var effectiveExternalUrl: String {
        if let ext = activeDetail?.externalUrl, !ext.isEmpty { return ext }
        if let cop = activeDetail?.copilotAppUrl, !cop.isEmpty { return cop }
        return ""
    }

    @State private var transcriptUnits: [TranscriptDisplayUnit] = []

    private func rebuildTranscriptUnits(_ messages: [HubMessageItem]) {
        transcriptUnits = buildTranscriptUnits(from: messages)
    }

    private var loadMediaClosure: (@Sendable (String) async -> Data?)? {
        Self.makeMediaLoader(coordinator)
    }

    private nonisolated static func makeMediaLoader(_ coord: AppCoordinator) -> @Sendable (String) async -> Data? {
        { @Sendable path in
            await coord.loadAuthenticatedMediaData(path: path)
        }
    }

    private var subtitleLine: String {
        var parts: [String] = [HubTheme.harnessShortTitle(session.harness)]
        let model = selectedModel.isEmpty ? session.model : selectedModel
        if !model.isEmpty { parts.append(model) }
        let effort = selectedEffort.isEmpty ? session.reasoningEffort : selectedEffort
        if !effort.isEmpty { parts.append(HubSessionDisplayHelper.effortLabel(effort)) }
        let syncText: String = {
            if session.nativeDesktopDelivery == "held" { return "Claude Desktop 暂扣消息，请在桌面确认" }
            if !sessionInteractions.isEmpty || session.isWaitingInput { return "等待确认" }
            if let dt = activeDetail?.desktopSyncText, !dt.isEmpty { return dt }
            if isSessionBusy { return "运行中" }
            if coordinator.isOfflineFallback { return "离线快照" }
            return coordinator.sseConnected ? "实时同步" : "已同步"
        }()
        parts.append(syncText)
        return parts.joined(separator: " · ")
    }

    public var body: some View {
        let currentPlanTexts = planTexts
        ZStack {
            HubTheme.canvas.ignoresSafeArea()

            VStack(spacing: 0) {
                if !lineageLinks.isEmpty {
                    lineageStrip
                }

                if let plan = extractedPlan {
                    planProgressStrip(plan)
                }

                transcriptSection

                if !sessionInteractions.isEmpty {
                    PendingInteractionDockView(
                        interactions: sessionInteractions,
                        onOpen: { showPendingInteractions = true }
                    )
                }

                let queued = coordinator.queuedItems(for: session.id)
                if !queued.isEmpty {
                    followUpQueueBar(queued)
                }

                composerDock
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button {
                    renameDraft = session.title
                    showRenameAlert = true
                } label: {
                    VStack(spacing: 1) {
                        HStack(spacing: 4) {
                            Text(session.title.isEmpty ? session.sessionId : session.title)
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(HubTheme.textPrimary)
                                .lineLimit(1)
                            Image(systemName: "pencil")
                                .font(.system(size: 10))
                                .foregroundStyle(HubTheme.textTertiary)
                        }
                        Text(subtitleLine)
                            .font(.system(size: 10.5))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: 210)
                }
                .buttonStyle(.plain)
            }

            ToolbarItemGroup(placement: .topBarTrailing) {
                if !session.cwd.isEmpty && !session.cwd.hasPrefix("__") {
                    Button {
                        coordinator.triggerHaptic(.light)
                        coordinator.showDiffSheet = true
                    } label: {
                        Image(systemName: "plus.forwardslash.minus")
                            .font(.system(size: 14, weight: .semibold))
                    }
                    .accessibilityLabel("工作区代码差异")
                }

                Button {
                    coordinator.triggerHaptic(.light)
                    coordinator.crossHarnessInitialTab = 0
                    coordinator.showCrossHarnessSheet = true
                } label: {
                    Image(systemName: "arrow.left.arrow.right")
                        .font(.system(size: 14, weight: .semibold))
                }
                .accessibilityLabel("跨端协作")

                Menu {
                    Button {
                        renameDraft = session.title
                        showRenameAlert = true
                    } label: {
                        Label("重命名会话", systemImage: "pencil")
                    }

                    Button {
                        Task { await coordinator.togglePin(session) }
                    } label: {
                        Label(session.pinned ? "取消置顶" : "置顶会话", systemImage: session.pinned ? "pin.slash" : "pin")
                    }

                    Button {
                        showGroupPickerSheet = true
                    } label: {
                        Label("归入分组", systemImage: "folder")
                    }

                    if let artifacts = activeDetail?.artifacts, !artifacts.isEmpty {
                        Button {
                            showArtifactsSheet = true
                        } label: {
                            Label("查看产物 (\(artifacts.count))", systemImage: "doc.richtext")
                        }
                    }

                    if userMessages.count >= 3 {
                        Button {
                            showPromptJumpSheet = true
                        } label: {
                            Label("提问跳转目录 (\(userMessages.count))", systemImage: "list.bullet.indent")
                        }
                    }

                    Divider()

                    Button {
                        UIPasteboard.general.string = session.sessionId
                        coordinator.triggerHaptic(.light)
                        coordinator.showToast("已复制会话 ID")
                    } label: {
                        Label("复制会话 ID", systemImage: "doc.on.doc")
                    }

                    if !session.cwd.isEmpty && !session.cwd.hasPrefix("__") {
                        Button {
                            UIPasteboard.general.string = session.cwd
                            coordinator.triggerHaptic(.light)
                            coordinator.showToast("已复制项目路径")
                        } label: {
                            Label("复制项目路径", systemImage: "folder.badge.gearshape")
                        }
                    }

                    if !effectiveExternalUrl.isEmpty, let url = URL(string: effectiveExternalUrl) {
                        Button {
                            openURL(url)
                        } label: {
                            Label("在外部打开", systemImage: "safari")
                        }
                    }

                    Button {
                        Task { await coordinator.openSession(session, pushIfNeeded: false, fresh: true) }
                    } label: {
                        Label("强制刷新会话", systemImage: "arrow.clockwise")
                    }

                    if HubSessionDisplayHelper.canDelete(session) {
                        Divider()
                        Button(role: .destructive) {
                            showDeleteAlert = true
                        } label: {
                            Label("删除会话", systemImage: "trash")
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.system(size: 15, weight: .semibold))
                }
            }
        }
        .task(id: initialSummary.id) {
            visibleUnitLimit = Self.initialVisibleUnitWindow
            followBottomIntent = true
            selectedModel = initialSummary.model
            selectedEffort = initialSummary.reasoningEffort
            selectedPermission = initialSummary.permission
            selectedMode = ""
            expandedUserMessageIds = []
            expandedStepGroupIds = []
            rebuildTranscriptUnits(visibleTranscriptMessages)
            if coordinator.activeDetail?.session.id != initialSummary.id {
                await coordinator.openSession(initialSummary, pushIfNeeded: false)
                rebuildTranscriptUnits(visibleTranscriptMessages)
            }
            syncOverridesFromSession(session)
        }
        .task(id: currentPlanTexts) {
            let extraction = Task.detached {
                PlanChecklistExtractor.extract(fromTexts: currentPlanTexts)
            }
            let plan = await withTaskCancellationHandler {
                await extraction.value
            } onCancel: {
                extraction.cancel()
            }
            guard !Task.isCancelled else { return }
            extractedPlan = plan
        }
        .onDisappear {
            selectedTranscriptMessageId = nil
            transcriptScrollActivity.cancelFollow()
        }
        .onChange(of: visibleTranscriptMessages) { _, messages in
            rebuildTranscriptUnits(messages)
        }
        .onChange(of: activeDetail?.session) { _, updated in
            if let updated {
                syncOverridesFromSession(updated)
            }
        }
        .onChange(of: sessionInteractions.isEmpty) { _, isEmpty in
            if isEmpty { showPendingInteractions = false }
        }
        .sheet(isPresented: $showPendingInteractions) {
            PendingInteractionsSheet(coordinator: coordinator, interactions: sessionInteractions)
        }
        .sheet(isPresented: $showPhotoPicker) {
            let remaining = max(1, HubComposerImageProcessor.maxImages - coordinator.sessionImages.count)
            HubNativePhotoPickerSheet(maxSelectionCount: remaining) { rawDatas in
                guard !rawDatas.isEmpty else { return }
                Task {
                    let res = await HubComposerImageProcessor.loadItems(
                        from: rawDatas,
                        existingCount: coordinator.sessionImages.count
                    )
                    if !res.items.isEmpty {
                        coordinator.sessionImages.append(contentsOf: res.items)
                        coordinator.triggerHaptic(.light)
                    }
                    if res.skippedCount > 0 {
                        coordinator.showToast("已跳过 \(res.skippedCount) 张超限或无法读取的图片", isError: true)
                    }
                }
            }
        }
        .alert("重命名会话", isPresented: $showRenameAlert) {
            TextField("新标题", text: $renameDraft)
            Button("取消", role: .cancel) {}
            Button("保存") {
                let draft = renameDraft
                Task { await coordinator.renameSession(session, newTitle: draft) }
            }
        }
        .alert("删除会话", isPresented: $showDeleteAlert) {
            Button("取消", role: .cancel) {}
            Button("删除", role: .destructive) {
                Task { await coordinator.deleteSession(session) }
            }
        } message: {
            Text("确定删除「\(session.title)」？此操作无法撤销。")
        }
        .sheet(isPresented: $showGroupPickerSheet) {
            SessionGroupPickerSheet(coordinator: coordinator, session: session)
        }
        .sheet(isPresented: $showArtifactsSheet) {
            SessionArtifactsSheet(
                artifacts: activeDetail?.artifacts ?? [],
                loadImage: loadMediaClosure
            )
        }
        .sheet(isPresented: $showPromptJumpSheet) {
            PromptJumpRailSheet(messages: userMessages) { msgId in
                showPromptJumpSheet = false
                pendingScrollTargetId = "msg-\(msgId)"
            }
        }
        .sheet(isPresented: $showQuickCommandsSheet) {
            QuickCommandsSheet(
                coordinator: coordinator,
                cwd: session.cwd,
                harness: session.harness,
                onInsert: { text in
                    insertIntoSessionComposer(text)
                    showQuickCommandsSheet = false
                },
                onSendNow: { text in
                    insertIntoSessionComposer(text)
                    showQuickCommandsSheet = false
                    Task { await submitComposerFromQuickCommand() }
                }
            )
        }
        .sheet(isPresented: $showSlashAssistSheet) {
            ComposerSlashAssistSheet(
                coordinator: coordinator,
                harness: session.harness,
                isChat: true,
                isRunning: isSessionBusy
            ) { cmd in
                applySlashCommand(cmd)
                showSlashAssistSheet = false
            }
        }
        .sheet(isPresented: $showMentionAssistSheet) {
            ComposerMentionAssistSheet(
                coordinator: coordinator,
                harness: session.harness,
                cwd: session.cwd
            ) { item in
                insertIntoSessionComposer(item.insertText)
                showMentionAssistSheet = false
            }
        }
    }

    // MARK: Lineage & Plan Strips

    private var lineageStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
                ForEach(lineageLinks) { link in
                    let isIncoming = link.toHarness == session.harness && link.toSessionId == session.sessionId
                    let isOutgoing = link.fromHarness == session.harness && link.fromSessionId == session.sessionId
                    let targetHarness = isIncoming ? link.fromHarness : link.toHarness
                    let targetSid = isIncoming ? link.fromSessionId : link.toSessionId
                    let targetTitle = isIncoming ? link.fromTitle : link.toTitle
                    let prefix = isIncoming ? "↳ 承接自" : (isOutgoing ? "↗ 交接至" : "⇄ 跨端")
                    let color = HubTheme.harnessColor(targetHarness)

                    Button {
                        coordinator.triggerHaptic(.light)
                        Task {
                            await coordinator.jumpToSessionFromAnywhere(
                                harness: targetHarness,
                                sessionId: targetSid,
                                title: targetTitle
                            )
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(prefix)
                                .font(.system(size: 10.5, weight: .bold))
                                .foregroundStyle(color)
                            Text(HubTheme.harnessShortTitle(targetHarness))
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(HubTheme.textPrimary)
                            Text("· \(targetTitle)")
                                .font(.system(size: 10.5))
                                .foregroundStyle(HubTheme.textSecondary)
                                .lineLimit(1)
                                .frame(maxWidth: 150, alignment: .leading)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(
                            Capsule()
                                .fill(HubTheme.surface)
                                .overlay(Capsule().stroke(color.opacity(0.38), lineWidth: 1))
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
        }
        .background(HubTheme.surface.opacity(0.85))
        .overlay(alignment: .bottom) { Divider().overlay(HubTheme.border) }
    }

    private func planProgressStrip(_ plan: HubPlanSummary) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                coordinator.triggerHaptic(.light)
                withAnimation(.easeInOut(duration: 0.2)) {
                    isPlanExpanded.toggle()
                }
            } label: {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 8) {
                        Image(systemName: "checklist")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(plan.percent >= 100 ? HubTheme.ok : HubTheme.accent)
                        Text("执行计划")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Text("\(plan.doneCount)/\(plan.totalCount) · \(plan.percent)%")
                            .font(.system(size: 11, weight: .semibold).monospacedDigit())
                            .foregroundStyle(plan.percent >= 100 ? HubTheme.ok : HubTheme.accent)
                        Spacer()
                        Image(systemName: isPlanExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(HubTheme.textTertiary)
                    }

                    ProgressView(value: plan.progressRatio)
                        .tint(plan.percent >= 100 ? HubTheme.ok : HubTheme.accent)

                    if let next = plan.nextPendingText, !next.isEmpty, !isPlanExpanded {
                        Text("下一步：\(next)")
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isPlanExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(plan.items) { item in
                        HStack(alignment: .top, spacing: 7) {
                            Image(systemName: item.isDone ? "checkmark.circle.fill" : (item.isInProgress ? "clock.arrow.circlepath" : "circle"))
                                .font(.system(size: 12))
                                .foregroundStyle(item.isDone ? HubTheme.ok : (item.isInProgress ? HubTheme.accent : HubTheme.textTertiary))
                                .padding(.top, 1)
                            Text(item.text)
                                .font(.system(size: 12))
                                .foregroundStyle(item.isDone ? HubTheme.textSecondary : HubTheme.textPrimary)
                                .strikethrough(item.isDone, color: HubTheme.textTertiary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 10)
            }
        }
        .background(HubTheme.surface)
        .overlay(alignment: .bottom) { Divider().overlay(HubTheme.border) }
    }

    // MARK: Smart Native Transcript

    private var transcriptSection: some View {
        let units = transcriptUnits.suffix(visibleUnitLimit)
        let hiddenCount = transcriptUnits.count - units.count
        let loadingHistory = coordinator.isLoadingSessionDetail && activeDetail == nil
        let lastUnitId = loadingHistory ? nil : units.last?.id ?? (matchesLiveStream ? "live-stream-card" : nil)
        return ScrollViewReader { proxy in
            ZStack(alignment: .bottomTrailing) {
                NativeTranscriptViewport(
                    transcriptID: initialSummary.id,
                    hasRows: lastUnitId != nil,
                    bottomID: "transcript-bottom",
                    spacing: 12,
                    bottomPadding: 18,
                    scrollActivity: transcriptScrollActivity,
                    measuresInitialRows: true,
                    onProximityChange: { isNear in
                        if isNear {
                            transcriptScrollActivity.markNearBottom()
                            isNearBottom = true
                            followBottomIntent = true
                            if hasNewProgressBelow { hasNewProgressBelow = false }
                        } else if transcriptScrollActivity.isUserScrolling {
                            isNearBottom = false
                            followBottomIntent = false
                            transcriptScrollActivity.cancelFollow()
                        } else if followBottomIntent && selectedTranscriptMessageId == nil {
                            if transcriptScrollActivity.canAutoFollowFromNonNear {
                                requestAutomaticFollow(proxy, fromNonNearProximity: true)
                            } else {
                                isNearBottom = false
                            }
                        } else {
                            isNearBottom = false
                        }
                    }
                ) {
                    if loadingHistory {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("正在加载对话记录…")
                                .font(.system(size: 13))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if units.isEmpty && !matchesLiveStream {
                        ContentUnavailableView(
                            "暂无消息记录",
                            systemImage: "text.bubble",
                            description: Text("在下方输入框发送第一条消息即可继续对话。")
                        )
                        .padding(.top, 40)
                    } else {
                        if hiddenCount > 0 {
                            Button {
                                coordinator.triggerHaptic(.light)
                                visibleUnitLimit += Self.expandUnitWindowStep
                            } label: {
                                Label("加载更早消息（剩余 \(hiddenCount) 组）", systemImage: "arrow.up.doc")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(HubTheme.accent)
                            }
                            .buttonStyle(.plain)
                            .frame(maxWidth: .infinity)
                        }
                        ForEach(units) { unit in
                            transcriptUnitView(unit)
                                .id(unit.id)
                        }

                        if matchesLiveStream {
                            LiveStreamingTurnCardView(
                                harness: session.harness,
                                stream: coordinator.liveStreamState,
                                loadImage: loadMediaClosure,
                                onSelectionChange: updateTranscriptSelection,
                                onQuoteReply: { item in
                                    coordinator.appendSessionQuote(roleLabel: item.sourceLabel, text: item.selectedText)
                                }
                            )
                            .id("live-stream-card")
                        }
                    }
                }
                .scrollDismissesKeyboard(.interactively)
                .refreshable {
                    await coordinator.openSession(session, pushIfNeeded: false, fresh: true)
                }
                .onChange(of: latestSteeringId) { _, id in
                    guard let id else { return }
                    pendingSteeringRevealId = "msg-\(id)"
                }
                .onChange(of: lastUnitId) { _, lastId in
                    guard lastId != nil else { return }
                    requestAutomaticFollow(proxy)
                }
                .task(id: pendingSteeringRevealId) {
                    guard let target = pendingSteeringRevealId else { return }
                    transcriptScrollActivity.cancelFollow()
                    await Task.yield()
                    guard !Task.isCancelled, pendingSteeringRevealId == target else { return }
                    defer { pendingSteeringRevealId = nil }
                    guard coordinator.activeDetail?.session.id == initialSummary.id,
                          transcriptUnits.contains(where: { $0.id == target }) else { return }
                    proxy.scrollTo(target, anchor: .bottom)
                }
                .onChange(of: coordinator.liveStreamState.liveText.utf16.count) { _, _ in
                    guard matchesLiveStream else { return }
                    requestAutomaticFollow(proxy)
                }
                .onChange(of: coordinator.liveStreamState.stepCount) { _, _ in
                    guard matchesLiveStream else { return }
                    requestAutomaticFollow(proxy)
                }
                .onChange(of: pendingScrollTargetId) { _, target in
                    guard let target else { return }
                    transcriptScrollActivity.cancelFollow()
                    pendingScrollTargetId = nil
                    followBottomIntent = false
                    if !units.contains(where: { $0.id == target }),
                       let index = transcriptUnits.firstIndex(where: { $0.id == target }) {
                        visibleUnitLimit = max(visibleUnitLimit, transcriptUnits.count - index)
                    }
                    DispatchQueue.main.async {
                        guard coordinator.activeDetail?.session.id == initialSummary.id else { return }
                        withAnimation(.easeInOut(duration: 0.28)) {
                            proxy.scrollTo(target, anchor: .top)
                        }
                    }
                }

                if selectedTranscriptMessageId == nil && (!isNearBottom || hasNewProgressBelow) {
                    Button {
                        transcriptScrollActivity.cancelFollow()
                        coordinator.triggerHaptic(.light)
                        followBottomIntent = true
                        hasNewProgressBelow = false
                        withAnimation(.easeOut(duration: 0.25)) {
                            proxy.scrollTo("transcript-bottom", anchor: .bottom)
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.down")
                                .font(.system(size: 11, weight: .bold))
                            Text(hasNewProgressBelow ? "有新进展" : "回到底部")
                                .font(.system(size: 12, weight: .semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(
                            Capsule()
                                .fill(hasNewProgressBelow ? HubTheme.accent : HubTheme.surfaceElevated)
                                .overlay(
                                    Capsule().stroke(
                                        hasNewProgressBelow ? HubTheme.accent : HubTheme.border,
                                        lineWidth: 1
                                    )
                                )
                                .shadow(color: Color.black.opacity(0.22), radius: 8, y: 3)
                        )
                    }
                    .buttonStyle(.plain)
                    .padding(.trailing, 14)
                    .padding(.bottom, 12)
                    .transition(.scale.combined(with: .opacity))
                }
            }
        }
    }

    private func requestAutomaticFollow(_ proxy: ScrollViewProxy, fromNonNearProximity: Bool = false) {
        if !fromNonNearProximity {
            transcriptScrollActivity.resetFollowBackoff()
        }
        guard pendingScrollTargetId == nil, pendingSteeringRevealId == nil else { return }
        guard (isNearBottom || followBottomIntent), selectedTranscriptMessageId == nil,
              !transcriptScrollActivity.isUserScrolling else {
            if !hasNewProgressBelow { hasNewProgressBelow = true }
            return
        }
        transcriptScrollActivity.requestFollow(fromNonNearProximity: fromNonNearProximity) {
            guard coordinator.activeDetail?.session.id == initialSummary.id,
                  selectedTranscriptMessageId == nil, pendingScrollTargetId == nil,
                  pendingSteeringRevealId == nil else { return }
            proxy.scrollTo("transcript-bottom", anchor: .bottom)
        }
    }

    @ViewBuilder
    private func transcriptUnitView(_ unit: TranscriptDisplayUnit) -> some View {
        switch unit {
        case .message(let msg):
            if msg.role == "user" {
                userMessageBubble(msg)
                    .onDisappear { updateTranscriptSelection(messageId: msg.id, selection: nil) }
            } else if msg.role == "system" || msg.systemContext {
                systemMessageCard(msg)
            } else {
                assistantMessageBubble(msg)
                    .onDisappear { updateTranscriptSelection(messageId: msg.id, selection: nil) }
            }
        case .singleStep(let step):
            singleStepDisclosureCard(step)
        case .stepGroup(let groupId, let steps):
            groupedStepsTimelineCard(groupId: groupId, steps: steps)
        }
    }

    private func userMessageBubble(_ msg: HubMessageItem) -> some View {
        let parsed = MarkdownBlockParser.parseUserQuotedPrefixDetailed(msg.text)
        let bodyText = parsed.body
        let lineCount = bodyText.split(separator: "\n", omittingEmptySubsequences: false).count
        let isLong = lineCount > 12 || bodyText.count > 560
        let isExpanded = expandedUserMessageIds.contains(msg.id)
        let displayBody: String = {
            if !isLong || isExpanded { return bodyText }
            let lines = bodyText.split(separator: "\n", omittingEmptySubsequences: false)
            let clippedLines = lines.prefix(10).joined(separator: "\n")
            if clippedLines.count > 480 {
                let idx = clippedLines.index(clippedLines.startIndex, offsetBy: 480)
                return String(clippedLines[..<idx]) + "…"
            }
            return clippedLines + "\n…"
        }()

        return HStack {
            Spacer(minLength: 28)
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Text("你")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(HubTheme.accent)
                    let ts = HubTheme.clockTime(fromMs: msg.timestampMs)
                    if !ts.isEmpty {
                        Text(ts)
                            .font(.system(size: 10.5).monospacedDigit())
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                    Spacer()
                    Button {
                        UIPasteboard.general.string = bodyText.isEmpty ? msg.text : bodyText
                        coordinator.triggerHaptic(.light)
                        coordinator.showToast("已复制消息")
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textSecondary)
                    }
                    .buttonStyle(.plain)
                }

                if !parsed.quotes.isEmpty {
                    UserQuoteCardView(quotes: parsed.quotes)
                }

                if !displayBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    RichMarkdownView(
                        text: displayBody,
                        sourceLabel: "你的消息",
                        messageId: msg.id,
                        allowPartialQuote: true,
                        loadImage: loadMediaClosure,
                        onSelectionDraftChange: { updateTranscriptSelection(messageId: msg.id, selection: $0) }
                    )
                }

                if isLong {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            if isExpanded {
                                expandedUserMessageIds.remove(msg.id)
                            } else {
                                expandedUserMessageIds.insert(msg.id)
                            }
                        }
                    } label: {
                        Text(isExpanded ? "收起" : "展开全文")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HubTheme.accent)
                    }
                    .buttonStyle(.plain)
                }

                if !msg.images.isEmpty {
                    HubMessageImageGrid(images: msg.images, loadImage: loadMediaClosure)
                }
            }
            .padding(12)
            .background(
                RoundedRectangle(cornerRadius: 15, style: .continuous)
                    .fill(HubTheme.accent.opacity(0.13))
                    .overlay(
                        RoundedRectangle(cornerRadius: 15, style: .continuous)
                            .stroke(HubTheme.accent.opacity(0.28), lineWidth: 1)
                    )
            )
        }
    }

    private func assistantMessageBubble(_ msg: HubMessageItem) -> some View {
        let harnessColor = HubTheme.harnessColor(session.harness)
        let harnessLabel = HubTheme.harnessShortTitle(session.harness)
        let isCopied = copiedMessageId == msg.id

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                HStack(spacing: 4) {
                    Circle()
                        .fill(harnessColor)
                        .frame(width: 7, height: 7)
                    Text(harnessLabel)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(harnessColor)
                }

                let ts = HubTheme.clockTime(fromMs: msg.timestampMs)
                if !ts.isEmpty {
                    Text(ts)
                        .font(.system(size: 10.5).monospacedDigit())
                        .foregroundStyle(HubTheme.textTertiary)
                }

                Spacer()

                Button {
                    UIPasteboard.general.string = MarkdownBlockParser.stripProtocolNoise(msg.text)
                    coordinator.triggerHaptic(.light)
                    copiedMessageId = msg.id
                    coordinator.showToast("已复制全文")
                    let capturedId = msg.id
                    Task {
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        if copiedMessageId == capturedId {
                            copiedMessageId = nil
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: isCopied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 10.5, weight: .semibold))
                        Text(isCopied ? "已复制" : "复制全文")
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(isCopied ? HubTheme.ok : HubTheme.textSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(HubTheme.surfaceSubtle))
                }
                .buttonStyle(.plain)

                Button {
                    coordinator.appendSessionQuote(roleLabel: "\(harnessLabel) 回复", text: MarkdownBlockParser.stripProtocolNoise(msg.text))
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "quote.bubble")
                            .font(.system(size: 10.5, weight: .semibold))
                        Text("引用")
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(HubTheme.textSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(HubTheme.surfaceSubtle))
                }
                .buttonStyle(.plain)
            }

            if !msg.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                RichMarkdownView(
                    text: msg.text,
                    sourceLabel: "\(harnessLabel) 回复",
                    messageId: msg.id,
                    allowPartialQuote: true,
                    loadImage: loadMediaClosure,
                    onQuoteReply: { item in
                        coordinator.appendSessionQuote(roleLabel: item.sourceLabel, text: item.selectedText)
                    },
                    onSelectionDraftChange: { updateTranscriptSelection(messageId: msg.id, selection: $0) }
                )
            }

            if !msg.images.isEmpty {
                HubMessageImageGrid(images: msg.images, loadImage: loadMediaClosure)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 15, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 15, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }

    private func updateTranscriptSelection(messageId: String, selection: QuoteReplyItem?) {
        if selection != nil, selectedTranscriptMessageId != messageId {
            selectedTranscriptMessageId = messageId
        } else if selection == nil, selectedTranscriptMessageId == messageId {
            selectedTranscriptMessageId = nil
        }
    }

    private func systemMessageCard(_ msg: HubMessageItem) -> some View {
        DisclosureGroup {
            Text(MarkdownBlockParser.stripProtocolNoise(msg.text))
                .font(.system(size: 12))
                .foregroundStyle(HubTheme.textSecondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 4)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "info.circle")
                    .font(.system(size: 11))
                    .foregroundStyle(HubTheme.textTertiary)
                Text(msg.title ?? "系统上下文")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(HubTheme.textSecondary)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(HubTheme.surfaceSubtle)
        )
    }

    private func singleStepDisclosureCard(_ step: HubMessageItem) -> some View {
        let icon: String = {
            if step.role == "reasoning" { return "brain" }
            if step.role == "tool" { return "wrench.and.screwdriver" }
            return "text.bubble"
        }()
        let tint: Color = {
            if step.role == "reasoning" { return HubTheme.groupColor("purple") }
            if step.role == "tool" { return HubTheme.accent }
            return HubTheme.textSecondary
        }()
        let cleaned = MarkdownBlockParser.stripProtocolNoise(step.text)

        return DisclosureGroup {
            VStack(alignment: .leading, spacing: 6) {
                if !cleaned.isEmpty {
                    if step.role == "tool" {
                        Text(cleaned)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(HubTheme.textSecondary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        RichMarkdownView(
                            text: cleaned,
                            sourceLabel: step.roleLabel,
                            messageId: step.id,
                            allowPartialQuote: true,
                            loadImage: loadMediaClosure,
                            onQuoteReply: { item in
                                coordinator.appendSessionQuote(roleLabel: item.sourceLabel, text: item.selectedText)
                            },
                            onSelectionDraftChange: { updateTranscriptSelection(messageId: step.id, selection: $0) }
                        )
                        .onDisappear { updateTranscriptSelection(messageId: step.id, selection: nil) }
                    }
                }
                if !step.images.isEmpty {
                    HubMessageImageGrid(images: step.images, loadImage: loadMediaClosure)
                }
            }
            .padding(.top, 6)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(tint)
                Text(step.roleLabel)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
                let snippet = cleaned.replacingOccurrences(of: "\n", with: " ")
                if !snippet.isEmpty {
                    Text(snippet)
                        .font(.system(size: 11))
                        .foregroundStyle(HubTheme.textTertiary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                let ts = HubTheme.clockTime(fromMs: step.timestampMs)
                if !ts.isEmpty {
                    Text(ts)
                        .font(.system(size: 10).monospacedDigit())
                        .foregroundStyle(HubTheme.textTertiary)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(HubTheme.surfaceElevated.opacity(0.75))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }

    private func groupedStepsTimelineCard(groupId: String, steps: [HubMessageItem]) -> some View {
        let reasoningCount = steps.filter { $0.role == "reasoning" }.count
        let toolCount = steps.filter { $0.role == "tool" }.count
        let commentaryCount = steps.count - reasoningCount - toolCount

        var summaryParts: [String] = []
        if toolCount > 0 { summaryParts.append("\(toolCount) 次工具") }
        if reasoningCount > 0 { summaryParts.append("\(reasoningCount) 段思考") }
        if commentaryCount > 0 { summaryParts.append("\(commentaryCount) 条进展") }
        let summaryText = summaryParts.joined(separator: " · ")

        let isExpandedBinding = Binding<Bool>(
            get: { expandedStepGroupIds.contains(groupId) },
            set: { open in
                if open {
                    expandedStepGroupIds.insert(groupId)
                } else {
                    expandedStepGroupIds.remove(groupId)
                }
            }
        )

        return DisclosureGroup(isExpanded: isExpandedBinding) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(steps) { step in
                    singleStepDisclosureCard(step)
                }
            }
            .padding(.top, 8)
        } label: {
            HStack(spacing: 7) {
                Image(systemName: "timeline.selection")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(HubTheme.accent)
                Text("执行过程 (\(steps.count) 步)")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                if !summaryText.isEmpty {
                    Text(summaryText)
                        .font(.system(size: 11))
                        .foregroundStyle(HubTheme.textSecondary)
                        .lineLimit(1)
                }
                Spacer()
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }

    private func buildTranscriptUnits(from messages: [HubMessageItem]) -> [TranscriptDisplayUnit] {
        var units: [TranscriptDisplayUnit] = []
        var pendingSteps: [HubMessageItem] = []

        func flushSteps() {
            guard !pendingSteps.isEmpty else { return }
            if pendingSteps.count >= 2 {
                let firstId = pendingSteps[0].id
                units.append(.stepGroup(id: "stepgrp-\(firstId)", steps: pendingSteps))
            } else {
                units.append(.singleStep(pendingSteps[0]))
            }
            pendingSteps.removeAll(keepingCapacity: true)
        }

        for msg in messages {
            let isStepRole = msg.role == "reasoning" || msg.role == "tool" || msg.phase == "commentary"
            if isStepRole && msg.images.isEmpty {
                pendingSteps.append(msg)
            } else {
                flushSteps()
                if isStepRole {
                    units.append(.singleStep(msg))
                } else {
                    units.append(.message(msg))
                }
            }
        }
        flushSteps()
        return units
    }

    // MARK: Follow-Up Queue Bar

    private func followUpQueueBar(_ items: [FollowUpQueueItem]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    isQueueExpanded.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "text.line.first.and.arrowtriangle.forward")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(HubTheme.accent)
                    Text("排队队列 (\(items.count))")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                    Text("本轮结束后按顺序自动发送")
                        .font(.system(size: 10.5))
                        .foregroundStyle(HubTheme.textTertiary)
                        .lineLimit(1)
                    Spacer()
                    Image(systemName: isQueueExpanded ? "chevron.down" : "chevron.up")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(HubTheme.textTertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isQueueExpanded {
                VStack(spacing: 5) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                        HStack(spacing: 8) {
                            Text("#\(idx + 1)")
                                .font(.system(size: 10, weight: .bold).monospacedDigit())
                                .foregroundStyle(HubTheme.accent)
                                .frame(width: 22)

                            let previewText: String = {
                                if !item.prompt.isEmpty {
                                    return item.prompt.replacingOccurrences(of: "\n", with: " ")
                                }
                                if let q = item.quotes.first {
                                    return "引用：\(q.collapsedPreview)"
                                }
                                return "排队消息"
                            }()
                            Text(previewText)
                                .font(.system(size: 12))
                                .foregroundStyle(HubTheme.textPrimary)
                                .lineLimit(1)

                            Spacer(minLength: 4)

                            if idx > 0 {
                                Button {
                                    coordinator.moveQueuedItemToFront(id: item.id)
                                    coordinator.triggerHaptic(.light)
                                } label: {
                                    Image(systemName: "arrow.up.to.line")
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(HubTheme.textSecondary)
                                        .padding(5)
                                        .background(Circle().fill(HubTheme.surfaceSubtle))
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("移到队首")
                            }

                            Button {
                                coordinator.popQueuedItemToComposer(id: item.id)
                                composerFocused = true
                            } label: {
                                Image(systemName: "pencil")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(HubTheme.accent)
                                    .padding(5)
                                    .background(Circle().fill(HubTheme.surfaceSubtle))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("放回输入框编辑")

                            Button {
                                coordinator.removeQueuedItem(id: item.id)
                                coordinator.triggerHaptic(.light)
                            } label: {
                                Image(systemName: "trash")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(HubTheme.danger)
                                    .padding(5)
                                    .background(Circle().fill(HubTheme.surfaceSubtle))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("删除排队项")
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .fill(HubTheme.surfaceElevated)
                        )
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(HubTheme.surface)
        .overlay(alignment: .top) { Divider().overlay(HubTheme.border) }
    }

    // MARK: Smart Native Composer

    private var hasComposerPayload: Bool {
        coordinator.sessionComposer.hasText
            || !coordinator.sessionQuotes.isEmpty
            || !coordinator.sessionImages.isEmpty
    }

    private var composerDock: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Quote chips strip
            if !coordinator.sessionQuotes.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(coordinator.sessionQuotes) { quote in
                            HStack(spacing: 5) {
                                Image(systemName: "quote.bubble.fill")
                                    .font(.system(size: 10))
                                    .foregroundStyle(HubTheme.accent)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(quote.sourceLabel)
                                        .font(.system(size: 9.5, weight: .bold))
                                        .foregroundStyle(HubTheme.accent)
                                    Text(quote.collapsedPreview)
                                        .font(.system(size: 11))
                                        .foregroundStyle(HubTheme.textPrimary)
                                        .lineLimit(1)
                                }
                                .frame(maxWidth: 180, alignment: .leading)

                                Button {
                                    coordinator.removeSessionQuote(id: quote.id)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(HubTheme.textSecondary)
                                        .padding(4)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(HubTheme.surfaceElevated)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .stroke(HubTheme.accent.opacity(0.32), lineWidth: 1)
                                    )
                            )
                        }

                        if coordinator.sessionQuotes.count >= 2 {
                            Button("清空引用") {
                                coordinator.clearSessionQuotes()
                            }
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(HubTheme.danger)
                            .padding(.horizontal, 8)
                        }
                    }
                    .padding(.horizontal, 12)
                }
            }

            // Image thumbnails strip
            if !coordinator.sessionImages.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(coordinator.sessionImages) { img in
                            ComposerImageThumbnailChip(item: img) {
                                coordinator.sessionImages.removeAll { $0.id == img.id }
                            }
                        }
                    }
                    .padding(.horizontal, 12)
                }
            }

            // Collapsible per-session controls pill + expanded pickers
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Button {
                        coordinator.triggerHaptic(.light)
                        withAnimation(.easeInOut(duration: 0.18)) {
                            showControlsBar.toggle()
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "slider.horizontal.3")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(HubTheme.accent)
                            Text(controlsSummaryText)
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(HubTheme.textSecondary)
                                .lineLimit(1)
                            Image(systemName: showControlsBar ? "chevron.up" : "chevron.down")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(HubTheme.textTertiary)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(
                            Capsule()
                                .fill(HubTheme.surfaceElevated)
                                .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
                        )
                    }
                    .buttonStyle(.plain)

                    Spacer()

                    // Compact assist buttons
                    let remainingImages = max(0, HubComposerImageProcessor.maxImages - coordinator.sessionImages.count)
                    Button {
                        coordinator.triggerHaptic(.light)
                        showPhotoPicker = true
                    } label: {
                        Image(systemName: "photo.badge.plus")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(remainingImages > 0 ? HubTheme.textPrimary : HubTheme.textTertiary)
                            .frame(width: 28, height: 26)
                            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(HubTheme.surfaceSubtle))
                    }
                    .buttonStyle(.plain)
                    .disabled(remainingImages == 0)

                    Button {
                        coordinator.triggerHaptic(.light)
                        showQuickCommandsSheet = true
                    } label: {
                        Image(systemName: "bolt.fill")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HubTheme.warn)
                            .frame(width: 28, height: 26)
                            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(HubTheme.surfaceSubtle))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("快捷指令")

                    Button {
                        coordinator.triggerHaptic(.light)
                        showSlashAssistSheet = true
                    } label: {
                        Text("/")
                            .font(.system(size: 13, weight: .bold, design: .monospaced))
                            .foregroundStyle(HubTheme.textPrimary)
                            .frame(width: 26, height: 26)
                            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(HubTheme.surfaceSubtle))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("斜杠指令")

                    Button {
                        coordinator.triggerHaptic(.light)
                        showMentionAssistSheet = true
                    } label: {
                        Text("@")
                            .font(.system(size: 13, weight: .bold, design: .monospaced))
                            .foregroundStyle(HubTheme.textPrimary)
                            .frame(width: 26, height: 26)
                            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(HubTheme.surfaceSubtle))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("引用文件与记忆")
                }
                .padding(.horizontal, 12)

                if showControlsBar {
                    sessionControlsPickersRow
                        .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }

            // Text input + submit/stop/steer/queue buttons
            HStack(alignment: .bottom, spacing: 8) {
                NativeAssistedComposer(
                    coordinator: coordinator,
                    harness: session.harness,
                    cwd: session.cwd,
                    isChat: true,
                    isRunning: isSessionBusy,
                    placeholder: isSessionBusy ? "输入中途引导或排队跟进…" : "输入消息、指令或跟进…",
                    draft: .composer(coordinator.sessionComposer),
                    isFocused: $composerFocused,
                    canSubmit: { hasComposerPayload && !coordinator.isSendingTurn },
                    onSubmit: { Task { await submitComposerFromQuickCommand() } },
                    onTextChanged: { _ in coordinator.persistSessionDraftDebounced() },
                    onSlashAction: performSlashAction
                )
                .padding(.horizontal, 4)
                .background(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(HubTheme.surfaceElevated)
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(composerFocused ? HubTheme.accent.opacity(0.65) : HubTheme.border, lineWidth: 1)
                        )
                )

                if isSessionBusy {
                    runningSubmitControls
                } else {
                    Button {
                        Task { await sendCurrentTurn(steer: false) }
                    } label: {
                        Group {
                            if coordinator.isSendingTurn {
                                ProgressView()
                                    .tint(.white)
                                    .scaleEffect(0.8)
                            } else {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: 16, weight: .bold))
                                    .foregroundStyle(.white)
                            }
                        }
                        .frame(width: 36, height: 36)
                        .background(
                            Circle().fill(
                                (hasComposerPayload && !coordinator.isSendingTurn)
                                    ? HubTheme.accent
                                    : HubTheme.textTertiary.opacity(0.35)
                            )
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(!hasComposerPayload || coordinator.isSendingTurn)
                    .accessibilityLabel("发送消息")
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
        }
        .padding(.top, 8)
        .background(HubTheme.surface)
        .overlay(alignment: .top) { Divider().overlay(HubTheme.border) }
    }

    private var controlsSummaryText: String {
        var parts: [String] = []
        let m = selectedModel.isEmpty ? session.model : selectedModel
        parts.append(m.isEmpty ? "默认模型" : m)
        let e = selectedEffort.isEmpty ? session.reasoningEffort : selectedEffort
        if !e.isEmpty { parts.append(HubSessionDisplayHelper.effortLabel(e)) }
        let p = selectedPermission.isEmpty ? session.permission : selectedPermission
        if !p.isEmpty { parts.append(p) }
        if !selectedMode.isEmpty { parts.append(selectedMode) }
        return parts.joined(separator: " · ")
    }

    private var sessionControlsPickersRow: some View {
        let models = HubSessionDisplayHelper.modelOptions(for: session.harness, coordinator: coordinator)
        let activeModelId = selectedModel.isEmpty ? session.model : selectedModel
        let efforts = HubSessionDisplayHelper.effortOptions(for: session.harness, modelId: activeModelId, coordinator: coordinator)
        let perms = HubSessionDisplayHelper.permissionOptions(for: session.harness, descriptor: coordinator.capabilities[session.harness])
        let modes = HubSessionDisplayHelper.modeOptions(for: session.harness, descriptor: coordinator.capabilities[session.harness])

        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
                if !models.isEmpty {
                    Menu {
                        Button("跟随会话默认") { selectedModel = "" }
                        ForEach(models) { opt in
                            Button {
                                selectedModel = opt.id
                            } label: {
                                let suffix = opt.quotaText.isEmpty ? "" : " (\(opt.quotaText))"
                                if selectedModel == opt.id {
                                    Label("\(opt.label)\(suffix)", systemImage: "checkmark")
                                } else {
                                    Text("\(opt.label)\(suffix)")
                                }
                            }
                        }
                    } label: {
                        controlMenuPill(title: "模型", value: activeModelId.isEmpty ? "默认" : activeModelId)
                    }
                }

                if !efforts.isEmpty {
                    Menu {
                        Button("默认") { selectedEffort = "" }
                        ForEach(efforts, id: \.self) { eff in
                            Button {
                                selectedEffort = eff
                            } label: {
                                if selectedEffort == eff {
                                    Label(HubSessionDisplayHelper.effortLabel(eff), systemImage: "checkmark")
                                } else {
                                    Text(HubSessionDisplayHelper.effortLabel(eff))
                                }
                            }
                        }
                    } label: {
                        let current = selectedEffort.isEmpty ? session.reasoningEffort : selectedEffort
                        controlMenuPill(title: "思考", value: current.isEmpty ? "默认" : HubSessionDisplayHelper.effortLabel(current))
                    }
                }

                if !perms.isEmpty {
                    Menu {
                        Button("保持当前") { selectedPermission = "" }
                        ForEach(perms, id: \.id) { perm in
                            Button {
                                selectedPermission = perm.id
                            } label: {
                                if selectedPermission == perm.id {
                                    Label(perm.label, systemImage: "checkmark")
                                } else {
                                    Text(perm.label)
                                }
                            }
                        }
                    } label: {
                        let current = selectedPermission.isEmpty ? session.permission : selectedPermission
                        let label = perms.first(where: { $0.id == current })?.label ?? (current.isEmpty ? "默认" : current)
                        controlMenuPill(title: "权限", value: label)
                    }
                }

                if !modes.isEmpty {
                    Menu {
                        Button("默认模式") { selectedMode = "" }
                        ForEach(modes, id: \.id) { mode in
                            Button {
                                selectedMode = mode.id
                            } label: {
                                if selectedMode == mode.id {
                                    Label(mode.label, systemImage: "checkmark")
                                } else {
                                    Text(mode.label)
                                }
                            }
                        }
                    } label: {
                        let label = modes.first(where: { $0.id == selectedMode })?.label ?? (selectedMode.isEmpty ? "默认" : selectedMode)
                        controlMenuPill(title: "模式", value: label)
                    }
                }
            }
            .padding(.horizontal, 12)
        }
    }

    private func controlMenuPill(title: String, value: String) -> some View {
        HStack(spacing: 4) {
            Text(title)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(HubTheme.textTertiary)
            Text(value)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(HubTheme.textPrimary)
                .lineLimit(1)
                .frame(maxWidth: 130, alignment: .leading)
            Image(systemName: "chevron.up.chevron.down")
                .font(.system(size: 8.5))
                .foregroundStyle(HubTheme.textTertiary)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(HubTheme.surfaceElevated)
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }

    private var runningSubmitControls: some View {
        HStack(spacing: 6) {
            if hasComposerPayload {
                if activeDetail?.canSteer == true &&
                    ((session.harness != "antigravity" && activeDetail?.session.nativeDesktopConnected != true) || coordinator.sessionImages.isEmpty) {
                    Button {
                        Task { await sendCurrentTurn(steer: true) }
                    } label: {
                        Text("引导")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .frame(height: 36)
                            .background(Capsule().fill(HubTheme.accent))
                    }
                    .buttonStyle(.plain)
                    .disabled(coordinator.isSendingTurn)
                }

                Menu {
                    Button {
                        coordinator.enqueueCurrentComposer(toFront: false)
                    } label: {
                        Label("加入队尾排队", systemImage: "text.append")
                    }
                    Button {
                        coordinator.enqueueCurrentComposer(toFront: true)
                    } label: {
                        Label("排到队首（优先发送）", systemImage: "arrow.up.to.line")
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "text.badge.plus")
                            .font(.system(size: 11, weight: .semibold))
                        Text("排队")
                            .font(.system(size: 12, weight: .semibold))
                    }
                    .foregroundStyle(HubTheme.textPrimary)
                    .padding(.horizontal, 9)
                    .frame(height: 36)
                    .background(
                        Capsule()
                            .fill(HubTheme.surfaceElevated)
                            .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
                    )
                } primaryAction: {
                    coordinator.enqueueCurrentComposer(toFront: false)
                }
            }

            Button {
                Task { await coordinator.interruptActiveSession() }
            } label: {
                Image(systemName: "stop.fill")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 36, height: 36)
                    .background(Circle().fill(HubTheme.danger))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("停止运行")
        }
    }

    // MARK: Actions

    private func syncOverridesFromSession(_ s: HubSessionSummary) {
        if selectedModel.isEmpty && !s.model.isEmpty {
            selectedModel = s.model
        }
        if selectedEffort.isEmpty && !s.reasoningEffort.isEmpty {
            selectedEffort = s.reasoningEffort
        }
        if selectedPermission.isEmpty && !s.permission.isEmpty {
            selectedPermission = s.permission
        }
    }

    private func sendCurrentTurn(steer: Bool) async {
        composerFocused = false
        await coordinator.sendActiveSessionTurn(
            overrideModel: selectedModel.isEmpty ? nil : selectedModel,
            overrideEffort: selectedEffort.isEmpty ? nil : selectedEffort,
            overridePermission: selectedPermission.isEmpty ? nil : selectedPermission,
            overrideMode: selectedMode.isEmpty ? nil : selectedMode,
            steer: steer
        )
    }

    private func submitComposerFromQuickCommand() async {
        if isSessionBusy {
            coordinator.enqueueCurrentComposer(toFront: false)
        } else {
            await sendCurrentTurn(steer: false)
        }
    }

    private func insertIntoSessionComposer(_ snippet: String) {
        let trimmed = snippet
        guard !trimmed.isEmpty else { return }
        if coordinator.sessionComposerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            coordinator.sessionComposerText = trimmed
        } else if coordinator.sessionComposerText.hasSuffix(" ") || coordinator.sessionComposerText.hasSuffix("\n") {
            coordinator.sessionComposerText += trimmed
        } else {
            coordinator.sessionComposerText += " " + trimmed
        }
        coordinator.persistSessionDraftDebounced()
        composerFocused = true
    }

    private func applySlashCommand(_ cmd: HubSlashCommand) {
        if !performSlashAction(cmd) {
            insertIntoSessionComposer(cmd.actionInsertText.isEmpty ? "\(cmd.cmd) " : cmd.actionInsertText)
        }
    }

    private func performSlashAction(_ cmd: HubSlashCommand) -> Bool {
        switch cmd.actionKind {
        case "set_option":
            let key = cmd.actionOptionKey
            let val = cmd.actionOptionValue
            switch key {
            case "model":
                selectedModel = val
            case "reasoningEffort", "thinking":
                selectedEffort = val
            case "sandbox", "agyPermission", "claudeMode", "permission":
                selectedPermission = val
            case "collaborationMode", "copilotMode", "agyMode", "museMode":
                selectedMode = val
            default:
                break
            }
            showControlsBar = true
            coordinator.triggerHaptic(.light)
            coordinator.showToast("已应用 \(cmd.label)")

        case "open_picker":
            showControlsBar = true
            coordinator.triggerHaptic(.light)

        case "ui_action":
            switch cmd.actionOptionKey {
            case "rename_session":
                renameDraft = session.title
                showRenameAlert = true
            case "toggle_pin":
                Task { await coordinator.togglePin(session) }
            case "group_session":
                showGroupPickerSheet = true
            case "stop_run":
                Task { await coordinator.interruptActiveSession() }
            case "new_session":
                coordinator.launchpadInitialHarness = session.harness
                coordinator.showLaunchpadSheet = true
            default:
                break
            }

        default:
            return false
        }
        return true
    }
}

// MARK: - Live Streaming Card (Session-Scoped)

private struct LiveStreamingTurnCardView: View {
    let harness: String
    let stream: LiveRunStreamState
    let loadImage: (@Sendable (String) async -> Data?)?
    let onSelectionChange: (String, QuoteReplyItem?) -> Void
    let onQuoteReply: (QuoteReplyItem) -> Void

    @State private var showReasoning = false
    @State private var showRecentSteps = false

    var body: some View {
        let color = HubTheme.harnessColor(harness)
        VStack(alignment: .leading, spacing: 8) {
            // Live Progress Strip with ticking MM:SS timer
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                let elapsedSec = max(0, Int(ctx.date.timeIntervalSince(stream.startedAt ?? ctx.date)))
                let mmss = String(format: "%02d:%02d", elapsedSec / 60, elapsedSec % 60)
                HStack(spacing: 7) {
                    if stream.isStreaming {
                        ProgressView()
                            .scaleEffect(0.75)
                            .tint(color)
                    } else {
                        Circle()
                            .fill(stream.errorText != nil ? HubTheme.danger : HubTheme.ok)
                            .frame(width: 7, height: 7)
                    }

                    Text(stream.isStreaming ? "\(HubTheme.harnessShortTitle(harness)) 运行中" : (stream.errorText != nil ? "执行异常" : "本轮完成"))
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(stream.errorText != nil ? HubTheme.danger : color)

                    Text(mmss)
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(HubTheme.textSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(HubTheme.surfaceSubtle))

                    if stream.stepCount > 0 {
                        Text("\(stream.stepCount) 步")
                            .font(.system(size: 11, weight: .medium).monospacedDigit())
                            .foregroundStyle(HubTheme.textSecondary)
                    }

                    Spacer()

                    if let tool = stream.activeToolTitle, !tool.isEmpty {
                        HubPillTag(tool, color: HubTheme.accent, icon: "wrench.fill")
                            .frame(maxWidth: 140, alignment: .trailing)
                    }
                }
            }

            if let prog = stream.progressText, !prog.isEmpty {
                Text(prog)
                    .font(.system(size: 12))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(2)
            }

            if !stream.reasoningText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                DisclosureGroup(isExpanded: $showReasoning) {
                    Text(stream.reasoningText)
                        .font(.system(size: 12))
                        .foregroundStyle(HubTheme.textSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 4)
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "brain")
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.groupColor("purple"))
                        Text(stream.reasoningDone ? "思考完成" : "正在思考…")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                        let preview = stream.reasoningText.replacingOccurrences(of: "\n", with: " ")
                        Text(preview)
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textTertiary)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(HubTheme.surfaceElevated)
                )
            }

            if !stream.commentaries.isEmpty || !stream.liveCommentary.isEmpty || !stream.recentTools.isEmpty {
                DisclosureGroup(isExpanded: $showRecentSteps) {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(Array(stream.recentTools.enumerated()), id: \.offset) { _, tool in
                            HStack(spacing: 5) {
                                Image(systemName: "wrench")
                                    .font(.system(size: 10))
                                    .foregroundStyle(HubTheme.accent)
                                Text(tool)
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(HubTheme.textSecondary)
                            }
                        }
                        ForEach(Array(stream.commentaries.enumerated()), id: \.offset) { _, note in
                            Text("• \(note)")
                                .font(.system(size: 11.5))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                        if !stream.liveCommentary.isEmpty {
                            Text(stream.liveCommentary)
                                .font(.system(size: 11.5))
                                .foregroundStyle(HubTheme.textPrimary)
                        }
                    }
                    .padding(.top, 4)
                } label: {
                    let count = stream.recentTools.count + stream.commentaries.count + (stream.liveCommentary.isEmpty ? 0 : 1)
                    HStack(spacing: 5) {
                        Image(systemName: "list.bullet.rectangle")
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.accent)
                        Text("实时步骤 (\(count))")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(HubTheme.surfaceElevated)
                )
            }

            if !stream.liveText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let messageId = "live-\(stream.activeRunId ?? "run")"
                RichMarkdownView(
                    text: stream.liveText,
                    sourceLabel: "\(HubTheme.harnessShortTitle(harness)) 实时输出",
                    messageId: messageId,
                    allowPartialQuote: true,
                    isStreaming: stream.isStreaming,
                    loadImage: loadImage,
                    onQuoteReply: onQuoteReply,
                    onSelectionDraftChange: { onSelectionChange(messageId, $0) }
                )
                .onDisappear { onSelectionChange(messageId, nil) }
            }

            if let err = stream.errorText, !err.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(HubTheme.danger)
                    Text(err)
                        .font(.system(size: 12))
                        .foregroundStyle(HubTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(HubTheme.danger.opacity(0.12))
                )
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 15, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 15, style: .continuous)
                        .stroke(color.opacity(0.45), lineWidth: 1.2)
                )
        )
    }
}

// MARK: - Full 4-Kind Pending Interaction Dock

private struct PendingInteractionDockView: View {
    let interactions: [HubPendingInteraction]
    let onOpen: () -> Void

    var body: some View {
        if let active = interactions.first {
            Button(action: onOpen) {
                HStack(spacing: 9) {
                    Image(systemName: "questionmark.bubble.fill")
                        .foregroundStyle(HubTheme.warn)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(interactions.count > 1 ? "有 \(interactions.count) 项待处理" : (active.title.isEmpty ? "需要你的确认" : active.title))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                            .lineLimit(1)
                        let preview = [active.questions.first?.question ?? "", active.prompt, active.message]
                            .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                        if let preview {
                            Text(preview)
                                .font(.footnote)
                                .foregroundStyle(HubTheme.textSecondary)
                                .lineLimit(2)
                        }
                    }
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.up")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(HubTheme.textSecondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .background(HubTheme.surface)
            .overlay(alignment: .top) { Divider().overlay(HubTheme.warn.opacity(0.5)) }
            .accessibilityHint("打开待处理问题和确认项")
        }
    }
}

private struct PendingInteractionsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var coordinator: AppCoordinator
    let interactions: [HubPendingInteraction]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 12) {
                    ForEach(interactions) { interaction in
                        PendingInteractionCardView(coordinator: coordinator, interaction: interaction)
                    }
                }
                .padding(12)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(HubTheme.canvas)
            .navigationTitle("待处理问题")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }
}

struct PendingInteractionCardView: View {
    @ObservedObject var coordinator: AppCoordinator
    let interaction: HubPendingInteraction
    var onResponded: (() -> Void)? = nil

    @State private var showDetails = false
    @State private var isSubmitting = false
    @State private var planFeedback: String = ""
    @State private var selectedOptionsByQ: [String: [String]] = [:]
    @State private var freeformByQ: [String: String] = [:]
    @State private var formValues: [String: String] = [:]
    @State private var multiFormValues: [String: [String]] = [:]

    private var normalizedKind: String {
        switch interaction.kind.lowercased() {
        case "user_input", "request_user_input": return "user_input"
        case "form_elicitation": return "form_elicitation"
        case "exit_plan_mode": return "exit_plan_mode"
        default: return "approval"
        }
    }

    private var effectiveQuestions: [HubInteractionQuestion] {
        if !interaction.questions.isEmpty {
            return interaction.questions
        }
        return [
            HubInteractionQuestion(
                id: "q1",
                header: "",
                question: interaction.prompt.isEmpty ? interaction.message : interaction.prompt,
                options: interaction.options,
                allowFreeform: true,
                multiSelect: false,
                isSecret: false
            )
        ]
    }

    private var kindBadgeMeta: (icon: String, badge: String) {
        switch normalizedKind {
        case "user_input": return ("questionmark.bubble.fill", "等待回答")
        case "form_elicitation": return ("list.bullet.clipboard.fill", "等待填写")
        case "exit_plan_mode": return ("map.fill", "规划确认")
        default: return ("checkmark.shield.fill", "等待审批")
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Card Header
            HStack(spacing: 7) {
                Image(systemName: kindBadgeMeta.icon)
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(HubTheme.warn)
                Text(interaction.title.isEmpty ? "需要你的确认" : interaction.title)
                    .font(.system(size: 13.5, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(2)
                Spacer(minLength: 4)
                HubPillTag(kindBadgeMeta.badge, color: HubTheme.warn)
            }

            switch normalizedKind {
            case "approval":
                approvalBody
            case "exit_plan_mode":
                exitPlanModeBody
            case "user_input":
                userInputBody
            case "form_elicitation":
                formElicitationBody
            default:
                approvalBody
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(HubTheme.surfaceElevated)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(HubTheme.warn.opacity(0.45), lineWidth: 1.2)
                )
        )
        .onAppear {
            seedFormDefaults()
        }
    }

    @ViewBuilder
    private var detailsDisclosure: some View {
        if !interaction.detailsPreview.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            DisclosureGroup(isExpanded: $showDetails) {
                ScrollView(.horizontal, showsIndicators: true) {
                    Text(interaction.detailsPreview)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.92))
                        .textSelection(.enabled)
                        .padding(9)
                }
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(HubTheme.codeBackground)
                )
                .padding(.top, 4)
            } label: {
                Text("查看命令 / 变更详情")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(HubTheme.accent)
            }
        }
    }

    private var approvalBody: some View {
        let promptText = interaction.message.isEmpty ? interaction.prompt : interaction.message
        let actions: [HubInteractionAction] = interaction.actions.isEmpty
            ? [
                HubInteractionAction(id: "decline", label: "拒绝", style: "danger"),
                HubInteractionAction(id: "acceptForSession", label: "本会话允许", style: "secondary"),
                HubInteractionAction(id: "accept", label: "允许一次", style: "primary"),
            ]
            : interaction.actions

        return VStack(alignment: .leading, spacing: 8) {
            if !promptText.isEmpty {
                Text(promptText)
                    .font(.system(size: 13))
                    .foregroundStyle(HubTheme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            detailsDisclosure
            HubFlowLayout(spacing: 8, lineSpacing: 8) {
                ForEach(actions) { action in
                    interactionActionButton(action) {
                        await submitPayload(.approval(decision: action.id))
                    }
                }
            }
        }
    }

    private var exitPlanModeBody: some View {
        let promptText = interaction.message.isEmpty ? interaction.prompt : interaction.message
        let actions: [HubInteractionAction] = interaction.actions.isEmpty
            ? [
                HubInteractionAction(id: "reject", label: "拒绝并修改", style: "danger"),
                HubInteractionAction(id: "approve", label: "批准执行", style: "primary"),
            ]
            : interaction.actions

        return VStack(alignment: .leading, spacing: 8) {
            if !promptText.isEmpty {
                Text(promptText)
                    .font(.system(size: 13))
                    .foregroundStyle(HubTheme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            detailsDisclosure
            TextField("补充修改建议或约束（可选）", text: $planFeedback)
                .font(.system(size: 13))
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(HubTheme.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .stroke(HubTheme.border, lineWidth: 1)
                        )
                )
            HubFlowLayout(spacing: 8, lineSpacing: 8) {
                ForEach(actions) { action in
                    interactionActionButton(action) {
                        let fb = planFeedback.trimmingCharacters(in: .whitespacesAndNewlines)
                        await submitPayload(.exitPlanMode(action: action.id, feedback: fb.isEmpty ? nil : fb))
                    }
                }
            }
        }
    }

    private var userInputBody: some View {
        let questions = effectiveQuestions
        return VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(questions.enumerated()), id: \.element.id) { idx, question in
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        if questions.count > 1 {
                            Text("\(idx + 1)/\(questions.count)")
                                .font(.system(size: 10, weight: .bold).monospacedDigit())
                                .foregroundStyle(HubTheme.accent)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(Capsule().fill(HubTheme.accent.opacity(0.15)))
                        }
                        if !question.header.isEmpty {
                            Text(question.header)
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                        if question.multiSelect {
                            Text("可多选")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(HubTheme.textTertiary)
                        }
                    }

                    if !question.question.isEmpty {
                        Text(question.question)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(HubTheme.textPrimary)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if !question.options.isEmpty {
                        HubFlowLayout(spacing: 6, lineSpacing: 6) {
                            ForEach(question.options) { opt in
                                let selectedList = selectedOptionsByQ[question.id] ?? []
                                let isSelected = selectedList.contains(opt.value)
                                Button {
                                    coordinator.triggerHaptic(.light)
                                    toggleOption(opt.value, for: question)
                                } label: {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 4) {
                                            Image(systemName: question.multiSelect
                                                ? (isSelected ? "checkmark.square.fill" : "square")
                                                : (isSelected ? "largecircle.fill.circle" : "circle"))
                                                .font(.system(size: 11))
                                            Text(opt.label)
                                                .font(.system(size: 12, weight: .semibold))
                                        }
                                        if !opt.description.isEmpty {
                                            Text(opt.description)
                                                .font(.system(size: 10.5))
                                                .foregroundStyle(isSelected ? Color.white.opacity(0.85) : HubTheme.textSecondary)
                                                .lineLimit(2)
                                        }
                                    }
                                    .foregroundStyle(isSelected ? .white : HubTheme.textPrimary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(
                                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                                            .fill(isSelected ? HubTheme.accent : HubTheme.surface)
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                                    .stroke(isSelected ? HubTheme.accent : HubTheme.border, lineWidth: 1)
                                            )
                                    )
                                    .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(isSelected ? .isSelected : [])
                            }
                        }
                    }

                    if question.allowFreeform || question.options.isEmpty {
                        let binding = Binding<String>(
                            get: { freeformByQ[question.id] ?? "" },
                            set: { text in
                                freeformByQ[question.id] = text
                                if !question.multiSelect && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    selectedOptionsByQ[question.id] = []
                                }
                            }
                        )
                        Group {
                            if question.isSecret {
                                SecureField("输入私密内容…", text: binding)
                            } else {
                                TextField(question.options.isEmpty ? "输入你的回答…" : "或输入自定义回答（可选）…", text: binding)
                            }
                        }
                        .font(.system(size: 13))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .fill(HubTheme.surface)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                                        .stroke(HubTheme.border, lineWidth: 1)
                                )
                        )
                    }
                }
            }

            HStack(spacing: 8) {
                Button {
                    Task { await submitPayload(.approval(decision: "dismiss")) }
                } label: {
                    Text("跳过 / 取消")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textSecondary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .fill(HubTheme.surface)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                                        .stroke(HubTheme.border, lineWidth: 1)
                                )
                        )
                }
                .buttonStyle(.plain)
                .disabled(isSubmitting)

                Spacer()

                Button {
                    Task { await submitUserInputAnswers(questions: questions) }
                } label: {
                    HStack(spacing: 5) {
                        if isSubmitting { ProgressView().scaleEffect(0.75).tint(.white) }
                        Text("提交回答")
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(HubTheme.accent)
                    )
                }
                .buttonStyle(.plain)
                .disabled(isSubmitting)
            }
        }
    }

    private var formElicitationBody: some View {
        let promptText = interaction.message.isEmpty ? interaction.prompt : interaction.message
        return VStack(alignment: .leading, spacing: 10) {
            if !promptText.isEmpty {
                Text(promptText)
                    .font(.system(size: 13))
                    .foregroundStyle(HubTheme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            detailsDisclosure

            ForEach(interaction.formFields) { field in
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 4) {
                        Text(field.title)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                        if field.required {
                            Text("*")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(HubTheme.danger)
                        }
                    }

                    if !field.description.isEmpty {
                        Text(field.description)
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textSecondary)
                    }

                    if field.type.lowercased() == "boolean" {
                        let boolBinding = Binding<Bool>(
                            get: { (formValues[field.name] ?? field.defaultValue).lowercased() == "true" },
                            set: { formValues[field.name] = $0 ? "true" : "false" }
                        )
                        Toggle(isOn: boolBinding) {
                            Text(boolBinding.wrappedValue ? "是 (true)" : "否 (false)")
                                .font(.system(size: 12.5))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                        .tint(HubTheme.accent)
                    } else if field.isMultiSelect && !field.enumValues.isEmpty {
                        let currentList = multiFormValues[field.name] ?? field.defaultValues
                        HubFlowLayout(spacing: 6, lineSpacing: 6) {
                            ForEach(field.enumValues, id: \.self) { val in
                                let selected = currentList.contains(val)
                                Button {
                                    var next = multiFormValues[field.name] ?? field.defaultValues
                                    if let idx = next.firstIndex(of: val) {
                                        next.remove(at: idx)
                                    } else {
                                        next.append(val)
                                    }
                                    multiFormValues[field.name] = next
                                    coordinator.triggerHaptic(.light)
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: selected ? "checkmark.square.fill" : "square")
                                            .font(.system(size: 11))
                                        Text(field.displayTitle(for: val))
                                            .font(.system(size: 12, weight: .semibold))
                                    }
                                    .foregroundStyle(selected ? .white : HubTheme.textPrimary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(
                                        Capsule()
                                            .fill(selected ? HubTheme.accent : HubTheme.surface)
                                            .overlay(Capsule().stroke(selected ? HubTheme.accent : HubTheme.border, lineWidth: 1))
                                    )
                                    .contentShape(Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(selected ? .isSelected : [])
                            }
                        }
                    } else if !field.enumValues.isEmpty {
                        let current = formValues[field.name] ?? field.defaultValue
                        HubFlowLayout(spacing: 6, lineSpacing: 6) {
                            ForEach(field.enumValues, id: \.self) { val in
                                let selected = current == val
                                Button {
                                    formValues[field.name] = val
                                    coordinator.triggerHaptic(.light)
                                } label: {
                                    Text(field.displayTitle(for: val))
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(selected ? .white : HubTheme.textPrimary)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(
                                            Capsule()
                                                .fill(selected ? HubTheme.accent : HubTheme.surface)
                                                .overlay(Capsule().stroke(selected ? HubTheme.accent : HubTheme.border, lineWidth: 1))
                                        )
                                        .contentShape(Capsule())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    } else {
                        let textBinding = Binding<String>(
                            get: { formValues[field.name] ?? field.defaultValue },
                            set: { formValues[field.name] = $0 }
                        )
                        TextField("填写 \(field.title)…", text: textBinding)
                            .font(.system(size: 13))
                            .keyboardType((field.type == "number" || field.type == "integer") ? .decimalPad : .default)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .fill(HubTheme.surface)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                                            .stroke(HubTheme.border, lineWidth: 1)
                                    )
                            )
                    }
                }
            }

            HStack(spacing: 8) {
                Button {
                    Task { await submitPayload(.formElicitation(action: "decline", content: [:])) }
                } label: {
                    Text("拒绝")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(HubTheme.danger)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .fill(HubTheme.danger.opacity(0.12))
                        )
                }
                .buttonStyle(.plain)
                .disabled(isSubmitting)

                Spacer()

                Button {
                    Task { await submitFormElicitation() }
                } label: {
                    HStack(spacing: 5) {
                        if isSubmitting { ProgressView().scaleEffect(0.75).tint(.white) }
                        Text("接受并提交")
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(HubTheme.accent)
                    )
                }
                .buttonStyle(.plain)
                .disabled(isSubmitting)
            }
        }
    }

    private func interactionActionButton(
        _ action: HubInteractionAction,
        perform: @escaping () async -> Void
    ) -> some View {
        let style = action.style.lowercased()
        let bg: Color = {
            if style == "primary" { return HubTheme.accent }
            if style == "danger" { return HubTheme.danger.opacity(0.15) }
            return HubTheme.surface
        }()
        let fg: Color = {
            if style == "primary" { return .white }
            if style == "danger" { return HubTheme.danger }
            return HubTheme.textPrimary
        }()

        return Button {
            Task { await perform() }
        } label: {
            Text(isSubmitting ? "处理中…" : action.label)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(fg)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(bg)
                        .overlay(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .stroke(style == "primary" ? Color.clear : HubTheme.border, lineWidth: 1)
                        )
                )
        }
        .buttonStyle(.plain)
        .disabled(isSubmitting)
    }

    private func toggleOption(_ value: String, for question: HubInteractionQuestion) {
        var current = selectedOptionsByQ[question.id] ?? []
        if question.multiSelect {
            if let idx = current.firstIndex(of: value) {
                current.remove(at: idx)
            } else {
                current.append(value)
            }
        } else {
            current = (question.allowEmpty == true && current == [value]) ? [] : [value]
            freeformByQ[question.id] = ""
        }
        selectedOptionsByQ[question.id] = current
    }

    private func submitUserInputAnswers(questions: [HubInteractionQuestion]) async {
        var answers: [String: [String]] = [:]
        for q in questions {
            let custom = (freeformByQ[q.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let chosenOpts = selectedOptionsByQ[q.id] ?? []
            var values: [String] = []
            if q.multiSelect {
                values = chosenOpts
                if !custom.isEmpty { values.append(custom) }
            } else if !custom.isEmpty {
                values = [custom]
            } else {
                values = chosenOpts
            }
            if values.isEmpty && q.allowEmpty != true {
                let label = q.header.isEmpty ? q.question : q.header
                coordinator.showToast("请先回答：\(label.prefix(24))", isError: true)
                return
            }
            answers[q.id] = values
        }
        await submitPayload(.userInput(answers: answers))
    }

    private func seedFormDefaults() {
        for field in interaction.formFields {
            if field.isMultiSelect {
                if multiFormValues[field.name] == nil && !field.defaultValues.isEmpty {
                    multiFormValues[field.name] = field.defaultValues
                }
                continue
            }
            guard formValues[field.name] == nil else { continue }
            if !field.defaultValue.isEmpty {
                formValues[field.name] = field.defaultValue
            } else if field.type.lowercased() == "boolean" {
                formValues[field.name] = "false"
            }
        }
    }

    private func submitFormElicitation() async {
        var payload: [String: HubJSONValue] = [:]
        for field in interaction.formFields {
            if field.isMultiSelect {
                let selected = multiFormValues[field.name] ?? field.defaultValues
                if field.required && selected.isEmpty {
                    coordinator.showToast("请先选择：\(field.title)", isError: true)
                    return
                }
                if !selected.isEmpty || field.required {
                    payload[field.name] = .stringArray(selected)
                }
                continue
            }
            let raw = (formValues[field.name] ?? field.defaultValue).trimmingCharacters(in: .whitespacesAndNewlines)
            if field.required && raw.isEmpty {
                coordinator.showToast("请填写必填项：\(field.title)", isError: true)
                return
            }
            if !raw.isEmpty {
                switch field.type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                case "boolean":
                    if raw.lowercased() == "true" || raw == "1" { payload[field.name] = .bool(true) }
                    else if raw.lowercased() == "false" || raw == "0" { payload[field.name] = .bool(false) }
                    else { payload[field.name] = .string(raw) }
                case "integer":
                    if let v = Int(raw) { payload[field.name] = .int(v) }
                    else {
                        coordinator.showToast("「\(field.title)」需要填写整数", isError: true)
                        return
                    }
                case "number":
                    if let v = Double(raw), v.isFinite { payload[field.name] = .double(v) }
                    else {
                        coordinator.showToast("「\(field.title)」需要填写数字", isError: true)
                        return
                    }
                default:
                    payload[field.name] = .string(raw)
                }
            }
        }
        await submitPayload(.formElicitation(action: "accept", content: payload))
    }

    private func submitPayload(_ payload: HubInteractionResponsePayload) async {
        guard !isSubmitting else { return }
        isSubmitting = true
        defer { isSubmitting = false }
        if await coordinator.respondToInteraction(interaction, payload: payload) {
            onResponded?()
        }
    }
}

// MARK: - Composer Image Thumbnail Chip (Shared with Launchpad)

internal struct ComposerImageThumbnailChip: View {
    let item: HubImageUploadItem
    let onRemove: () -> Void

    var body: some View {
        ZStack(alignment: .topTrailing) {
            VStack(spacing: 2) {
                if let data = Data(base64Encoded: item.base64Data),
                   let uiImage = UIImage(data: data) {
                    Image(uiImage: uiImage)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 56, height: 56)
                        .clipped()
                        .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                } else {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(HubTheme.surfaceElevated)
                        .frame(width: 56, height: 56)
                        .overlay {
                            Image(systemName: "photo")
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                }
                Text(HubSessionDisplayHelper.formatBytes(item.byteCount))
                    .font(.system(size: 9).monospacedDigit())
                    .foregroundStyle(HubTheme.textTertiary)
            }

            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 16))
                    .foregroundStyle(.white, HubTheme.danger)
            }
            .buttonStyle(.plain)
            .offset(x: 5, y: -5)
        }
        .padding(.top, 5)
        .padding(.trailing, 5)
    }
}

// MARK: - Group Manager Sheet

private struct SessionGroupManagerSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss

    @State private var newName: String = ""
    @State private var newColor: String = "indigo"
    @State private var newIcon: String = "📁"
    @State private var editingGroup: HubSessionGroup? = nil
    @State private var editName: String = ""
    @State private var editColor: String = "indigo"
    @State private var editIcon: String = "📁"
    @State private var deletingGroup: HubSessionGroup? = nil

    private let iconPresets = ["📁", "🚀", "🔬", "📊", "🛠️", "⚡", "🎯", "🧠"]

    var body: some View {
        NavigationStack {
            List {
                Section("新建自定义分组") {
                    TextField("分组名称，如 量化排查 / iOS 重构", text: $newName)
                    colorChipsRow(selected: $newColor)
                    iconChipsRow(selected: $newIcon)
                    Button {
                        let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !name.isEmpty else { return }
                        Task {
                            _ = await coordinator.createGroup(name: name, color: newColor, icon: newIcon)
                            newName = ""
                        }
                    } label: {
                        HStack {
                            Spacer()
                            Label("创建分组", systemImage: "plus.circle.fill")
                                .font(.system(size: 14, weight: .semibold))
                            Spacer()
                        }
                    }
                    .disabled(newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                Section("已有分组 (\(coordinator.groups.count))") {
                    if coordinator.groups.isEmpty {
                        Text("暂无自定义分组")
                            .font(.system(size: 13))
                            .foregroundStyle(HubTheme.textSecondary)
                    } else {
                        ForEach(coordinator.groups) { group in
                            let count = coordinator.sessions.filter { $0.groupId == group.id }.count
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(HubTheme.groupColor(group.color))
                                    .frame(width: 10, height: 10)
                                Text(group.icon.isEmpty ? "📁" : group.icon)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(group.name)
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundStyle(HubTheme.textPrimary)
                                    Text("\(count) 个会话")
                                        .font(.system(size: 11))
                                        .foregroundStyle(HubTheme.textSecondary)
                                }
                                Spacer()
                                Button {
                                    editingGroup = group
                                    editName = group.name
                                    editColor = group.color
                                    editIcon = group.icon.isEmpty ? "📁" : group.icon
                                } label: {
                                    Image(systemName: "pencil")
                                        .font(.system(size: 13))
                                        .foregroundStyle(HubTheme.accent)
                                }
                                .buttonStyle(.plain)
                            }
                            .swipeActions(edge: .trailing) {
                                Button(role: .destructive) {
                                    deletingGroup = group
                                } label: {
                                    Label("删除", systemImage: "trash")
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("管理分组")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .sheet(item: $editingGroup) { target in
                NavigationStack {
                    Form {
                        TextField("分组名称", text: $editName)
                        Section("颜色") {
                            colorChipsRow(selected: $editColor)
                        }
                        Section("图标") {
                            iconChipsRow(selected: $editIcon)
                        }
                    }
                    .navigationTitle("编辑分组")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("取消") { editingGroup = nil }
                        }
                        ToolbarItem(placement: .confirmationAction) {
                            Button("保存") {
                                let clean = editName.trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !clean.isEmpty else { return }
                                Task {
                                    await coordinator.updateGroup(
                                        id: target.id,
                                        name: clean,
                                        color: editColor,
                                        icon: editIcon
                                    )
                                }
                                editingGroup = nil
                            }
                        }
                    }
                }
                .presentationDetents([.medium])
            }
            .alert("删除分组", isPresented: Binding(
                get: { deletingGroup != nil },
                set: { if !$0 { deletingGroup = nil } }
            )) {
                Button("取消", role: .cancel) { deletingGroup = nil }
                Button("删除", role: .destructive) {
                    if let target = deletingGroup {
                        Task { await coordinator.deleteGroup(id: target.id) }
                    }
                    deletingGroup = nil
                }
            } message: {
                if let target = deletingGroup {
                    Text("删除分组「\(target.name)」后，原有会话将保留并移回未分组。")
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func colorChipsRow(selected: Binding<String>) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(coordinator.groupColors) { c in
                    let isSel = selected.wrappedValue == c.id
                    Button {
                        selected.wrappedValue = c.id
                    } label: {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(HubTheme.groupColor(c.id))
                                .frame(width: 12, height: 12)
                            Text(c.label)
                                .font(.system(size: 11, weight: isSel ? .bold : .medium))
                        }
                        .foregroundStyle(isSel ? HubTheme.groupColor(c.id) : HubTheme.textSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(
                            Capsule()
                                .fill(isSel ? HubTheme.groupColor(c.id).opacity(0.16) : HubTheme.surfaceSubtle)
                                .overlay(Capsule().stroke(isSel ? HubTheme.groupColor(c.id) : Color.clear, lineWidth: 1))
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 2)
        }
    }

    private func iconChipsRow(selected: Binding<String>) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(iconPresets, id: \.self) { icon in
                    let isSel = selected.wrappedValue == icon
                    Button {
                        selected.wrappedValue = icon
                    } label: {
                        Text(icon)
                            .font(.system(size: 16))
                            .frame(width: 32, height: 32)
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(isSel ? HubTheme.accent.opacity(0.2) : HubTheme.surfaceSubtle)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                                            .stroke(isSel ? HubTheme.accent : Color.clear, lineWidth: 1)
                                    )
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 2)
        }
    }
}

// MARK: - Group Picker Sheet (with Quick Create-and-Assign)

private struct SessionGroupPickerSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    let session: HubSessionSummary
    @Environment(\.dismiss) private var dismiss

    @State private var quickName: String = ""
    @State private var quickColor: String = "indigo"

    var body: some View {
        NavigationStack {
            List {
                Section("选择分组") {
                    if !session.groupId.isEmpty {
                        Button(role: .destructive) {
                            Task {
                                await coordinator.assignSessionGroup(session, groupId: "")
                                dismiss()
                            }
                        } label: {
                            Label("移出当前分组", systemImage: "folder.badge.minus")
                        }
                    }

                    if coordinator.groups.isEmpty {
                        Text("暂无分组，可在下方快速新建并归入")
                            .font(.system(size: 13))
                            .foregroundStyle(HubTheme.textSecondary)
                    } else {
                        ForEach(coordinator.groups) { group in
                            Button {
                                Task {
                                    await coordinator.assignSessionGroup(session, groupId: group.id)
                                    dismiss()
                                }
                            } label: {
                                HStack(spacing: 10) {
                                    Circle()
                                        .fill(HubTheme.groupColor(group.color))
                                        .frame(width: 10, height: 10)
                                    Text(group.icon.isEmpty ? "📁" : group.icon)
                                    Text(group.name)
                                        .foregroundStyle(HubTheme.textPrimary)
                                    Spacer()
                                    if session.groupId == group.id {
                                        Image(systemName: "checkmark")
                                            .foregroundStyle(HubTheme.accent)
                                    }
                                }
                            }
                        }
                    }
                }

                Section("快速新建并归入") {
                    TextField("新分组名称", text: $quickName)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(coordinator.groupColors) { c in
                                let isSel = quickColor == c.id
                                Button {
                                    quickColor = c.id
                                } label: {
                                    Circle()
                                        .fill(HubTheme.groupColor(c.id))
                                        .frame(width: 22, height: 22)
                                        .overlay(
                                            Circle().stroke(Color.white, lineWidth: isSel ? 2.5 : 0)
                                        )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    Button("创建并归入此会话") {
                        let name = quickName.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !name.isEmpty else { return }
                        Task {
                            if let created = await coordinator.createGroup(name: name, color: quickColor) {
                                await coordinator.assignSessionGroup(session, groupId: created.id)
                                dismiss()
                            }
                        }
                    }
                    .disabled(quickName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .navigationTitle("归入分组")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Artifacts Sheet

private struct SessionArtifactsSheet: View {
    let artifacts: [HubSessionArtifact]
    let loadImage: (@Sendable (String) async -> Data?)?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    init(
        artifacts: [HubSessionArtifact],
        loadImage: (@Sendable (String) async -> Data?)? = nil
    ) {
        self.artifacts = artifacts
        self.loadImage = loadImage
    }

    var body: some View {
        NavigationStack {
            List {
                ForEach(artifacts) { art in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            HubPillTag(art.kind.isEmpty ? "产物" : art.kind, color: HubTheme.accent, icon: "doc.richtext")
                            Spacer()
                            if !art.url.isEmpty, let url = URL(string: art.url) {
                                Button("打开链接") {
                                    openURL(url)
                                }
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(HubTheme.accent)
                            }
                        }
                        Text(art.title)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                        if !art.url.isEmpty {
                            Text(art.url)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(HubTheme.textTertiary)
                                .lineLimit(2)
                        }
                        if !art.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            RichMarkdownView(
                                text: art.content,
                                sourceLabel: art.title,
                                messageId: art.id,
                                allowPartialQuote: false,
                                loadImage: loadImage
                            )
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
            .navigationTitle("会话产物 (\(artifacts.count))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Prompt Jump Rail Sheet

private struct PromptJumpRailSheet: View {
    let messages: [HubMessageItem]
    let onSelect: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(Array(messages.enumerated()), id: \.element.id) { idx, msg in
                    let parsed = MarkdownBlockParser.parseUserQuotedPrefixDetailed(msg.text)
                    let display = (parsed.body.isEmpty ? msg.text : parsed.body)
                        .replacingOccurrences(of: "\n", with: " ")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    Button {
                        onSelect(msg.id)
                    } label: {
                        HStack(alignment: .top, spacing: 10) {
                            Text("#\(idx + 1)")
                                .font(.system(size: 12, weight: .bold).monospacedDigit())
                                .foregroundStyle(HubTheme.accent)
                                .frame(width: 28, alignment: .leading)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(display.isEmpty ? "（附件消息）" : display)
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundStyle(HubTheme.textPrimary)
                                    .lineLimit(2)
                                let ts = HubTheme.clockTime(fromMs: msg.timestampMs)
                                if !ts.isEmpty {
                                    Text(ts)
                                        .font(.system(size: 11).monospacedDigit())
                                        .foregroundStyle(HubTheme.textTertiary)
                                }
                            }
                            Spacer()
                            Image(systemName: "arrow.turn.down.right")
                                .font(.system(size: 11))
                                .foregroundStyle(HubTheme.textTertiary)
                        }
                        .padding(.vertical, 2)
                    }
                }
            }
            .navigationTitle("提问跳转目录")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Quick Commands Sheet (Full CRUD)

private struct QuickCommandsSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    let cwd: String
    let harness: String
    let onInsert: (String) -> Void
    let onSendNow: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var scopeFilter: String = "all" // all | project | global
    @State private var searchText: String = ""
    @State private var showCreateForm = false
    @State private var editingCommandId: String? = nil
    @State private var draftLabel: String = ""
    @State private var draftPrompt: String = ""
    @State private var draftScope: String = "global"

    private var filteredCommands: [HubQuickCommand] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return coordinator.quickCommands.filter { item in
            if scopeFilter == "project" && item.scope != "project" { return false }
            if scopeFilter == "global" && item.scope == "project" { return false }
            guard !q.isEmpty else { return true }
            return item.label.lowercased().contains(q) || item.prompt.lowercased().contains(q)
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("范围", selection: $scopeFilter) {
                    Text("全部").tag("all")
                    Text("当前项目").tag("project")
                    Text("全局").tag("global")
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)

                List {
                    if showCreateForm {
                        Section(editingCommandId == nil ? "新建快捷指令" : "编辑快捷指令") {
                            TextField("标题，如 跑全量回归并汇报", text: $draftLabel)
                            Picker("适用范围", selection: $draftScope) {
                                Text("全局通用").tag("global")
                                if !cwd.isEmpty && !cwd.hasPrefix("__") {
                                    Text("仅当前项目").tag("project")
                                }
                            }
                            TextField("指令正文", text: $draftPrompt, axis: .vertical)
                                .lineLimit(2...5)
                            HStack {
                                Button("取消") {
                                    showCreateForm = false
                                    editingCommandId = nil
                                    draftLabel = ""
                                    draftPrompt = ""
                                }
                                .foregroundStyle(HubTheme.textSecondary)
                                Spacer()
                                Button(editingCommandId == nil ? "保存模板" : "更新模板") {
                                    let lbl = draftLabel.trimmingCharacters(in: .whitespacesAndNewlines)
                                    let prm = draftPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
                                    guard !prm.isEmpty else { return }
                                    let targetId = editingCommandId
                                    Task {
                                        await coordinator.saveQuickCommand(
                                            id: targetId,
                                            label: lbl.isEmpty ? String(prm.prefix(18)) : lbl,
                                            prompt: prm,
                                            scope: draftScope,
                                            cwd: draftScope == "project" ? cwd : "",
                                            harness: harness
                                        )
                                        draftLabel = ""
                                        draftPrompt = ""
                                        editingCommandId = nil
                                        showCreateForm = false
                                    }
                                }
                                .font(.system(size: 13, weight: .semibold))
                                .disabled(draftPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                    }

                    if filteredCommands.isEmpty {
                        ContentUnavailableView(
                            "暂无快捷指令",
                            systemImage: "bolt.slash",
                            description: Text("点击右上角 + 创建常用提示词模板。")
                        )
                    } else {
                        ForEach(filteredCommands) { cmd in
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 6) {
                                    Text(cmd.label)
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundStyle(HubTheme.textPrimary)
                                    HubPillTag(cmd.scope == "project" ? "项目" : "全局", color: cmd.scope == "project" ? HubTheme.accent : HubTheme.textSecondary)
                                    Spacer()
                                    Button {
                                        editingCommandId = cmd.id
                                        draftLabel = cmd.label
                                        draftPrompt = cmd.prompt
                                        draftScope = cmd.scope == "project" ? "project" : "global"
                                        withAnimation { showCreateForm = true }
                                    } label: {
                                        Image(systemName: "pencil")
                                            .font(.system(size: 12))
                                            .foregroundStyle(HubTheme.textSecondary)
                                    }
                                    .buttonStyle(.plain)
                                }
                                Text(cmd.prompt)
                                    .font(.system(size: 12))
                                    .foregroundStyle(HubTheme.textSecondary)
                                    .lineLimit(3)
                                HStack(spacing: 10) {
                                    Button("填入输入框") {
                                        onInsert(cmd.prompt)
                                    }
                                    .font(.system(size: 12, weight: .semibold))
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)

                                    Button("立即发送") {
                                        onSendNow(cmd.prompt)
                                    }
                                    .font(.system(size: 12, weight: .semibold))
                                    .buttonStyle(.borderedProminent)
                                    .tint(HubTheme.accent)
                                    .controlSize(.small)
                                }
                                .padding(.top, 2)
                            }
                            .padding(.vertical, 4)
                            .swipeActions(edge: .trailing) {
                                Button(role: .destructive) {
                                    Task { await coordinator.deleteQuickCommand(id: cmd.id) }
                                } label: {
                                    Label("删除", systemImage: "trash")
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("快捷指令")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $searchText, prompt: "搜索模板标题或内容…")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        withAnimation {
                            if showCreateForm {
                                showCreateForm = false
                                editingCommandId = nil
                            } else {
                                editingCommandId = nil
                                draftLabel = ""
                                draftPrompt = ""
                                showCreateForm = true
                            }
                        }
                    } label: {
                        Image(systemName: showCreateForm ? "minus.circle" : "plus.circle.fill")
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Shared Slash Commands Sheet (Chat & Launchpad)

internal struct ComposerSlashAssistSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    let harness: String
    let isChat: Bool
    let isRunning: Bool
    let onSelect: (HubSlashCommand) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var commands: [HubSlashCommand] = []
    @State private var isLoading = true
    @State private var searchText: String = ""
    @State private var selectedCategory: String = "all"

    private let categories: [(id: String, label: String)] = [
        ("all", "全部"),
        ("mode", "模式"),
        ("skill", "技能"),
        ("template", "模板"),
        ("action", "操作"),
    ]

    private var filtered: [HubSlashCommand] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return commands.filter { item in
            if selectedCategory != "all" && item.category != selectedCategory { return false }
            guard !q.isEmpty else { return true }
            return item.cmd.lowercased().contains(q)
                || item.label.lowercased().contains(q)
                || item.desc.lowercased().contains(q)
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(categories, id: \.id) { cat in
                            let sel = selectedCategory == cat.id
                            Button {
                                selectedCategory = cat.id
                            } label: {
                                Text(cat.label)
                                    .font(.system(size: 12, weight: sel ? .semibold : .medium))
                                    .foregroundStyle(sel ? .white : HubTheme.textPrimary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(Capsule().fill(sel ? HubTheme.accent : HubTheme.surfaceSubtle))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                }

                if isLoading && commands.isEmpty {
                    VStack(spacing: 10) {
                        Spacer()
                        ProgressView()
                        Text("正在加载 \(HubTheme.harnessShortTitle(harness)) 指令目录…")
                            .font(.system(size: 13))
                            .foregroundStyle(HubTheme.textSecondary)
                        Spacer()
                    }
                } else if filtered.isEmpty {
                    ContentUnavailableView("无匹配指令", systemImage: "command")
                } else {
                    List(filtered) { item in
                        Button {
                            onSelect(item)
                        } label: {
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(item.cmd)
                                            .font(.system(size: 13.5, weight: .bold, design: .monospaced))
                                            .foregroundStyle(HubTheme.accent)
                                        Text(item.label)
                                            .font(.system(size: 13, weight: .semibold))
                                            .foregroundStyle(HubTheme.textPrimary)
                                            .lineLimit(1)
                                    }
                                    if !item.desc.isEmpty {
                                        Text(item.desc)
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(HubTheme.textSecondary)
                                            .lineLimit(2)
                                    }
                                }
                                Spacer()
                                if !item.badge.isEmpty {
                                    HubPillTag(item.badge, color: HubTheme.textSecondary)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
            }
            .navigationTitle("/ 指令与模式")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $searchText, prompt: "搜索 /plan、/effort、技能或模板…")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .task {
                isLoading = true
                commands = await coordinator.fetchAssistCatalog(
                    harness: harness,
                    isChat: isChat,
                    isRunning: isRunning
                )
                isLoading = false
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Shared @ Mentions Sheet (Chat & Launchpad)

internal struct ComposerMentionAssistSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    let harness: String
    let cwd: String
    let onSelect: (HubMentionItem) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var items: [HubMentionItem] = []
    @State private var isLoading = true
    @State private var query: String = ""
    @State private var category: String = "all"

    private let categories: [(id: String, label: String)] = [
        ("all", "全部"),
        ("file", "文件"),
        ("skill", "技能"),
        ("workspace", "项目"),
        ("agent", "Agent"),
        ("kb", "记忆"),
        ("session", "会话"),
    ]

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(categories, id: \.id) { cat in
                            let sel = category == cat.id
                            Button {
                                category = cat.id
                            } label: {
                                Text(cat.label)
                                    .font(.system(size: 12, weight: sel ? .semibold : .medium))
                                    .foregroundStyle(sel ? .white : HubTheme.textPrimary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(Capsule().fill(sel ? HubTheme.accent : HubTheme.surfaceSubtle))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                }

                if isLoading && items.isEmpty {
                    VStack(spacing: 10) {
                        Spacer()
                        ProgressView()
                        Text("正在检索文件、技能、记忆与会话…")
                            .font(.system(size: 13))
                            .foregroundStyle(HubTheme.textSecondary)
                        Spacer()
                    }
                } else if items.isEmpty {
                    ContentUnavailableView("无匹配引用项", systemImage: "at")
                } else {
                    List(items) { item in
                        Button {
                            onSelect(item)
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: iconForCategory(item))
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(colorForCategory(item))
                                    .frame(width: 22)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.label)
                                        .font(.system(size: 13.5, weight: .semibold))
                                        .foregroundStyle(HubTheme.textPrimary)
                                        .lineLimit(1)
                                    if !item.sublabel.isEmpty {
                                        Text(item.sublabel)
                                            .font(.system(size: 11))
                                            .foregroundStyle(HubTheme.textSecondary)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer()
                                if !item.badge.isEmpty {
                                    HubPillTag(item.badge, color: colorForCategory(item))
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
            }
            .navigationTitle("@ 引用上下文")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "搜索文件、技能、工作区、Agent、记忆或会话…")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .task(id: "\(category)|\(query)") {
                isLoading = true
                if !query.isEmpty {
                    try? await Task.sleep(nanoseconds: 140_000_000)
                }
                guard !Task.isCancelled else { return }
                items = await coordinator.fetchAssistMentions(
                    harness: harness,
                    cwd: cwd,
                    query: query,
                    category: category
                )
                isLoading = false
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func iconForCategory(_ item: HubMentionItem) -> String {
        switch item.category.lowercased() {
        case "file": return item.kind == "dir" ? "folder.fill" : "doc.text"
        case "skill": return "bolt.fill"
        case "workspace": return "folder.badge.gearshape"
        case "agent": return "cpu.fill"
        case "kb": return "books.vertical.fill"
        case "session": return "arrow.left.arrow.right"
        default: return "at"
        }
    }

    private func colorForCategory(_ item: HubMentionItem) -> Color {
        switch item.category.lowercased() {
        case "skill": return HubTheme.warn
        case "agent": return HubTheme.harnessColor("openclaw")
        case "kb": return HubTheme.groupColor("purple")
        case "session": return item.harness.isEmpty ? HubTheme.accent : HubTheme.harnessColor(item.harness)
        default: return HubTheme.accent
        }
    }
}
#endif

