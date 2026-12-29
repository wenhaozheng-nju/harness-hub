#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit

private enum KBSubtab: String, CaseIterable, Identifiable {
    case problems
    case hotspots
    case guardrails
    case native
    case docs
    case reflection

    var id: String { rawValue }

    var title: String {
        switch self {
        case .problems: return "演化问题"
        case .hotspots: return "热点文件"
        case .guardrails: return "跨端红线"
        case .native: return "五端记忆"
        case .docs: return "规范文档"
        case .reflection: return "每日复盘"
        }
    }

    var icon: String {
        switch self {
        case .problems: return "waveform.path.ecg.text.clipboard"
        case .hotspots: return "flame.fill"
        case .guardrails: return "shield.checkered"
        case .native: return "brain.head.profile"
        case .docs: return "doc.richtext"
        case .reflection: return "calendar.badge.clock"
        }
    }
}

private enum KBProblemStateFilter: String, CaseIterable, Identifiable {
    case all = "all"
    case actionNeeded = "action_needed"
    case observing = "observing"
    case proposed = "proposed"
    case unresolved = "unresolved"
    case resolved = "resolved"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: return "全部"
        case .actionNeeded: return "待处理"
        case .observing: return "观察中"
        case .proposed: return "待测提案"
        case .unresolved: return "未解决"
        case .resolved: return "已解决"
        }
    }

    var toneColor: Color {
        switch self {
        case .all: return HubTheme.accent
        case .actionNeeded: return HubTheme.danger
        case .observing: return HubTheme.warn
        case .proposed: return Color.purple
        case .unresolved: return HubTheme.warn
        case .resolved: return HubTheme.ok
        }
    }
}

private struct KBDocSpec: Identifiable {
    let id: String
    let title: String
    let subtitle: String
}

private let kbDocSpecs: [KBDocSpec] = [
    KBDocSpec(id: "current", title: "CURRENT", subtitle: "现场快照与红线"),
    KBDocSpec(id: "index", title: "INDEX", subtitle: "速查目录"),
    KBDocSpec(id: "sim", title: "SIM", subtitle: "演化问题库"),
    KBDocSpec(id: "robust", title: "ROBUST", subtitle: "防复发闭环规范"),
    KBDocSpec(id: "transfer", title: "TRANSFER", subtitle: "五端迁移协议"),
    KBDocSpec(id: "stale", title: "STALE", subtitle: "过期封禁口径"),
    KBDocSpec(id: "skills", title: "SKILLS", subtitle: "全量技能目录"),
    KBDocSpec(id: "cloud", title: "CLOUD", subtitle: "云端可共享指引"),
]

private let kbHarnessFilterOptions: [(id: String, label: String)] = [
    ("", "全部端"),
    ("codex", "Codex"),
    ("openclaw", "OpenClaw"),
    ("copilot", "Copilot"),
    ("antigravity", "反重力"),
    ("claude-code", "Claude"),
    ("muse", "Muse"),
]

private struct KBDocAccumulatedState {
    var file: String
    var totalLines: Int
    var loadedLines: Int
    var truncated: Bool
    var content: String
}

private struct KBVerifyTarget: Identifiable {
    let id: String
    let problemId: String
    let problemTitle: String
    let attempt: HubKBAttempt

    init(problemId: String, problemTitle: String, attempt: HubKBAttempt) {
        self.id = "\(problemId)::\(attempt.id)"
        self.problemId = problemId
        self.problemTitle = problemTitle
        self.attempt = attempt
    }
}

private struct KBAppendPrefill: Identifiable {
    let id = UUID()
    let problemId: String
    let problemTitle: String
    let domain: String
    let scope: String
}

public struct KnowledgeBaseView: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var selectedSubtab: KBSubtab = .problems
    @State private var searchQuery: String = ""
    @State private var fileFilterQuery: String = ""
    @State private var stateFilter: KBProblemStateFilter = .all
    @State private var harnessFilter: String = ""
    @State private var expandedProblemIds: Set<String> = []
    @State private var expandedGuardrailIds: Set<String> = []
    @State private var expandedNativeIds: Set<String> = []
    @State private var expandedNativeItemsIds: Set<String> = []

    @State private var selectedDocKey: String = "current"
    @State private var docStates: [String: KBDocAccumulatedState] = [:]
    @State private var isLoadingDoc: Bool = false
    @State private var docLoadRequestId: UInt64 = 0
    @State private var docErrorMessage: String? = nil

    @State private var appendPrefill: KBAppendPrefill? = nil
    @State private var verifyTarget: KBVerifyTarget? = nil

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if !coordinator.authenticated {
                        unauthenticatedBanner
                    }

                    if let snap = coordinator.kbSnapshot {
                        freshnessAndKPISection(snap)
                    } else if coordinator.isLoadingKB {
                        loadingCard("正在加载五端统一记忆与 SIM v2 索引…")
                    } else if coordinator.authenticated {
                        emptySnapshotCard
                    }

                    subtabPickerBar

                    if let snap = coordinator.kbSnapshot {
                        switch selectedSubtab {
                        case .problems:
                            problemsSubtab(snap)
                        case .hotspots:
                            hotspotsSubtab(snap)
                        case .guardrails:
                            guardrailsSubtab(snap)
                        case .native:
                            nativeMemoriesSubtab(snap)
                        case .docs:
                            docsSubtab(snap)
                        case .reflection:
                            reflectionSubtab(snap)
                        }
                    } else if selectedSubtab == .docs && coordinator.authenticated {
                        docsSubtab(HubKBSnapshot())
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .frame(maxWidth: horizontalSizeClass == .regular ? 1140 : .infinity)
                .frame(maxWidth: .infinity)
            }
            .id(selectedSubtab)
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle("统一记忆")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    connectionStatusPill
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        coordinator.showJumpPalette = true
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 14, weight: .semibold))
                    }
                    .accessibilityLabel("快速跳转")

                    Button {
                        Task { await coordinator.rebuildKBIndex() }
                    } label: {
                        if coordinator.isLoadingKB {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 14, weight: .semibold))
                        }
                    }
                    .disabled(coordinator.isLoadingKB || !coordinator.authenticated)
                    .accessibilityLabel("重建索引")

                    Button {
                        appendPrefill = KBAppendPrefill(problemId: "", problemTitle: "", domain: "harness", scope: "shared")
                    } label: {
                        Image(systemName: "plus.circle.fill")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(HubTheme.accent)
                    }
                    .disabled(!coordinator.authenticated)
                    .accessibilityLabel("新增记录")
                }
            }

            .onChange(of: coordinator.activeEndpoint.id) { _, _ in
                docLoadRequestId &+= 1
                docStates = [:]
                docErrorMessage = nil
                isLoadingDoc = false
            }
            .refreshable {
                await coordinator.refreshKB()
                if selectedSubtab == .docs {
                    await loadDoc(name: selectedDocKey, append: false)
                }
            }
            .onChange(of: selectedSubtab) { _, newTab in
                if newTab == .docs && docStates[selectedDocKey] == nil && coordinator.authenticated {
                    Task { await loadDoc(name: selectedDocKey, append: false) }
                }
            }
            .sheet(item: $appendPrefill) { prefill in
                AppendKBAttemptSheet(
                    coordinator: coordinator,
                    existingProblems: problemEntries(from: coordinator.kbSnapshot),
                    prefill: prefill
                )
            }
            .sheet(item: $verifyTarget) { target in
                VerifyKBAttemptSheet(coordinator: coordinator, target: target)
            }
        }
    }

    // MARK: - Top Chrome & KPI

    private var connectionStatusPill: some View {
        Button {
            coordinator.showControlSheet = true
        } label: {
            HStack(spacing: 5) {
                Circle()
                    .fill(connectionDotColor)
                    .frame(width: 7, height: 7)
                Text(coordinator.statusCapsuleText)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(
                Capsule()
                    .fill(HubTheme.surfaceElevated)
                    .overlay(Capsule().stroke(HubTheme.border, lineWidth: 0.8))
            )
        }
        .buttonStyle(.plain)
    }

    private var connectionDotColor: Color {
        if coordinator.isOfflineFallback || !coordinator.authenticated {
            return HubTheme.warn
        }
        return coordinator.sseConnected ? HubTheme.ok : HubTheme.accent
    }

    private var unauthenticatedBanner: some View {
        HStack(spacing: 12) {
            Image(systemName: "lock.shield.fill")
                .font(.system(size: 20))
                .foregroundStyle(HubTheme.warn)
            VStack(alignment: .leading, spacing: 2) {
                Text("尚未登录 Harness Hub")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                Text("登录后可浏览五端统一记忆、规范文档并回填 SIM v2 核验记录。")
                    .font(.system(size: 12))
                    .foregroundStyle(HubTheme.textSecondary)
            }
            Spacer()
            Button("登录") {
                coordinator.showControlSheet = true
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .tint(HubTheme.accent)
        }
        .padding(12)
        .background(cardBackground(accent: HubTheme.warn))
    }

    private var emptySnapshotCard: some View {
        VStack(spacing: 10) {
            Image(systemName: "books.vertical")
                .font(.system(size: 28))
                .foregroundStyle(HubTheme.textTertiary)
            Text("暂未拉取到统一记忆快照")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(HubTheme.textPrimary)
            Button {
                Task { await coordinator.refreshKB() }
            } label: {
                Label("重新加载", systemImage: "arrow.clockwise")
                    .font(.system(size: 13, weight: .semibold))
            }
            .buttonStyle(.borderedProminent)
            .tint(HubTheme.accent)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
        .background(cardBackground())
    }

    private func freshnessAndKPISection(_ snap: HubKBSnapshot) -> some View {
        let problemTotal = max(snap.problemCount, problemEntries(from: snap).count)
        let diskLabel = snap.diskAvailGiB.map { String(format: "%.1f GiB", $0) } ?? "--"
        let diskColor: Color = {
            guard let gib = snap.diskAvailGiB else { return HubTheme.textSecondary }
            if gib < 10 { return HubTheme.danger }
            if gib < 25 { return HubTheme.warn }
            return HubTheme.ok
        }()

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "clock.arrow.2.circlepath")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(HubTheme.accent)
                Text(freshnessSummary(snap))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
                Spacer()
                Button {
                    Task { await coordinator.rebuildKBIndex() }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "arrow.triangle.2.circlepath")
                            .font(.system(size: 10.5, weight: .semibold))
                        Text("重建索引")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(HubTheme.accent)
                }
                .disabled(coordinator.isLoadingKB)
            }

            let columns = [
                GridItem(.flexible(), spacing: 8),
                GridItem(.flexible(), spacing: 8),
                GridItem(.flexible(), spacing: 8),
            ]
            LazyVGrid(columns: columns, spacing: 8) {
                kbKpiPill(
                    title: "问题闭环",
                    value: "\(snap.resolvedCount)/\(problemTotal)",
                    color: HubTheme.ok,
                    icon: "checkmark.seal.fill"
                )
                kbKpiPill(
                    title: "常驻红线",
                    value: "\(snap.guardrailCount)",
                    color: HubTheme.accent,
                    icon: "shield.fill"
                )
                kbKpiPill(
                    title: "待处理",
                    value: "\(snap.actionNeededCount)",
                    color: snap.actionNeededCount > 0 ? HubTheme.danger : HubTheme.ok,
                    icon: "exclamationmark.circle.fill"
                )
                kbKpiPill(
                    title: "热点文件",
                    value: "\(snap.hotspotCount)/\(snap.fileIndexCount)",
                    color: HubTheme.accent,
                    icon: "flame.fill"
                )
                kbKpiPill(
                    title: "技能对齐",
                    value: "\(snap.skillsSame)同/\(snap.skillsDiverged)异",
                    color: snap.skillsDiverged > 0 ? HubTheme.danger : HubTheme.ok,
                    icon: "square.grid.2x2.fill"
                )
                kbKpiPill(
                    title: "磁盘余量",
                    value: diskLabel,
                    color: diskColor,
                    icon: "internaldrive.fill"
                )
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    HubPillTag(
                        snap.preEditHookConfigured ? "PreToolUse 钩子 ✓" : "PreToolUse 按需",
                        color: snap.preEditHookConfigured ? HubTheme.ok : HubTheme.textSecondary,
                        icon: "shield.lefthalf.filled"
                    )
                    Button {
                        selectedSubtab = .hotspots
                    } label: {
                        HubPillTag("文件索引 \(snap.fileIndexCount) · \(snap.hotspotCount) 热点", color: HubTheme.accent, icon: "doc.text.magnifyingglass")
                    }
                    .buttonStyle(.plain)
                    Button {
                        stateFilter = .proposed
                        selectedSubtab = .problems
                    } label: {
                        HubPillTag("未测提案 \(snap.proposedCount)", color: Color.purple, icon: "flask.fill")
                    }
                    .buttonStyle(.plain)
                    HubPillTag(
                        "MCP: Mac \(snap.macMcpOk ? "✓" : "—") / Win \(snap.winMcpOk ? "✓" : "—")",
                        color: (snap.macMcpOk && snap.winMcpOk) ? HubTheme.ok : HubTheme.textSecondary,
                        icon: "cable.connector"
                    )
                }
            }
        }
        .padding(12)
        .background(cardBackground())
    }

    private func freshnessSummary(_ snap: HubKBSnapshot) -> String {
        var parts: [String] = []
        if !snap.builtAt.isEmpty {
            parts.append("索引 \(compactTimestamp(snap.builtAt))")
        }
        if !snap.checkedAt.isEmpty {
            parts.append("巡检 \(compactTimestamp(snap.checkedAt))")
        }
        return parts.isEmpty ? "五端共享知识库已就绪" : parts.joined(separator: " · ")
    }

    private func compactTimestamp(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count >= 16 {
            return String(trimmed.prefix(16)).replacingOccurrences(of: "T", with: " ")
        }
        return trimmed
    }

    private func kbKpiPill(title: String, value: String, color: Color, icon: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Image(systemName: icon)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(color)
                Text(title)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
            }
            Text(value)
                .font(.system(size: 13.5, weight: .bold, design: .rounded))
                .foregroundStyle(color == HubTheme.textSecondary ? HubTheme.textPrimary : color)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 9)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(HubTheme.surfaceElevated)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 0.7)
                )
        )
    }

    private var subtabPickerBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(KBSubtab.allCases) { tab in
                    let isSelected = selectedSubtab == tab
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            selectedSubtab = tab
                        }
                        coordinator.triggerHaptic(.light)
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: tab.icon)
                                .font(.system(size: 11.5, weight: .semibold))
                            Text(tab.title)
                                .font(.system(size: 13, weight: isSelected ? .bold : .medium))
                        }
                        .foregroundStyle(isSelected ? Color.white : HubTheme.textPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(
                            Capsule()
                                .fill(isSelected ? HubTheme.accent : HubTheme.surface)
                                .overlay(
                                    Capsule()
                                        .stroke(isSelected ? Color.clear : HubTheme.border, lineWidth: 0.8)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 2)
        }
    }

    // MARK: - Subtab 1: 演化问题

    private func problemEntries(from snap: HubKBSnapshot?) -> [HubKBEntry] {
        guard let snap else { return [] }
        return snap.entries.filter { $0.entryKind.lowercased() != "guardrail" }
    }

    private func effectiveResolutionState(for entry: HubKBEntry) -> String {
        let raw = entry.resolutionState.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !raw.isEmpty { return raw }
        if entry.unresolved {
            let st = entry.latestStatus.lowercased()
            return (st == "unmeasured" || st == "regressed") ? "action_needed" : "observing"
        }
        return "resolved"
    }

    private func matchesHarnessFilter(_ entry: HubKBEntry, filter: String) -> Bool {
        guard !filter.isEmpty else { return true }
        let normScope = normalizeHarnessKey(entry.scope)
        if normScope == "shared" || normScope == "cross-harness" {
            return true
        }
        let target = normalizeHarnessKey(filter)
        let pool = entry.verifiedHarnesses + entry.partialHarnesses + entry.regressedHarnesses
            + entry.attempts.flatMap(\.harnesses)
            + [entry.scope]
        return pool.contains { normalizeHarnessKey($0) == target }
    }

    private func normalizeHarnessKey(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "claude", "claude-code", "claude_code": return "claude-code"
        case "agy", "antigravity": return "antigravity"
        case "claw", "openclaw": return "openclaw"
        case "github-copilot", "copilot": return "copilot"
        default: return raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
    }

    private func filteredProblems(from snap: HubKBSnapshot) -> [HubKBEntry] {
        let all = problemEntries(from: snap)
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let fq = fileFilterQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return all.filter { entry in
            let resState = effectiveResolutionState(for: entry)
            switch stateFilter {
            case .all: break
            case .actionNeeded:
                if resState != "action_needed" { return false }
            case .observing:
                if resState != "observing" { return false }
            case .proposed:
                if !entry.hasProposed { return false }
            case .unresolved:
                if !entry.unresolved { return false }
            case .resolved:
                if resState != "resolved" { return false }
            }

            if !matchesHarnessFilter(entry, filter: harnessFilter) {
                return false
            }

            if !fq.isEmpty {
                let allFiles = entry.canonicalFiles + entry.attempts.flatMap(\.files) + [entry.latestArtifactRef]
                if !allFiles.contains(where: { $0.lowercased().contains(fq) }) {
                    return false
                }
            }

            if !q.isEmpty {
                let haystack = [
                    entry.id,
                    entry.problem,
                    entry.domain,
                    entry.scope,
                    entry.latestSummary,
                    entry.latestRationale,
                    entry.latestArtifactRef,
                    entry.aliasesList.joined(separator: " "),
                    entry.unresolvedTargets.joined(separator: " "),
                    entry.attempts.map { "\($0.id) \($0.action) \($0.artifactRef) \($0.rationale) \($0.observedSummary)" }.joined(separator: " "),
                ].joined(separator: " ").lowercased()
                if !haystack.contains(q) {
                    return false
                }
            }
            return true
        }
    }

    private func stateCount(in all: [HubKBEntry], for filter: KBProblemStateFilter) -> Int {
        switch filter {
        case .all: return all.count
        case .actionNeeded: return all.filter { effectiveResolutionState(for: $0) == "action_needed" }.count
        case .observing: return all.filter { effectiveResolutionState(for: $0) == "observing" }.count
        case .proposed: return all.filter(\.hasProposed).count
        case .unresolved: return all.filter(\.unresolved).count
        case .resolved: return all.filter { effectiveResolutionState(for: $0) == "resolved" }.count
        }
    }

    @ViewBuilder
    private func hotspotsSubtab(_ snap: HubKBSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("按每个文件关联的历史问题与常驻红线数排序；点按任一热点文件即可一键回看该文件的全部既有约束。")
                .font(.system(size: 12))
                .foregroundStyle(HubTheme.textSecondary)

            if snap.hotspotFiles.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.system(size: 24))
                        .foregroundStyle(HubTheme.textTertiary)
                    Text("暂无热点文件反向索引数据")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 28)
                .background(cardBackground())
            } else {
                ForEach(snap.hotspotFiles) { item in
                    Button {
                        fileFilterQuery = item.file
                        stateFilter = .all
                        selectedSubtab = .problems
                        coordinator.triggerHaptic(.light)
                    } label: {
                        HStack(spacing: 10) {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(item.file)
                                    .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(HubTheme.textPrimary)
                                    .multilineTextAlignment(.leading)
                                HStack(spacing: 6) {
                                    HubPillTag("\(item.count) 条关联", color: HubTheme.accent, icon: "link")
                                    if item.guardrailCount > 0 {
                                        HubPillTag("\(item.guardrailCount) 红线", color: HubTheme.ok, icon: "shield.fill")
                                    }
                                    if item.unresolvedCount > 0 {
                                        HubPillTag("\(item.unresolvedCount) 待观测", color: HubTheme.warn)
                                    }
                                }
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(HubTheme.textTertiary)
                        }
                        .padding(12)
                        .background(cardBackground())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    @ViewBuilder
    private func problemsSubtab(_ snap: HubKBSnapshot) -> some View {
        let allProblems = problemEntries(from: snap)
        let filtered = filteredProblems(from: snap)

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 13.5))
                    .foregroundStyle(HubTheme.textTertiary)
                TextField("搜索问题 ID、标题、摘要、原理或产物…", text: $searchQuery)
                    .font(.system(size: 14))
                    .foregroundStyle(HubTheme.textPrimary)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                if !searchQuery.isEmpty {
                    Button {
                        searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 14))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .background(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(HubTheme.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .stroke(HubTheme.border, lineWidth: 0.8)
                    )
            )

            HStack(spacing: 8) {
                Image(systemName: "doc.text.magnifyingglass")
                    .font(.system(size: 13.5))
                    .foregroundStyle(HubTheme.accent)
                TextField("按文件路径反查历史约束 (如 server/adapters/codex.mjs)…", text: $fileFilterQuery)
                    .font(.system(size: 13, design: .monospaced))
                    .foregroundStyle(HubTheme.textPrimary)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                if !fileFilterQuery.isEmpty {
                    Button {
                        fileFilterQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 14))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(HubTheme.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .stroke(!fileFilterQuery.isEmpty ? HubTheme.accent : HubTheme.border, lineWidth: 0.8)
                    )
            )

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    ForEach(KBProblemStateFilter.allCases) { f in
                        let isSelected = stateFilter == f
                        let cnt = stateCount(in: allProblems, for: f)
                        Button {
                            stateFilter = f
                            coordinator.triggerHaptic(.light)
                        } label: {
                            HStack(spacing: 4) {
                                Text(f.title)
                                    .font(.system(size: 12, weight: isSelected ? .bold : .medium))
                                Text("\(cnt)")
                                    .font(.system(size: 11, weight: .semibold, design: .rounded))
                                    .opacity(isSelected ? 0.92 : 0.7)
                            }
                            .foregroundStyle(isSelected ? Color.white : f.toneColor)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                Capsule()
                                    .fill(isSelected ? f.toneColor : f.toneColor.opacity(0.13))
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(kbHarnessFilterOptions, id: \.id) { opt in
                        let isSelected = harnessFilter == opt.id
                        let tint = opt.id.isEmpty ? HubTheme.accent : HubTheme.harnessColor(opt.id)
                        Button {
                            harnessFilter = opt.id
                            coordinator.triggerHaptic(.light)
                        } label: {
                            Text(opt.label)
                                .font(.system(size: 11.5, weight: isSelected ? .bold : .medium))
                                .foregroundStyle(isSelected ? Color.white : HubTheme.textSecondary)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(
                                    Capsule()
                                        .fill(isSelected ? tint : HubTheme.surfaceElevated)
                                        .overlay(
                                            Capsule().stroke(isSelected ? Color.clear : HubTheme.border, lineWidth: 0.7)
                                        )
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            Text("显示 \(filtered.count) / \(allProblems.count) 条演化问题（点开卡片查看 SIM v2 尝试时间线并回填核验）")
                .font(.system(size: 11.5))
                .foregroundStyle(HubTheme.textSecondary)

            if filtered.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "tray")
                        .font(.system(size: 24))
                        .foregroundStyle(HubTheme.textTertiary)
                    Text("当前筛选下没有匹配的演化问题")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 28)
                .background(cardBackground())
            } else {
                ForEach(filtered) { entry in
                    problemCard(entry)
                }
            }
        }
    }

    private func problemCard(_ entry: HubKBEntry) -> some View {
        let isExpanded = expandedProblemIds.contains(entry.id)
        let resState = effectiveResolutionState(for: entry)
        let resMeta = resolutionBadgeMeta(resState)

        return VStack(alignment: .leading, spacing: 10) {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    if isExpanded {
                        expandedProblemIds.remove(entry.id)
                    } else {
                        expandedProblemIds.insert(entry.id)
                    }
                }
            } label: {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .center, spacing: 6) {
                        Text(entry.id)
                            .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(HubTheme.accent)
                            .lineLimit(1)
                        Spacer(minLength: 6)
                        HubPillTag(resMeta.label, color: resMeta.color, icon: resMeta.icon)
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(HubTheme.textTertiary)
                    }

                    Text(entry.problem)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .multilineTextAlignment(.leading)

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            if !entry.domain.isEmpty {
                                HubPillTag(entry.domain, color: HubTheme.accent, icon: "folder")
                            }
                            if !entry.parentId.isEmpty {
                                HubPillTag("↳ #\(entry.parentId)", color: HubTheme.accent)
                            }
                            if entry.hasProposed {
                                HubPillTag("proposed", color: Color.purple, icon: "flask.fill")
                            }
                            if !entry.scope.isEmpty {
                                HubPillTag(entry.scope, color: HubTheme.textSecondary, icon: "scope")
                            }
                            if !entry.transferMode.isEmpty {
                                HubPillTag(transferModeLabel(entry.transferMode), color: HubTheme.textSecondary, icon: "arrow.left.arrow.right")
                            }
                            HubPillTag("\(max(entry.attemptCount, entry.attempts.count)) 次尝试", color: HubTheme.textSecondary, icon: "clock")
                            if !entry.latestDate.isEmpty {
                                HubPillTag(entry.latestDate, color: HubTheme.textTertiary)
                            }
                            ForEach(Array(entry.canonicalFiles.prefix(2)), id: \.self) { fp in
                                HubPillTag("📄 \(fp)", color: HubTheme.textSecondary)
                            }
                        }
                    }

                    if !entry.verifiedHarnesses.isEmpty || !entry.partialHarnesses.isEmpty || !entry.regressedHarnesses.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(entry.verifiedHarnesses, id: \.self) { h in
                                    HubPillTag("✓ \(HubTheme.harnessShortTitle(h))", color: HubTheme.ok)
                                }
                                ForEach(entry.partialHarnesses, id: \.self) { h in
                                    HubPillTag("◐ \(HubTheme.harnessShortTitle(h))", color: HubTheme.warn)
                                }
                                ForEach(entry.regressedHarnesses, id: \.self) { h in
                                    HubPillTag("✕ \(HubTheme.harnessShortTitle(h))", color: HubTheme.danger)
                                }
                            }
                        }
                    }

                    if !entry.unresolvedTargets.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(entry.unresolvedTargets, id: \.self) { target in
                                    HubPillTag("待闭环: \(target)", color: HubTheme.danger, icon: "exclamationmark.triangle.fill")
                                }
                            }
                        }
                    }

                    if !entry.latestSummary.isEmpty {
                        Text(entry.latestSummary)
                            .font(.system(size: 12.5))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(isExpanded ? nil : 2)
                            .multilineTextAlignment(.leading)
                    }
                }
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().overlay(HubTheme.border)

                VStack(alignment: .leading, spacing: 10) {
                    if !entry.latestRationale.isEmpty {
                        kbDetailField(label: "最新根因与原理", value: entry.latestRationale)
                    }
                    if !entry.latestArtifactRef.isEmpty {
                        kbDetailField(label: "关联产物", value: entry.latestArtifactRef, monospaced: true)
                    }
                    if !entry.fixedTargets.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("已修复目标")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(HubTheme.textTertiary)
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(entry.fixedTargets, id: \.self) { t in
                                        HubPillTag(t, color: HubTheme.ok, icon: "checkmark")
                                    }
                                }
                            }
                        }
                    }
                    if !entry.aliasesList.isEmpty {
                        kbDetailField(label: "历史别名", value: entry.aliasesList.joined(separator: ", "), monospaced: true)
                    }

                    HStack {
                        Text("SIM v2 尝试演化链 (\(entry.attempts.count))")
                            .font(.system(size: 12.5, weight: .bold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Spacer()
                        Button {
                            appendPrefill = KBAppendPrefill(
                                problemId: entry.id,
                                problemTitle: entry.problem,
                                domain: entry.domain.isEmpty ? "harness" : entry.domain,
                                scope: entry.scope.isEmpty ? "shared" : entry.scope
                            )
                        } label: {
                            Label("追加尝试", systemImage: "plus")
                                .font(.system(size: 11.5, weight: .semibold))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                        .tint(HubTheme.accent)
                    }

                    if entry.attempts.isEmpty {
                        Text("该条目暂未展开明细尝试记录。")
                            .font(.system(size: 12))
                            .foregroundStyle(HubTheme.textTertiary)
                    } else {
                        VStack(alignment: .leading, spacing: 10) {
                            ForEach(Array(entry.attempts.enumerated()), id: \.element.id) { idx, attempt in
                                attemptTimelineRow(
                                    entry: entry,
                                    attempt: attempt,
                                    isLast: idx == entry.attempts.count - 1
                                )
                            }
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(cardBackground(accent: resState == "action_needed" ? HubTheme.danger : nil))
    }

    private func attemptTimelineRow(entry: HubKBEntry, attempt: HubKBAttempt, isLast: Bool) -> some View {
        let tone = HubTheme.statusToneColor(attempt.observedStatus)
        return HStack(alignment: .top, spacing: 10) {
            VStack(spacing: 0) {
                Circle()
                    .fill(tone)
                    .frame(width: 9, height: 9)
                    .padding(.top, 5)
                if !isLast {
                    Rectangle()
                        .fill(HubTheme.border)
                        .frame(width: 1.5)
                        .frame(maxHeight: .infinity)
                        .padding(.top, 3)
                }
            }

            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 6) {
                    Text(attempt.id)
                        .font(.system(size: 12, weight: .bold, design: .monospaced))
                        .foregroundStyle(HubTheme.textPrimary)
                        .lineLimit(1)
                    if !attempt.action.isEmpty {
                        HubPillTag(attempt.action, color: HubTheme.accent)
                    }
                    HubPillTag(observedStatusLabel(attempt.observedStatus), color: tone)
                    if !attempt.installState.isEmpty && attempt.installState != "active" {
                        HubPillTag(attempt.installState, color: HubTheme.textTertiary)
                    }
                    Spacer(minLength: 4)
                }

                if !attempt.artifactKind.isEmpty || !attempt.artifactRef.isEmpty {
                    let refText = [attempt.artifactKind, attempt.artifactRef]
                        .filter { !$0.isEmpty }
                        .joined(separator: ": ")
                    Text(refText)
                        .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(HubTheme.accent)
                        .textSelection(.enabled)
                }

                if !attempt.supersededBy.isEmpty {
                    Text("已被替代：\(attempt.supersededBy)")
                        .font(.system(size: 11.5))
                        .foregroundStyle(HubTheme.warn)
                }

                if !attempt.rationale.isEmpty {
                    kbDetailField(label: "原理", value: attempt.rationale)
                }
                if !attempt.predicted.isEmpty {
                    kbDetailField(label: "预期", value: attempt.predicted)
                }
                if !attempt.observedSummary.isEmpty {
                    kbDetailField(label: "实测结果", value: attempt.observedSummary)
                }
                if !attempt.evidence.isEmpty {
                    kbDetailField(label: "验证证据", value: attempt.evidence, monospaced: true)
                }

                if !attempt.fixedTargets.isEmpty || !attempt.missedTargets.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 5) {
                            ForEach(attempt.fixedTargets, id: \.self) { t in
                                HubPillTag("✓ \(t)", color: HubTheme.ok)
                            }
                            ForEach(attempt.missedTargets, id: \.self) { t in
                                HubPillTag("✕ \(t)", color: HubTheme.danger)
                            }
                        }
                    }
                }

                if !attempt.files.isEmpty {
                    Text("涉及文件：\(attempt.files.joined(separator: ", "))")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(HubTheme.textTertiary)
                        .lineLimit(2)
                }

                HStack(spacing: 8) {
                    if !attempt.date.isEmpty {
                        Label(attempt.date, systemImage: "calendar")
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                    if !attempt.model.isEmpty {
                        Label(attempt.model, systemImage: "cpu")
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textTertiary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Button {
                        verifyTarget = KBVerifyTarget(
                            problemId: entry.id,
                            problemTitle: entry.problem,
                            attempt: attempt
                        )
                    } label: {
                        Label("回填核验", systemImage: "checkmark.shield")
                            .font(.system(size: 11.5, weight: .semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.mini)
                    .tint(HubTheme.accent)
                }

                if !attempt.harnesses.isEmpty {
                    HStack(spacing: 5) {
                        ForEach(attempt.harnesses, id: \.self) { h in
                            HubHarnessBadge(h, compact: true)
                        }
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(HubTheme.surfaceElevated)
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(HubTheme.border, lineWidth: 0.7)
                    )
            )
        }
    }

    // MARK: - Subtab 2: 跨端红线

    @ViewBuilder
    private func guardrailsSubtab(_ snap: HubKBSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if snap.guardrails.isEmpty {
                Text("暂无结构化红线条目。")
                    .font(.system(size: 13))
                    .foregroundStyle(HubTheme.textSecondary)
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(cardBackground())
            } else {
                ForEach(snap.guardrails) { item in
                    guardrailCard(item)
                }
            }

            if !snap.currentMd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Label("CURRENT.md 现场红线全文", systemImage: "doc.text.fill")
                            .font(.system(size: 14, weight: .bold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Spacer()
                        Button {
                            UIPasteboard.general.string = snap.currentMd
                            coordinator.triggerHaptic(.light)
                            coordinator.showToast("已复制 CURRENT.md")
                        } label: {
                            Label("复制", systemImage: "doc.on.doc")
                                .font(.system(size: 11.5, weight: .semibold))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                    Divider().overlay(HubTheme.border)
                    RichMarkdownView(
                        text: snap.currentMd,
                        sourceLabel: "CURRENT.md",
                        messageId: "kb-guardrails-current",
                        allowPartialQuote: false,
                        loadImage: mediaLoader
                    )
                }
                .padding(13)
                .background(cardBackground())
            }
        }
    }

    private func guardrailCard(_ item: HubKBEntry) -> some View {
        let isExpanded = expandedGuardrailIds.contains(item.id)
        let variantColor: Color = {
            switch item.guardrailVariant.lowercased() {
            case "hard", "red", "critical", "danger": return HubTheme.danger
            case "warn", "warning", "amber": return HubTheme.warn
            default: return HubTheme.accent
            }
        }()
        let badgeText = item.guardrailLabel.isEmpty ? "常驻红线" : item.guardrailLabel

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    if isExpanded {
                        expandedGuardrailIds.remove(item.id)
                    } else {
                        expandedGuardrailIds.insert(item.id)
                    }
                }
            } label: {
                VStack(alignment: .leading, spacing: 7) {
                    HStack(spacing: 6) {
                        HubPillTag(badgeText, color: variantColor, icon: "shield.fill")
                        if !item.domain.isEmpty {
                            HubPillTag(item.domain, color: HubTheme.textSecondary)
                        }
                        Spacer()
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                    Text(item.problem)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .multilineTextAlignment(.leading)
                    if !item.latestSummary.isEmpty {
                        Text(item.latestSummary)
                            .font(.system(size: 12.5))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(isExpanded ? nil : 2)
                            .multilineTextAlignment(.leading)
                    }
                }
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().overlay(HubTheme.border)
                VStack(alignment: .leading, spacing: 8) {
                    kbDetailField(label: "条目 ID", value: item.id, monospaced: true)
                    if !item.latestRationale.isEmpty {
                        kbDetailField(label: "规则依据", value: item.latestRationale)
                    }
                    if !item.latestArtifactRef.isEmpty {
                        kbDetailField(label: "落盘载体", value: item.latestArtifactRef, monospaced: true)
                    }
                    if !item.verifiedHarnesses.isEmpty {
                        HStack(spacing: 5) {
                            ForEach(item.verifiedHarnesses, id: \.self) { h in
                                HubHarnessBadge(h, compact: true)
                            }
                        }
                    }
                    if !item.attempts.isEmpty {
                        ForEach(Array(item.attempts.enumerated()), id: \.element.id) { idx, att in
                            attemptTimelineRow(entry: item, attempt: att, isLast: idx == item.attempts.count - 1)
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(cardBackground(accent: variantColor))
    }

    // MARK: - Subtab 3: 五端记忆

    @ViewBuilder
    private func nativeMemoriesSubtab(_ snap: HubKBSnapshot) -> some View {
        if snap.nativeSections.isEmpty {
            VStack(spacing: 8) {
                Image(systemName: "brain.head.profile")
                    .font(.system(size: 26))
                    .foregroundStyle(HubTheme.textTertiary)
                Text("暂未读取到五端原生记忆摘要")
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(HubTheme.textSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 28)
            .background(cardBackground())
        } else {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(snap.nativeSections) { section in
                    nativeMemoryCard(section)
                }
            }
        }
    }

    private func nativeMemoryCard(_ section: HubKBNativeSection) -> some View {
        let isSummaryExpanded = expandedNativeIds.contains(section.id)
        let showAllItems = expandedNativeItemsIds.contains(section.id)
        let displayedItems = showAllItems ? section.items : Array(section.items.prefix(6))

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                HubHarnessBadge(section.harness, compact: false)
                Spacer()
                if !section.countLabel.isEmpty {
                    HubPillTag(section.countLabel, color: HubTheme.harnessColor(section.harness))
                }
            }

            VStack(alignment: .leading, spacing: 3) {
                Text(section.title)
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                if !section.subtitle.isEmpty {
                    Text(section.subtitle)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(HubTheme.textSecondary)
                }
            }

            if !section.items.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    Text("最近条目 (\(section.items.count))")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textTertiary)
                    ForEach(Array(displayedItems.enumerated()), id: \.offset) { _, itemText in
                        HStack(alignment: .top, spacing: 6) {
                            Circle()
                                .fill(HubTheme.harnessColor(section.harness))
                                .frame(width: 5, height: 5)
                                .padding(.top, 6)
                            Text(itemText)
                                .font(.system(size: 12.5))
                                .foregroundStyle(HubTheme.textPrimary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    if section.items.count > 6 {
                        Button(showAllItems ? "收起条目" : "展开全部 \(section.items.count) 条") {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                if showAllItems {
                                    expandedNativeItemsIds.remove(section.id)
                                } else {
                                    expandedNativeItemsIds.insert(section.id)
                                }
                            }
                        }
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(HubTheme.accent)
                        .padding(.top, 2)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(HubTheme.surfaceElevated)
                )
            }

            if !section.summaryMarkdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        if isSummaryExpanded {
                            expandedNativeIds.remove(section.id)
                        } else {
                            expandedNativeIds.insert(section.id)
                        }
                    }
                } label: {
                    HStack {
                        Label(isSummaryExpanded ? "收起原生记忆摘要" : "展开原生记忆 Markdown 摘要", systemImage: "doc.plaintext")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(HubTheme.accent)
                        Spacer()
                        Image(systemName: isSummaryExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                    .padding(.vertical, 4)
                }
                .buttonStyle(.plain)

                if isSummaryExpanded {
                    Divider().overlay(HubTheme.border)
                    RichMarkdownView(
                        text: section.summaryMarkdown,
                        sourceLabel: section.title,
                        messageId: "kb-native-\(section.id)",
                        allowPartialQuote: false,
                        loadImage: mediaLoader
                    )
                }
            }
        }
        .padding(13)
        .background(cardBackground())
    }

    // MARK: - Subtab 4: 规范文档

    @ViewBuilder
    private func docsSubtab(_ snap: HubKBSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    ForEach(kbDocSpecs) { spec in
                        let isSelected = selectedDocKey == spec.id
                        Button {
                            selectedDocKey = spec.id
                            coordinator.triggerHaptic(.light)
                            if docStates[spec.id] == nil {
                                Task { await loadDoc(name: spec.id, append: false) }
                            }
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(spec.title)
                                    .font(.system(size: 12, weight: .bold, design: .monospaced))
                                Text(spec.subtitle)
                                    .font(.system(size: 10))
                                    .opacity(isSelected ? 0.9 : 0.72)
                            }
                            .foregroundStyle(isSelected ? Color.white : HubTheme.textPrimary)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 7)
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(isSelected ? HubTheme.accent : HubTheme.surface)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .stroke(isSelected ? Color.clear : HubTheme.border, lineWidth: 0.8)
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if let err = docErrorMessage {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(HubTheme.warn)
                    Text(err)
                        .font(.system(size: 12.5))
                        .foregroundStyle(HubTheme.textPrimary)
                    Spacer()
                    Button("重试") {
                        Task { await loadDoc(name: selectedDocKey, append: false) }
                    }
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(HubTheme.accent)
                }
                .padding(10)
                .background(cardBackground(accent: HubTheme.warn))
            }

            if let state = docStates[selectedDocKey] {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        Text(state.file.isEmpty ? "\(selectedDocKey.uppercased()).md" : state.file)
                            .font(.system(size: 13.5, weight: .bold, design: .monospaced))
                            .foregroundStyle(HubTheme.textPrimary)
                        HubPillTag("已加载 \(state.loadedLines)/\(max(state.totalLines, state.loadedLines)) 行", color: HubTheme.textSecondary)
                        Spacer()
                        Button {
                            UIPasteboard.general.string = state.content
                            coordinator.triggerHaptic(.light)
                            coordinator.showToast("已复制已加载文档内容")
                        } label: {
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 13, weight: .semibold))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }

                    Divider().overlay(HubTheme.border)

                    if state.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text("文档内容为空。")
                            .font(.system(size: 13))
                            .foregroundStyle(HubTheme.textSecondary)
                    } else {
                        RichMarkdownView(
                            text: state.content,
                            sourceLabel: state.file,
                            messageId: "kb-doc-\(selectedDocKey)-\(state.loadedLines)",
                            allowPartialQuote: false,
                            loadImage: mediaLoader
                        )
                    }

                    if state.truncated {
                        Divider().overlay(HubTheme.border)
                        Button {
                            Task { await loadDoc(name: selectedDocKey, append: true) }
                        } label: {
                            HStack(spacing: 8) {
                                if isLoadingDoc {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Image(systemName: "arrow.down.doc")
                                }
                                Text("加载更多行（剩余 \(max(0, state.totalLines - state.loadedLines)) 行）")
                                    .font(.system(size: 13, weight: .semibold))
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(HubTheme.accent)
                        .disabled(isLoadingDoc)
                    }
                }
                .padding(13)
                .background(cardBackground())
            } else if isLoadingDoc {
                loadingCard("正在分页加载 \(selectedDocKey.uppercased()).md…")
            } else if let fallback = fallbackDocMarkdown(for: selectedDocKey, in: snap), !fallback.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Text("\(selectedDocKey.uppercased()).md（快照预览）")
                        .font(.system(size: 13, weight: .bold, design: .monospaced))
                        .foregroundStyle(HubTheme.textSecondary)
                    RichMarkdownView(
                        text: fallback,
                        sourceLabel: "\(selectedDocKey.uppercased()).md",
                        messageId: "kb-doc-fallback-\(selectedDocKey)",
                        allowPartialQuote: false,
                        loadImage: mediaLoader
                    )
                }
                .padding(13)
                .background(cardBackground())
            } else {
                VStack(spacing: 10) {
                    Text("点击加载 \(selectedDocKey.uppercased()).md")
                        .font(.system(size: 13.5))
                        .foregroundStyle(HubTheme.textSecondary)
                    Button("立即加载") {
                        Task { await loadDoc(name: selectedDocKey, append: false) }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.accent)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 24)
                .background(cardBackground())
            }
        }
        .task(id: "\(coordinator.authenticated)|\(coordinator.activeEndpoint.id)|\(selectedDocKey)") {
            if docStates[selectedDocKey] == nil && coordinator.authenticated {
                await loadDoc(name: selectedDocKey, append: false)
            }
        }
    }

    private func fallbackDocMarkdown(for key: String, in snap: HubKBSnapshot) -> String? {
        if key == "current" && !snap.currentMd.isEmpty { return snap.currentMd }
        return snap.docs["\(key)Md"] ?? snap.docs[key]
    }

    private func loadDoc(name: String, append: Bool) async {
        docLoadRequestId &+= 1
        let reqId = docLoadRequestId
        let endpoint = coordinator.activeEndpoint
        isLoadingDoc = true
        docErrorMessage = nil
        defer {
            if docLoadRequestId == reqId {
                isLoadingDoc = false
            }
        }

        let offset = append ? (docStates[name]?.loadedLines ?? 0) : 0
        do {
            let page = try await coordinator.fetchKBDoc(name: name, offset: offset, limit: 400)
            guard !Task.isCancelled, docLoadRequestId == reqId, coordinator.authenticated, endpoint == coordinator.activeEndpoint else { return }
            if append, var existing = docStates[name] {
                if !page.content.isEmpty {
                    existing.content = existing.content.isEmpty ? page.content : (existing.content + "\n" + page.content)
                }
                existing.totalLines = max(existing.totalLines, page.totalLines)
                existing.loadedLines += page.returnedLines
                existing.truncated = page.truncated
                docStates[name] = existing
            } else {
                docStates[name] = KBDocAccumulatedState(
                    file: page.file,
                    totalLines: page.totalLines,
                    loadedLines: page.returnedLines,
                    truncated: page.truncated,
                    content: page.content
                )
            }
        } catch {
            guard !Task.isCancelled, !HubAPIClient.isCancellation(error), docLoadRequestId == reqId, endpoint == coordinator.activeEndpoint, selectedDocKey == name else { return }
            docErrorMessage = "加载 \(name.uppercased()).md 失败：\(error.localizedDescription)"
        }
    }

    // MARK: - Subtab 5: 每日复盘

    @ViewBuilder
    private func reflectionSubtab(_ snap: HubKBSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "sparkles.rectangle.stack.fill")
                        .font(.system(size: 18))
                        .foregroundStyle(HubTheme.accent)
                    VStack(alignment: .leading, spacing: 3) {
                        Text("五端错题与记忆漏提只读复盘")
                            .font(.system(size: 14.5, weight: .bold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Text("实时扫描 Codex / 反重力 / OpenClaw / Copilot / Claude 的纠错、记忆漏提、异常任务与技能漂移，不推进线上水位。")
                            .font(.system(size: 12))
                            .foregroundStyle(HubTheme.textSecondary)
                    }
                }

                HStack(spacing: 10) {
                    Button {
                        Task { await coordinator.scanKBReflection(hours: 26) }
                    } label: {
                        HStack(spacing: 6) {
                            if coordinator.isScanningKB {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "magnifyingglass.circle.fill")
                            }
                            Text("只读扫描近 26h")
                                .font(.system(size: 12.5, weight: .semibold))
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.accent)
                    .disabled(coordinator.isScanningKB || !coordinator.authenticated)

                    Button {
                        Task { await coordinator.scanKBReflection(hours: 72) }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "clock.arrow.circlepath")
                            Text("只读扫描近 72h")
                                .font(.system(size: 12.5, weight: .semibold))
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .tint(HubTheme.accent)
                    .disabled(coordinator.isScanningKB || !coordinator.authenticated)
                }
            }
            .padding(13)
            .background(cardBackground(accent: HubTheme.accent))

            if let report = coordinator.kbReflectionReport {
                liveReflectionCard(report)
            }

            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Label("最近一次归档复盘报告", systemImage: "archivebox.fill")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(HubTheme.textPrimary)
                    Spacer()
                    if !snap.latestReflectionMd.isEmpty {
                        Button {
                            UIPasteboard.general.string = snap.latestReflectionMd
                            coordinator.triggerHaptic(.light)
                            coordinator.showToast("已复制复盘报告")
                        } label: {
                            Label("复制", systemImage: "doc.on.doc")
                                .font(.system(size: 11.5, weight: .semibold))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                }
                Divider().overlay(HubTheme.border)
                if snap.latestReflectionMd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text("暂无历史复盘归档报告，可点击上方按钮执行实时只读扫描。")
                        .font(.system(size: 13))
                        .foregroundStyle(HubTheme.textSecondary)
                } else {
                    RichMarkdownView(
                        text: snap.latestReflectionMd,
                        sourceLabel: "每日复盘报告",
                        messageId: "kb-latest-reflection",
                        allowPartialQuote: false,
                        loadImage: mediaLoader
                    )
                }
            }
            .padding(13)
            .background(cardBackground())
        }
    }

    private func liveReflectionCard(_ report: HubKBReflectionReport) -> some View {
        let tone = report.actionRequired ? HubTheme.warn : HubTheme.ok
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("实时只读扫描结果（近 \(report.hours)h）")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(HubTheme.textPrimary)
                    if !report.windowStart.isEmpty || !report.generatedAt.isEmpty {
                        Text("\(compactTimestamp(report.windowStart)) → \(compactTimestamp(report.generatedAt))")
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(HubTheme.textSecondary)
                    }
                }
                Spacer()
                HubPillTag(
                    report.actionRequired ? "发现待复盘信号" : "无新增异常 ✓",
                    color: tone
                )
            }

            if !report.summaryLines.isEmpty {
                let cols = [GridItem(.flexible(), spacing: 6), GridItem(.flexible(), spacing: 6)]
                LazyVGrid(columns: cols, spacing: 6) {
                    ForEach(report.summaryLines, id: \.self) { line in
                        Text(line)
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(HubTheme.textPrimary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(HubTheme.surfaceElevated)
                            )
                    }
                }
            }

            if report.sections.isEmpty {
                Text("扫描窗口内无新增纠错、漏提、任务失败或技能分叉。")
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.ok)
            } else {
                ForEach(report.sections) { section in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(section.title)
                                .font(.system(size: 13, weight: .bold))
                                .foregroundStyle(HubTheme.textPrimary)
                            HubPillTag("\(section.items.count)", color: tone)
                        }
                        ForEach(Array(section.items.enumerated()), id: \.offset) { _, item in
                            HStack(alignment: .top, spacing: 6) {
                                Text("•")
                                    .font(.system(size: 12, weight: .bold))
                                    .foregroundStyle(tone)
                                Text(item)
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(HubTheme.textSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(HubTheme.surfaceElevated)
                    )
                }
            }
        }
        .padding(13)
        .background(cardBackground(accent: tone))
    }

    // MARK: - Helpers

    private var mediaLoader: (@Sendable (String) async -> Data?) {
        let coord = coordinator
        return { path in
            await coord.loadAuthenticatedMediaData(path: path)
        }
    }

    private func kbDetailField(label: String, value: String, monospaced: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(HubTheme.textTertiary)
            Text(value)
                .font(monospaced ? .system(size: 11.5, design: .monospaced) : .system(size: 12.5))
                .foregroundStyle(HubTheme.textPrimary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func resolutionBadgeMeta(_ state: String) -> (label: String, color: Color, icon: String) {
        switch state {
        case "resolved":
            return ("已闭环", HubTheme.ok, "checkmark.circle.fill")
        case "action_needed":
            return ("待处理", HubTheme.danger, "exclamationmark.circle.fill")
        default:
            return ("观察中", HubTheme.warn, "eye.fill")
        }
    }

    private func observedStatusLabel(_ raw: String) -> String {
        switch raw.lowercased() {
        case "confirmed": return "已确认 ✓"
        case "partial": return "部分修复"
        case "regressed": return "已回归 ✕"
        case "paper-only": return "仅纸面"
        default: return "未实测"
        }
    }

    private func transferModeLabel(_ raw: String) -> String {
        switch raw.lowercased() {
        case "direct": return "直接迁移"
        case "recalibrate": return "需重校准"
        case "extend": return "需扩展"
        case "setting-specific": return "特定环境"
        default: return raw
        }
    }

    private func loadingCard(_ text: String) -> some View {
        HStack(spacing: 10) {
            ProgressView()
            Text(text)
                .font(.system(size: 13))
                .foregroundStyle(HubTheme.textSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(cardBackground())
    }

    private func cardBackground(accent: Color? = nil) -> some View {
        RoundedRectangle(cornerRadius: 14, style: .continuous)
            .fill(HubTheme.surface)
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(accent?.opacity(0.35) ?? HubTheme.border, lineWidth: accent != nil ? 1.1 : 0.8)
            )
    }
}

// MARK: - AppendKBAttemptSheet

private struct AppendKBAttemptSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    let existingProblems: [HubKBEntry]
    let prefill: KBAppendPrefill

    @Environment(\.dismiss) private var dismiss

    @State private var problemId: String = ""
    @State private var attemptId: String = ""
    @State private var action: String = "add"
    @State private var artifactKind: String = "rule"
    @State private var artifactRef: String = ""
    @State private var harness: String = "codex"
    @State private var observedStatus: String = "unmeasured"
    @State private var rationale: String = ""
    @State private var predicted: String = ""
    @State private var observed: String = ""

    @State private var problemTitle: String = ""
    @State private var domain: String = "harness"
    @State private var scope: String = "shared"
    @State private var transferMode: String = ""
    @State private var installState: String = "active"
    @State private var fixedTargetsText: String = ""
    @State private var missedTargetsText: String = ""
    @State private var evidence: String = ""
    @State private var model: String = ""

    @State private var isSubmitting: Bool = false
    @State private var validationError: String? = nil

    private let actions = ["add", "retain", "revise", "replace", "remove"]
    private let artifactKinds = ["rule", "skill", "memory", "script", "paper", "catalog"]
    private let statuses = ["unmeasured", "confirmed", "partial", "regressed", "paper-only"]
    private let harnesses = ["codex", "openclaw", "copilot", "antigravity", "claude-code", "muse"]
    private let transferModes = ["", "direct", "recalibrate", "extend", "setting-specific"]
    private let installStates = ["", "active", "proposed", "superseded", "reverted", "reference"]

    var body: some View {
        NavigationStack {
            Form {
                Section("核心标识（安全 Slug：字母数字及 . _ : @ / -）") {
                    TextField("problemId（如 harness-sse-reconnect）", text: $problemId)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.system(size: 13.5, design: .monospaced))

                    if !existingProblems.isEmpty {
                        let pickerSelection = Binding<String>(
                            get: {
                                existingProblems.prefix(40).contains(where: { $0.id == problemId }) ? problemId : ""
                            },
                            set: { picked in
                                guard !picked.isEmpty else { return }
                                problemId = picked
                                if let match = existingProblems.first(where: { $0.id == picked }) {
                                    problemTitle = match.problem
                                    if !match.domain.isEmpty { domain = match.domain }
                                    if !match.scope.isEmpty { scope = match.scope }
                                }
                            }
                        )
                        Picker("复用已有问题 ID", selection: pickerSelection) {
                            Text("手动输入 / 新建").tag("")
                            ForEach(existingProblems.prefix(40)) { item in
                                Text("\(item.id) · \(item.problem.prefix(24))").tag(item.id)
                            }
                        }
                    }

                    TextField("attemptId（如 att-20261224-01）", text: $attemptId)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.system(size: 13.5, design: .monospaced))

                    Picker("动作 (action)", selection: $action) {
                        ForEach(actions, id: \.self) { Text($0).tag($0) }
                    }
                    Picker("载体类型 (artifactKind)", selection: $artifactKind) {
                        ForEach(artifactKinds, id: \.self) { Text($0).tag($0) }
                    }
                    TextField("载体引用 (artifactRef，路径或规则名)", text: $artifactRef)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Picker("归属端 (harness)", selection: $harness) {
                        ForEach(harnesses, id: \.self) { h in
                            Text(HubTheme.harnessTitle(h)).tag(h)
                        }
                    }
                    Picker("观测状态 (observedStatus)", selection: $observedStatus) {
                        ForEach(statuses, id: \.self) { Text($0).tag($0) }
                    }
                }

                Section("SIM v2 必填说明") {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("根因与原理 (rationale)")
                            .font(.caption)
                            .foregroundStyle(HubTheme.textSecondary)
                        TextEditor(text: $rationale)
                            .frame(minHeight: 62)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text("预期结果 (predicted)")
                            .font(.caption)
                            .foregroundStyle(HubTheme.textSecondary)
                        TextEditor(text: $predicted)
                            .frame(minHeight: 54)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text("当前观测摘要 (observed)")
                            .font(.caption)
                            .foregroundStyle(HubTheme.textSecondary)
                        TextEditor(text: $observed)
                            .frame(minHeight: 62)
                    }
                }

                Section("可选元数据与目标") {
                    TextField("问题标题（新建 problemId 时填写）", text: $problemTitle)
                    TextField("领域 (domain，如 harness / quant)", text: $domain)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("作用域 (scope，如 shared)", text: $scope)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Picker("跨端迁移模式", selection: $transferMode) {
                        Text("默认不指定").tag("")
                        ForEach(transferModes.filter { !$0.isEmpty }, id: \.self) { Text($0).tag($0) }
                    }
                    Picker("安装状态", selection: $installState) {
                        Text("默认").tag("")
                        ForEach(installStates.filter { !$0.isEmpty }, id: \.self) { Text($0).tag($0) }
                    }
                    TextField("已修复目标（逗号分隔）", text: $fixedTargetsText)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("未命中目标（逗号分隔）", text: $missedTargetsText)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("验证证据 / 命令输出（可选）", text: $evidence)
                    TextField("使用模型（可选）", text: $model)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                if let err = validationError {
                    Section {
                        Text(err)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(HubTheme.danger)
                    }
                }
            }
            .navigationTitle("新增统一记忆记录")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await submit() }
                    } label: {
                        if isSubmitting {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("提交")
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(isSubmitting)
                }
            }
            .onAppear {
                problemId = prefill.problemId
                problemTitle = prefill.problemTitle
                domain = prefill.domain.isEmpty ? "harness" : prefill.domain
                scope = prefill.scope.isEmpty ? "shared" : prefill.scope
                if attemptId.isEmpty {
                    let df = DateFormatter()
                    df.locale = Locale(identifier: "en_US_POSIX")
                    df.calendar = Calendar(identifier: .gregorian)
                    df.dateFormat = "yyyyMMdd-HHmm"
                    attemptId = "att-\(df.string(from: Date()))"
                }
            }
        }
    }

    private func isSafeSlug(_ value: String) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 160 else { return false }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._:@/-"))
        return trimmed.unicodeScalars.allSatisfy { allowed.contains($0) }
    }

    private func parseCSV(_ raw: String) -> [String] {
        raw
            .replacingOccurrences(of: "，", with: ",")
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private func submit() async {
        let cleanProblemId = problemId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanAttemptId = attemptId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanArtifactRef = artifactRef.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanRationale = rationale.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanPredicted = predicted.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanObserved = observed.trimmingCharacters(in: .whitespacesAndNewlines)

        guard isSafeSlug(cleanProblemId) else {
            validationError = "problemId 必须为非空安全 Slug（仅允许字母数字及 . _ : @ / -）"
            return
        }
        guard isSafeSlug(cleanAttemptId) else {
            validationError = "attemptId 必须为非空安全 Slug（仅允许字母数字及 . _ : @ / -）"
            return
        }
        guard !cleanArtifactRef.isEmpty, !cleanRationale.isEmpty, !cleanPredicted.isEmpty, !cleanObserved.isEmpty else {
            validationError = "请完整填写载体引用、原理、预期结果与当前观测摘要"
            return
        }

        validationError = nil
        isSubmitting = true
        defer { isSubmitting = false }

        let input = HubKBAttemptInput(
            problemId: cleanProblemId,
            attemptId: cleanAttemptId,
            action: action,
            artifactKind: artifactKind,
            artifactRef: cleanArtifactRef,
            rationale: cleanRationale,
            predicted: cleanPredicted,
            observedStatus: observedStatus,
            observed: cleanObserved,
            harness: harness,
            problem: problemTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : problemTitle.trimmingCharacters(in: .whitespacesAndNewlines),
            domain: domain.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : domain.trimmingCharacters(in: .whitespacesAndNewlines),
            scope: scope.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : scope.trimmingCharacters(in: .whitespacesAndNewlines),
            transferMode: transferMode.isEmpty ? nil : transferMode,
            fixedTargets: parseCSV(fixedTargetsText),
            missedTargets: parseCSV(missedTargetsText),
            evidence: evidence.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : evidence.trimmingCharacters(in: .whitespacesAndNewlines),
            model: model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : model.trimmingCharacters(in: .whitespacesAndNewlines),
            installState: installState.isEmpty ? nil : installState
        )

        let ok = await coordinator.appendKBAttempt(input)
        if ok {
            dismiss()
        }
    }
}

// MARK: - VerifyKBAttemptSheet

private struct VerifyKBAttemptSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    let target: KBVerifyTarget

    @Environment(\.dismiss) private var dismiss

    @State private var observedStatus: String = "confirmed"
    @State private var observed: String = ""
    @State private var harness: String = "codex"
    @State private var fixedTargetsText: String = ""
    @State private var missedTargetsText: String = ""
    @State private var initialMissedTargetsText: String = ""
    @State private var clearMissed: Bool = false
    @State private var evidence: String = ""
    @State private var installState: String = ""
    @State private var model: String = ""
    @State private var decision: String = ""

    @State private var isSubmitting: Bool = false
    @State private var validationError: String? = nil

    private let statuses = ["confirmed", "partial", "regressed", "unmeasured", "paper-only"]
    private let harnesses = ["codex", "openclaw", "copilot", "antigravity", "claude-code", "muse"]
    private let installStates = ["", "active", "proposed", "superseded", "reverted", "reference"]

    var body: some View {
        NavigationStack {
            Form {
                Section("目标尝试") {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 6) {
                            Text(target.attempt.id)
                                .font(.system(size: 13, weight: .bold, design: .monospaced))
                                .foregroundStyle(HubTheme.accent)
                            if !target.attempt.action.isEmpty {
                                HubPillTag(target.attempt.action, color: HubTheme.textSecondary)
                            }
                            HubPillTag(target.attempt.observedStatus, color: HubTheme.statusToneColor(target.attempt.observedStatus))
                        }
                        Text("\(target.problemId) · \(target.problemTitle)")
                            .font(.system(size: 12.5))
                            .foregroundStyle(HubTheme.textSecondary)
                        if !target.attempt.artifactRef.isEmpty {
                            Text("\(target.attempt.artifactKind): \(target.attempt.artifactRef)")
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(HubTheme.textTertiary)
                        }
                    }
                    .padding(.vertical, 2)
                }

                Section("回填核验结果") {
                    Picker("核验状态", selection: $observedStatus) {
                        ForEach(statuses, id: \.self) { Text($0).tag($0) }
                    }
                    Picker("验证端 (harness)", selection: $harness) {
                        ForEach(harnesses, id: \.self) { h in
                            Text(HubTheme.harnessTitle(h)).tag(h)
                        }
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text("实测核验结论 (必填)")
                            .font(.caption)
                            .foregroundStyle(HubTheme.textSecondary)
                        TextEditor(text: $observed)
                            .frame(minHeight: 74)
                    }
                    TextField("已修复目标（逗号分隔）", text: $fixedTargetsText)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Toggle("清空未命中目标 (clearMissed)", isOn: $clearMissed)
                    if !clearMissed {
                        TextField("仍未命中目标（逗号分隔，留空不改动）", text: $missedTargetsText)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                }

                Section("凭证与附加信息（可选）") {
                    TextField("验证证据 / 测试命令 / 读回结果", text: $evidence)
                    Picker("安装状态", selection: $installState) {
                        Text("保持不变").tag("")
                        ForEach(installStates.filter { !$0.isEmpty }, id: \.self) { Text($0).tag($0) }
                    }
                    TextField("核验模型（可选）", text: $model)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("决策备注 (decision，可选)", text: $decision)
                }

                if let err = validationError {
                    Section {
                        Text(err)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(HubTheme.danger)
                    }
                }
            }
            .navigationTitle("回填核验")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await submit() }
                    } label: {
                        if isSubmitting {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("保存核验")
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(isSubmitting)
                }
            }
            .onAppear {
                observedStatus = target.attempt.observedStatus == "unmeasured" ? "confirmed" : target.attempt.observedStatus
                observed = target.attempt.observedSummary
                if let firstH = target.attempt.harnesses.first, harnesses.contains(firstH) {
                    harness = firstH
                }
                fixedTargetsText = target.attempt.fixedTargets.joined(separator: ", ")
                let prefilledMissed = target.attempt.missedTargets.joined(separator: ", ")
                missedTargetsText = prefilledMissed
                initialMissedTargetsText = prefilledMissed.trimmingCharacters(in: .whitespacesAndNewlines)
                evidence = target.attempt.evidence
                model = target.attempt.model
            }
        }
    }

    private func parseCSV(_ raw: String) -> [String] {
        raw
            .replacingOccurrences(of: "，", with: ",")
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private func submit() async {
        let cleanObserved = observed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanObserved.isEmpty else {
            validationError = "请填写实测核验结论"
            return
        }
        validationError = nil
        isSubmitting = true
        defer { isSubmitting = false }

        let trimmedMissed = missedTargetsText.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveClearMissed: Bool
        let missedList: [String]?
        if clearMissed || (trimmedMissed.isEmpty && !initialMissedTargetsText.isEmpty) {
            effectiveClearMissed = true
            missedList = nil
        } else if trimmedMissed == initialMissedTargetsText {
            effectiveClearMissed = false
            missedList = nil
        } else {
            effectiveClearMissed = false
            missedList = parseCSV(trimmedMissed)
        }

        let payload = HubKBAttemptVerifyInput(
            observedStatus: observedStatus,
            observed: cleanObserved,
            harness: harness,
            fixedTargets: parseCSV(fixedTargetsText),
            missedTargets: missedList,
            clearMissed: effectiveClearMissed,
            evidence: evidence.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : evidence.trimmingCharacters(in: .whitespacesAndNewlines),
            installState: installState.isEmpty ? nil : installState,
            model: model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : model.trimmingCharacters(in: .whitespacesAndNewlines),
            decision: decision.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : decision.trimmingCharacters(in: .whitespacesAndNewlines),
            source: "ios-native"
        )

        let ok = await coordinator.verifyKBAttempt(attemptId: target.attempt.id, payload: payload)
        if ok {
            dismiss()
        }
    }
}
#endif

