#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit

public struct SkillsAndModelsView: View {
    @ObservedObject public var coordinator: AppCoordinator
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    private enum Segment: String, CaseIterable, Identifiable {
        case skills = "跨端技能"
        case models = "模型目录"

        var id: String { rawValue }
    }

    private enum SkillStatusFilter: String, CaseIterable, Identifiable {
        case all = "全部"
        case diverged = "已分叉"
        case same = "完全一致"

        var id: String { rawValue }
    }

    @State private var selectedSegment: Segment = .skills
    @State private var searchText: String = ""
    @State private var statusFilter: SkillStatusFilter = .all
    @State private var selectedModelHarness: String = "all"
    @State private var selectedSkill: HubSkillRow? = nil
    @State private var isRefreshingModels: Bool = false

    private static let modelHarnessFilters: [(id: String, title: String)] = [
        ("all", "全部"),
        ("codex", "Codex"),
        ("antigravity", "反重力"),
        ("copilot", "Copilot"),
        ("claude-mac", "Claude Mac"),
        ("claude", "Claude Win"),
        ("openclaw", "OpenClaw"),
        ("gemini", "Gemini"),
        ("muse", "Muse"),
    ]

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    private var modelOverviewEndpoint: HubEndpoint? {
        guard selectedSegment == .models, coordinator.selectedTab == .skills,
              coordinator.authenticated, !coordinator.isOfflineFallback else { return nil }
        return coordinator.activeEndpoint
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("视图切换", selection: $selectedSegment) {
                    ForEach(Segment.allCases) { segment in
                        Text(segment.rawValue).tag(segment)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 10)
                .background(HubTheme.canvas)

                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        switch selectedSegment {
                        case .skills:
                            skillsMatrixContent
                        case .models:
                            modelsDirectoryContent
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 4)
                    .padding(.bottom, 28)
                }
                .id(selectedSegment)
                .background(HubTheme.canvas.ignoresSafeArea())
                .refreshable {
                    await refreshActiveSegment()
                }
            }
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle("技能与模型")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(
                text: $searchText,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: selectedSegment == .skills
                    ? "搜索技能名称、目录或描述"
                    : "搜索模型 ID、家族、提供方或推理强度"
            )
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    SkillsConnectionStatusPill(coordinator: coordinator)
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        coordinator.triggerHaptic(.light)
                        coordinator.showJumpPalette = true
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                    }
                    .accessibilityLabel("快速跳转")

                    Button {
                        Task { await refreshActiveSegment() }
                    } label: {
                        if isCurrentlyLoading {
                            ProgressView()
                                .controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(HubTheme.accent)
                        }
                    }
                    .disabled(isCurrentlyLoading)
                    .accessibilityLabel("刷新当前列表")
                }
            }
            .task(id: modelOverviewEndpoint) {
                if modelOverviewEndpoint != nil {
                    await coordinator.loadModelOverviewIfNeeded()
                }
            }
            .task(id: "\(selectedSegment.rawValue):\(selectedModelHarness)") {
                guard selectedSegment == .models,
                      selectedModelHarness != "all",
                      coordinator.authenticated,
                      !coordinator.isOfflineFallback else { return }
                await coordinator.ensureModelsLoaded(for: selectedModelHarness)
            }
            .sheet(item: $selectedSkill) { skill in
                SkillDetailSheet(coordinator: coordinator, skill: skill)
                    .hubArtifactPreviewHost(coordinator: coordinator)
            }
        }
    }

    private var isCurrentlyLoading: Bool {
        switch selectedSegment {
        case .skills:
            return coordinator.isLoadingSkills
        case .models:
            return isRefreshingModels || coordinator.isLoadingRuntime
        }
    }

    private func refreshActiveSegment() async {
        coordinator.triggerHaptic(.light)
        switch selectedSegment {
        case .skills:
            await coordinator.refreshSkills()
        case .models:
            isRefreshingModels = true
            defer { isRefreshingModels = false }
            await coordinator.refreshRuntimeAndSubscriptions(fresh: true)
            await coordinator.refreshBootstrap(fresh: true, quiet: true)
            await coordinator.loadAssistantModelScores()
            if selectedModelHarness != "all" {
                await coordinator.ensureModelsLoaded(for: selectedModelHarness, forceFresh: true)
            }
        }
    }

    // MARK: - Segment 1: 跨端技能矩阵

    private var filteredSkills: [HubSkillRow] {
        let all = coordinator.skillsSnapshot?.skills ?? []
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return all.filter { skill in
            switch statusFilter {
            case .all:
                break
            case .diverged:
                if skill.status != "diverged" { return false }
            case .same:
                if skill.status != "same" { return false }
            }
            guard !query.isEmpty else { return true }
            return skill.folder.lowercased().contains(query)
                || skill.name.lowercased().contains(query)
                || skill.description.lowercased().contains(query)
        }
    }

    @ViewBuilder
    private var skillsMatrixContent: some View {
        if let snapshot = coordinator.skillsSnapshot {
            // Summary Pills Bar
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    SkillsSummaryStatPill(label: "总计", value: snapshot.total, color: HubTheme.accent)
                    SkillsSummaryStatPill(label: "完全一致", value: snapshot.same, color: HubTheme.ok)
                    SkillsSummaryStatPill(
                        label: "已分叉",
                        value: snapshot.diverged,
                        color: snapshot.diverged > 0 ? HubTheme.danger : HubTheme.textSecondary
                    )
                    SkillsSummaryStatPill(
                        label: "物理重复",
                        value: snapshot.unlinkedDuplicates,
                        color: snapshot.unlinkedDuplicates > 0 ? HubTheme.warn : HubTheme.textSecondary
                    )
                }
            }

            // Status Filter Chips
            HStack(spacing: 8) {
                ForEach(SkillStatusFilter.allCases) { filter in
                    let isSelected = statusFilter == filter
                    let count: Int = {
                        switch filter {
                        case .all: return snapshot.total
                        case .diverged: return snapshot.diverged
                        case .same: return snapshot.same
                        }
                    }()
                    let tintColor: Color = {
                        switch filter {
                        case .all: return HubTheme.accent
                        case .diverged: return HubTheme.danger
                        case .same: return HubTheme.ok
                        }
                    }()

                    Button {
                        coordinator.triggerHaptic(.light)
                        statusFilter = filter
                    } label: {
                        HStack(spacing: 5) {
                            Text(filter.rawValue)
                                .font(.system(size: 12.5, weight: .semibold))
                            Text("\(count)")
                                .font(.system(size: 11.5, weight: .bold).monospacedDigit())
                                .opacity(0.85)
                        }
                        .foregroundStyle(isSelected ? Color.white : tintColor)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(
                            Capsule()
                                .fill(isSelected ? tintColor : tintColor.opacity(0.12))
                        )
                    }
                    .buttonStyle(.plain)
                }
                Spacer(minLength: 0)
            }

            let rows = filteredSkills
            if rows.isEmpty {
                SkillsEmptyStateCard(
                    icon: "square.grid.2x2",
                    title: "没有匹配的技能",
                    subtitle: searchText.isEmpty
                        ? "当前状态筛选下暂无技能条目。"
                        : "请调整搜索关键词或切换至「全部」状态查看。"
                )
            } else {
                LazyVGrid(
                    columns: horizontalSizeClass == .regular
                        ? [GridItem(.adaptive(minimum: 340), spacing: 12, alignment: .top)]
                        : [GridItem(.flexible(), spacing: 10, alignment: .top)],
                    spacing: 10
                ) {
                    ForEach(rows) { skill in
                        Button {
                            coordinator.triggerHaptic(.light)
                            selectedSkill = skill
                        } label: {
                            SkillMatrixRowCard(skill: skill)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        } else {
            SkillsEmptyStateCard(
                icon: "square.grid.2x2.fill",
                title: coordinator.isLoadingSkills ? "正在扫描跨端技能矩阵…" : "技能矩阵尚未加载",
                subtitle: coordinator.authenticated
                    ? "下拉页面或点击右上角刷新按钮加载 Agents、OpenClaw、Copilot 与反重力技能状态。"
                    : "请先点击左上角连接状态完成登录。",
                actionTitle: coordinator.authenticated && !coordinator.isLoadingSkills ? "立即扫描" : nil
            ) {
                Task { await coordinator.refreshSkills() }
            }
        }
    }

    // MARK: - Segment 2: 跨端全量模型目录 (Multi-Harness Unified Catalog)

    private var allUnifiedModels: [HubModelOption] {
        coordinator.unifiedModelCatalog
    }

    private func modelsMatchingHarness(_ models: [HubModelOption], harness: String) -> [HubModelOption] {
        guard harness != "all" else { return models }
        return models.filter { $0.harnesses.contains(harness) }
    }

    private var harnessScopedModels: [HubModelOption] {
        modelsMatchingHarness(allUnifiedModels, harness: selectedModelHarness)
    }

    private var filteredModels: [HubModelOption] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let models = harnessScopedModels
        guard !query.isEmpty else { return models }
        return models.filter { model in
            model.id.lowercased().contains(query)
                || model.label.lowercased().contains(query)
                || model.rawLabel.lowercased().contains(query)
                || model.family.lowercased().contains(query)
                || model.provider.lowercased().contains(query)
                || model.group.lowercased().contains(query)
                || model.harnesses.contains(where: {
                    $0.lowercased().contains(query) || HubTheme.harnessTitle($0).lowercased().contains(query)
                })
                || model.efforts.contains(where: { $0.lowercased().contains(query) })
        }
    }

    @ViewBuilder
    private var modelsDirectoryContent: some View {
        let allModels = allUnifiedModels
        let scopedModels = harnessScopedModels
        let visibleModels = filteredModels

        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "cpu.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(HubTheme.accent)
                    .fixedSize()
                Text("跨端统一模型目录")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 4)
                HubPillTag("\(visibleModels.count) / \(allModels.count)", color: HubTheme.accent)
            }

            // Horizontal scrolling harness filter bar
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    ForEach(Self.modelHarnessFilters, id: \.id) { filter in
                        let isSelected = selectedModelHarness == filter.id
                        let count = modelsMatchingHarness(allModels, harness: filter.id).count
                        let tint: Color = filter.id == "all"
                            ? HubTheme.accent
                            : HubTheme.harnessColor(filter.id)

                        Button {
                            coordinator.triggerHaptic(.light)
                            selectedModelHarness = filter.id
                        } label: {
                            HStack(spacing: 5) {
                                if filter.id != "all" {
                                    Image(systemName: HubTheme.harnessIcon(filter.id))
                                        .font(.system(size: 10.5, weight: .semibold))
                                }
                                Text(filter.title)
                                    .font(.system(size: 12, weight: .semibold))
                                    .lineLimit(1)
                                Text("\(count)")
                                    .font(.system(size: 11, weight: .bold).monospacedDigit())
                                    .opacity(0.86)
                                    .lineLimit(1)
                            }
                            .foregroundStyle(isSelected ? Color.white : tint)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(
                                Capsule()
                                    .fill(isSelected ? tint : tint.opacity(0.12))
                                    .overlay(
                                        Capsule()
                                            .stroke(isSelected ? Color.clear : tint.opacity(0.28), lineWidth: 1)
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if !scopedModels.isEmpty {
                let visionCount = scopedModels.filter(\.supportsVision).count
                let toolsCount = scopedModels.filter { $0.supportsToolCalls == true }.count
                let reasoningCount = scopedModels.filter { !$0.efforts.isEmpty }.count
                let harnessCoverCount = Set(scopedModels.flatMap(\.harnesses)).count

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        SkillsSummaryStatPill(
                            label: selectedModelHarness == "all" ? "全端模型数" : "\(HubTheme.harnessShortTitle(selectedModelHarness)) 模型",
                            value: scopedModels.count,
                            color: HubTheme.accent
                        )
                        SkillsSummaryStatPill(label: "覆盖引擎", value: harnessCoverCount, color: HubTheme.harnessColor("copilot"))
                        SkillsSummaryStatPill(label: "Vision", value: visionCount, color: HubTheme.ok)
                        SkillsSummaryStatPill(label: "Tools", value: toolsCount, color: HubTheme.harnessColor("codex"))
                        SkillsSummaryStatPill(label: "支持推理强度", value: reasoningCount, color: HubTheme.harnessColor("antigravity"))
                    }
                }
            }

            if allModels.isEmpty {
                SkillsEmptyStateCard(
                    icon: "tray",
                    title: isCurrentlyLoading ? "正在拉取跨端模型目录…" : "暂无可用模型数据",
                    subtitle: "下拉页面或点击右上角刷新，聚合 Codex、反重力、Copilot、Claude、OpenClaw、Gemini 与 Muse 模型。",
                    actionTitle: coordinator.authenticated && !isCurrentlyLoading ? "重新拉取" : nil
                ) {
                    Task { await refreshActiveSegment() }
                }
            } else if visibleModels.isEmpty {
                SkillsEmptyStateCard(
                    icon: "magnifyingglass",
                    title: "无匹配的模型",
                    subtitle: selectedModelHarness == "all"
                        ? "请更换关键词搜索模型名称、ID、提供方或推理强度。"
                        : "当前「\(HubTheme.harnessTitle(selectedModelHarness))」下暂无匹配模型，可切换至「全部」或下拉刷新探测。"
                )
            } else {
                LazyVGrid(
                    columns: horizontalSizeClass == .regular
                        ? [GridItem(.adaptive(minimum: 340), spacing: 12, alignment: .top)]
                        : [GridItem(.flexible(), spacing: 10, alignment: .top)],
                    spacing: 10
                ) {
                    ForEach(visibleModels) { model in
                        ModelCatalogCardView(model: model) {
                            UIPasteboard.general.string = model.id
                            coordinator.triggerHaptic(.light)
                            coordinator.showToast("已复制模型 ID：\(model.id)")
                        }
                    }
                }
            }
        }
    }
}

// MARK: - Skill Detail Sheet

public struct SkillDetailSheet: View {
    @ObservedObject public var coordinator: AppCoordinator
    public let skill: HubSkillRow

    @Environment(\.dismiss) private var dismiss
    @State private var detail: HubSkillDetail? = nil
    @State private var isLoading: Bool = true
    @State private var errorMessage: String? = nil
    @State private var linkingRoot: String? = nil
    @State private var selectedCopyIndex: Int = 0

    private static let linkTargets: [(root: String, label: String)] = [
        ("antigravity", "反重力"),
        ("copilot", "Copilot"),
        ("agents", "Agents"),
        ("codex", "Codex"),
        ("claude", "Claude"),
    ]

    public init(coordinator: AppCoordinator, skill: HubSkillRow) {
        self.coordinator = coordinator
        self.skill = skill
    }

    private var activeSkill: HubSkillRow {
        detail?.skill ?? skill
    }

    private var isSameStatus: Bool {
        activeSkill.status == "same"
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    skillOverviewHeaderCard
                    mountSymlinkSection

                    if isLoading && detail == nil {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("正在读取各端副本、差异与 SKILL.md…")
                                .font(.system(size: 13))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 28)
                    } else if let errorMessage, detail == nil {
                        SkillsEmptyStateCard(
                            icon: "exclamationmark.triangle",
                            title: "加载技能详情失败",
                            subtitle: errorMessage,
                            actionTitle: "重试"
                        ) {
                            Task { await loadDetail() }
                        }
                    } else if let detail {
                        copiesSection(detail.copies)

                        if !detail.diff.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            unifiedDiffSection(detail.diff)
                        }

                        skillMarkdownSection(detail.copies)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 30)
            }
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle(activeSkill.folder)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Task { await loadDetail() }
                    } label: {
                        if isLoading {
                            ProgressView()
                                .controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 13.5, weight: .semibold))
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
                await loadDetail()
            }
        }
    }

    private func loadDetail() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            let loaded = try await coordinator.fetchSkillDetail(folder: skill.folder)
            detail = loaded
            if selectedCopyIndex >= loaded.copies.count {
                selectedCopyIndex = 0
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func performLink(targetRoot: String) async {
        guard isSameStatus, linkingRoot == nil else { return }
        linkingRoot = targetRoot
        defer { linkingRoot = nil }
        let ok = await coordinator.linkSkill(folder: activeSkill.folder, targetRoot: targetRoot)
        if ok {
            await loadDetail()
        }
    }

    // MARK: Detail Sub-sections

    @ViewBuilder
    private var skillOverviewHeaderCard: some View {
        let isDiverged = activeSkill.status == "diverged"

        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(activeSkill.name)
                        .font(.system(size: 16.5, weight: .bold))
                        .foregroundStyle(HubTheme.textPrimary)
                    if activeSkill.name != activeSkill.folder {
                        Text(activeSkill.folder)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(HubTheme.textSecondary)
                    }
                }
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    HubPillTag(
                        isDiverged ? "已分叉" : "一致",
                        color: isDiverged ? HubTheme.danger : HubTheme.ok
                    )
                    if activeSkill.physicalDuplicate {
                        HubPillTag("物理重复", color: HubTheme.warn, icon: "doc.on.doc.fill")
                    }
                }
            }

            if !activeSkill.description.isEmpty {
                Text(activeSkill.description)
                    .font(.system(size: 13))
                    .foregroundStyle(HubTheme.textSecondary)
            }

            if !activeSkill.canonicalPath.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    HStack {
                        Text("规范路径 (Canonical Path)")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(HubTheme.textTertiary)
                        Spacer()
                        Button {
                            UIPasteboard.general.string = activeSkill.canonicalPath
                            coordinator.triggerHaptic(.light)
                            coordinator.showToast("已复制规范路径")
                        } label: {
                            Label("复制", systemImage: "doc.on.doc")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(HubTheme.accent)
                        }
                    }

                    Text(activeSkill.canonicalPath)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(HubTheme.textPrimary)
                        .textSelection(.enabled)
                }
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(HubTheme.surfaceElevated)
                )
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }

    @ViewBuilder
    private var mountSymlinkSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "link.badge.plus")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(HubTheme.accent)
                Text("一键软链挂载 (Mount Symlink)")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
            }

            if !isSameStatus {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.shield.fill")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(HubTheme.danger)
                    Text("跨端红线保护：该技能处于已分叉 (diverged) 状态，已禁用一键软链挂载，严禁自动覆盖合并。请先人工核对下方差异并在各端独立维护。")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(HubTheme.danger)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(HubTheme.danger.opacity(0.11))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(HubTheme.danger.opacity(0.32), lineWidth: 1)
                        )
                )
            }

            LazyVGrid(
                columns: [
                    GridItem(.adaptive(minimum: 112), spacing: 8),
                ],
                spacing: 8
            ) {
                ForEach(Self.linkTargets, id: \.root) { target in
                    let presence = activeSkill.presence[target.root]
                    let installed = presence?.installed == true
                    let isSymlink = presence?.symlink == true
                    let isBusy = linkingRoot == target.root
                    let canTap = isSameStatus && !installed && linkingRoot == nil

                    Button {
                        Task { await performLink(targetRoot: target.root) }
                    } label: {
                        HStack(spacing: 5) {
                            if isBusy {
                                ProgressView()
                                    .controlSize(.mini)
                            } else if installed {
                                Image(systemName: isSymlink ? "link.circle.fill" : "checkmark.circle.fill")
                                    .font(.system(size: 12, weight: .semibold))
                            } else {
                                Image(systemName: "plus.circle.fill")
                                    .font(.system(size: 12, weight: .semibold))
                            }

                            Text(installed ? "\(target.label) 已装" : "挂载 \(target.label)")
                                .font(.system(size: 12, weight: .semibold))
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 9)
                        .foregroundStyle(
                            installed
                                ? HubTheme.ok
                                : (isSameStatus ? HubTheme.accent : HubTheme.textTertiary)
                        )
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(
                                    installed
                                        ? HubTheme.ok.opacity(0.12)
                                        : (isSameStatus ? HubTheme.accent.opacity(0.13) : HubTheme.surfaceSubtle)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .stroke(
                                            installed
                                                ? HubTheme.ok.opacity(0.30)
                                                : (isSameStatus ? HubTheme.accent.opacity(0.35) : HubTheme.border),
                                            lineWidth: 1
                                        )
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(!canTap)
                    .opacity((!installed && !isSameStatus) ? 0.55 : 1.0)
                }
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }

    @ViewBuilder
    private func copiesSection(_ copies: [HubSkillCopy]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "folder.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(HubTheme.harnessColor("codex"))
                Text("各端目录副本 (\(copies.count))")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
            }

            if copies.isEmpty {
                Text("未检测到本地副本记录")
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.textSecondary)
            } else {
                VStack(spacing: 8) {
                    ForEach(copies) { copy in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                HubPillTag(copy.root, color: HubTheme.harnessColor(copy.root))
                                HubPillTag(
                                    copy.symlink ? "软链接" : "实体目录",
                                    color: copy.symlink ? HubTheme.ok : HubTheme.textSecondary,
                                    icon: copy.symlink ? "link" : "folder"
                                )
                                Spacer(minLength: 4)
                                if !copy.sha256Short.isEmpty {
                                    Text("#\(copy.sha256Short)")
                                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(HubTheme.textSecondary)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Capsule().fill(HubTheme.surfaceSubtle))
                                }
                            }

                            if !copy.entryPath.isEmpty {
                                Text(copy.entryPath)
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(HubTheme.textSecondary)
                                    .textSelection(.enabled)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(HubTheme.surfaceElevated)
                        )
                    }
                }
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }

    @ViewBuilder
    private func unifiedDiffSection(_ rawDiff: String) -> some View {
        let parsedEntries = UnifiedDiffParser.parse(rawDiff)
        let totalAdd = parsedEntries.reduce(0) { $0 + $1.additions }
        let totalDel = parsedEntries.reduce(0) { $0 + $1.deletions }

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "arrow.left.arrow.right.square.fill")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(HubTheme.warn)
                Text("版本差异 (Unified Diff)")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                Spacer(minLength: 4)
                if totalAdd > 0 {
                    HubPillTag("+\(totalAdd)", color: HubTheme.ok)
                }
                if totalDel > 0 {
                    HubPillTag("-\(totalDel)", color: HubTheme.danger)
                }
                Button {
                    UIPasteboard.general.string = rawDiff
                    coordinator.triggerHaptic(.light)
                    coordinator.showToast("已复制 Unified Diff")
                } label: {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(HubTheme.accent)
                }
            }

            if !parsedEntries.isEmpty {
                VStack(spacing: 10) {
                    ForEach(parsedEntries) { entry in
                        SkillUnifiedDiffCard(entry: entry)
                    }
                }
            } else {
                ScrollView(.horizontal, showsIndicators: true) {
                    Text(rawDiff)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(Color(white: 0.9))
                        .textSelection(.enabled)
                        .padding(12)
                }
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(HubTheme.codeBackground)
                )
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }

    @ViewBuilder
    private func skillMarkdownSection(_ copies: [HubSkillCopy]) -> some View {
        let copiesWithContent = copies.filter { !$0.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "doc.richtext.fill")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(HubTheme.accent)
                Text("SKILL.md 说明文档")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                Spacer()
                if copiesWithContent.indices.contains(selectedCopyIndex) {
                    HubPillTag(copiesWithContent[selectedCopyIndex].root, color: HubTheme.harnessColor(copiesWithContent[selectedCopyIndex].root))
                }
            }

            if copiesWithContent.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(copiesWithContent.enumerated()), id: \.element.id) { idx, copy in
                            let isActive = idx == selectedCopyIndex
                            Button {
                                coordinator.triggerHaptic(.light)
                                selectedCopyIndex = idx
                            } label: {
                                Text(copy.root + (copy.sha256Short.isEmpty ? "" : " #\(copy.sha256Short.prefix(6))"))
                                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(isActive ? Color.white : HubTheme.textSecondary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(
                                        Capsule()
                                            .fill(isActive ? HubTheme.accent : HubTheme.surfaceElevated)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }

            if let activeCopy = copiesWithContent.indices.contains(selectedCopyIndex)
                ? copiesWithContent[selectedCopyIndex]
                : copiesWithContent.first {
                RichMarkdownView(
                    text: activeCopy.content,
                    sourceLabel: "\(activeSkill.folder)/SKILL.md",
                    messageId: "skill-\(activeSkill.folder)-\(activeCopy.root)",
                    allowPartialQuote: false,
                    loadImage: { path in
                        await coordinator.loadAuthenticatedMediaData(path: path)
                    }
                )
            } else {
                Text("该技能目录未包含可读的 SKILL.md 内容。")
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.textSecondary)
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }
}

// MARK: - Private Subviews for Skills & Models

private struct SkillsConnectionStatusPill: View {
    @ObservedObject var coordinator: AppCoordinator

    private var dotColor: Color {
        if coordinator.isOfflineFallback { return HubTheme.warn }
        if !coordinator.authenticated { return HubTheme.danger }
        return coordinator.sseConnected ? HubTheme.ok : HubTheme.accent
    }

    var body: some View {
        Button {
            coordinator.triggerHaptic(.light)
            coordinator.showControlSheet = true
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 7, height: 7)
                Text(coordinator.statusCapsuleText)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                Capsule()
                    .fill(HubTheme.surfaceElevated)
                    .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
            )
            .frame(maxWidth: 124, alignment: .leading)
        }
    }
}

private struct SkillsSummaryStatPill: View {
    let label: String
    let value: Int
    let color: Color

    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
            Text(label)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(HubTheme.textSecondary)
            Text("\(value)")
                .font(.system(size: 13, weight: .bold).monospacedDigit())
                .foregroundStyle(HubTheme.textPrimary)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            Capsule()
                .fill(HubTheme.surface)
                .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
        )
    }
}

private struct SkillMatrixRowCard: View {
    let skill: HubSkillRow

    private static let fourHarnessColumns: [(key: String, label: String, colorKey: String)] = [
        ("agents", "Agents", "codex"),
        ("openclaw", "Claw", "openclaw"),
        ("copilot", "Copilot", "copilot"),
        ("antigravity", "反重力", "antigravity"),
    ]

    private var isDiverged: Bool {
        skill.status == "diverged"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(skill.name)
                        .font(.system(size: 14.5, weight: .bold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .lineLimit(1)

                    if skill.folder != skill.name {
                        Text(skill.folder)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(HubTheme.textTertiary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 6)

                HStack(spacing: 5) {
                    if skill.physicalDuplicate {
                        HubPillTag("物理重复", color: HubTheme.warn, icon: "doc.on.doc.fill")
                    }
                    HubPillTag(
                        isDiverged ? "已分叉" : "一致",
                        color: isDiverged ? HubTheme.danger : HubTheme.ok
                    )
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(HubTheme.textTertiary)
                }
            }

            Text(skill.description.isEmpty ? "暂无技能描述" : skill.description)
                .font(.system(size: 12.5))
                .foregroundStyle(skill.description.isEmpty ? HubTheme.textTertiary : HubTheme.textSecondary)
                .lineLimit(2)

            // 4-Harness Presence Dot Row
            ViewThatFits(in: .horizontal) {
                presenceDotsRow
                ScrollView(.horizontal, showsIndicators: false) {
                    presenceDotsRow
                }
            }
        }
        .padding(13)
        .background(
            RoundedRectangle(cornerRadius: 15, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 15, style: .continuous)
                        .stroke(isDiverged ? HubTheme.danger.opacity(0.32) : HubTheme.border, lineWidth: 1)
                )
        )
    }

    private var presenceDotsRow: some View {
        HStack(spacing: 5) {
            ForEach(Self.fourHarnessColumns, id: \.key) { col in
                let presence = skill.presence[col.key]
                let installed = presence?.installed == true
                let isSymlink = presence?.symlink == true
                let tint = HubTheme.harnessColor(col.colorKey)

                HStack(spacing: 4) {
                    if installed {
                        Circle()
                            .fill(tint)
                            .frame(width: 7, height: 7)
                    } else {
                        Circle()
                            .stroke(HubTheme.textTertiary.opacity(0.75), lineWidth: 1.3)
                            .frame(width: 7, height: 7)
                    }

                    Text(col.label)
                        .font(.system(size: 11, weight: installed ? .semibold : .regular))
                        .foregroundStyle(installed ? HubTheme.textPrimary : HubTheme.textTertiary)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)

                    if installed && isSymlink {
                        Image(systemName: "link")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(tint)
                    }
                }
                .padding(.horizontal, 6.5)
                .padding(.vertical, 4)
                .background(
                    Capsule()
                        .fill(installed ? tint.opacity(0.11) : HubTheme.surfaceSubtle)
                )
            }
            Spacer(minLength: 0)
        }
    }
}

private struct SkillUnifiedDiffCard: View {
    let entry: DiffFileEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "doc.text")
                    .font(.system(size: 11))
                    .foregroundStyle(Color(white: 0.72))
                Text(entry.path)
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Color(white: 0.92))
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 6)
                if entry.additions > 0 {
                    Text("+\(entry.additions)")
                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                        .foregroundStyle(Color(red: 0.45, green: 0.94, blue: 0.65))
                }
                if entry.deletions > 0 {
                    Text("-\(entry.deletions)")
                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                        .foregroundStyle(Color(red: 1.0, green: 0.56, blue: 0.56))
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(Color.white.opacity(0.06))

            ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(entry.lines) { line in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            if line.oldLineNumber != nil || line.newLineNumber != nil {
                                Text(lineNumberText(old: line.oldLineNumber, new: line.newLineNumber))
                                    .font(.system(size: 10, design: .monospaced).monospacedDigit())
                                    .foregroundStyle(Color(white: 0.50))
                                    .frame(width: 48, alignment: .trailing)
                            }
                            Text(line.text.isEmpty ? " " : line.text)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(diffLineForeground(line.kind))
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 2)
                        .background(diffLineBackground(line.kind))
                    }
                }
                .padding(.vertical, 6)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(HubTheme.codeBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(HubTheme.border, lineWidth: 1)
        )
    }

    private func lineNumberText(old: Int?, new: Int?) -> String {
        let o = old.map(String.init) ?? ""
        let n = new.map(String.init) ?? ""
        return "\(o) \(n)"
    }

    private func diffLineForeground(_ kind: DiffLineKind) -> Color {
        switch kind {
        case .added:
            return Color(red: 0.45, green: 0.94, blue: 0.65)
        case .removed:
            return Color(red: 1.0, green: 0.56, blue: 0.56)
        case .hunkHeader:
            return Color(red: 0.48, green: 0.78, blue: 1.0)
        case .meta:
            return Color(white: 0.62)
        case .context:
            return Color(white: 0.88)
        }
    }

    private func diffLineBackground(_ kind: DiffLineKind) -> Color {
        switch kind {
        case .added:
            return HubTheme.ok.opacity(0.18)
        case .removed:
            return HubTheme.danger.opacity(0.18)
        case .hunkHeader:
            return HubTheme.accent.opacity(0.16)
        case .meta, .context:
            return .clear
        }
    }
}

private struct ModelCatalogCardView: View {
    let model: HubModelOption
    let onCopyId: () -> Void

    private var hasPricing: Bool {
        model.inputPrice != nil || model.outputPrice != nil
    }

    var body: some View {
        let displayTitle = HubTheme.cleanModelDisplayLabel(model.id, options: [model])
        VStack(alignment: .leading, spacing: 9) {
            // Clean Display Name + Copyable Raw ID + Family/Deprecated
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(displayTitle)
                        .font(.system(size: 14.5, weight: .bold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    Button(action: onCopyId) {
                        HStack(spacing: 4) {
                            Text(model.id)
                                .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(HubTheme.textSecondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .frame(minWidth: 0)
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 10))
                                .foregroundStyle(HubTheme.textTertiary)
                                .fixedSize()
                        }
                    }
                    .buttonStyle(.plain)
                }
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .trailing, spacing: 4) {
                    if !model.family.isEmpty {
                        HubPillTag(model.family, color: HubTheme.accent)
                    } else if !model.provider.isEmpty {
                        HubPillTag(model.provider, color: HubTheme.harnessColor(model.provider))
                    }

                    if model.deprecated {
                        HubPillTag("已弃用", color: HubTheme.danger, icon: "exclamationmark.triangle.fill")
                    }
                }
            }

            // Harnesses Exposing This Model (flow-wrapped so badges never overflow card border)
            if !model.harnesses.isEmpty {
                HubFlowLayout(horizontalSpacing: 6, verticalSpacing: 5) {
                    ForEach(model.harnesses, id: \.self) { harness in
                        HubHarnessBadge(harness, compact: true)
                    }
                }
            }

            // Context Window, Max Output & Quota (flow-wrapped for narrow screens)
            HubFlowLayout(horizontalSpacing: 8, verticalSpacing: 5) {
                modelSpecChip(title: "上下文", value: HubTheme.formatTokens(model.contextWindow), icon: "arrow.left.and.right")
                modelSpecChip(title: "最大输出", value: HubTheme.formatTokens(model.maxOutputTokens), icon: "text.alignleft")
                if !model.quotaText.isEmpty {
                    HubPillTag(model.quotaText, color: HubTheme.warn)
                }
            }

            // Capability Badges + Provider/Group (flow-wrapped)
            if model.supportsVision || model.supportsToolCalls != nil || (!model.provider.isEmpty && !model.family.isEmpty && model.provider.lowercased() != model.family.lowercased()) || !model.group.isEmpty {
                HubFlowLayout(horizontalSpacing: 6, verticalSpacing: 5) {
                    if model.supportsVision {
                        HubPillTag("Vision", color: HubTheme.ok, icon: "eye.fill")
                    }
                    if let supportsTools = model.supportsToolCalls {
                        HubPillTag(
                            supportsTools ? "Tools" : "无 Tools",
                            color: supportsTools ? HubTheme.accent : HubTheme.textTertiary,
                            icon: supportsTools ? "wrench.and.screwdriver.fill" : "wrench"
                        )
                    }
                    if !model.provider.isEmpty && !model.family.isEmpty && model.provider.lowercased() != model.family.lowercased() {
                        HubPillTag(model.provider, color: HubTheme.textSecondary)
                    }
                    if !model.group.isEmpty {
                        HubPillTag(model.group, color: HubTheme.textSecondary)
                    }
                }
            }

            // Supported Reasoning Efforts Chips
            if !model.efforts.isEmpty {
                HubFlowLayout(horizontalSpacing: 6, verticalSpacing: 5) {
                    Text("推理强度")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(HubTheme.textTertiary)
                        .padding(.vertical, 2.5)
                    ForEach(model.efforts, id: \.self) { effort in
                        Text(effort)
                            .font(.system(size: 11, weight: .semibold, design: .monospaced))
                            .foregroundStyle(effortColor(effort))
                            .lineLimit(1)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2.5)
                            .background(Capsule().fill(effortColor(effort).opacity(0.13)))
                    }
                }
            }

            // Token Prices
            if hasPricing {
                Divider()
                    .overlay(HubTheme.border)
                HubFlowLayout(horizontalSpacing: 12, verticalSpacing: 4) {
                    if let inputPrice = model.inputPrice {
                        HStack(spacing: 4) {
                            Text("输入")
                                .font(.system(size: 11))
                                .foregroundStyle(HubTheme.textTertiary)
                            Text("$\(formatTokenPrice(inputPrice)) / 1M")
                                .font(.system(size: 11.5, weight: .semibold, design: .monospaced).monospacedDigit())
                                .foregroundStyle(HubTheme.textPrimary)
                        }
                    }
                    if let outputPrice = model.outputPrice {
                        HStack(spacing: 4) {
                            Text("输出")
                                .font(.system(size: 11))
                                .foregroundStyle(HubTheme.textTertiary)
                            Text("$\(formatTokenPrice(outputPrice)) / 1M")
                                .font(.system(size: 11.5, weight: .semibold, design: .monospaced).monospacedDigit())
                                .foregroundStyle(HubTheme.textPrimary)
                        }
                    }
                }
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .padding(13)
        .background(
            RoundedRectangle(cornerRadius: 15, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 15, style: .continuous)
                        .stroke(model.deprecated ? HubTheme.danger.opacity(0.32) : HubTheme.border, lineWidth: 1)
                )
        )
        .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
    }

    private func modelSpecChip(title: String, value: String, icon: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(HubTheme.textTertiary)
            Text(title)
                .font(.system(size: 11))
                .foregroundStyle(HubTheme.textSecondary)
            Text(value)
                .font(.system(size: 11.5, weight: .bold, design: .monospaced).monospacedDigit())
                .foregroundStyle(HubTheme.textPrimary)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(HubTheme.surfaceElevated)
        )
    }

    private func effortColor(_ effort: String) -> Color {
        switch effort.lowercased() {
        case "max", "xhigh":
            return HubTheme.harnessColor("antigravity")
        case "high":
            return HubTheme.accent
        case "medium":
            return HubTheme.ok
        case "low", "minimal", "none":
            return HubTheme.textSecondary
        default:
            return HubTheme.accent
        }
    }

    private func formatTokenPrice(_ price: Double) -> String {
        if price == 0 { return "0" }
        if price < 0.01 { return String(format: "%.4f", price) }
        if price < 1.0 { return String(format: "%.3f", price) }
        return String(format: "%.2f", price)
    }
}

private struct SkillsEmptyStateCard: View {
    let icon: String
    let title: String
    let subtitle: String
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 24, weight: .medium))
                .foregroundStyle(HubTheme.textTertiary)
            Text(title)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(HubTheme.textPrimary)
            Text(subtitle)
                .font(.system(size: 12.5))
                .foregroundStyle(HubTheme.textSecondary)
                .multilineTextAlignment(.center)
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .font(.system(size: 13, weight: .semibold))
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.accent)
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.vertical, 22)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }
}
#endif
