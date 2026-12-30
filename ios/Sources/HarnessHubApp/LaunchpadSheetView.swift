#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit
import UniformTypeIdentifiers

public struct LaunchpadSheetView: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @State private var promptFocused: Bool = false

    @State private var selectedHarness: String = "codex"
    @State private var titleText: String = ""
    @State private var promptComposer = HubComposerState()

    // Dynamic per-harness capability selections
    @State private var selectedCwd: String = ""
    @State private var customCwd: String = ""
    @State private var useCustomCwd: Bool = false
    @State private var selectedModel: String = ""
    @State private var selectedEffort: String = ""
    @State private var selectedPermission: String = ""
    @State private var selectedMode: String = ""
    @State private var selectedAgentId: String = ""
    @State private var selectedDeliverChannel: String = ""
    @State private var selectedContextPreset: String = "none"
    @State private var networkAccess: Bool = true

    // Attachments & assist sheets
    @State private var images: [HubImageUploadItem] = []
    @State private var showPhotoPicker = false
    @State private var showSlashAssist = false
    @State private var showMentionAssist = false
    @State private var didSeedInitialHarness = false
    @State private var voiceController = HubVoiceInputController()

    private let curatedStarters: [String: [String]] = [
        "codex": [
            "排查当前项目最近一次报错并给出修复",
            "梳理本仓库的核心模块结构与测试覆盖",
            "检查未提交改动并按主题整理验证",
        ],
        "openclaw": [
            "汇报今日定时任务的最新执行与交付状态",
            "检查网关各通道与模型路由健康状态",
            "汇总近期关键告警与待办事项",
        ],
        "copilot": [
            "启用多子代理并发审查当前仓库的潜在性能瓶颈",
            "为当前项目制定重构规划并逐步验证",
            "对比当前分支改动并补齐关键边界测试",
        ],
        "antigravity": [
            "全面分析当前项目架构并生成实施计划文档",
            "启用蜂群模式并行审查各核心模块的边界风险",
            "检查最近一次配置改动的兼容性并给出验证步骤",
        ],
        "muse": [
            "联网深度追踪今日 AI 算力与半导体板块异动并生成研报",
            "结合脱敏风险摘要诊断集中度与回撤敞口并生成交互看板",
            "创建每日自动刷新的全球宏观流动性与核心资产监控看板",
        ],
        "claude": [
            "检查当前 Windows 工作目录的 Git 状态与近期修改并汇总重点",
            "在 Windows 本机排查当前项目依赖、运行进程与日志异常",
            "制定实施计划并直接在 Windows 工程目录完成改动与测试验收",
        ],
        "claude-mac": [
            "检查当前 Mac 工作目录的 Git 状态与近期修改并汇总重点",
            "在本机运行相关测试并定位修复失败原因",
            "先给出简明实施计划，确认后再推进代码修改与验收",
        ],
        "gemini": [
            "联网梳理今日科技与 AI 行业最值得关注的核心动态",
            "用结构化表格对比多方案优缺点并给出可落地建议",
            "围绕指定主题做深度联网调研并附来源摘要",
        ],
    ]

    private let museContextPresets: [(id: String, label: String)] = [
        ("none", "纯联网研究（不附带本地上下文）"),
        ("portfolio_risk", "附带脱敏风险持仓权重摘要"),
        ("workspace_readme", "附带所选本地工程概览"),
    ]

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    private var descriptor: HubHarnessDescriptor? {
        coordinator.capabilities[selectedHarness]
    }

    private var models: [HubModelOption] {
        HubSessionDisplayHelper.modelOptions(for: selectedHarness, coordinator: coordinator)
    }

    private var efforts: [String] {
        let modelId = selectedModel.isEmpty ? (descriptor?.defaultModel ?? "") : selectedModel
        return HubSessionDisplayHelper.effortOptions(for: selectedHarness, modelId: modelId, coordinator: coordinator)
    }

    private var permissions: [(id: String, label: String)] {
        HubSessionDisplayHelper.permissionOptions(for: selectedHarness, descriptor: descriptor)
    }

    private var modes: [(id: String, label: String)] {
        HubSessionDisplayHelper.modeOptions(for: selectedHarness, descriptor: descriptor)
    }

    private var availableWorkspaces: [HubWorkspaceOption] {
        let base: [HubWorkspaceOption]
        if selectedHarness == "codex" && !coordinator.codexProjects.isEmpty {
            var seen = Set<String>()
            base = (coordinator.codexProjects + coordinator.workspaces).filter {
                !$0.path.isEmpty && !$0.path.hasPrefix("__") && seen.insert($0.path).inserted
            }
        } else {
            base = coordinator.workspaces.filter { !$0.path.isEmpty && !$0.path.hasPrefix("__") }
        }

        if selectedHarness == "claude" {
            let winOnly = base.filter { $0.path.contains("\\") || ($0.path.count >= 2 && $0.path.dropFirst().hasPrefix(":")) }
            return winOnly.isEmpty ? base : winOnly
        }
        return base
    }

    private var effectiveCwd: String {
        if selectedHarness == "openclaw" {
            return coordinator.openclawAgents.first(where: { $0.id == selectedAgentId })?.workspace ?? ""
        }
        if selectedHarness == "gemini" {
            return ""
        }
        if selectedHarness == "muse" && selectedContextPreset != "workspace_readme" {
            return ""
        }
        if useCustomCwd {
            return customCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return selectedCwd == "__general__" ? "__general__" : selectedCwd
    }

    private var supportsImageInput: Bool {
        coordinator.capabilities[selectedHarness.lowercased()]?.supportsImageInput == true
    }

    private var openClawChannels: [HubOpenClawChannel] {
        if let ch = coordinator.capabilities["openclaw"]?.channels, !ch.isEmpty {
            return ch
        }
        return [
            HubOpenClawChannel(id: "", name: "仅同步在 OpenClaw 面板"),
        ]
    }

    private var canLaunch: Bool {
        let hasValidImages = supportsImageInput && !images.isEmpty
        return (promptComposer.hasText || hasValidImages) && !coordinator.isSendingTurn
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                HubTheme.canvas.ignoresSafeArea()

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        engineSelectorSection
                        titleInputSection
                        capabilityControlsSection
                        quickStartersSection
                        promptEditorSection
                    }
                    .padding(.horizontal, 14)
                    .padding(.top, 10)
                    .padding(.bottom, 24)
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .safeAreaInset(edge: .bottom) {
                LaunchpadFooterBar(
                    composer: promptComposer,
                    harness: selectedHarness,
                    hasImages: supportsImageInput && !images.isEmpty,
                    isSending: coordinator.isSendingTurn,
                    onSubmit: { Task { await submitLaunch() } }
                )
            }
            .navigationTitle("新开会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        coordinator.showLaunchpadSheet = false
                        dismiss()
                    }
                }
            }
            .onAppear {
                if !didSeedInitialHarness {
                    didSeedInitialHarness = true
                    let initial = coordinator.launchpadInitialHarness.lowercased()
                    selectedHarness = HubSessionDisplayHelper.allHarnesses.contains(initial) ? initial : "codex"
                    applyDefaults(for: selectedHarness)
                }
            }
            .onDisappear {
                voiceController.stopSilentlyIfNeeded()
            }
            .task(id: selectedHarness) {
                await coordinator.ensureModelsLoaded(for: selectedHarness)
                if selectedModel.isEmpty && (selectedHarness == "copilot" || selectedHarness == "antigravity" || selectedHarness == "gemini") {
                    applyDefaults(for: selectedHarness)
                }
            }
            .onChange(of: selectedHarness) { _, next in
                applyDefaults(for: next)
            }
            .onChange(of: selectedModel) { _, _ in
                syncEffortAfterModelChange()
            }
            .onChange(of: coordinator.workspaces.count) { _, _ in
                if selectedCwd.isEmpty && !useCustomCwd, let firstWs = availableWorkspaces.first {
                    selectedCwd = firstWs.path
                }
            }
            .sheet(isPresented: $showPhotoPicker) {
                let remaining = max(1, HubComposerImageProcessor.maxImages - images.count)
                HubNativePhotoPickerSheet(maxSelectionCount: remaining) { rawDatas in
                    guard supportsImageInput else {
                        coordinator.showToast("当前引擎不支持图片输入", isError: true)
                        return
                    }
                    guard !rawDatas.isEmpty else { return }
                    Task {
                        let res = await HubComposerImageProcessor.loadItems(from: rawDatas, existingCount: images.count)
                        if !res.items.isEmpty {
                            images.append(contentsOf: res.items)
                            coordinator.triggerHaptic(.light)
                        }
                        if res.skippedCount > 0 {
                            coordinator.showToast("已跳过 \(res.skippedCount) 张超限或无法读取的图片", isError: true)
                        }
                    }
                }
            }
            .sheet(isPresented: $showSlashAssist) {
                ComposerSlashAssistSheet(
                    coordinator: coordinator,
                    harness: selectedHarness,
                    isChat: false,
                    isRunning: false
                ) { cmd in
                    applySlashCommand(cmd)
                    showSlashAssist = false
                }
            }
            .sheet(isPresented: $showMentionAssist) {
                ComposerMentionAssistSheet(
                    coordinator: coordinator,
                    harness: selectedHarness,
                    cwd: effectiveCwd
                ) { item in
                    insertIntoPrompt(item.insertText)
                    showMentionAssist = false
                }
            }
        }
    }

    // MARK: 7-Engine Selector

    private var engineSelectorSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("选择执行引擎")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textSecondary)
                Spacer()
                if let active = descriptor {
                    Text(active.label)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(HubTheme.harnessColor(selectedHarness))
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(HubSessionDisplayHelper.allHarnesses, id: \.self) { h in
                        engineCard(h)
                    }
                }
                .padding(.vertical, 2)
            }
        }
    }

    private func engineCard(_ harness: String) -> some View {
        let isSelected = selectedHarness == harness
        let brand = HubTheme.harnessColor(harness)
        let isOnline = HubSessionDisplayHelper.isHarnessOnline(harness, coordinator: coordinator)
        let quotaBadge = coordinator.subscriptionsSnapshot?.harnessBadges[harness]

        return Button {
            coordinator.triggerHaptic(.light)
            selectedHarness = harness
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: HubTheme.harnessIcon(harness))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(isSelected ? .white : brand)
                        .frame(width: 24, height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(isSelected ? brand : brand.opacity(0.16))
                        )
                    Spacer(minLength: 4)
                    Circle()
                        .fill(isOnline ? HubTheme.ok : HubTheme.danger)
                        .frame(width: 7, height: 7)
                }

                Text(HubTheme.harnessShortTitle(harness))
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)

                if let badge = quotaBadge, !badge.text.isEmpty {
                    let qColor = badge.pct != nil
                        ? HubTheme.quotaColor(pct: badge.pct)
                        : HubTheme.statusToneColor(badge.tone)
                    Text(badge.text)
                        .font(.system(size: 10, weight: .semibold).monospacedDigit())
                        .foregroundStyle(qColor)
                        .lineLimit(1)
                        .minimumScaleFactor(0.78)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(qColor.opacity(0.14)))
                } else {
                    Text(isOnline ? "在线" : "离线")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(isOnline ? HubTheme.textTertiary : HubTheme.danger)
                        .lineLimit(1)
                }
            }
            .padding(10)
            .frame(width: 108, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .fill(isSelected ? brand.opacity(0.14) : HubTheme.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                            .stroke(isSelected ? brand : HubTheme.border, lineWidth: isSelected ? 1.5 : 1)
                    )
            )
            .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    // MARK: Optional Title

    private var titleInputSection: some View {
        TextField("会话标题（可选，留空自动生成）", text: $titleText)
            .font(.system(size: 14))
            .foregroundStyle(HubTheme.textPrimary)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(HubTheme.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(HubTheme.border, lineWidth: 1)
                    )
            )
    }

    // MARK: Dynamic Per-Harness Capability Controls

    private var capabilityControlsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("引擎参数配置")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 4)
                engineEnvironmentTag
            }

            VStack(spacing: 9) {
                switch selectedHarness {
                case "codex":
                    workspacePickerRow(label: "项目归属", includeGeneralOption: false)
                    modelPickerRow(label: "模型", allowDefault: true, showQuotaAnnotation: false, groupByProvider: false, groupByModelGroup: false)
                    effortPickerRow(label: "推理强度", emptyLabel: "跟随模型默认")
                    modePickerRow(label: "协作模式")
                    permissionPickerRow(label: "沙箱权限")
                    Toggle(isOn: $networkAccess) {
                        HStack(spacing: 6) {
                            Image(systemName: "network")
                                .font(.system(size: 12))
                                .foregroundStyle(HubTheme.accent)
                            Text("允许网络访问")
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(HubTheme.textPrimary)
                        }
                    }
                    .tint(HubTheme.accent)

                case "openclaw":
                    openClawAgentPickerRow
                    modelPickerRow(label: "白名单模型", allowDefault: true, defaultTitle: "沿用 Agent 默认模型", showQuotaAnnotation: false, groupByProvider: true, groupByModelGroup: false)
                    effortPickerRow(label: "思考深度", emptyLabel: "默认")
                    openClawDeliverChannelPickerRow

                case "copilot":
                    workspacePickerRow(label: "会话归属", includeGeneralOption: true)
                    modelPickerRow(label: "专属模型", allowDefault: false, showQuotaAnnotation: true, groupByProvider: false, groupByModelGroup: false)
                    effortPickerRow(label: "推理档位", emptyLabel: "由 Auto 自动决定")
                    modePickerRow(label: "执行引擎")
                    permissionPickerRow(label: "执行边界")

                case "antigravity":
                    workspacePickerRow(label: "项目归属", includeGeneralOption: false)
                    modelPickerRow(label: "专属模型与配额", allowDefault: false, showQuotaAnnotation: true, groupByProvider: false, groupByModelGroup: true)
                    effortPickerRow(label: "思考档位", emptyLabel: "Orchestrator 自动编排")
                    modePickerRow(label: "协作模式")
                    permissionPickerRow(label: "权限模式")

                case "muse":
                    modePickerRow(label: "任务形态")
                    museContextPickerRow
                    if selectedContextPreset == "workspace_readme" {
                        workspacePickerRow(label: "参考目录", includeGeneralOption: false)
                    }

                case "claude":
                    workspacePickerRow(label: "Windows 目录", includeGeneralOption: false)
                    modelPickerRow(label: "模型", allowDefault: true, showQuotaAnnotation: false, groupByProvider: false, groupByModelGroup: false)
                    effortPickerRow(label: "思考档位", emptyLabel: "默认")
                    permissionPickerRow(label: "权限模式")

                case "claude-mac":
                    workspacePickerRow(label: "工作目录", includeGeneralOption: false)
                    modelPickerRow(label: "模型", allowDefault: true, showQuotaAnnotation: false, groupByProvider: false, groupByModelGroup: false)
                    effortPickerRow(label: "思考档位", emptyLabel: "默认")
                    permissionPickerRow(label: "权限模式")

                case "gemini":
                    modelPickerRow(label: "模式 / 模型", allowDefault: false, showQuotaAnnotation: false, groupByProvider: false, groupByModelGroup: false)

                default:
                    workspacePickerRow(label: "工作目录", includeGeneralOption: true)
                    modelPickerRow(label: "模型", allowDefault: true, showQuotaAnnotation: false, groupByProvider: false, groupByModelGroup: false)
                }
            }
            .padding(12)
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(HubTheme.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(HubTheme.border, lineWidth: 1)
                    )
            )
        }
    }

    @ViewBuilder
    private var engineEnvironmentTag: some View {
        switch selectedHarness {
        case "muse":
            HubPillTag("云端 · muse.ai", color: HubTheme.harnessColor("muse"), icon: "cloud.fill")
        case "gemini":
            HubPillTag("Mac 桌面 · Gemini.app", color: HubTheme.harnessColor("gemini"), icon: "sparkle")
        case "claude":
            HubPillTag("Windows 远程终端", color: HubTheme.harnessColor("claude"), icon: "desktopcomputer")
        case "claude-mac":
            HubPillTag("Mac 本机 CLI", color: HubTheme.harnessColor("claude-mac"), icon: "laptopcomputer")
        case "openclaw":
            if let ag = coordinator.openclawAgents.first(where: { $0.id == selectedAgentId }), !ag.workspace.isEmpty {
                let leaf = (ag.workspace as NSString).lastPathComponent
                HubPillTag("绑定目录 · \(leaf.isEmpty ? ag.workspace : leaf)", color: HubTheme.harnessColor("openclaw"), icon: "folder")
            }
        default:
            EmptyView()
        }
    }

    private func workspacePickerRow(label: String, includeGeneralOption: Bool) -> some View {
        let workspaces = availableWorkspaces
        let currentDisplay: String = {
            if useCustomCwd { return customCwd.isEmpty ? "自定义路径…" : customCwd }
            if selectedCwd == "__general__" { return "通用对话（无项目绑定）" }
            if let found = workspaces.first(where: { $0.path == selectedCwd }) {
                return found.name
            }
            return selectedCwd.isEmpty ? "未选择目录" : (selectedCwd as NSString).lastPathComponent
        }()

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(label)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 8)
                Menu {
                    if includeGeneralOption {
                        Button {
                            useCustomCwd = false
                            selectedCwd = "__general__"
                        } label: {
                            if !useCustomCwd && selectedCwd == "__general__" {
                                Label("通用对话（无项目绑定）", systemImage: "checkmark")
                            } else {
                                Text("通用对话（无项目绑定）")
                            }
                        }
                    }

                    ForEach(workspaces) { ws in
                        Button {
                            useCustomCwd = false
                            selectedCwd = ws.path
                        } label: {
                            if !useCustomCwd && selectedCwd == ws.path {
                                Label(ws.name, systemImage: "checkmark")
                            } else {
                                Text(ws.name)
                            }
                        }
                    }

                    Divider()

                    Button {
                        useCustomCwd = true
                    } label: {
                        Label("手动输入路径…", systemImage: useCustomCwd ? "checkmark" : "pencil")
                    }
                } label: {
                    pickerValueBadge(currentDisplay)
                }
            }

            if useCustomCwd {
                TextField(selectedHarness == "claude" ? "输入 Windows 工作目录路径…" : "输入本地工程绝对路径…", text: $customCwd)
                    .font(.system(size: 12.5, design: .monospaced))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(HubTheme.surfaceElevated)
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(HubTheme.border, lineWidth: 1)
                            )
                    )
            }
        }
    }

    private var openClawAgentPickerRow: some View {
        let agents = coordinator.openclawAgents
        let interactive = agents.filter { !$0.isInternal }
        let internalOnly = agents.filter { $0.isInternal }
        let current = agents.first(where: { $0.id == selectedAgentId })

        return HStack(spacing: 8) {
            Text("专职 Agent")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(HubTheme.textSecondary)
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: 8)
            Menu {
                if !interactive.isEmpty {
                    Section("主力交互 Agent") {
                        ForEach(interactive) { ag in
                            Button {
                                selectedAgentId = ag.id
                                if !ag.defaultThinking.isEmpty {
                                    selectedEffort = ag.defaultThinking
                                }
                            } label: {
                                if selectedAgentId == ag.id {
                                    Label(ag.name, systemImage: "checkmark")
                                } else {
                                    Text(ag.name)
                                }
                            }
                        }
                    }
                }
                if !internalOnly.isEmpty {
                    Section("内部节点") {
                        ForEach(internalOnly) { ag in
                            Button {
                                selectedAgentId = ag.id
                            } label: {
                                if selectedAgentId == ag.id {
                                    Label(ag.name, systemImage: "checkmark")
                                } else {
                                    Text(ag.name)
                                }
                            }
                        }
                    }
                }
                if agents.isEmpty {
                    Button("main") { selectedAgentId = "main" }
                }
            } label: {
                pickerValueBadge(current?.name ?? (selectedAgentId.isEmpty ? "main" : selectedAgentId))
            }
        }
    }

    private func modelPickerRow(
        label: String,
        allowDefault: Bool,
        defaultTitle: String? = nil,
        showQuotaAnnotation: Bool,
        groupByProvider: Bool,
        groupByModelGroup: Bool
    ) -> some View {
        let selectedObj = models.first(where: { $0.id == selectedModel })
        let displayName: String = {
            if let obj = selectedObj {
                return HubTheme.cleanModelDisplayLabel(obj.id, options: [obj])
            }
            if !selectedModel.isEmpty {
                return HubTheme.cleanModelDisplayLabel(selectedModel, options: models)
            }
            if let defTitle = defaultTitle { return defTitle }
            if let def = descriptor?.defaultModel, !def.isEmpty {
                return "默认 (\(HubTheme.cleanModelDisplayLabel(def, options: models)))"
            }
            return "默认模型"
        }()

        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                Text(label)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 8)
                Menu {
                    if allowDefault {
                        Button {
                            selectedModel = ""
                        } label: {
                            if selectedModel.isEmpty {
                                Label(defaultTitle ?? "跟随引擎默认", systemImage: "checkmark")
                            } else {
                                Text(defaultTitle ?? "跟随引擎默认")
                            }
                        }
                    }

                    if groupByModelGroup {
                        let grouped = groupedModels(models, keyPath: \.group, fallback: "Models")
                        ForEach(grouped, id: \.title) { section in
                            Section(section.title) {
                                ForEach(section.items) { opt in
                                    modelMenuItem(opt, showQuota: showQuotaAnnotation)
                                }
                            }
                        }
                    } else if groupByProvider {
                        let grouped = groupedModels(models, keyPath: \.provider, fallback: "Other")
                        ForEach(grouped, id: \.title) { section in
                            Section("Provider: \(section.title)") {
                                ForEach(section.items) { opt in
                                    modelMenuItem(opt, showQuota: showQuotaAnnotation)
                                }
                            }
                        }
                    } else {
                        ForEach(models) { opt in
                            modelMenuItem(opt, showQuota: showQuotaAnnotation)
                        }
                    }
                } label: {
                    pickerValueBadge(displayName)
                }
            }

            if showQuotaAnnotation, let obj = selectedObj, !obj.quotaText.isEmpty {
                HStack(spacing: 5) {
                    Image(systemName: "gauge.with.dots.needle.50percent")
                        .font(.system(size: 10.5))
                        .foregroundStyle(HubTheme.harnessColor(selectedHarness))
                    Text("配额：\(obj.quotaText)")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                }
            }
        }
    }

    private func modelMenuItem(_ opt: HubModelOption, showQuota: Bool) -> some View {
        let cleanLabel = HubTheme.cleanModelDisplayLabel(opt.id, options: [opt])
        let title = (showQuota && !opt.quotaText.isEmpty) ? "\(cleanLabel) · \(opt.quotaText)" : cleanLabel
        return Button {
            selectedModel = opt.id
        } label: {
            if selectedModel == opt.id {
                Label(title, systemImage: "checkmark")
            } else {
                Text(title)
            }
        }
    }

    private func groupedModels(
        _ list: [HubModelOption],
        keyPath: KeyPath<HubModelOption, String>,
        fallback: String
    ) -> [(title: String, items: [HubModelOption])] {
        var order: [String] = []
        var dict: [String: [HubModelOption]] = [:]
        for item in list {
            let raw = item[keyPath: keyPath].trimmingCharacters(in: .whitespacesAndNewlines)
            let key = raw.isEmpty ? fallback : raw
            if dict[key] == nil { order.append(key) }
            dict[key, default: []].append(item)
        }
        return order.map { ($0, dict[$0] ?? []) }
    }

    @ViewBuilder
    private func effortPickerRow(label: String, emptyLabel: String) -> some View {
        if !efforts.isEmpty {
            HStack(spacing: 8) {
                Text(label)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 8)
                Menu {
                    Button {
                        selectedEffort = ""
                    } label: {
                        if selectedEffort.isEmpty {
                            Label(emptyLabel, systemImage: "checkmark")
                        } else {
                            Text(emptyLabel)
                        }
                    }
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
                    pickerValueBadge(selectedEffort.isEmpty ? emptyLabel : HubSessionDisplayHelper.effortLabel(selectedEffort))
                }
            }
        }
    }

    @ViewBuilder
    private func modePickerRow(label: String) -> some View {
        if !modes.isEmpty {
            let currentLabel = modes.first(where: { $0.id == selectedMode })?.label ?? (modes.first?.label ?? "默认")
            HStack(spacing: 8) {
                Text(label)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 8)
                Menu {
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
                    pickerValueBadge(currentLabel)
                }
            }
        }
    }

    @ViewBuilder
    private func permissionPickerRow(label: String) -> some View {
        if !permissions.isEmpty {
            let currentLabel = permissions.first(where: { $0.id == selectedPermission })?.label ?? (permissions.first?.label ?? "默认")
            HStack(spacing: 8) {
                Text(label)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 8)
                Menu {
                    ForEach(permissions, id: \.id) { perm in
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
                    pickerValueBadge(currentLabel)
                }
            }
        }
    }

    private var openClawDeliverChannelPickerRow: some View {
        let channels = openClawChannels
        let currentLabel = channels.first(where: { $0.id == selectedDeliverChannel })?.name
            ?? (selectedDeliverChannel.isEmpty ? "仅同步在 OpenClaw 面板" : selectedDeliverChannel)
        return HStack(spacing: 8) {
            Text("同步推送")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(HubTheme.textSecondary)
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: 8)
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
                pickerValueBadge(currentLabel)
            }
        }
    }

    private var museContextPickerRow: some View {
        let currentLabel = museContextPresets.first(where: { $0.id == selectedContextPreset })?.label ?? "纯联网研究"
        return HStack(spacing: 8) {
            Text("本地上下文")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(HubTheme.textSecondary)
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: 8)
            Menu {
                ForEach(museContextPresets, id: \.id) { item in
                    Button {
                        selectedContextPreset = item.id
                    } label: {
                        if selectedContextPreset == item.id {
                            Label(item.label, systemImage: "checkmark")
                        } else {
                            Text(item.label)
                        }
                    }
                }
            } label: {
                pickerValueBadge(currentLabel)
            }
        }
    }

    private func pickerValueBadge(_ text: String) -> some View {
        HStack(spacing: 5) {
            Text(text)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(HubTheme.textPrimary)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(minWidth: 0, maxWidth: 205, alignment: .trailing)
            Image(systemName: "chevron.up.chevron.down")
                .font(.system(size: 9.5, weight: .bold))
                .foregroundStyle(HubTheme.textTertiary)
                .fixedSize()
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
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

    // MARK: Quick Starters

    private var quickStartersSection: some View {
        let starters = curatedStarters[selectedHarness] ?? []
        return VStack(alignment: .leading, spacing: 7) {
            Text("快捷开场")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(HubTheme.textSecondary)

            VStack(spacing: 6) {
                ForEach(starters, id: \.self) { starter in
                    Button {
                        coordinator.triggerHaptic(.light)
                        promptComposer.text = starter
                        promptFocused = true
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "sparkle")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(HubTheme.harnessColor(selectedHarness))
                                .fixedSize()
                            Text(starter)
                                .font(.system(size: 12.5))
                                .foregroundStyle(HubTheme.textPrimary)
                                .multilineTextAlignment(.leading)
                                .lineLimit(2)
                                .truncationMode(.tail)
                                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                            Image(systemName: "arrow.up.left")
                                .font(.system(size: 10))
                                .foregroundStyle(HubTheme.textTertiary)
                                .fixedSize()
                        }
                        .padding(.horizontal, 11)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(HubTheme.surface)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .stroke(HubTheme.border, lineWidth: 1)
                                )
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    // MARK: Prompt Editor + Image Attachments + Assist

    private var promptEditorSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("初始任务指令")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textSecondary)
                Spacer()
                HubVoiceInputButton(
                    controller: voiceController,
                    style: .pillLabel,
                    isDisabled: coordinator.isSendingTurn
                ) {
                    NativeComposerTextView.flushActiveMarkedText()
                    coordinator.triggerHaptic(.light)
                    voiceController.toggle(
                        currentText: promptComposer.text,
                        transcribe: { audioData, mimeType, locale in
                            try await coordinator.transcribeVoiceAudio(audioData: audioData, mimeType: mimeType, locale: locale)
                        },
                        onTextUpdate: { next in
                            promptComposer.text = next
                        },
                        onCommitComplete: { _ in
                            coordinator.triggerHaptic(.light)
                        },
                        onNotify: { msg, isError in
                            coordinator.showToast(msg, isError: isError)
                        }
                    )
                }

                if supportsImageInput {
                    let imageCount = images.count
                    let remaining = max(0, HubComposerImageProcessor.maxImages - imageCount)
                    Button {
                        coordinator.triggerHaptic(.light)
                        showPhotoPicker = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "photo.badge.plus")
                                .font(.system(size: 12, weight: .semibold))
                            Text(imageCount == 0 ? "图片" : "图片 (\(imageCount)/4)")
                                .font(.system(size: 11.5, weight: .semibold))
                        }
                        .foregroundStyle(remaining > 0 ? HubTheme.textPrimary : HubTheme.textTertiary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(HubTheme.surfaceElevated))
                    }
                    .buttonStyle(.plain)
                    .disabled(remaining == 0)
                }

                Button {
                    coordinator.triggerHaptic(.light)
                    showSlashAssist = true
                } label: {
                    Text("/ 指令")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(HubTheme.surfaceElevated))
                }
                .buttonStyle(.plain)

                Button {
                    coordinator.triggerHaptic(.light)
                    showMentionAssist = true
                } label: {
                    Text("@ 引用")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(HubTheme.surfaceElevated))
                }
                .buttonStyle(.plain)
            }

            if !images.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    if !supportsImageInput {
                        Text("当前引擎不支持图片输入，请移除后再发送")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(HubTheme.warn)
                    }
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(images) { img in
                                ComposerImageThumbnailChip(item: img) {
                                    images.removeAll { $0.id == img.id }
                                }
                            }
                        }
                    }
                }
            }

            if voiceController.isActive || voiceController.hasPermissionAlert {
                HubVoiceRecordingBar(controller: voiceController)
            }

            NativeObservedAssistedComposer(
                coordinator: coordinator,
                harness: selectedHarness,
                cwd: effectiveCwd,
                isChat: false,
                isRunning: false,
                placeholder: "向 \(HubTheme.harnessTitle(selectedHarness)) 描述你的目标、背景或具体验收标准…",
                composer: promptComposer,
                isFocused: $promptFocused,
                minHeight: 100,
                maxHeight: 220,
                canAcceptImagePaste: { supportsImageInput },
                onImagePasteRejected: {
                    coordinator.showToast("当前引擎不支持图片输入", isError: true)
                },
                canSubmit: { canLaunch },
                onSubmit: {
                    promptFocused = false
                    Task { await submitLaunch() }
                },
                onSlashAction: performSlashAction
            )
            .padding(4)
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(HubTheme.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(promptFocused ? HubTheme.harnessColor(selectedHarness).opacity(0.7) : HubTheme.border, lineWidth: 1.2)
                    )
            )
            .onDrop(of: [.image], isTargeted: nil) { _ in
                guard !supportsImageInput else { return false }
                coordinator.showToast("当前引擎不支持图片输入", isError: true)
                return true
            }
        }
    }

    // MARK: State Seeding & Submission

    private func applyDefaults(for harness: String) {
        let desc = coordinator.capabilities[harness]
        let list = HubSessionDisplayHelper.modelOptions(for: harness, coordinator: coordinator)

        // Default model
        if let def = desc?.defaultModel, !def.isEmpty {
            selectedModel = (harness == "codex" || harness == "openclaw" || harness == "claude" || harness == "claude-mac") ? "" : def
        } else if harness == "copilot" || harness == "antigravity" || harness == "gemini" {
            selectedModel = list.first?.id ?? ""
        } else {
            selectedModel = ""
        }

        // Default workspace
        useCustomCwd = false
        if harness == "copilot" {
            selectedCwd = "__general__"
        } else if let firstWs = availableWorkspaces.first {
            selectedCwd = firstWs.path
        } else {
            selectedCwd = ""
        }

        // Default agent
        if harness == "openclaw" {
            let preferred = coordinator.openclawAgents.first(where: { !$0.isInternal }) ?? coordinator.openclawAgents.first
            selectedAgentId = preferred?.id ?? "main"
            selectedEffort = preferred?.defaultThinking ?? ""
        } else {
            selectedAgentId = ""
            selectedEffort = ""
        }
        selectedDeliverChannel = ""

        // Default mode & permission
        let modeList = HubSessionDisplayHelper.modeOptions(for: harness, descriptor: desc)
        selectedMode = modeList.first?.id ?? ""
        let permList = HubSessionDisplayHelper.permissionOptions(for: harness, descriptor: desc)
        let defaultPermission = HubHarnessDescriptor.defaultPermissions(for: harness).first
        selectedPermission = defaultPermission.flatMap { wanted in permList.first(where: { $0.id == wanted })?.id }
            ?? permList.first?.id ?? ""
        selectedContextPreset = "none"
        syncEffortAfterModelChange()
    }

    private func syncEffortAfterModelChange() {
        let valid = efforts
        if !selectedEffort.isEmpty && !valid.contains(selectedEffort) {
            selectedEffort = ""
        }
    }

    private func insertIntoPrompt(_ snippet: String) {
        guard !snippet.isEmpty else { return }
        if promptComposer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            promptComposer.text = snippet
        } else if promptComposer.text.hasSuffix(" ") || promptComposer.text.hasSuffix("\n") {
            promptComposer.text += snippet
        } else {
            promptComposer.text += " " + snippet
        }
        promptFocused = true
    }

    private func applySlashCommand(_ cmd: HubSlashCommand) {
        if !performSlashAction(cmd) {
            insertIntoPrompt(cmd.actionInsertText.isEmpty ? "\(cmd.cmd) " : cmd.actionInsertText)
        }
    }

    private func performSlashAction(_ cmd: HubSlashCommand) -> Bool {
        guard cmd.actionKind == "set_option" else { return false }
        let val = cmd.actionOptionValue
        switch cmd.actionOptionKey {
        case "model": selectedModel = val
        case "reasoningEffort", "thinking": selectedEffort = val
        case "sandbox", "agyPermission", "claudeMode", "permission": selectedPermission = val
        case "collaborationMode", "copilotMode", "agyMode", "museMode": selectedMode = val
        case "contextPreset": selectedContextPreset = val
        default: return false
        }
        coordinator.triggerHaptic(.light)
        coordinator.showToast("已设置 \(cmd.label)")
        return true
    }

    private func submitLaunch() async {
        voiceController.stopSilentlyIfNeeded()
        NativeComposerTextView.flushActiveMarkedText()
        promptFocused = false
        let cleanPrompt = promptComposer.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPrompt.isEmpty || !images.isEmpty else { return }
        if !images.isEmpty && !supportsImageInput {
            coordinator.showToast("当前引擎不支持图片输入，请先移除图片附件", isError: true)
            return
        }

        var req = HubSendTurnRequest(prompt: cleanPrompt)
        let cleanTitle = titleText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanTitle.isEmpty { req.title = cleanTitle }
        if !selectedModel.isEmpty { req.model = selectedModel }
        req.images = supportsImageInput ? images : []

        let cwd = effectiveCwd
        if !cwd.isEmpty { req.cwd = cwd }

        switch selectedHarness {
        case "codex":
            if !selectedEffort.isEmpty { req.reasoningEffort = selectedEffort }
            if !selectedMode.isEmpty { req.collaborationMode = selectedMode }
            if !selectedPermission.isEmpty { req.sandbox = selectedPermission }
            req.networkAccess = networkAccess

        case "openclaw":
            req.agentId = selectedAgentId.isEmpty ? "main" : selectedAgentId
            if !selectedEffort.isEmpty { req.thinking = selectedEffort }
            if !selectedDeliverChannel.isEmpty { req.deliverChannel = selectedDeliverChannel }

        case "copilot":
            if !selectedEffort.isEmpty { req.reasoningEffort = selectedEffort }
            if !selectedMode.isEmpty { req.copilotMode = selectedMode }
            if !selectedPermission.isEmpty { req.sandbox = selectedPermission }

        case "antigravity":
            if !selectedEffort.isEmpty { req.reasoningEffort = selectedEffort }
            if !selectedMode.isEmpty { req.agyMode = selectedMode }
            if !selectedPermission.isEmpty { req.agyPermission = selectedPermission }

        case "muse":
            if !selectedMode.isEmpty { req.museMode = selectedMode }
            req.contextPreset = selectedContextPreset

        case "claude", "claude-mac":
            if !selectedEffort.isEmpty { req.reasoningEffort = selectedEffort }
            if !selectedPermission.isEmpty { req.claudeMode = selectedPermission }

        case "gemini":
            break

        default:
            if !selectedEffort.isEmpty { req.reasoningEffort = selectedEffort }
            if !selectedPermission.isEmpty { req.permission = selectedPermission }
        }

        let launched = await coordinator.launchNewSession(harness: selectedHarness, request: req)
        if launched {
            dismiss()
        }
    }
}

private struct LaunchpadFooterBar: View {
    let composer: HubComposerState
    let harness: String
    let hasImages: Bool
    let isSending: Bool
    let onSubmit: () -> Void

    var body: some View {
        let canLaunch = (composer.hasText || hasImages) && !isSending
        let brand = HubTheme.harnessColor(harness)
        VStack(spacing: 0) {
            Divider().overlay(HubTheme.border)
            Button(action: onSubmit) {
                HStack(spacing: 8) {
                    if isSending {
                        ProgressView()
                            .tint(.white)
                            .scaleEffect(0.85)
                    } else {
                        Image(systemName: "paperplane.fill")
                            .font(.system(size: 14, weight: .bold))
                    }
                    Text(isSending ? "正在启动 \(HubTheme.harnessShortTitle(harness))…" : "发送并启动")
                        .font(.system(size: 15, weight: .bold))
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 13)
                .background(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(canLaunch ? brand : HubTheme.textTertiary.opacity(0.35))
                )
            }
            .buttonStyle(.plain)
            .disabled(!canLaunch)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(HubTheme.surface)
        }
    }
}
#endif

