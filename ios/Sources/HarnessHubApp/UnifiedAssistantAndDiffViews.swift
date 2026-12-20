#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit

/// Native Git Diff sheet for the active session's workspace (`GET /api/workspace/diff`).
/// Supports file-chip navigation and tap-to-select diff lines for instant Quote-Reply code review!
public struct WorkspaceGitDiffSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    public let cwd: String
    public var onQuoteCommitted: () -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var files: [DiffFileEntry] = []
    @State private var selectedFileId: String = ""
    @State private var selectedLineIds: Set<String> = []
    @State private var isLoading = true
    @State private var errorMessage: String?

    public init(coordinator: AppCoordinator, cwd: String, onQuoteCommitted: @escaping () -> Void) {
        self.coordinator = coordinator
        self.cwd = cwd
        self.onQuoteCommitted = onQuoteCommitted
    }

    private var currentFile: DiffFileEntry? {
        files.first { $0.id == selectedFileId } ?? files.first
    }

    public var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                Color(red: 0.04, green: 0.05, blue: 0.08).ignoresSafeArea()

                if isLoading {
                    VStack(spacing: 12) {
                        ProgressView()
                            .tint(.cyan)
                        Text("正在读取工作区 Git 变更…")
                            .font(.system(size: 13.5))
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let errorMessage {
                    VStack(spacing: 12) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.system(size: 32))
                            .foregroundStyle(.orange)
                        Text(errorMessage)
                            .font(.system(size: 14))
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                        Button("重试") {
                            Task { await reloadDiff() }
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.cyan)
                    }
                    .padding(24)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if files.isEmpty {
                    VStack(spacing: 10) {
                        Image(systemName: "checkmark.seal.fill")
                            .font(.system(size: 36))
                            .foregroundStyle(.green)
                        Text("当前工作区干净，暂无未提交 Git Diff")
                            .font(.system(size: 14.5, weight: .semibold))
                        Text(cwd)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(.secondary)
                    }
                    .padding(24)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    VStack(spacing: 0) {
                        fileSelectorStrip
                        if let file = currentFile {
                            diffBodyScroll(file)
                        }
                    }
                }

                if !selectedLineIds.isEmpty, let file = currentFile {
                    floatingDiffQuoteBar(file: file)
                }
            }
            .navigationTitle("工作区 Git Diff")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Task { await reloadDiff() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
            .task {
                await reloadDiff()
            }
        }
    }

    private var fileSelectorStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(files) { file in
                    let isSelected = (currentFile?.id == file.id)
                    Button {
                        selectedFileId = file.id
                        selectedLineIds.removeAll()
                        coordinator.triggerHaptic(.light)
                    } label: {
                        HStack(spacing: 6) {
                            Text((file.path as NSString).lastPathComponent)
                                .font(.system(size: 12.5, weight: isSelected ? .bold : .medium, design: .monospaced))
                                .foregroundStyle(.white)
                            if file.additions > 0 {
                                Text("+\(file.additions)")
                                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                                    .foregroundStyle(.green)
                            }
                            if file.deletions > 0 {
                                Text("-\(file.deletions)")
                                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                                    .foregroundStyle(.red)
                            }
                        }
                        .padding(.horizontal, 11)
                        .padding(.vertical, 7)
                        .background(
                            Capsule().fill(isSelected ? Color.cyan.opacity(0.26) : Color.white.opacity(0.07))
                        )
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(Color(red: 0.06, green: 0.08, blue: 0.13))
    }

    private func diffBodyScroll(_ file: DiffFileEntry) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 1) {
                HStack {
                    Text(file.path)
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .foregroundStyle(.cyan)
                    Spacer()
                    Text("点选任意代码行即可引用回复")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)

                ForEach(file.lines) { line in
                    let picked = selectedLineIds.contains(line.id)
                    Button {
                        if selectedLineIds.contains(line.id) {
                            selectedLineIds.remove(line.id)
                        } else {
                            selectedLineIds.insert(line.id)
                        }
                        coordinator.triggerHaptic(.light)
                    } label: {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: picked ? "checkmark.circle.fill" : "circle")
                                .font(.system(size: 11))
                                .foregroundStyle(picked ? Color.cyan : Color.white.opacity(0.22))
                                .padding(.top, 2)

                            Text(lineNumberText(line))
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(Color(white: 0.48))
                                .frame(width: 44, alignment: .trailing)

                            Text(line.text.isEmpty ? " " : line.text)
                                .font(.system(size: 12.5, design: .monospaced))
                                .foregroundStyle(foregroundColor(for: line.kind))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .multilineTextAlignment(.leading)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(backgroundColor(for: line.kind, picked: picked))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.bottom, 84)
        }
    }

    private func floatingDiffQuoteBar(file: DiffFileEntry) -> some View {
        let orderedLines = file.lines.filter { selectedLineIds.contains($0.id) }
        return HStack(spacing: 10) {
            Text("已选 \(orderedLines.count) 行 Diff")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.white)
            Spacer()
            Button("清除") {
                selectedLineIds.removeAll()
            }
            .font(.system(size: 12.5))
            .foregroundStyle(.secondary)

            Button {
                let body = orderedLines.map(\.text).joined(separator: "\n")
                let snippet = "```diff\n// \(file.path)\n\(body)\n```"
                coordinator.addQuoteReply(
                    QuoteReplyItem(
                        sourceLabel: "Diff · \((file.path as NSString).lastPathComponent)",
                        messageId: "diff:\(file.path)",
                        selectedText: snippet
                    )
                )
                dismiss()
                onQuoteCommitted()
            } label: {
                Label("引用到回复框", systemImage: "arrowshape.turn.up.left.fill")
                    .font(.system(size: 13, weight: .bold))
            }
            .buttonStyle(.borderedProminent)
            .tint(.cyan)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color.cyan.opacity(0.4), lineWidth: 1))
        .padding(.horizontal, 14)
        .padding(.bottom, 12)
    }

    private func lineNumberText(_ line: DiffLineItem) -> String {
        if let n = line.newLineNumber { return String(n) }
        if let o = line.oldLineNumber { return String(o) }
        return "··"
    }

    private func foregroundColor(for kind: DiffLineItem.Kind) -> Color {
        switch kind {
        case .addition: return Color(red: 0.62, green: 0.96, blue: 0.72)
        case .deletion: return Color(red: 0.99, green: 0.65, blue: 0.65)
        case .hunkHeader: return Color.cyan
        case .meta: return Color(white: 0.60)
        case .context: return Color(white: 0.88)
        }
    }

    private func backgroundColor(for kind: DiffLineItem.Kind, picked: Bool) -> Color {
        if picked {
            return Color.cyan.opacity(0.24)
        }
        switch kind {
        case .addition: return Color.green.opacity(0.11)
        case .deletion: return Color.red.opacity(0.11)
        case .hunkHeader: return Color.cyan.opacity(0.08)
        case .meta, .context: return Color.clear
        }
    }

    private func reloadDiff() async {
        isLoading = true
        errorMessage = nil
        do {
            let loaded = try await coordinator.apiClient.fetchWorkspaceDiff(
                endpoint: coordinator.activeEndpoint,
                cwd: cwd
            )
            files = loaded
            if selectedFileId.isEmpty || !loaded.contains(where: { $0.id == selectedFileId }) {
                selectedFileId = loaded.first?.id ?? ""
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }
}

/// Native iOS Unified Assistant console (`/api/assistant/*`) with Master Model routing,
/// Auto / Direct / Single / Swarm dispatch modes, turn action buttons, and partial-selection Quote-Reply.
public struct NativeUnifiedAssistantView: View {
    @ObservedObject var coordinator: AppCoordinator
    @FocusState private var inputFocused: Bool

    private let dispatchModes: [(id: String, label: String)] = [
        ("auto", "智能路由"),
        ("direct", "直答"),
        ("single", "单代理"),
        ("swarm", "蜂群协作"),
    ]

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        VStack(spacing: 0) {
            assistantHeaderBar
            assistantTurnsScrollView
            assistantComposerDock
        }
        .task {
            if coordinator.assistantState.threads.isEmpty && coordinator.assistantState.activeThread == nil {
                await coordinator.refreshAssistantState()
            }
        }
    }

    private var assistantHeaderBar: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                Menu {
                    Button {
                        coordinator.startNewAssistantThread()
                    } label: {
                        Label("新建统一助手对话", systemImage: "plus.bubble")
                    }
                    Divider()
                    ForEach(coordinator.assistantState.threads) { thread in
                        Button {
                            Task { await coordinator.selectAssistantThread(thread.id) }
                        } label: {
                            HStack {
                                Text(thread.title)
                                if coordinator.assistantState.activeThread?.id == thread.id {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "sparkles")
                            .foregroundStyle(.cyan)
                        Text(coordinator.assistantState.activeThread?.title ?? "新建统一助手对话")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .background(Capsule().fill(Color.white.opacity(0.08)))
                }

                Spacer()

                if !coordinator.assistantState.masterModels.isEmpty {
                    Menu {
                        ForEach(coordinator.assistantState.masterModels, id: \.self) { model in
                            Button {
                                coordinator.assistantMasterModel = model
                            } label: {
                                HStack {
                                    Text(model)
                                    if coordinator.assistantMasterModel == model {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "cpu")
                            Text(shortModelName(coordinator.assistantMasterModel))
                                .lineLimit(1)
                        }
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(.cyan)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(Color.cyan.opacity(0.14)))
                    }
                }

                Button {
                    coordinator.startNewAssistantThread()
                } label: {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 14, weight: .semibold))
                        .frame(width: 32, height: 32)
                        .background(Circle().fill(Color.white.opacity(0.08)))
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(dispatchModes, id: \.id) { mode in
                        let active = coordinator.assistantDispatchMode == mode.id
                        Button {
                            coordinator.assistantDispatchMode = mode.id
                            coordinator.triggerHaptic(.light)
                        } label: {
                            Text(mode.label)
                                .font(.system(size: 12, weight: active ? .semibold : .regular))
                                .foregroundStyle(active ? .white : Color(white: 0.72))
                                .padding(.horizontal, 11)
                                .padding(.vertical, 5)
                                .background(
                                    Capsule().fill(active ? Color.cyan.opacity(0.28) : Color.white.opacity(0.06))
                                )
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(red: 0.05, green: 0.07, blue: 0.11))
    }

    private var assistantTurnsScrollView: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 14) {
                    if let thread = coordinator.assistantState.activeThread, !thread.turns.isEmpty {
                        ForEach(thread.turns) { turn in
                            assistantTurnCard(turn, threadId: thread.id)
                                .id(turn.id)
                        }
                    } else {
                        VStack(spacing: 12) {
                            Image(systemName: "point.3.connected.trianglepath.dotted")
                                .font(.system(size: 38))
                                .foregroundStyle(.cyan.opacity(0.85))
                            Text("统一助手 · 自动调度 Codex / Copilot / 蜂群")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(.white)
                            Text("支持智能直答、单代理执行与多代理蜂群验证；长按回答中的任意文字同样可「引用回复」追问。")
                                .font(.system(size: 13))
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 24)
                        }
                        .padding(.top, 56)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 12)
            }
            .refreshable {
                await coordinator.refreshAssistantState()
            }
            .onChange(of: coordinator.assistantState.activeThread?.turns.count ?? 0) { _, _ in
                if let lastId = coordinator.assistantState.activeThread?.turns.last?.id {
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo(lastId, anchor: .bottom)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func assistantTurnCard(_ turn: AssistantTurnItem, threadId: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            // User prompt
            VStack(alignment: .leading, spacing: 4) {
                Text("你的指令")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.cyan)
                RichMessageBodyView(
                    text: turn.userPrompt,
                    sourceLabel: "你的指令",
                    messageId: "ast-u:\(turn.id)",
                    onQuoteReply: { item in
                        coordinator.addQuoteReply(item)
                        inputFocused = true
                    },
                    onSelectionDraftChange: { draft in
                        coordinator.liveSelectionDraft = draft
                    }
                )
            }
            .padding(11)
            .background(RoundedRectangle(cornerRadius: 13).fill(Color(red: 0.08, green: 0.18, blue: 0.28)))
            .overlay(RoundedRectangle(cornerRadius: 13).stroke(Color.cyan.opacity(0.26), lineWidth: 1))

            // Assistant response & dispatch summary
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Text(turn.dispatch.modeBadge)
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(.cyan)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color.cyan.opacity(0.16)))

                    if turn.dispatch.workerCount > 0 {
                        Text("\(turn.dispatch.workerCount) 子代理")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Color(white: 0.72))
                    }
                    if !turn.masterModel.isEmpty {
                        Text(shortModelName(turn.masterModel))
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if ["running", "planning", "verifying"].contains(turn.status.lowercased()) {
                        HStack(spacing: 4) {
                            ProgressView().controlSize(.mini)
                            Text(turn.status)
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(.green)
                        }
                    }
                }

                if !turn.dispatch.headline.isEmpty {
                    Text(turn.dispatch.headline)
                        .font(.system(size: 12))
                        .foregroundStyle(Color(white: 0.68))
                }

                if !turn.replyText.isEmpty {
                    RichMessageBodyView(
                        text: turn.replyText,
                        sourceLabel: "统一助手",
                        messageId: "ast-a:\(turn.id)",
                        onQuoteReply: { item in
                            coordinator.addQuoteReply(item)
                            inputFocused = true
                        },
                        onSelectionDraftChange: { draft in
                            coordinator.liveSelectionDraft = draft
                        }
                    )
                } else if ["running", "planning", "queued"].contains(turn.status.lowercased()) {
                    Text("正在规划并协调后端代理执行…")
                        .font(.system(size: 13))
                        .foregroundStyle(.secondary)
                }

                if turn.canConfirm || turn.canEscalate || turn.canReverify || turn.canStop {
                    HStack(spacing: 8) {
                        if turn.canConfirm {
                            Button("确认执行") {
                                Task { await coordinator.triggerAssistantTurnAction(threadId: threadId, turnId: turn.id, action: "confirm") }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.cyan)
                            .controlSize(.small)
                        }
                        if turn.canEscalate {
                            Button("升级蜂群") {
                                Task { await coordinator.triggerAssistantTurnAction(threadId: threadId, turnId: turn.id, action: "escalate") }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        if turn.canReverify {
                            Button("独立复核") {
                                Task { await coordinator.triggerAssistantTurnAction(threadId: threadId, turnId: turn.id, action: "reverify") }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        if turn.canStop {
                            Button("停止") {
                                Task { await coordinator.triggerAssistantTurnAction(threadId: threadId, turnId: turn.id, action: "stop") }
                            }
                            .buttonStyle(.bordered)
                            .tint(.red)
                            .controlSize(.small)
                        }
                    }
                    .padding(.top, 2)
                }
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 13).fill(Color(red: 0.08, green: 0.10, blue: 0.15)))
            .overlay(RoundedRectangle(cornerRadius: 13).stroke(Color.white.opacity(0.08), lineWidth: 1))
        }
    }

    private var assistantComposerDock: some View {
        VStack(spacing: 8) {
            if let draft = coordinator.liveSelectionDraft {
                HStack(spacing: 10) {
                    Image(systemName: "quote.opening")
                        .foregroundStyle(.cyan)
                    Text(draft.collapsedPreview)
                        .font(.system(size: 12))
                        .foregroundStyle(Color(white: 0.88))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Button {
                        coordinator.addQuoteReply(draft)
                        inputFocused = true
                    } label: {
                        Label("引用回复", systemImage: "arrowshape.turn.up.left.fill")
                            .font(.system(size: 12.5, weight: .semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(Color.cyan.opacity(0.25)))
                            .foregroundStyle(.cyan)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 14).fill(Color(red: 0.09, green: 0.13, blue: 0.20)))
                .padding(.horizontal, 10)
            }

            if !coordinator.activeQuotes.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(coordinator.activeQuotes) { quote in
                            HStack(spacing: 6) {
                                Text("引用: \(quote.collapsedPreview)")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.white)
                                    .lineLimit(1)
                                Button {
                                    coordinator.removeQuoteReply(id: quote.id)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Capsule().fill(Color.cyan.opacity(0.18)))
                        }
                    }
                    .padding(.horizontal, 12)
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                TextField("向统一助手下达任务或局部引用追问…", text: $coordinator.assistantComposerText, axis: .vertical)
                    .lineLimit(1...5)
                    .focused($inputFocused)
                    .font(.system(size: 15))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(RoundedRectangle(cornerRadius: 14).fill(Color.white.opacity(0.07)))

                if inputFocused {
                    Button {
                        inputFocused = false
                    } label: {
                        Image(systemName: "keyboard.chevron.compact.down")
                            .font(.system(size: 16))
                            .foregroundStyle(.secondary)
                            .padding(.bottom, 8)
                    }
                }

                Button {
                    inputFocused = false
                    Task { await coordinator.sendAssistantTurn() }
                } label: {
                    Image(systemName: coordinator.isSendingAssistant ? "hourglass" : "arrow.up.circle.fill")
                        .font(.system(size: 30))
                        .foregroundStyle(
                            (coordinator.assistantComposerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && coordinator.activeQuotes.isEmpty)
                                ? Color.gray.opacity(0.45)
                                : Color.cyan
                        )
                }
                .disabled(
                    coordinator.isSendingAssistant ||
                    (coordinator.assistantComposerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && coordinator.activeQuotes.isEmpty)
                )
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 8)
        }
        .padding(.top, 6)
        .background(Color(red: 0.04, green: 0.05, blue: 0.08))
    }

    private func shortModelName(_ raw: String) -> String {
        guard !raw.isEmpty else { return "默认主控" }
        return raw.split(separator: "/").last.map(String.init) ?? raw
    }
}
#endif
