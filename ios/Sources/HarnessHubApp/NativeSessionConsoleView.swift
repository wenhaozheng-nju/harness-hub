#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit
import UniformTypeIdentifiers

public typealias NativeSessionConsoleView = SessionsTabRootView

struct NativeTranscriptViewport<Rows: View>: View {
    let transcriptID: String
    let hasRows: Bool
    let bottomID: String
    let spacing: CGFloat
    let bottomPadding: CGFloat
    var maxContentWidth: CGFloat = .infinity
    var scrollActivity: NativeTranscriptScrollActivity? = nil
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
            // Measure the windowed transcript eagerly so bottom initial anchoring always uses
            // exact row heights instead of LazyVStack's tall-row height estimates (which can
            // overshoot contentSize and leave an unrealized blank initial viewport).
            VStack(alignment: .leading, spacing: spacing) {
                rows()
                Color.clear.frame(height: 1)
                    .padding(.bottom, bottomPadding)
                    .id(bottomID)
                    .accessibilityHidden(true)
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
            .onGeometryChange(for: ProximitySnapshot?.self) { geometry in
                let space = NamedCoordinateSpace.scrollView(axis: .vertical)
                guard let viewport = geometry.bounds(of: space),
                      viewport.height > 0, geometry.size.height > 0 else { return nil }
                let isNear = geometry.size.height - viewport.maxY <= 70
                // Quantize heights only when away from bottom so multi-pass content/width growth
                // re-notifies bottom-following views without noisy updates while already at bottom.
                return ProximitySnapshot(
                    isNearBottom: isNear,
                    contentHeight: isNear ? 0 : Int((geometry.size.height / 4.0).rounded()),
                    viewportHeight: isNear ? 0 : Int((viewport.height / 4.0).rounded())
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

/// Projects an eager transcript onto a recent tail or a fixed historical page.
/// The identity keeps the same page anchored when a refresh prepends rows.
struct NativeTranscriptHistoryWindow: Equatable {
    enum Direction { case older, newer, earliest }
    struct ScrollTarget: Equatable {
        let id: String
        let anchor: UnitPoint
    }

    static let recentCount = 16
    static let pageCount = 40
    private static let overlap = 8
    private var page: Page?

    private struct Page: Equatable {
        let firstId: String
        let indexHint: Int
        let count: Int
        let isHeldTail: Bool
    }

    var isReviewing: Bool { page != nil }
    var isHoldingTail: Bool { page?.isHeldTail == true }

    func range<Row: Identifiable>(in rows: [Row]) -> Range<Int> where Row.ID == String {
        if let page {
            let start = rows.indices.contains(page.indexHint) && rows[page.indexHint].id == page.firstId
                ? page.indexHint : rows.firstIndex { $0.id == page.firstId }
            if let start { return start..<min(rows.count, start + page.count) }
        }
        return max(0, rows.count - Self.recentCount)..<rows.count
    }

    mutating func holdPosition<Row: Identifiable>(in rows: [Row]) where Row.ID == String {
        guard page == nil else { return }
        let visible = range(in: rows)
        guard !visible.isEmpty else { return }
        page = Page(firstId: rows[visible.lowerBound].id, indexHint: visible.lowerBound,
                    count: visible.count, isHeldTail: true)
    }

    mutating func showLatest() { page = nil }

    mutating func jump<Row: Identifiable>(to id: String, in rows: [Row]) -> ScrollTarget? where Row.ID == String {
        guard let index = rows.firstIndex(where: { $0.id == id }) else { return nil }
        setPage(start: max(0, index - Self.overlap), in: rows)
        return ScrollTarget(id: id, anchor: .top)
    }

    mutating func move<Row: Identifiable>(_ direction: Direction, in rows: [Row]) -> ScrollTarget? where Row.ID == String {
        let visible = range(in: rows)
        guard !visible.isEmpty else { return nil }
        switch direction {
        case .earliest:
            guard visible.lowerBound > 0 else { return nil }
            setPage(start: 0, in: rows)
            return ScrollTarget(id: rows[0].id, anchor: .top)
        case .older:
            guard visible.lowerBound > 0 else { return nil }
            setPage(start: max(0, visible.lowerBound - (Self.pageCount - Self.overlap)), in: rows)
            return ScrollTarget(id: rows[visible.lowerBound].id, anchor: .bottom)
        case .newer:
            guard visible.upperBound < rows.count else { return nil }
            let start = max(visible.lowerBound + 1, visible.upperBound - Self.overlap)
            setPage(start: start, in: rows)
            return ScrollTarget(id: rows[start].id, anchor: .top)
        }
    }

    private mutating func setPage<Row: Identifiable>(start: Int, in rows: [Row]) where Row.ID == String {
        page = Page(firstId: rows[start].id, indexHint: start, count: Self.pageCount, isHeldTail: false)
    }
}

// MARK: - Shared Internal Helpers

internal enum HubSessionDisplayHelper {
    static let allHarnesses: [String] = HubHarnessDescriptor.allHarnessIds

    static func canDelete(_ session: HubSessionSummary) -> Bool {
        let mode = session.deleteMode.lowercased()
        if mode == "none" || mode == "disabled" { return false }
        return session.canDelete
    }

    static let museContextPresets: [(id: String, label: String)] = [
        ("none", "纯联网研究"),
        ("portfolio_risk", "脱敏持仓风险摘要"),
        ("workspace_readme", "本地工程概览"),
    ]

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
        case "claude", "claude-mac":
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
        coordinator.resolvedModelOptions(for: harness)
    }

    @MainActor
    static func effortOptions(for harness: String, modelId: String, coordinator: AppCoordinator) -> [String] {
        let models = modelOptions(for: harness, coordinator: coordinator)
        let selected = models.first(where: { $0.id == modelId })
        let isOpenClaw = harness.lowercased() == "openclaw"
        let openClawExtras = ["max", "ultra", "persistent", "adaptive"]
        func mergeOpenClaw(_ base: [String]) -> [String] {
            var out = base
            var seen = Set(base.map { $0.lowercased() })
            for lvl in openClawExtras where seen.insert(lvl).inserted {
                out.append(lvl)
            }
            return out
        }
        if let modelEfforts = selected?.efforts, !modelEfforts.isEmpty {
            return isOpenClaw ? mergeOpenClaw(modelEfforts) : modelEfforts
        }
        if let descEfforts = coordinator.capabilities[harness]?.efforts, !descEfforts.isEmpty {
            return isOpenClaw ? mergeOpenClaw(descEfforts) : descEfforts
        }
        switch harness.lowercased() {
        case "codex": return ["low", "medium", "high", "xhigh", "ultra"]
        case "openclaw": return ["off", "low", "medium", "high", "xhigh", "max", "ultra", "persistent", "adaptive"]
        case "claude", "claude-mac": return ["low", "medium", "high", "xhigh", "max"]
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
        case "persistent": return "Persistent"
        case "adaptive": return "Adaptive"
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
            case "claude-mac": probeIds = ["claudeMac"]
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

private struct DirectoryComputedSnapshot {
    let waitingKeys: Set<String>
    let hasAnyWaiting: Bool
    let runningCount: Int
    let harnessCounts: [String: Int]
    let groupsById: [String: HubSessionGroup]
    let filteredSessions: [HubSessionSummary]
    let sections: [SessionDirectorySection]
    let collapsibleSectionIds: [String]
}

private final class DirectorySnapshotCache {
    struct Key: Equatable {
        let sessionsRevision: UInt64
        let interactionRevision: Int
        let groups: [HubSessionGroup]
        let selectedFilter: String
        let debouncedSearchQuery: String
        let sessionGroupMode: SessionGroupMode
    }

    var key: Key?
    var snapshot: DirectoryComputedSnapshot?
}

private struct SessionRowPressButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.68 : 1.0)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(configuration.isPressed ? HubTheme.accent.opacity(0.08) : Color.clear)
                    .padding(.horizontal, -6)
                    .padding(.vertical, -4)
            )
    }
}

// MARK: - 1A. SessionsTabRootView

public struct SessionsTabRootView: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var selectedFilter: String = "all"
    @State private var searchQuery: String = ""
    @State private var debouncedSearchQuery: String = ""
    @State private var searchDebounceTask: Task<Void, Never>? = nil
    @State private var directoryCache = DirectorySnapshotCache()
    @State private var showIPadRail: Bool = true
    @State private var iPadSelectedSession: HubSessionSummary? = nil

    @State private var showGroupManagerSheet = false
    @State private var groupPickerSession: HubSessionSummary?
    @State private var renamingSession: HubSessionSummary?
    @State private var renameDraft: String = ""
    @State private var deletingSession: HubSessionSummary?

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    private func computeDirectorySnapshot() -> DirectoryComputedSnapshot {
        var waitingKeys = Set<String>()
        waitingKeys.reserveCapacity(coordinator.pendingInteractions.count)
        for item in coordinator.pendingInteractions {
            waitingKeys.insert("\(item.harness):\(item.sessionId)")
        }

        var hasAnyWaiting = !waitingKeys.isEmpty
        var runningCount = 0
        var harnessCounts: [String: Int] = [:]
        harnessCounts.reserveCapacity(8)

        let trimmedQuery = debouncedSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let hasQuery = !trimmedQuery.isEmpty
        var filtered: [HubSessionSummary] = []
        filtered.reserveCapacity(coordinator.sessions.count)

        for s in coordinator.sessions {
            let hLower = s.harness.lowercased()
            harnessCounts[hLower, default: 0] += 1
            let isWaiting = s.isWaitingInput || waitingKeys.contains(s.id)
            if isWaiting { hasAnyWaiting = true }
            let isAttn = s.isRunning || isWaiting
            if isAttn { runningCount += 1 }

            if selectedFilter == "running" {
                if !isAttn { continue }
            } else if selectedFilter != "all" {
                if hLower != selectedFilter { continue }
            }

            if hasQuery {
                let proj = HubSessionDisplayHelper.deriveProjectLabel(s).lowercased()
                let matched = s.title.lowercased().contains(trimmedQuery)
                    || s.preview.lowercased().contains(trimmedQuery)
                    || s.cwd.lowercased().contains(trimmedQuery)
                    || proj.contains(trimmedQuery)
                    || hLower.contains(trimmedQuery)
                    || s.groupName.lowercased().contains(trimmedQuery)
                    || s.model.lowercased().contains(trimmedQuery)
                    || s.waitingPrompt.lowercased().contains(trimmedQuery)
                    || s.progressText.lowercased().contains(trimmedQuery)
                    || s.sessionId.lowercased().contains(trimmedQuery)
                if !matched { continue }
            }
            filtered.append(s)
        }

        var groupsById: [String: HubSessionGroup] = [:]
        groupsById.reserveCapacity(coordinator.groups.count)
        for g in coordinator.groups {
            groupsById[g.id] = g
        }

        let sections = buildSections(from: filtered, waitingKeys: waitingKeys, customById: groupsById)
        let collapsibleIds = sections.filter { $0.kind != .flat }.map(\.id)
        return DirectoryComputedSnapshot(
            waitingKeys: waitingKeys,
            hasAnyWaiting: hasAnyWaiting,
            runningCount: runningCount,
            harnessCounts: harnessCounts,
            groupsById: groupsById,
            filteredSessions: filtered,
            sections: sections,
            collapsibleSectionIds: collapsibleIds
        )
    }

    private var isRegularIPadWidth: Bool {
        horizontalSizeClass == .regular
    }

    private var resolvedIPadSession: HubSessionSummary? {
        if let active = coordinator.activeDetail?.session {
            return active
        }
        if let selected = iPadSelectedSession {
            return coordinator.sessions.first(where: { $0.id == selected.id }) ?? selected
        }
        return nil
    }

    @ViewBuilder
    private var iPadSessionPlaceholder: some View {
        VStack(spacing: 14) {
            Image(systemName: "bubble.left.and.text.bubble.right.fill")
                .font(.system(size: 40, weight: .semibold))
                .foregroundStyle(HubTheme.accent.opacity(0.85))
            Text("选择一个会话开始协作")
                .font(.system(size: 18, weight: .bold))
                .foregroundStyle(HubTheme.textPrimary)
            Text("在左侧列表点选任意会话即可在右侧实时查看输出、审批交互或继续追问。")
                .font(.system(size: 13.5))
                .foregroundStyle(HubTheme.textSecondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380)
            Button {
                coordinator.triggerHaptic(.medium)
                coordinator.showLaunchpadSheet = true
            } label: {
                Label("发起新会话", systemImage: "square.and.pencil")
                    .font(.system(size: 14, weight: .semibold))
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
            }
            .buttonStyle(.borderedProminent)
            .tint(HubTheme.accent)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(HubTheme.canvas)
    }

    public var body: some View {
        NavigationStack(path: $coordinator.sessionNavigationPath) {
            ZStack {
                HubTheme.canvas.ignoresSafeArea()
                if isRegularIPadWidth {
                    HStack(spacing: 0) {
                        if showIPadRail {
                            directoryBody
                                .frame(width: 330)
                            Divider().overlay(HubTheme.border)
                        }
                        if let selected = resolvedIPadSession {
                            SessionChatDetailView(coordinator: coordinator, initialSummary: selected, embeddedInIPadSplit: true)
                                .id(selected.id)
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else {
                            iPadSessionPlaceholder
                        }
                    }
                } else {
                    directoryBody
                }
            }
            .navigationTitle("会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    HStack(spacing: 8) {
                        if isRegularIPadWidth {
                            Button {
                                coordinator.triggerHaptic(.light)
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    showIPadRail.toggle()
                                }
                            } label: {
                                Image(systemName: "sidebar.left")
                                    .font(.system(size: 15, weight: .semibold))
                            }
                            .accessibilityLabel("切换会话列表栏")
                        }
                        connectionStatusPill
                    }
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
            .onChange(of: searchQuery) { _, nextValue in
                searchDebounceTask?.cancel()
                let trimmed = nextValue.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty {
                    debouncedSearchQuery = ""
                } else {
                    searchDebounceTask = Task {
                        try? await Task.sleep(nanoseconds: 120_000_000)
                        guard !Task.isCancelled else { return }
                        debouncedSearchQuery = nextValue
                    }
                }
            }
            .navigationDestination(for: HubSessionSummary.self) { summary in
                SessionChatDetailView(coordinator: coordinator, initialSummary: summary)
            }
        }
        .onChange(of: coordinator.sessionNavigationPath) { oldPath, newPath in
            if isRegularIPadWidth {
                if let last = newPath.last {
                    iPadSelectedSession = last
                    coordinator.sessionNavigationPath = []
                }
                return
            }
            if !oldPath.isEmpty && newPath.isEmpty {
                coordinator.closeActiveSession()
            }
        }
        .onAppear {
            if isRegularIPadWidth, let last = coordinator.sessionNavigationPath.last {
                iPadSelectedSession = last
                coordinator.sessionNavigationPath = []
            }
        }
        .onChange(of: horizontalSizeClass) { _, nextClass in
            if nextClass == .regular {
                if let last = coordinator.sessionNavigationPath.last {
                    iPadSelectedSession = last
                    coordinator.sessionNavigationPath = []
                }
            } else if nextClass == .compact {
                if let current = resolvedIPadSession, coordinator.sessionNavigationPath.isEmpty {
                    coordinator.sessionNavigationPath = [current]
                }
            }
        }
        .onChange(of: coordinator.activeDetail?.session.id) { _, nextId in
            if isRegularIPadWidth, let s = coordinator.activeDetail?.session, iPadSelectedSession?.id != nextId {
                iPadSelectedSession = s
            }
        }
        .onChange(of: coordinator.sessions) { oldSessions, nextSessions in
            if let selected = iPadSelectedSession,
               oldSessions.contains(where: { $0.id == selected.id }),
               !nextSessions.contains(where: { $0.id == selected.id }),
               coordinator.activeDetail?.session.id != selected.id {
                iPadSelectedSession = nil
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

    private func cachedDirectorySnapshot() -> DirectoryComputedSnapshot {
        let key = DirectorySnapshotCache.Key(
            sessionsRevision: coordinator.sessionsRevision,
            interactionRevision: coordinator.interactionRevision,
            groups: coordinator.groups,
            selectedFilter: selectedFilter,
            debouncedSearchQuery: debouncedSearchQuery,
            sessionGroupMode: coordinator.sessionGroupMode
        )
        if directoryCache.key == key, let cached = directoryCache.snapshot {
            return cached
        }
        let fresh = computeDirectorySnapshot()
        directoryCache.key = key
        directoryCache.snapshot = fresh
        return fresh
    }

    @ViewBuilder
    private var directoryBody: some View {
        let snap = cachedDirectorySnapshot()
        VStack(spacing: 0) {
            if !coordinator.authenticated && !coordinator.isOfflineFallback {
                unauthenticatedBanner
                    .padding(.horizontal, 14)
                    .padding(.top, 10)
                    .padding(.bottom, 6)
            }

            harnessFilterStrip(snap)
                .padding(.top, 8)
                .padding(.bottom, 6)

            groupingToolbarRow(snap)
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
            } else if snap.sections.isEmpty
                || (snap.filteredSessions.isEmpty && (!searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selectedFilter != "all"))
                || (snap.sections.count == 1 && snap.sections[0].items.isEmpty && coordinator.sessionGroupMode != .custom) {
                emptyDirectoryState
            } else {
                List {
                    ForEach(snap.sections) { section in
                        if section.kind == .flat {
                            ForEach(section.items) { session in
                                sessionRowContainer(session, snap: snap)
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
                                            sessionRowContainer(session, snap: snap)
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

    private func harnessFilterStrip(_ snap: DirectoryComputedSnapshot) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
                filterChip(
                    id: "all",
                    title: "全部",
                    count: coordinator.sessions.count,
                    accent: HubTheme.accent,
                    highlightWarn: false
                )

                filterChip(
                    id: "running",
                    title: "运行中 (\(snap.runningCount))",
                    count: nil,
                    accent: snap.hasAnyWaiting ? HubTheme.warn : HubTheme.ok,
                    highlightWarn: snap.hasAnyWaiting
                )

                ForEach(HubSessionDisplayHelper.allHarnesses, id: \.self) { harness in
                    let hCount = snap.harnessCounts[harness] ?? 0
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

    private func groupingToolbarRow(_ snap: DirectoryComputedSnapshot) -> some View {
        let allCollapsed = !snap.collapsibleSectionIds.isEmpty
            && snap.collapsibleSectionIds.allSatisfy { coordinator.collapsedGroupIds.contains($0) }
        return HStack(spacing: 6) {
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
                    coordinator.toggleAllGroupsCollapsed(allIds: snap.collapsibleSectionIds)
                } label: {
                    Image(systemName: allCollapsed ? "chevron.up.chevron.down" : "arrow.up.and.down.text.horizontal")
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
                .accessibilityLabel(allCollapsed ? "全部展开" : "全部折叠")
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

    private func sessionRowContainer(_ session: HubSessionSummary, snap: DirectoryComputedSnapshot) -> some View {
        let isUnread = coordinator.unreadSessionKeys.contains(session.id)
        let isWaiting = session.isWaitingInput || snap.waitingKeys.contains(session.id)
        let canDelete = HubSessionDisplayHelper.canDelete(session)

        return Button {
            coordinator.triggerHaptic(.light)
            if isRegularIPadWidth {
                iPadSelectedSession = session
                Task { await coordinator.openSession(session, pushIfNeeded: false) }
            } else {
                Task { await coordinator.openSession(session, pushIfNeeded: true) }
            }
        } label: {
            HStack(spacing: 8) {
                SessionDirectoryRowView(
                    session: session,
                    customGroup: resolvedGroup(for: session, groupsById: snap.groupsById),
                    isUnread: isUnread,
                    isWaiting: isWaiting
                )
                .equatable()
                if !isRegularIPadWidth {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(HubTheme.textTertiary.opacity(0.65))
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(SessionRowPressButtonStyle())
        .listRowBackground(
            (isRegularIPadWidth && resolvedIPadSession?.id == session.id)
                ? HubTheme.accent.opacity(0.12)
                : HubTheme.surface
        )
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

    private func resolvedGroup(for session: HubSessionSummary, groupsById: [String: HubSessionGroup]) -> HubSessionGroup? {
        guard !session.groupId.isEmpty else { return nil }
        if let found = groupsById[session.groupId] {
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

    private func buildSections(
        from list: [HubSessionSummary],
        waitingKeys: Set<String>,
        customById: [String: HubSessionGroup]
    ) -> [SessionDirectorySection] {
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

        var runningItems: [HubSessionSummary] = []
        var pinnedItems: [HubSessionSummary] = []
        var rest: [HubSessionSummary] = []

        for s in list {
            if s.isRunning || s.isWaitingInput || waitingKeys.contains(s.id) {
                runningItems.append(s)
            } else if s.pinned {
                pinnedItems.append(s)
            } else {
                rest.append(s)
            }
        }

        var sections: [SessionDirectorySection] = []

        if !runningItems.isEmpty {
            let anyWaiting = runningItems.contains(where: { $0.isWaitingInput || waitingKeys.contains($0.id) })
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

private struct SessionDirectoryRowView: View, Equatable {
    let session: HubSessionSummary
    let customGroup: HubSessionGroup?
    let isUnread: Bool
    let isWaiting: Bool

    private static func oneLineClipped(_ raw: String, limit: Int = 160) -> String {
        guard !raw.isEmpty else { return "" }
        let clipped = raw.count > limit ? String(raw.prefix(limit)) : raw
        return clipped
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var subtitleInfo: (text: String, color: Color) {
        let waiting = Self.oneLineClipped(session.waitingPrompt)
        if isWaiting && !waiting.isEmpty {
            return (waiting, HubTheme.warn)
        }
        let progress = Self.oneLineClipped(session.progressText)
        if session.isRunning && !progress.isEmpty {
            return (progress, HubTheme.accent)
        }
        if !waiting.isEmpty && session.status == "error" {
            return (waiting, HubTheme.danger)
        }
        let preview = Self.oneLineClipped(session.preview)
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
                        Text("· \(HubTheme.cleanModelDisplayLabel(session.model))")
                            .font(.system(size: 10.5))
                            .foregroundStyle(HubTheme.textTertiary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .frame(minWidth: 0)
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

private struct UserBubbleDisplayPayload: Equatable, Sendable {
    let quotes: [ParsedUserQuote]
    let bodyText: String
    let previewText: String
    let isLong: Bool

    static func build(from rawText: String) -> UserBubbleDisplayPayload {
        let parsed = MarkdownBlockParser.parseUserQuotedPrefixDetailed(rawText)
        let body = parsed.body
        var newlines = 0
        for byte in body.utf8 where byte == 0x0A {
            newlines += 1
            if newlines >= 12 { break }
        }
        let isLong = newlines >= 12 || body.count > 560
        let previewText: String
        if !isLong {
            previewText = body
        } else {
            let lines = body.split(separator: "\n", omittingEmptySubsequences: false)
            let clippedLines = lines.prefix(10).joined(separator: "\n")
            if clippedLines.count > 480 {
                let idx = clippedLines.index(clippedLines.startIndex, offsetBy: 480)
                previewText = String(clippedLines[..<idx]) + "…"
            } else {
                previewText = clippedLines + "\n…"
            }
        }
        return UserBubbleDisplayPayload(
            quotes: parsed.quotes,
            bodyText: body,
            previewText: previewText,
            isLong: isLong
        )
    }
}

private enum TranscriptDisplayUnit: Identifiable, Equatable, Sendable {
    case message(HubMessageItem, userPayload: UserBubbleDisplayPayload?)
    case singleStep(HubMessageItem)
    case stepGroup(id: String, summaryText: String, steps: [HubMessageItem])

    var id: String {
        switch self {
        case .message(let m, _): return "msg-\(m.id)"
        case .singleStep(let m): return "step-\(m.id)"
        case .stepGroup(let id, _, _): return id
        }
    }
}

private struct TranscriptRevisionKey: Equatable, Sendable {
    let sessionId: String
    let revision: UInt64
    let isBusy: Bool
}

public struct SessionChatDetailView: View {
    @ObservedObject var coordinator: AppCoordinator
    public let initialSummary: HubSessionSummary
    public let embeddedInIPadSplit: Bool

    @Environment(\.openURL) private var openURL
    @State private var composerFocusToken: Int = 0

    // Per-session composer overrides
    @State private var showControlsBar = false
    @State private var selectedModel: String = ""
    @State private var selectedEffort: String = ""
    @State private var selectedPermission: String = ""
    @State private var selectedMode: String = ""
    @State private var selectedContextPreset: String = ""
    @State private var selectedNetworkAccess: Bool = true
    @State private var selectedDeliverChannel: String = ""

    // Scroll & bottom tracking (never hijack when scrolled up)
    @State private var isNearBottom: Bool = true
    @State private var hasNewProgressBelow: Bool = false
    @State private var transcriptScrollActivity = NativeTranscriptScrollActivity()
    @State private var pendingTranscriptScroll: NativeTranscriptHistoryWindow.ScrollTarget? = nil
    @State private var pendingSteeringRevealId: String?

    // Memoized & windowed transcript state (prevents main-thread stalls on large sessions / IME strokes)
    @State private var transcriptWindow = NativeTranscriptHistoryWindow()
    @State private var cachedUnits: [TranscriptDisplayUnit] = []
    @State private var cachedUserMessages: [HubMessageItem] = []
    @State private var cachedPlan: HubPlanSummary? = nil
    @State private var lastTranscriptKey: TranscriptRevisionKey? = nil
    @State private var lastPlanKey: TranscriptRevisionKey? = nil
    @State private var cachedMediaLoader: (@Sendable (String) async -> Data?)? = nil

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
    @State private var isPlanExpanded = false
    @State private var isQueueExpanded = true
    @State private var expandedUserMessageIds: Set<String> = []
    @State private var expandedStepGroupIds: Set<String> = []
    @State private var expandedSingleStepIds: Set<String> = []
    @State private var expandedSystemMessageIds: Set<String> = []
    @State private var showLiveReasoning = false
    @State private var showLiveRecentSteps = false
    @State private var followBottomIntent = true
    @State private var selectedTranscriptMessageId: String?
    @State private var interactiveSelectionMessageId: String? = nil

    @MainActor
    public init(coordinator: AppCoordinator, initialSummary: HubSessionSummary, embeddedInIPadSplit: Bool = false) {
        self.coordinator = coordinator
        self.initialSummary = initialSummary
        self.embeddedInIPadSplit = embeddedInIPadSplit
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

    private var isSessionBusy: Bool {
        coordinator.isSessionBusy(activeDetail) || session.isRunning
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

    private var userMessages: [HubMessageItem] {
        cachedUserMessages
    }

    private var effectiveExternalUrl: String {
        if let ext = activeDetail?.externalUrl, !ext.isEmpty { return ext }
        if let cop = activeDetail?.copilotAppUrl, !cop.isEmpty { return cop }
        return ""
    }

    private var transcriptKey: TranscriptRevisionKey {
        TranscriptRevisionKey(
            sessionId: activeDetail?.session.id ?? "",
            revision: coordinator.transcriptRevision,
            isBusy: isSessionBusy
        )
    }

    private var visibleTranscriptMessages: [HubMessageItem] {
        activeDetail.map { coordinator.transcriptMessages($0) } ?? []
    }

    private var loadMediaClosure: (@Sendable (String) async -> Data?)? {
        cachedMediaLoader
    }

    private nonisolated static func makeMediaLoader(_ coord: AppCoordinator) -> @Sendable (String) async -> Data? {
        { @Sendable path in
            await coord.loadAuthenticatedMediaData(path: path)
        }
    }

    private func requestComposerFocus() {
        composerFocusToken &+= 1
    }

    private func prepareTranscript(for key: TranscriptRevisionKey) async {
        guard !Task.isCancelled, key == transcriptKey, key != lastPlanKey || key != lastTranscriptKey else { return }
        let msgs = visibleTranscriptMessages
        if key != lastTranscriptKey {
            let work = Task.detached(priority: .userInitiated) {
                let units = Self.buildTranscriptUnits(from: msgs, isRunning: key.isBusy)
                let users = msgs.filter { $0.role == "user" }
                return (units, users)
            }
            let (units, users) = await withTaskCancellationHandler {
                await work.value
            } onCancel: {
                work.cancel()
            }
            guard !Task.isCancelled, key == transcriptKey else { return }
            let previousSteeringID = cachedUserMessages.last(where: { $0.id.hasPrefix("optimistic-user-") })?.id
            let latestSteeringID = users.last(where: { $0.id.hasPrefix("optimistic-user-") })?.id
            if lastTranscriptKey?.sessionId != key.sessionId {
                cachedPlan = nil
            } else if let latestSteeringID, latestSteeringID != previousSteeringID {
                pendingSteeringRevealId = "msg-\(latestSteeringID)"
            }
            lastTranscriptKey = key
            cachedUnits = units
            // Preserve user expansion when a single expanded step grows into a grouped execution timeline.
            if !expandedSingleStepIds.isEmpty {
                for unit in units {
                    if case let .stepGroup(groupId, _, steps) = unit,
                       !expandedStepGroupIds.contains(groupId),
                       steps.contains(where: { expandedSingleStepIds.contains($0.id) }) {
                        expandedStepGroupIds.insert(groupId)
                    }
                }
            }
            cachedUserMessages = users
        }

        // The transcript is ready to render while optional plan extraction scans the messages.
        let planWork = Task.detached(priority: .utility) {
            let planTexts = msgs.suffix(60).lazy.filter { $0.role != "user" }.map(\.text)
            return Task.isCancelled ? nil : PlanChecklistExtractor.extract(fromTexts: Array(planTexts))
        }
        let plan = await withTaskCancellationHandler {
            await planWork.value
        } onCancel: {
            planWork.cancel()
        }
        guard !Task.isCancelled, key == transcriptKey else { return }
        cachedPlan = plan
        lastPlanKey = key
    }

    private var subtitleLine: String {
        var parts: [String] = [HubTheme.harnessShortTitle(session.harness)]
        let model = selectedModel.isEmpty ? session.model : selectedModel
        if !model.isEmpty {
            let modelOpts = HubSessionDisplayHelper.modelOptions(for: session.harness, coordinator: coordinator)
            parts.append(HubTheme.cleanModelDisplayLabel(model, options: modelOpts))
        }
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

    @ViewBuilder
    private func applySessionNavigationChrome<Content: View>(_ content: Content) -> some View {
        if embeddedInIPadSplit {
            content
        } else {
            content
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        sessionTitleHeaderButton
                    }
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        sessionTrailingActions
                    }
                }
        }
    }

    private var sessionTitleHeaderButton: some View {
        Button {
            renameDraft = session.title
            showRenameAlert = true
        } label: {
            VStack(alignment: embeddedInIPadSplit ? .leading : .center, spacing: 1) {
                HStack(spacing: 4) {
                    Text(session.title.isEmpty ? session.sessionId : session.title)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Image(systemName: "pencil")
                        .font(.system(size: 10))
                        .foregroundStyle(HubTheme.textTertiary)
                        .fixedSize()
                }
                Text(subtitleLine)
                    .font(.system(size: 10.5))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .frame(minWidth: 0, maxWidth: embeddedInIPadSplit ? .infinity : 210, alignment: embeddedInIPadSplit ? .leading : .center)
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var sessionTrailingActions: some View {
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

    public var body: some View {
        applySessionNavigationChrome(
            ZStack {
                HubTheme.canvas.ignoresSafeArea()

                VStack(spacing: 0) {
                    if embeddedInIPadSplit {
                        HStack(spacing: 10) {
                            sessionTitleHeaderButton
                            Spacer(minLength: 8)
                            sessionTrailingActions
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(HubTheme.surface)
                        Divider().overlay(HubTheme.border)
                    }

                    if !lineageLinks.isEmpty {
                        lineageStrip
                    }

                    if let plan = cachedPlan {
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

                    let composerRuntime = SessionComposerRuntimeSnapshot(
                        liveRunActive: activeDetail?.liveRunActive == true,
                        nativeDesktopConnected: activeDetail?.session.nativeDesktopConnected == true,
                        detailCanSteer: activeDetail?.canSteer,
                        activeTurnId: activeDetail?.activeTurnId,
                        antigravityCanSteer: session.harness == "antigravity" ? coordinator.canSteerActiveSession(activeDetail) : false
                    )
                    let composerSupportsImage = coordinator.capabilities[session.harness.lowercased()]?.supportsImageInput == true

                    SessionComposerDockView(
                        coordinator: coordinator,
                        composer: coordinator.sessionComposer,
                        liveStream: coordinator.liveStream,
                        session: session,
                        runtime: composerRuntime,
                        sessionQuotes: coordinator.sessionQuotes,
                        sessionImages: coordinator.sessionImages,
                        supportsImageInput: composerSupportsImage,
                        isSendingTurn: coordinator.isSendingTurn,
                        hasBlockingInteractions: !sessionInteractions.isEmpty,
                        focusRequestToken: composerFocusToken,
                        showControlsBar: $showControlsBar,
                        selectedModel: $selectedModel,
                        selectedEffort: $selectedEffort,
                        selectedPermission: $selectedPermission,
                        selectedMode: $selectedMode,
                        selectedContextPreset: $selectedContextPreset,
                        selectedNetworkAccess: $selectedNetworkAccess,
                        selectedDeliverChannel: $selectedDeliverChannel,
                        onOpenPhotoPicker: {
                            guard coordinator.capabilities[session.harness.lowercased()]?.supportsImageInput == true else {
                                coordinator.showToast("当前引擎不支持图片输入", isError: true)
                                return
                            }
                            showPhotoPicker = true
                        },
                        onOpenQuickCommands: { showQuickCommandsSheet = true },
                        onOpenSlashAssist: { showSlashAssistSheet = true },
                        onOpenMentionAssist: { showMentionAssistSheet = true },
                        onSlashAction: performSlashAction,
                        onSend: { steer in
                            await sendCurrentTurn(steer: steer)
                        }
                    )
                }
            }
        )
        .task(id: initialSummary.id) {
            if cachedMediaLoader == nil {
                cachedMediaLoader = Self.makeMediaLoader(coordinator)
            }
            transcriptWindow.showLatest()
            pendingTranscriptScroll = nil
            interactiveSelectionMessageId = nil
            selectedModel = initialSummary.model
            selectedEffort = initialSummary.reasoningEffort
            selectedPermission = ""
            selectedMode = ""
            selectedContextPreset = initialSummary.contextPreset
            selectedNetworkAccess = initialSummary.networkAccess ?? true
            selectedDeliverChannel = ""
            expandedUserMessageIds = []
            expandedStepGroupIds = []
            expandedSingleStepIds = []
            expandedSystemMessageIds = []
            showLiveReasoning = false
            showLiveRecentSteps = false
            isNearBottom = true
            followBottomIntent = true
            hasNewProgressBelow = false
            if coordinator.activeDetail?.session.id != initialSummary.id {
                await coordinator.openSession(initialSummary, pushIfNeeded: false)
            }
            syncOverridesFromSession(session)
        }
        .onDisappear {
            selectedTranscriptMessageId = nil
            transcriptScrollActivity.cancelFollow()
        }
        .task(id: transcriptKey) {
            await prepareTranscript(for: transcriptKey)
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
                guard coordinator.capabilities[session.harness.lowercased()]?.supportsImageInput == true else {
                    coordinator.showToast("当前引擎不支持图片输入", isError: true)
                    return
                }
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
                coordinator: coordinator,
                artifacts: activeDetail?.artifacts ?? [],
                cwd: activeDetail?.session.cwd ?? session.cwd,
                loadImage: loadMediaClosure
            )
        }
        .sheet(isPresented: $showPromptJumpSheet) {
            PromptJumpRailSheet(messages: userMessages) { msgId in
                showPromptJumpSheet = false
                if let target = transcriptWindow.jump(to: "msg-\(msgId)", in: cachedUnits) {
                    showTranscriptHistory(target)
                }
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
        let visibleRange = transcriptWindow.range(in: cachedUnits)
        let hiddenUnitCount = visibleRange.lowerBound
        let newerUnitCount = cachedUnits.count - visibleRange.upperBound
        let displayedUnits = cachedUnits[visibleRange]
        let lastUnitId = displayedUnits.last?.id

        return ScrollViewReader { proxy in
            ZStack(alignment: .bottomTrailing) {
                NativeTranscriptViewport(
                    transcriptID: initialSummary.id,
                    hasRows: lastUnitId != nil || (activeDetail != nil && isSessionBusy),
                    bottomID: "transcript-bottom",
                    spacing: 12,
                    bottomPadding: 18,
                    scrollActivity: transcriptScrollActivity,
                    onProximityChange: { isNear in
                        if isNear && transcriptWindow.isHoldingTail && newerUnitCount == 0 {
                            transcriptWindow.showLatest()
                            transcriptScrollActivity.markNearBottom()
                            isNearBottom = true
                            followBottomIntent = true
                        } else if transcriptWindow.isReviewing {
                            // The bottom of a history page is still a historical position.
                            if isNearBottom { isNearBottom = false }
                        } else if isNear {
                            transcriptScrollActivity.markNearBottom()
                            if !isNearBottom { isNearBottom = true }
                            if !followBottomIntent { followBottomIntent = true }
                            if hasNewProgressBelow { hasNewProgressBelow = false }
                        } else if transcriptScrollActivity.isUserScrolling {
                            if isNearBottom { isNearBottom = false }
                            if followBottomIntent { followBottomIntent = false }
                            transcriptWindow.holdPosition(in: cachedUnits)
                            transcriptScrollActivity.cancelFollow()
                        } else if !followBottomIntent {
                            if isNearBottom { isNearBottom = false }
                        } else if selectedTranscriptMessageId == nil {
                            if transcriptScrollActivity.canAutoFollowFromNonNear {
                                requestAutomaticFollow(proxy, fromNonNearProximity: true)
                            } else {
                                if isNearBottom { isNearBottom = false }
                            }
                        } else {
                            if isNearBottom { isNearBottom = false }
                        }
                    }
                ) {
                    transcriptBodyRows(hiddenUnitCount: hiddenUnitCount, newerUnitCount: newerUnitCount,
                                       displayedUnits: displayedUnits, proxy: proxy)
                }
                .scrollDismissesKeyboard(.interactively)
                .refreshable {
                    await coordinator.openSession(session, pushIfNeeded: false, fresh: true)
                }
                .onChange(of: lastUnitId) { _, lastId in
                    guard lastId != nil else { return }
                    requestAutomaticFollow(proxy)
                }
                .task(id: pendingSteeringRevealId) {
                    guard let target = pendingSteeringRevealId else { return }
                    if transcriptWindow.isReviewing {
                        hasNewProgressBelow = true
                        pendingSteeringRevealId = nil
                        return
                    }
                    transcriptScrollActivity.cancelFollow()
                    await Task.yield()
                    guard !Task.isCancelled, pendingSteeringRevealId == target,
                          coordinator.activeDetail?.session.id == initialSummary.id,
                          displayedUnits.contains(where: { $0.id == target }) else { return }
                    proxy.scrollTo(target, anchor: .bottom)
                    pendingSteeringRevealId = nil
                }
                .task(id: pendingTranscriptScroll) {
                    guard let target = pendingTranscriptScroll else { return }
                    await Task.yield()
                    guard !Task.isCancelled, pendingTranscriptScroll == target,
                          coordinator.activeDetail?.session.id == initialSummary.id else { return }
                    proxy.scrollTo(target.id, anchor: target.anchor)
                    pendingTranscriptScroll = nil
                }

                if selectedTranscriptMessageId == nil && (!isNearBottom || hasNewProgressBelow) {
                    Button {
                        transcriptScrollActivity.cancelFollow()
                        coordinator.triggerHaptic(.light)
                        transcriptWindow.showLatest()
                        followBottomIntent = true
                        isNearBottom = true
                        hasNewProgressBelow = false
                        pendingTranscriptScroll = .init(id: "transcript-bottom", anchor: .bottom)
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

    private func showTranscriptHistory(_ target: NativeTranscriptHistoryWindow.ScrollTarget) {
        transcriptScrollActivity.cancelFollow()
        followBottomIntent = false
        isNearBottom = false
        pendingTranscriptScroll = target
    }

    private func moveTranscriptHistory(_ direction: NativeTranscriptHistoryWindow.Direction) {
        guard let target = transcriptWindow.move(direction, in: cachedUnits) else { return }
        coordinator.triggerHaptic(.light)
        showTranscriptHistory(target)
    }

    private func requestAutomaticFollow(_ proxy: ScrollViewProxy, fromNonNearProximity: Bool = false) {
        if !fromNonNearProximity {
            transcriptScrollActivity.resetFollowBackoff()
        }
        guard pendingTranscriptScroll == nil, pendingSteeringRevealId == nil else { return }
        guard !transcriptWindow.isReviewing, (isNearBottom || followBottomIntent), selectedTranscriptMessageId == nil,
              !transcriptScrollActivity.isUserScrolling else {
            if !hasNewProgressBelow { hasNewProgressBelow = true }
            return
        }
        transcriptScrollActivity.requestFollow(fromNonNearProximity: fromNonNearProximity) {
            guard coordinator.activeDetail?.session.id == initialSummary.id,
                  !transcriptWindow.isReviewing, selectedTranscriptMessageId == nil, pendingTranscriptScroll == nil,
                  pendingSteeringRevealId == nil else { return }
            proxy.scrollTo("transcript-bottom", anchor: .bottom)
        }
    }

    @ViewBuilder
    private func transcriptBodyRows(
        hiddenUnitCount: Int,
        newerUnitCount: Int,
        displayedUnits: ArraySlice<TranscriptDisplayUnit>,
        proxy: ScrollViewProxy
    ) -> some View {
                        if cachedUnits.isEmpty && (coordinator.isLoadingSessionDetail ||
                                                   (activeDetail != nil && lastTranscriptKey != transcriptKey)) {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("正在加载对话记录…")
                                    .font(.system(size: 13))
                                    .foregroundStyle(HubTheme.textSecondary)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 48)
                        } else if cachedUnits.isEmpty && !isSessionBusy {
                            ContentUnavailableView(
                                "暂无消息记录",
                                systemImage: "text.bubble",
                                description: Text("在下方输入框发送第一条消息即可继续对话。")
                            )
                            .padding(.top, 40)
                        } else {
                            if activeDetail?.hasMoreMessages == true && hiddenUnitCount == 0 {
                                Button {
                                    coordinator.triggerHaptic(.light)
                                    Task { await coordinator.loadFullActiveSessionHistory() }
                                } label: {
                                    HStack(spacing: 6) {
                                        if coordinator.isLoadingFullHistory {
                                            ProgressView().controlSize(.mini)
                                        } else {
                                            Image(systemName: "arrow.up.doc")
                                                .font(.system(size: 11, weight: .semibold))
                                        }
                                        let totalCount = activeDetail?.totalMessageCount ?? 0
                                        let loadedCount = activeDetail?.messages.count ?? 0
                                        Text(
                                            coordinator.isLoadingFullHistory
                                                ? "正在拉取更早完整记录…"
                                                : "加载更早完整历史（当前最近 \(loadedCount) / 共 \(totalCount) 条）"
                                        )
                                        .font(.system(size: 12, weight: .semibold))
                                    }
                                    .foregroundStyle(HubTheme.accent)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 7)
                                    .background(
                                        Capsule()
                                            .fill(HubTheme.surfaceElevated)
                                            .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
                                    )
                                }
                                .buttonStyle(.plain)
                                .disabled(coordinator.isLoadingFullHistory)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 4)
                            }

                            if hiddenUnitCount > 0 {
                                HStack(spacing: 8) {
                                    Button {
                                        moveTranscriptHistory(.older)
                                    } label: {
                                        HStack(spacing: 5) {
                                            Image(systemName: "clock.arrow.circlepath")
                                                .font(.system(size: 11, weight: .semibold))
                                            Text("加载更早消息（剩余 \(hiddenUnitCount) 组）")
                                                .font(.system(size: 12, weight: .semibold))
                                        }
                                        .foregroundStyle(HubTheme.accent)
                                        .padding(.horizontal, 11)
                                        .padding(.vertical, 6)
                                        .background(
                                            Capsule()
                                                .fill(HubTheme.surfaceElevated)
                                                .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
                                        )
                                    }
                                    .buttonStyle(.plain)

                                    if hiddenUnitCount > NativeTranscriptHistoryWindow.pageCount {
                                        Button {
                                            moveTranscriptHistory(.earliest)
                                        } label: {
                                            Text("跳到最早消息")
                                                .font(.system(size: 11.5, weight: .medium))
                                                .foregroundStyle(HubTheme.textSecondary)
                                                .padding(.horizontal, 9)
                                                .padding(.vertical, 6)
                                                .background(Capsule().fill(HubTheme.surfaceSubtle))
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 4)
                            }

                            ForEach(displayedUnits) { unit in
                                transcriptUnitView(unit)
                                    .id(unit.id)
                            }

                            if newerUnitCount > 0 {
                                Button {
                                    moveTranscriptHistory(.newer)
                                } label: {
                                    Label("显示较新消息（剩余 \(newerUnitCount) 组）", systemImage: "arrow.down")
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(HubTheme.accent)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 7)
                                        .background(Capsule().fill(HubTheme.surfaceElevated))
                                }
                                .buttonStyle(.plain)
                                .frame(maxWidth: .infinity)
                            } else if !transcriptWindow.isReviewing || transcriptWindow.isHoldingTail {
                                SessionLiveStreamContainerView(
                                    liveStream: coordinator.liveStream,
                                    session: session,
                                    persistedMessages: activeDetail?.messages ?? [],
                                    showReasoning: $showLiveReasoning,
                                    showRecentSteps: $showLiveRecentSteps,
                                    loadImage: loadMediaClosure,
                                    onSelectionChange: updateTranscriptSelection,
                                    onQuoteReply: { item in
                                        coordinator.appendSessionQuote(roleLabel: item.sourceLabel, text: item.selectedText)
                                    },
                                    onProgressTick: { requestAutomaticFollow(proxy) }
                                )
                            }
                        }

    }

    @ViewBuilder
    private func transcriptUnitView(_ unit: TranscriptDisplayUnit) -> some View {
        switch unit {
        case .message(let msg, let userPayload):
            if msg.role == "user" {
                userMessageBubble(msg, precomputed: userPayload)
                    .onDisappear { updateTranscriptSelection(messageId: msg.id, selection: nil) }
            } else if msg.role == "system" || msg.systemContext {
                systemMessageCard(msg)
            } else {
                assistantMessageBubble(msg)
                    .onDisappear { updateTranscriptSelection(messageId: msg.id, selection: nil) }
            }
        case .singleStep(let step):
            singleStepDisclosureCard(step)
        case .stepGroup(let groupId, let summaryText, let steps):
            groupedStepsTimelineCard(groupId: groupId, summaryText: summaryText, steps: steps)
        }
    }

    private func userMessageBubble(_ msg: HubMessageItem, precomputed: UserBubbleDisplayPayload?) -> some View {
        let payload = precomputed ?? UserBubbleDisplayPayload.build(from: msg.text)
        let bodyText = payload.bodyText
        let isLong = payload.isLong
        let isExpanded = expandedUserMessageIds.contains(msg.id)
        let displayBody = (!isLong || isExpanded) ? bodyText : payload.previewText
        let isInteractive = interactiveSelectionMessageId == msg.id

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

                if !payload.quotes.isEmpty {
                    UserQuoteCardView(quotes: payload.quotes)
                }

                if !displayBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    RichMarkdownView(
                        text: displayBody,
                        sourceLabel: "你的消息",
                        messageId: msg.id,
                        allowPartialQuote: true,
                        forceInteractiveSelection: isInteractive,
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

    private static func fastOneLineSnippet(_ raw: String, maxChars: Int = 140) -> String {
        guard !raw.isEmpty else { return "" }
        let prefix = raw.count > 260 ? String(raw.prefix(260)) : raw
        let cleaned = MarkdownBlockParser.stripProtocolNoise(prefix)
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.count <= maxChars { return cleaned }
        return String(cleaned.prefix(maxChars)) + "…"
    }

    private func assistantMessageBubble(_ msg: HubMessageItem) -> some View {
        let harnessColor = HubTheme.harnessColor(session.harness)
        let harnessLabel = HubTheme.harnessShortTitle(session.harness)
        let isSelectionActive = interactiveSelectionMessageId == msg.id

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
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

                Spacer(minLength: 4)

                CopyMessageButton(text: msg.text) {
                    coordinator.triggerHaptic(.light)
                    coordinator.showToast("已复制全文")
                }

                Button {
                    coordinator.triggerHaptic(.light)
                    interactiveSelectionMessageId = isSelectionActive ? nil : msg.id
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: isSelectionActive ? "checkmark.circle.fill" : "selection.pin.in.out")
                            .font(.system(size: 10.5, weight: .semibold))
                        Text(isSelectionActive ? "完成选词" : "选词")
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(isSelectionActive ? HubTheme.accent : HubTheme.textSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(isSelectionActive ? HubTheme.accent.opacity(0.14) : HubTheme.surfaceSubtle))
                }
                .buttonStyle(.plain)

                Button {
                    coordinator.appendSessionQuote(
                        roleLabel: "\(harnessLabel) 回复",
                        text: MarkdownBlockParser.stripProtocolNoise(msg.text)
                    )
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
                    forceInteractiveSelection: isSelectionActive,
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
        let isExpanded = expandedSystemMessageIds.contains(msg.id)
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                if isExpanded {
                    expandedSystemMessageIds.remove(msg.id)
                } else {
                    expandedSystemMessageIds.insert(msg.id)
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "info.circle")
                        .font(.system(size: 11))
                        .foregroundStyle(HubTheme.textTertiary)
                    Text(msg.title ?? "系统上下文")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                    Spacer(minLength: 4)
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(HubTheme.textTertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Text(MarkdownBlockParser.stripProtocolNoise(msg.text))
                    .font(.system(size: 12))
                    .foregroundStyle(HubTheme.textSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 2)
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
        let isExpanded = expandedSingleStepIds.contains(step.id)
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
        let snippet = Self.fastOneLineSnippet(step.text)

        return VStack(alignment: .leading, spacing: 6) {
            Button {
                if isExpanded {
                    expandedSingleStepIds.remove(step.id)
                } else {
                    expandedSingleStepIds.insert(step.id)
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: icon)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(tint)
                    Text(step.roleLabel)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .lineLimit(1)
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
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(HubTheme.textTertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                let cleaned = MarkdownBlockParser.stripProtocolNoise(step.text)
                let cappedToolText = cleaned.count > 16_000
                    ? String(cleaned.prefix(16_000)) + "\n… [输出较长，已截断显示]"
                    : cleaned
                VStack(alignment: .leading, spacing: 6) {
                    if !cappedToolText.isEmpty {
                        if step.role == "tool" {
                            Text(cappedToolText)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(HubTheme.textSecondary)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        } else {
                            RichMarkdownView(
                                text: cappedToolText,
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
                .padding(.top, 4)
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

    private func groupedStepsTimelineCard(groupId: String, summaryText: String, steps: [HubMessageItem]) -> some View {
        let isExpanded = expandedStepGroupIds.contains(groupId)

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                if isExpanded {
                    expandedStepGroupIds.remove(groupId)
                    expandedSingleStepIds.subtract(steps.lazy.map(\.id))
                } else {
                    expandedStepGroupIds.insert(groupId)
                }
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
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10.5, weight: .bold))
                        .foregroundStyle(HubTheme.textTertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(steps) { step in
                        singleStepDisclosureCard(step)
                    }
                }
                .padding(.top, 2)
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

    private nonisolated static func buildTranscriptUnits(from messages: [HubMessageItem], isRunning: Bool) -> [TranscriptDisplayUnit] {
        guard !messages.isEmpty else { return [] }

        let promotedCommentaryIndices = HubMessageItem.fallbackReplyIndices(in: messages, isRunning: isRunning)

        var units: [TranscriptDisplayUnit] = []
        var pendingSteps: [HubMessageItem] = []

        func flushSteps() {
            guard !pendingSteps.isEmpty else { return }
            if pendingSteps.count >= 2 {
                let firstId = pendingSteps[0].id
                var reasoningCount = 0
                var toolCount = 0
                for s in pendingSteps {
                    if s.role == "reasoning" { reasoningCount += 1 }
                    else if s.role == "tool" { toolCount += 1 }
                }
                let commentaryCount = pendingSteps.count - reasoningCount - toolCount
                var summaryParts: [String] = []
                if toolCount > 0 { summaryParts.append("\(toolCount) 次工具") }
                if reasoningCount > 0 { summaryParts.append("\(reasoningCount) 段思考") }
                if commentaryCount > 0 { summaryParts.append("\(commentaryCount) 条进展") }
                units.append(
                    .stepGroup(
                        id: "stepgrp-\(firstId)",
                        summaryText: summaryParts.joined(separator: " · "),
                        steps: pendingSteps
                    )
                )
            } else {
                units.append(.singleStep(pendingSteps[0]))
            }
            pendingSteps.removeAll(keepingCapacity: true)
        }

        for (idx, msg) in messages.enumerated() {
            if Task.isCancelled { return [] }
            let isCommentaryStep = msg.role == "assistant"
                && msg.phase == "commentary"
                && !promotedCommentaryIndices.contains(idx)
            let isStepRole = msg.role == "reasoning" || msg.role == "tool" || isCommentaryStep
            if isStepRole && msg.images.isEmpty {
                pendingSteps.append(msg)
            } else {
                flushSteps()
                if isStepRole {
                    units.append(.singleStep(msg))
                } else {
                    let userPayload = msg.role == "user" ? UserBubbleDisplayPayload.build(from: msg.text) : nil
                    units.append(.message(msg, userPayload: userPayload))
                }
            }
        }
        flushSteps()
        return units
    }

    // MARK: Follow-Up Queue Bar

    private func followUpQueueBar(_ items: [FollowUpQueueItem]) -> some View {
        let pauseReason = coordinator.pausedQueueReasons[session.id]
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isQueueExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: pauseReason != nil ? "pause.circle.fill" : "text.line.first.and.arrowtriangle.forward")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(pauseReason != nil ? HubTheme.warn : HubTheme.accent)
                        Text("排队队列 (\(items.count))")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Text(pauseReason ?? "本轮结束后按顺序自动发送")
                            .font(.system(size: 10.5))
                            .foregroundStyle(pauseReason != nil ? HubTheme.warn : HubTheme.textTertiary)
                            .lineLimit(1)
                        Spacer()
                        Image(systemName: isQueueExpanded ? "chevron.down" : "chevron.up")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if pauseReason != nil {
                    Button("继续") {
                        coordinator.triggerHaptic(.light)
                        coordinator.resumeFollowUpQueue(forSessionKey: session.id)
                    }
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(HubTheme.accent))
                    .buttonStyle(.plain)
                }
            }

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
                                selectedPermission = item.permissionOverride ?? ""
                                selectedMode = item.modeOverride ?? ""
                                requestComposerFocus()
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

    // MARK: Actions

    private func syncOverridesFromSession(_ s: HubSessionSummary) {
        if selectedModel.isEmpty && !s.model.isEmpty {
            selectedModel = s.model
        }
        if selectedEffort.isEmpty && !s.reasoningEffort.isEmpty {
            selectedEffort = s.reasoningEffort
        }
        if selectedContextPreset.isEmpty && !s.contextPreset.isEmpty {
            selectedContextPreset = s.contextPreset
        }
        if let na = s.networkAccess {
            selectedNetworkAccess = na
        }
    }

    private func sendCurrentTurn(steer: Bool) async {
        await coordinator.sendActiveSessionTurn(
            overrideModel: selectedModel.isEmpty ? nil : selectedModel,
            overrideEffort: selectedEffort.isEmpty ? nil : selectedEffort,
            overridePermission: selectedPermission.isEmpty ? nil : selectedPermission,
            overrideMode: selectedMode.isEmpty ? nil : selectedMode,
            overrideContextPreset: session.harness.lowercased() == "muse" && !selectedContextPreset.isEmpty ? selectedContextPreset : nil,
            overrideNetworkAccess: session.harness.lowercased() == "codex" ? selectedNetworkAccess : nil,
            overrideDeliverChannel: session.harness.lowercased() == "openclaw" && !selectedDeliverChannel.isEmpty ? selectedDeliverChannel : nil,
            steer: steer
        )
    }

    private func submitComposerFromQuickCommand() async {
        if coordinator.isSessionBusy(activeDetail) {
            if coordinator.canSteerActiveSession(activeDetail) {
                await sendCurrentTurn(steer: true)
            } else {
                coordinator.enqueueCurrentComposer(toFront: false, permission: selectedPermission, mode: selectedMode)
            }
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
        requestComposerFocus()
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
            case "contextPreset":
                selectedContextPreset = val
            case "deliverChannel":
                selectedDeliverChannel = val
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

// MARK: - Isolated Session Composer Dock (IME-Safe & Mid-Run Steering)

private struct SessionComposerRuntimeSnapshot: Equatable {
    let liveRunActive: Bool
    let nativeDesktopConnected: Bool
    let detailCanSteer: Bool?
    let activeTurnId: String?
    let antigravityCanSteer: Bool
}

private struct SessionComposerDockView: View {
    let coordinator: AppCoordinator
    let composer: HubComposerState
    let liveStream: HubLiveStreamState

    let session: HubSessionSummary
    let runtime: SessionComposerRuntimeSnapshot
    let sessionQuotes: [QuoteReplyItem]
    let sessionImages: [HubImageUploadItem]
    let supportsImageInput: Bool
    let isSendingTurn: Bool
    let hasBlockingInteractions: Bool
    let focusRequestToken: Int

    @Binding var showControlsBar: Bool
    @Binding var selectedModel: String
    @Binding var selectedEffort: String
    @Binding var selectedPermission: String
    @Binding var selectedMode: String
    @Binding var selectedContextPreset: String
    @Binding var selectedNetworkAccess: Bool
    @Binding var selectedDeliverChannel: String

    let onOpenPhotoPicker: () -> Void
    let onOpenQuickCommands: () -> Void
    let onOpenSlashAssist: () -> Void
    let onOpenMentionAssist: () -> Void
    let onSlashAction: (HubSlashCommand) -> Bool
    let onSend: (Bool) async -> Void

    @State private var composerFocused: Bool = false
    @State private var streamStatus = HubLiveStreamState.ComposerStatus()
    @State private var voiceController = HubVoiceInputController()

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
                coordinator.persistSessionDraftDebounced()
            },
            onCommitComplete: { _ in
                coordinator.triggerHaptic(.light)
                coordinator.persistSessionDraftDebounced()
            },
            onNotify: { msg, isError in
                coordinator.showToast(msg, isError: isError)
            }
        )
    }

    private var hasComposerPayload: Bool {
        composer.hasText
            || !sessionQuotes.isEmpty
            || (supportsImageInput && !sessionImages.isEmpty)
    }

    private var isSessionBusy: Bool {
        return runtime.liveRunActive
            || session.isRunning
            || streamStatus.isStreaming
    }

    private var canSteer: Bool {
        guard isSessionBusy, !hasBlockingInteractions, !session.isWaitingInput else { return false }
        if session.harness == "antigravity" {
            return runtime.antigravityCanSteer
        }
        let desktopConnected = runtime.nativeDesktopConnected
        let effectiveCanSteer = desktopConnected ? (runtime.detailCanSteer ?? false) : (streamStatus.canSteer ?? (runtime.detailCanSteer ?? false))
        let turnId = (desktopConnected ? runtime.activeTurnId : (streamStatus.turnId ?? runtime.activeTurnId)) ?? ""
        guard effectiveCanSteer, !turnId.isEmpty else { return false }
        let h = session.harness.lowercased()
        if h == "copilot" || h == "codex" || runtime.nativeDesktopConnected {
            return sessionImages.isEmpty
        }
        return true
    }

    private var placeholderText: String {
        if isSessionBusy {
            return canSteer
                ? "直接输入即可插话当前轮次，或点排队…"
                : "当前轮次运行中，输入后可点排队自动发送…"
        }
        return "输入消息、指令或跟进…"
    }

    private var controlsSummaryText: String {
        var parts: [String] = []
        let m = selectedModel.isEmpty ? session.model : selectedModel
        if m.isEmpty {
            parts.append("默认模型")
        } else {
            let modelOpts = HubSessionDisplayHelper.modelOptions(for: session.harness, coordinator: coordinator)
            parts.append(HubTheme.cleanModelDisplayLabel(m, options: modelOpts))
        }
        let e = selectedEffort.isEmpty ? session.reasoningEffort : selectedEffort
        if !e.isEmpty { parts.append(HubSessionDisplayHelper.effortLabel(e)) }
        let p = selectedPermission.isEmpty ? HubHarnessDescriptor.defaultPermissions(for: session.harness).first ?? "" : selectedPermission
        if !p.isEmpty { parts.append(p) }
        if !selectedMode.isEmpty { parts.append(selectedMode) }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !sessionQuotes.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(sessionQuotes) { quote in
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

                        if sessionQuotes.count >= 2 {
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

            if !sessionImages.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    if !supportsImageInput {
                        Text("当前引擎不支持图片输入，请移除后再发送")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(HubTheme.warn)
                            .padding(.horizontal, 12)
                    }
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(sessionImages) { img in
                                ComposerImageThumbnailChip(item: img) {
                                    coordinator.sessionImages.removeAll { $0.id == img.id }
                                }
                            }
                        }
                        .padding(.horizontal, 12)
                    }
                }
            }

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
                                .fixedSize()
                            Text(controlsSummaryText)
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(HubTheme.textSecondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .frame(minWidth: 0)
                            Image(systemName: showControlsBar ? "chevron.up" : "chevron.down")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(HubTheme.textTertiary)
                                .fixedSize()
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(
                            Capsule()
                                .fill(HubTheme.surfaceElevated)
                                .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
                        )
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .layoutPriority(-1)

                    Spacer(minLength: 4)

                    HStack(spacing: 6) {
                        HubVoiceInputButton(
                            controller: voiceController,
                            style: .compactTool,
                            isDisabled: isSendingTurn
                        ) {
                            toggleVoiceInput()
                        }

                        if supportsImageInput {
                            let remainingImages = max(0, HubComposerImageProcessor.maxImages - sessionImages.count)
                            Button {
                                coordinator.triggerHaptic(.light)
                                onOpenPhotoPicker()
                            } label: {
                                Image(systemName: "photo.badge.plus")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(remainingImages > 0 ? HubTheme.textPrimary : HubTheme.textTertiary)
                                    .frame(width: 28, height: 26)
                                    .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(HubTheme.surfaceSubtle))
                            }
                            .buttonStyle(.plain)
                            .disabled(remainingImages == 0)
                        }

                        Button {
                            coordinator.triggerHaptic(.light)
                            onOpenQuickCommands()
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
                            onOpenSlashAssist()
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
                            onOpenMentionAssist()
                        } label: {
                            Text("@")
                                .font(.system(size: 13, weight: .bold, design: .monospaced))
                                .foregroundStyle(HubTheme.textPrimary)
                                .frame(width: 26, height: 26)
                                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(HubTheme.surfaceSubtle))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("引用文件与记忆")

                        if composerFocused {
                            Button {
                                composerFocused = false
                            } label: {
                                Image(systemName: "keyboard.chevron.compact.down")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(HubTheme.textSecondary)
                                    .frame(width: 28, height: 26)
                                    .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(HubTheme.surfaceSubtle))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("收起键盘")
                        }
                    }
                    .fixedSize()
                }
                .padding(.horizontal, 12)

                if showControlsBar {
                    sessionControlsPickersRow
                        .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }

            if voiceController.isActive || voiceController.hasPermissionAlert {
                HubVoiceRecordingBar(controller: voiceController)
                    .padding(.horizontal, 12)
            }

            HStack(alignment: .bottom, spacing: 8) {
                NativeObservedAssistedComposer(
                    coordinator: coordinator,
                    harness: session.harness,
                    cwd: session.cwd,
                    isChat: true,
                    isRunning: isSessionBusy,
                    placeholder: placeholderText,
                    composer: composer,
                    isFocused: $composerFocused,
                    minHeight: 38,
                    maxHeight: 152,
                    focusRequestToken: focusRequestToken,
                    canAcceptImagePaste: { supportsImageInput },
                    onImagePasteRejected: {
                        coordinator.showToast("当前引擎不支持图片输入", isError: true)
                    },
                    canSubmit: {
                        let liveHasPayload = composer.hasText || !coordinator.sessionQuotes.isEmpty || (supportsImageInput && !coordinator.sessionImages.isEmpty)
                        return liveHasPayload && !coordinator.isSendingTurn
                    },
                    onSubmit: {
                        voiceController.stopSilentlyIfNeeded()
                        composerFocused = false
                        let steerNow = isSessionBusy && canSteer
                        Task { await onSend(steerNow) }
                    },
                    onTextChanged: { _ in
                        coordinator.persistSessionDraftDebounced()
                    },
                    onSlashAction: onSlashAction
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
                .onDrop(of: [.image], isTargeted: nil) { _ in
                    guard !supportsImageInput else { return false }
                    coordinator.showToast("当前引擎不支持图片输入", isError: true)
                    return true
                }

                if isSessionBusy {
                    runningSubmitControls
                } else {
                    Button {
                        voiceController.stopSilentlyIfNeeded()
                        NativeComposerTextView.flushActiveMarkedText()
                        composerFocused = false
                        Task { await onSend(false) }
                    } label: {
                        Group {
                            if isSendingTurn {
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
                                (hasComposerPayload && !isSendingTurn)
                                    ? HubTheme.accent
                                    : HubTheme.textTertiary.opacity(0.35)
                            )
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(!hasComposerPayload || isSendingTurn)
                    .accessibilityLabel("发送消息")
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
        }
        .padding(.top, 8)
        .background(HubTheme.surface)
        .overlay(alignment: .top) { Divider().overlay(HubTheme.border) }
        .onReceive(liveStream.composerStatus(harness: session.harness, sessionId: session.sessionId)) { status in
            if streamStatus != status { streamStatus = status }
        }
        .onChange(of: session.id) { _, _ in
            voiceController.stopSilentlyIfNeeded()
        }
        .onDisappear {
            voiceController.stopSilentlyIfNeeded()
        }
    }

    private var runningSubmitControls: some View {
        let ready = hasComposerPayload && !isSendingTurn
        return HStack(spacing: 6) {
            if canSteer {
                Button {
                    voiceController.stopSilentlyIfNeeded()
                    NativeComposerTextView.flushActiveMarkedText()
                    composerFocused = false
                    Task { await onSend(true) }
                } label: {
                    HStack(spacing: 4) {
                        if isSendingTurn {
                            ProgressView()
                                .tint(.white)
                                .scaleEffect(0.75)
                        } else {
                            Image(systemName: "arrow.up.message.fill")
                                .font(.system(size: 11.5, weight: .bold))
                        }
                        Text("插话")
                            .font(.system(size: 12.5, weight: .bold))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 11)
                    .frame(height: 36)
                    .background(
                        Capsule().fill(ready ? HubTheme.accent : HubTheme.textTertiary.opacity(0.35))
                    )
                }
                .buttonStyle(.plain)
                .disabled(!ready)
                .accessibilityLabel("插话引导当前运行轮次")

                if hasComposerPayload {
                    Menu {
                        Button {
                            voiceController.stopSilentlyIfNeeded()
                            NativeComposerTextView.flushActiveMarkedText()
                            composerFocused = false
                            coordinator.enqueueCurrentComposer(toFront: false, permission: selectedPermission, mode: selectedMode)
                        } label: {
                            Label("加入队尾排队", systemImage: "text.append")
                        }
                        Button {
                            voiceController.stopSilentlyIfNeeded()
                            NativeComposerTextView.flushActiveMarkedText()
                            composerFocused = false
                            coordinator.enqueueCurrentComposer(toFront: true, permission: selectedPermission, mode: selectedMode)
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
                        voiceController.stopSilentlyIfNeeded()
                        NativeComposerTextView.flushActiveMarkedText()
                        composerFocused = false
                        coordinator.enqueueCurrentComposer(toFront: false, permission: selectedPermission, mode: selectedMode)
                    }
                }
            } else {
                Menu {
                    Button {
                        voiceController.stopSilentlyIfNeeded()
                        NativeComposerTextView.flushActiveMarkedText()
                        composerFocused = false
                        coordinator.enqueueCurrentComposer(toFront: false, permission: selectedPermission, mode: selectedMode)
                    } label: {
                        Label("加入队尾排队", systemImage: "text.append")
                    }
                    Button {
                        voiceController.stopSilentlyIfNeeded()
                        NativeComposerTextView.flushActiveMarkedText()
                        composerFocused = false
                        coordinator.enqueueCurrentComposer(toFront: true, permission: selectedPermission, mode: selectedMode)
                    } label: {
                        Label("排到队首（优先发送）", systemImage: "arrow.up.to.line")
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "text.badge.plus")
                            .font(.system(size: 11.5, weight: .semibold))
                        Text("排队")
                            .font(.system(size: 12.5, weight: .bold))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 11)
                    .frame(height: 36)
                    .background(
                        Capsule().fill(ready ? HubTheme.accent : HubTheme.textTertiary.opacity(0.35))
                    )
                } primaryAction: {
                    voiceController.stopSilentlyIfNeeded()
                    NativeComposerTextView.flushActiveMarkedText()
                    composerFocused = false
                    coordinator.enqueueCurrentComposer(toFront: false, permission: selectedPermission, mode: selectedMode)
                }
                .disabled(!ready)
                .accessibilityLabel("加入排队等本轮完成后自动发送")
            }

            Button {
                Task { await coordinator.interruptActiveSession() }
            } label: {
                Image(systemName: "stop.fill")
                    .font(.system(size: 13.5, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 36, height: 36)
                    .background(Circle().fill(HubTheme.danger))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("停止运行")
        }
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
                    let cleanActiveModelLabel = activeModelId.isEmpty
                        ? "默认"
                        : HubTheme.cleanModelDisplayLabel(activeModelId, options: models)
                    Menu {
                        Button("跟随会话默认") { selectedModel = "" }
                        ForEach(models) { opt in
                            Button {
                                selectedModel = opt.id
                            } label: {
                                let cleanLabel = HubTheme.cleanModelDisplayLabel(opt.id, options: [opt])
                                let suffix = opt.quotaText.isEmpty ? "" : " (\(opt.quotaText))"
                                if selectedModel == opt.id {
                                    Label("\(cleanLabel)\(suffix)", systemImage: "checkmark")
                                } else {
                                    Text("\(cleanLabel)\(suffix)")
                                }
                            }
                        }
                    } label: {
                        controlMenuPill(title: "模型", value: cleanActiveModelLabel)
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
                        Button("使用派发默认") { selectedPermission = "" }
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
                        let current = selectedPermission.isEmpty ? HubHarnessDescriptor.defaultPermissions(for: session.harness).first ?? "" : selectedPermission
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

                if session.harness.lowercased() == "codex" {
                    Button {
                        coordinator.triggerHaptic(.light)
                        selectedNetworkAccess.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: selectedNetworkAccess ? "network" : "network.slash")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(selectedNetworkAccess ? HubTheme.ok : HubTheme.textTertiary)
                            Text(selectedNetworkAccess ? "联网开" : "联网关")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(HubTheme.textPrimary)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(HubTheme.surfaceElevated)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .stroke(selectedNetworkAccess ? HubTheme.ok.opacity(0.45) : HubTheme.border, lineWidth: 1)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                }

                if session.harness.lowercased() == "muse" {
                    Menu {
                        ForEach(HubSessionDisplayHelper.museContextPresets, id: \.id) { preset in
                            Button {
                                selectedContextPreset = preset.id
                            } label: {
                                if (selectedContextPreset.isEmpty ? "none" : selectedContextPreset) == preset.id {
                                    Label(preset.label, systemImage: "checkmark")
                                } else {
                                    Text(preset.label)
                                }
                            }
                        }
                    } label: {
                        let current = selectedContextPreset.isEmpty ? "none" : selectedContextPreset
                        let label = HubSessionDisplayHelper.museContextPresets.first(where: { $0.id == current })?.label ?? current
                        controlMenuPill(title: "上下文", value: label)
                    }
                }

                if session.harness.lowercased() == "openclaw" {
                    let channels = coordinator.capabilities["openclaw"]?.channels ?? [HubOpenClawChannel(id: "", name: "仅面板")]
                    Menu {
                        ForEach(channels) { ch in
                            Button {
                                selectedDeliverChannel = ch.id
                            } label: {
                                if selectedDeliverChannel == ch.id {
                                    Label(ch.name, systemImage: "checkmark")
                                } else {
                                    Text(ch.name)
                                }
                            }
                        }
                    } label: {
                        let label = channels.first(where: { $0.id == selectedDeliverChannel })?.name
                            ?? (selectedDeliverChannel.isEmpty ? "仅面板" : selectedDeliverChannel)
                        controlMenuPill(title: "推送", value: label)
                    }
                }
            }
            .padding(.horizontal, 12)
        }
        .task(id: session.harness) {
            await coordinator.ensureModelsLoaded(for: session.harness)
        }
    }

    private func controlMenuPill(title: String, value: String) -> some View {
        HStack(spacing: 4) {
            Text(title)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(HubTheme.textTertiary)
                .fixedSize()
            Text(value)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(HubTheme.textPrimary)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(minWidth: 0, maxWidth: 175, alignment: .leading)
            Image(systemName: "chevron.up.chevron.down")
                .font(.system(size: 8.5))
                .foregroundStyle(HubTheme.textTertiary)
                .fixedSize()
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
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}

// MARK: - Isolated Live Streaming Card Container

private struct SessionLiveStreamContainerView: View {
    @ObservedObject var liveStream: HubLiveStreamState
    let session: HubSessionSummary
    let persistedMessages: [HubMessageItem]
    @Binding var showReasoning: Bool
    @Binding var showRecentSteps: Bool
    let loadImage: (@Sendable (String) async -> Data?)?
    let onSelectionChange: (String, QuoteReplyItem?) -> Void
    let onQuoteReply: (QuoteReplyItem) -> Void
    let onProgressTick: () -> Void

    private static func mayContainProtocolNoise(_ text: String) -> Bool {
        let utf8 = text.utf8
        return utf8.contains(UInt8(ascii: "<"))
            || utf8.contains(UInt8(ascii: "\r"))
            || text.contains("::")
            || text.contains("sidecar://")
            || text.contains("SIDECAR://")
            || text.contains("[agent.codex_apps_")
            || text.contains("\n\n\n")
    }

    private var effectiveStreamForDisplay: LiveRunStreamState? {
        let s = liveStream.state
        guard s.targetHarness == session.harness,
              s.targetSessionId == session.sessionId else {
            return nil
        }
        let hasError = !(s.errorText ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        // Never display completed stream card once streaming ended without error (prevents duplicate reply replay!)
        guard s.isStreaming || hasError else {
            return nil
        }
        var copy = s
        let liveTrimmed = copy.liveText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !liveTrimmed.isEmpty,
           let lastAssistant = persistedMessages.last(where: { $0.role == "assistant" })?.text {
            let assistantTrimmed = lastAssistant.trimmingCharacters(in: .whitespacesAndNewlines)
            if assistantTrimmed == liveTrimmed {
                copy.liveText = ""
            } else {
                let assistantHasNoise = Self.mayContainProtocolNoise(assistantTrimmed)
                let liveHasNoise = Self.mayContainProtocolNoise(liveTrimmed)
                if assistantHasNoise || liveHasNoise {
                    let cleanedAssistant = assistantHasNoise
                        ? MarkdownBlockParser.stripProtocolNoise(lastAssistant).trimmingCharacters(in: .whitespacesAndNewlines)
                        : assistantTrimmed
                    if !cleanedAssistant.isEmpty, liveTrimmed.utf8.count >= cleanedAssistant.utf8.count {
                        let cleanedLive = liveHasNoise
                            ? MarkdownBlockParser.stripProtocolNoise(liveTrimmed, cacheable: false).trimmingCharacters(in: .whitespacesAndNewlines)
                            : liveTrimmed
                        if cleanedAssistant == cleanedLive {
                            copy.liveText = ""
                        }
                    }
                }
            }
        }
        return copy
    }

    var body: some View {
        Group {
            if let displayStream = effectiveStreamForDisplay {
                LiveStreamingTurnCardView(
                    harness: session.harness,
                    stream: displayStream,
                    showReasoning: $showReasoning,
                    showRecentSteps: $showRecentSteps,
                    loadImage: loadImage,
                    onSelectionChange: onSelectionChange,
                    onQuoteReply: onQuoteReply
                )
                .id("live-stream-card")
                .onChange(of: displayStream.liveText.utf16.count) { _, _ in onProgressTick() }
                .onChange(of: displayStream.stepCount) { _, _ in onProgressTick() }
                .onChange(of: displayStream.reasoningText.utf16.count) { _, _ in onProgressTick() }
                .onChange(of: displayStream.commentaries.count) { _, _ in onProgressTick() }
                .onChange(of: displayStream.liveCommentary.utf16.count) { _, _ in onProgressTick() }
                .onChange(of: displayStream.recentTools.count) { _, _ in onProgressTick() }
                .onChange(of: displayStream.progressText) { _, _ in onProgressTick() }
                .onChange(of: displayStream.errorText) { _, _ in onProgressTick() }
            }
        }
    }
}

// MARK: - Live Streaming Card (Session-Scoped)

private struct LiveStreamingTurnCardView: View {
    let harness: String
    let stream: LiveRunStreamState
    @Binding var showReasoning: Bool
    @Binding var showRecentSteps: Bool
    let loadImage: (@Sendable (String) async -> Data?)?
    let onSelectionChange: (String, QuoteReplyItem?) -> Void
    let onQuoteReply: (QuoteReplyItem) -> Void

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
                        let preview = String(stream.reasoningText.prefix(240)).replacingOccurrences(of: "\n", with: " ")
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
                let messageID = "live-\(stream.activeRunId ?? "run")"
                RichMarkdownView(
                    text: stream.liveText,
                    sourceLabel: "\(HubTheme.harnessShortTitle(harness)) 实时输出",
                    messageId: messageID,
                    allowPartialQuote: true,
                    isStreaming: stream.isStreaming,
                    loadImage: loadImage,
                    onQuoteReply: onQuoteReply,
                    onSelectionDraftChange: { onSelectionChange(messageID, $0) }
                )
                .id(messageID)
                .onDisappear { onSelectionChange(messageID, nil) }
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
    let coordinator: AppCoordinator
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
    let coordinator: AppCoordinator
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
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(question.options) { opt in
                                let isSelected = selectedOptionsByQ[question.id]?.contains(opt.value) == true
                                interactionChoiceButton(
                                    opt.label,
                                    description: opt.description,
                                    selected: isSelected,
                                    multiSelect: question.multiSelect
                                ) {
                                    toggleOption(opt.value, for: question)
                                }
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
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(field.enumValues, id: \.self) { val in
                                interactionChoiceButton(
                                    field.displayTitle(for: val),
                                    selected: currentList.contains(val),
                                    multiSelect: true
                                ) {
                                    var next = multiFormValues[field.name] ?? field.defaultValues
                                    if let idx = next.firstIndex(of: val) {
                                        next.remove(at: idx)
                                    } else {
                                        next.append(val)
                                    }
                                    multiFormValues[field.name] = next
                                }
                            }
                        }
                    } else if !field.enumValues.isEmpty {
                        let current = formValues[field.name] ?? field.defaultValue
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(field.enumValues, id: \.self) { val in
                                interactionChoiceButton(field.displayTitle(for: val), selected: current == val) {
                                    formValues[field.name] = val
                                }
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

    private func interactionChoiceButton(
        _ label: String,
        description: String = "",
        selected: Bool,
        multiSelect: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)
        return Button {
            action()
            coordinator.triggerHaptic(.light)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: multiSelect
                    ? (selected ? "checkmark.square.fill" : "square")
                    : (selected ? "largecircle.fill.circle" : "circle"))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(label)
                        .font(.subheadline.weight(.semibold))
                    if !description.isEmpty {
                        Text(description)
                            .font(.footnote)
                            .foregroundStyle(selected ? Color.white.opacity(0.85) : HubTheme.textSecondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(selected ? .white : HubTheme.textPrimary)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background {
                shape.fill(selected ? HubTheme.accent : HubTheme.surface)
                    .overlay { shape.strokeBorder(selected ? HubTheme.accent : HubTheme.border, lineWidth: 1) }
                    .allowsHitTesting(false)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isSubmitting)
        .accessibilityLabel(label)
        .accessibilityHint(description)
        .accessibilityAddTraits(selected ? .isSelected : [])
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
            let fallbackDefault = field.type.lowercased() == "boolean"
                ? (field.defaultValue.isEmpty ? "false" : field.defaultValue)
                : field.defaultValue
            let raw = (formValues[field.name] ?? fallbackDefault).trimmingCharacters(in: .whitespacesAndNewlines)
            if field.required && raw.isEmpty {
                coordinator.showToast("请填写必填项：\(field.title)", isError: true)
                return
            }
            if !raw.isEmpty {
                guard let typed = field.coerceFormValue(raw) else {
                    let kindLabel: String = {
                        switch field.type.lowercased() {
                        case "integer": return "整数"
                        case "number": return "数字"
                        case "boolean": return "布尔值"
                        default: return "有效内容"
                        }
                    }()
                    coordinator.showToast("「\(field.title)」需要填写\(kindLabel)", isError: true)
                    return
                }
                payload[field.name] = typed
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

// MARK: - Isolated Copy Button & Cached Upload Thumbnail Chip

private struct CopyMessageButton: View {
    let text: String
    let onCopied: () -> Void
    @State private var isCopied = false
    @State private var resetTask: Task<Void, Never>?

    var body: some View {
        Button {
            UIPasteboard.general.string = MarkdownBlockParser.stripProtocolNoise(text)
            isCopied = true
            onCopied()
            resetTask?.cancel()
            resetTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                guard !Task.isCancelled else { return }
                isCopied = false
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
        .onDisappear { resetTask?.cancel() }
    }
}

internal final class HubUploadThumbnailCache: @unchecked Sendable {
    static let shared = HubUploadThumbnailCache()

    private let cache = NSCache<NSString, UIImage>()
    private let lock = NSLock()

    private init() {
        cache.countLimit = 48
        NotificationCenter.default.addObserver(
            forName: Notification.Name("io.harnesshub.ios.sessionCachesDidReset"),
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.removeAll()
        }
    }

    func thumbnail(for item: HubImageUploadItem) -> UIImage? {
        let key = item.id as NSString
        lock.lock()
        if let hit = cache.object(forKey: key) {
            lock.unlock()
            return hit
        }
        lock.unlock()
        guard let data = Data(base64Encoded: item.base64Data),
              let image = UIImage(data: data) else {
            return nil
        }
        lock.lock()
        cache.setObject(image, forKey: key)
        lock.unlock()
        return image
    }

    func removeAll() {
        lock.lock()
        cache.removeAllObjects()
        lock.unlock()
    }
}

internal struct ComposerImageThumbnailChip: View {
    let item: HubImageUploadItem
    let onRemove: () -> Void

    var body: some View {
        ZStack(alignment: .topTrailing) {
            VStack(spacing: 2) {
                if let uiImage = HubUploadThumbnailCache.shared.thumbnail(for: item) {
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
    @ObservedObject var coordinator: AppCoordinator
    let artifacts: [HubSessionArtifact]
    let cwd: String
    let loadImage: (@Sendable (String) async -> Data?)?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    init(
        coordinator: AppCoordinator,
        artifacts: [HubSessionArtifact],
        cwd: String = "",
        loadImage: (@Sendable (String) async -> Data?)? = nil
    ) {
        self.coordinator = coordinator
        self.artifacts = artifacts
        self.cwd = cwd
        self.loadImage = loadImage
    }

    private func externalURL(for raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let direct = URL(string: trimmed), HubInlineMarkdown.isOpenableURL(direct) {
            return direct
        }
        if let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
           let fallback = URL(string: encoded),
           HubInlineMarkdown.isOpenableURL(fallback) {
            return fallback
        }
        return nil
    }

    var body: some View {
        NavigationStack {
            List {
                ForEach(artifacts) { art in
                    let artifactMatch = HubArtifactReference.resolve(
                        raw: art.url,
                        cwd: cwd,
                        bareName: true,
                        allowDeferredBareRelative: true
                    )
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            HubPillTag(art.kind.isEmpty ? "产物" : art.kind, color: HubTheme.accent, icon: "doc.richtext")
                            Spacer()
                            if artifactMatch != nil {
                                Button {
                                    coordinator.presentArtifactPreview(path: art.url, cwd: cwd)
                                } label: {
                                    Label("站内预览", systemImage: "eye.fill")
                                        .font(.system(size: 12, weight: .semibold))
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .tint(HubTheme.accent)
                            } else if let url = externalURL(for: art.url) {
                                Button {
                                    openURL(url)
                                } label: {
                                    Label("打开链接", systemImage: "arrow.up.right.square")
                                        .font(.system(size: 12, weight: .semibold))
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .tint(HubTheme.accent)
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
        .hubArtifactPreviewHost(coordinator: coordinator, preferredCwd: cwd)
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

