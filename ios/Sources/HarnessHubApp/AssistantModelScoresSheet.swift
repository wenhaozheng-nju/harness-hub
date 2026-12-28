#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI

private enum AssistantScoreDifficulty: String, CaseIterable, Identifiable {
    case simple = "simple"
    case medium = "medium"
    case hard = "hard"
    case expert = "expert"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .simple: return "简单"
        case .medium: return "中等"
        case .hard: return "困难"
        case .expert: return "专家"
        }
    }
}

public struct AssistantModelScoresSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss

    @State private var selectedHarness: String = "all"
    @State private var selectedDifficulty: AssistantScoreDifficulty = .hard
    @State private var searchText: String = ""
    @State private var isLoading: Bool = false

    private let dimensionOrder: [(key: String, label: String, icon: String)] = [
        ("coding", "编码", "chevron.left.forwardslash.chevron.right"),
        ("reasoning", "推理", "brain.head.profile"),
        ("longContext", "长文", "doc.text.magnifyingglass"),
        ("speed", "速度", "bolt.fill"),
        ("quota", "配额", "gauge.with.dots.needle.67percent"),
        ("cost", "成本", "dollarsign.circle"),
    ]

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                HubTheme.canvas.ignoresSafeArea()

                ScrollView {
                    LazyVStack(spacing: 12) {
                        controlsHeader
                        contentBody
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                }
                .refreshable {
                    await reloadScores()
                }
            }
            .navigationTitle("模型性价比评分")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(
                text: $searchText,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: "搜索型号、名称或配额池"
            )
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Task { await reloadScores() }
                    } label: {
                        if isLoading {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(isLoading)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .task {
                await reloadScores()
            }
        }
    }

    // MARK: - Controls

    private var controlsHeader: some View {
        VStack(alignment: .leading, spacing: 10) {
            Picker("评分难度", selection: $selectedDifficulty) {
                ForEach(AssistantScoreDifficulty.allCases) { diff in
                    Text(diff.title).tag(diff)
                }
            }
            .pickerStyle(.segmented)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    harnessFilterChip(id: "all", title: "全部", count: totalModelCount)
                    ForEach(HubHarnessDescriptor.allHarnessIds, id: \.self) { harness in
                        let count = coordinator.assistantScores?.harnesses[harness]?.count ?? 0
                        harnessFilterChip(
                            id: harness,
                            title: HubTheme.harnessShortTitle(harness),
                            count: count
                        )
                    }
                }
                .padding(.vertical, 1)
            }

            if let payload = coordinator.assistantScores {
                HStack(spacing: 6) {
                    Text("共 \(filteredModels.count) 个模型 · \(selectedDifficulty.title)难度排序")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                    Spacer()
                    if payload.generatedAtMs > 0 {
                        Text("更新 \(HubTheme.clockTime(fromMs: payload.generatedAtMs))")
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                }
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 14)
                .fill(HubTheme.surface)
                .overlay(RoundedRectangle(cornerRadius: 14).stroke(HubTheme.border, lineWidth: 1))
        )
    }

    private func harnessFilterChip(id: String, title: String, count: Int) -> some View {
        let active = selectedHarness == id
        let tint: Color = id == "all" ? HubTheme.accent : HubTheme.harnessColor(id)
        return Button {
            coordinator.triggerHaptic(.light)
            selectedHarness = id
        } label: {
            HStack(spacing: 5) {
                if id != "all" {
                    Circle()
                        .fill(tint)
                        .frame(width: 6, height: 6)
                }
                Text(title)
                    .font(.system(size: 12, weight: active ? .semibold : .medium))
                if coordinator.assistantScores != nil {
                    Text("\(count)")
                        .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                        .foregroundStyle(active ? tint : HubTheme.textTertiary)
                }
            }
            .foregroundStyle(active ? tint : HubTheme.textSecondary)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                Capsule()
                    .fill(active ? tint.opacity(0.16) : HubTheme.surfaceSubtle)
                    .overlay(
                        Capsule()
                            .stroke(active ? tint.opacity(0.45) : HubTheme.border, lineWidth: 1)
                    )
            )
        }
        .buttonStyle(.plain)
    }

    // MARK: - Content

    @ViewBuilder
    private var contentBody: some View {
        if isLoading && coordinator.assistantScores == nil {
            VStack(spacing: 12) {
                ProgressView()
                Text("正在计算七端可用模型综合评分…")
                    .font(.system(size: 13))
                    .foregroundStyle(HubTheme.textSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 48)
        } else if coordinator.assistantScores == nil {
            ContentUnavailableView {
                Label("暂无模型评分数据", systemImage: "chart.bar.doc.horizontal")
            } description: {
                Text(coordinator.authenticated ? "下拉刷新或点击左上角按钮重新拉取实时评分。" : "请先登录 Harness Hub 后查看模型评分。")
            } actions: {
                Button("重新加载") {
                    Task { await reloadScores() }
                }
                .buttonStyle(.borderedProminent)
                .tint(HubTheme.accent)
            }
            .padding(.top, 24)
        } else if filteredModels.isEmpty {
            ContentUnavailableView(
                "没有匹配的模型",
                systemImage: "magnifyingglass",
                description: Text("请调整引擎筛选或清空搜索关键词。")
            )
            .padding(.top, 24)
        } else {
            ForEach(Array(filteredModels.enumerated()), id: \.element.id) { index, model in
                modelScoreCard(model, rank: index + 1)
            }
        }
    }

    private func modelScoreCard(_ model: AssistantScoredModel, rank: Int) -> some View {
        let totalScore = scoreValue(for: model)
        let unavailable = isModelBlocked(model)
        let status = availabilityStatus(for: model)
        let tier = tierMeta(for: model.tier)
        let scoreTint = unavailable ? HubTheme.textTertiary : scoreColor(totalScore)

        return VStack(alignment: .leading, spacing: 10) {
            // Header row: rank, harness, tier, status (flow-wrapped so 5 pills never overflow 338pt cards)
            HubFlowLayout(horizontalSpacing: 6, verticalSpacing: 5) {
                Text("#\(rank)")
                    .font(.system(size: 11, weight: .bold).monospacedDigit())
                    .foregroundStyle(rank <= 3 && !unavailable ? HubTheme.accent : HubTheme.textTertiary)
                    .lineLimit(1)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2.5)
                    .background(
                        Capsule().fill(
                            rank <= 3 && !unavailable
                                ? HubTheme.accent.opacity(0.14)
                                : HubTheme.surfaceSubtle
                        )
                    )

                HubHarnessBadge(model.harness)

                if !tier.label.isEmpty {
                    HubPillTag(tier.label, color: tier.color)
                }

                if model.cheap {
                    HubPillTag("高性价比满档", color: HubTheme.ok, icon: "leaf.fill")
                }

                HubPillTag(status.label, color: status.color, icon: status.icon)
            }

        let displayLabel = model.displayName.isEmpty || model.displayName == model.modelId
            ? HubTheme.cleanModelDisplayLabel(model.modelId)
            : model.displayName
        // Model display name & ID
            VStack(alignment: .leading, spacing: 2) {
                Text(displayLabel)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(unavailable ? HubTheme.textSecondary : HubTheme.textPrimary)
                    .lineLimit(2)

                if displayLabel != model.modelId {
                    Text(model.modelId)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(HubTheme.textTertiary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            if let reason = blockingReason(for: model) {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(status.color)
                    Text(reason)
                        .font(.system(size: 11.5))
                        .foregroundStyle(status.color)
                        .lineLimit(2)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 8).fill(status.color.opacity(0.11)))
            }

            // Total Score Bar & Quota Pool
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    HStack(alignment: .firstTextBaseline, spacing: 3) {
                        Text(String(format: "%.1f", totalScore))
                            .font(.system(size: 22, weight: .bold).monospacedDigit())
                            .foregroundStyle(scoreTint)
                        Text("/ 100")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(HubTheme.textTertiary)
                    }

                    Spacer()

                    HStack(spacing: 6) {
                        if !model.quotaPool.isEmpty {
                            Text(quotaPoolLabel(model.quotaPool))
                                .font(.system(size: 11))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                        if let rem = model.remainingPct {
                            Text("余量 \(Int(rem.rounded()))%")
                                .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                                .foregroundStyle(HubTheme.quotaColor(pct: rem))
                        } else {
                            Text("余量未知")
                                .font(.system(size: 11))
                                .foregroundStyle(HubTheme.textTertiary)
                        }
                    }
                }

                GeometryReader { geo in
                    let clamped = min(max(totalScore / 100.0, 0), 1)
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(HubTheme.surfaceSubtle)
                        Capsule()
                            .fill(scoreTint)
                            .frame(width: max(4, geo.size.width * clamped))
                    }
                }
                .frame(height: 6)
            }

            // 6 Dimension Mini-Chips
            LazyVGrid(
                columns: [
                    GridItem(.flexible(), spacing: 6),
                    GridItem(.flexible(), spacing: 6),
                    GridItem(.flexible(), spacing: 6),
                ],
                spacing: 6
            ) {
                ForEach(dimensionOrder, id: \.key) { dim in
                    dimensionMiniChip(
                        label: dim.label,
                        icon: dim.icon,
                        value: model.dimensions[dim.key]
                    )
                }
            }

            Divider()
                .overlay(HubTheme.border)

            // Footer metadata: context window, efforts, tool calls, token price summary
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 10) {
                    Label(
                        "上下文 \(HubTheme.formatTokens(model.contextWindow))",
                        systemImage: "text.alignleft"
                    )
                    .font(.system(size: 11.5))
                    .foregroundStyle(HubTheme.textSecondary)

                    if let tools = model.supportsToolCalls {
                        Label(
                            tools ? "支持工具调用" : "无工具调用",
                            systemImage: tools ? "wrench.and.screwdriver" : "slash.circle"
                        )
                        .font(.system(size: 11.5))
                        .foregroundStyle(tools ? HubTheme.textSecondary : HubTheme.warn)
                    }

                    Spacer(minLength: 0)
                }

                if !model.efforts.isEmpty {
                    HStack(spacing: 5) {
                        Image(systemName: "dial.medium")
                            .font(.system(size: 10.5))
                            .foregroundStyle(HubTheme.textTertiary)
                        Text("推理档位：\(model.efforts.joined(separator: " / "))")
                            .font(.system(size: 11.5))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(1)
                    }
                }

                HStack(spacing: 5) {
                    Image(systemName: "creditcard")
                        .font(.system(size: 10.5))
                        .foregroundStyle(HubTheme.textTertiary)
                    Text(model.tokenPriceSummary.isEmpty ? "价格未知" : model.tokenPriceSummary)
                        .font(.system(size: 11.5).monospacedDigit())
                        .foregroundStyle(HubTheme.textSecondary)
                        .lineLimit(2)
                }
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 14)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 14)
                        .stroke(
                            unavailable ? HubTheme.border : HubTheme.border,
                            lineWidth: 1
                        )
                )
        )
        .opacity(unavailable ? 0.72 : 1.0)
    }

    private func dimensionMiniChip(label: String, icon: String, value: Double?) -> some View {
        let tint: Color = value.map { scoreColor($0) } ?? HubTheme.textTertiary
        let formatted = value.map { String(format: "%.0f", $0.rounded()) } ?? "--"
        return HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(tint)
                .fixedSize()
            Text(label)
                .font(.system(size: 11))
                .foregroundStyle(HubTheme.textSecondary)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Spacer(minLength: 2)
            Text(formatted)
                .font(.system(size: 11.5, weight: .bold).monospacedDigit())
                .foregroundStyle(tint)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .fixedSize()
        }
        .frame(minWidth: 0, maxWidth: .infinity)
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(HubTheme.surfaceSubtle)
        )
    }

    // MARK: - Data & Helpers

    private var totalModelCount: Int {
        guard let harnesses = coordinator.assistantScores?.harnesses else { return 0 }
        return harnesses.values.reduce(0) { $0 + $1.count }
    }

    private var filteredModels: [AssistantScoredModel] {
        guard let harnesses = coordinator.assistantScores?.harnesses else { return [] }
        let raw: [AssistantScoredModel]
        if selectedHarness == "all" {
            raw = harnesses.values.flatMap { $0 }
        } else {
            raw = harnesses[selectedHarness] ?? []
        }

        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let matched = raw.filter { model in
            guard !q.isEmpty else { return true }
            return model.modelId.lowercased().contains(q)
                || model.displayName.lowercased().contains(q)
                || model.harness.lowercased().contains(q)
                || HubTheme.harnessTitle(model.harness).lowercased().contains(q)
                || model.quotaPool.lowercased().contains(q)
                || model.tier.lowercased().contains(q)
        }

        return matched.sorted { lhs, rhs in
            let lBlocked = isModelBlocked(lhs)
            let rBlocked = isModelBlocked(rhs)
            if lBlocked != rBlocked { return !lBlocked }
            let lScore = scoreValue(for: lhs)
            let rScore = scoreValue(for: rhs)
            if abs(lScore - rScore) > 0.001 { return lScore > rScore }
            return lhs.modelId.localizedCaseInsensitiveCompare(rhs.modelId) == .orderedAscending
        }
    }

    private func scoreValue(for model: AssistantScoredModel) -> Double {
        model.scores[selectedDifficulty.rawValue]
            ?? model.scores["hard"]
            ?? model.scores.values.first
            ?? 0
    }

    private func isModelBlocked(_ model: AssistantScoredModel) -> Bool {
        model.unroutable || model.quotaBlocked || model.healthBlocked || !model.online
    }

    private func availabilityStatus(for model: AssistantScoredModel) -> (label: String, color: Color, icon: String) {
        if model.unroutable {
            return ("不可路由", HubTheme.danger, "nosign")
        }
        if model.quotaBlocked {
            return ("配额熔断", HubTheme.danger, "exclamationmark.octagon.fill")
        }
        if model.healthBlocked {
            return ("运行冷却", HubTheme.warn, "snowflake")
        }
        if !model.online {
            return ("离线", HubTheme.textSecondary, "wifi.slash")
        }
        return ("可用", HubTheme.ok, "checkmark.circle.fill")
    }

    private func blockingReason(for model: AssistantScoredModel) -> String? {
        let parts = [model.unavailableReason, model.healthReason]
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !parts.isEmpty else { return nil }
        return parts.joined(separator: " · ")
    }

    private func tierMeta(for raw: String) -> (label: String, color: Color) {
        switch raw.lowercased() {
        case "tier1", "t1", "flagship":
            return ("T1 旗舰", Color(red: 0.66, green: 0.44, blue: 0.98))
        case "tier2", "t2", "balanced":
            return ("T2 主力", HubTheme.accent)
        case "tier3", "t3", "fast":
            return ("T3 轻量", HubTheme.textSecondary)
        default:
            return (raw.isEmpty ? "" : raw.uppercased(), HubTheme.textSecondary)
        }
    }

    private func scoreColor(_ score: Double) -> Color {
        if score >= 82 { return HubTheme.ok }
        if score >= 65 { return HubTheme.accent }
        if score >= 45 { return HubTheme.warn }
        return HubTheme.danger
    }

    private func quotaPoolLabel(_ pool: String) -> String {
        switch pool.lowercased() {
        case "copilot": return "Copilot 池"
        case "antigravity": return "Antigravity"
        case "azure": return "Azure 赠金"
        case "gemini_app", "gemini-app": return "Gemini App"
        case "codex": return "Codex 额度"
        case "muse": return "Muse 额度"
        default: return pool
        }
    }

    private func reloadScores() async {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        await coordinator.loadAssistantModelScores()
    }
}
#endif
