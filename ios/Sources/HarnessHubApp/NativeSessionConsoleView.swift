#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI

public struct NativeSessionConsoleView: View {
    @ObservedObject var coordinator: AppCoordinator
    @State private var showSessionDrawer = false
    @State private var showGitDiffSheet = false
    @State private var newSessionHarness = "codex"
    @State private var renamingSession: HubSessionSummary?
    @State private var renameDraft: String = ""
    @State private var customInteractionReply: [String: String] = [:]
    @FocusState private var composerFocused: Bool

    private let harnessTabs: [(id: String, title: String)] = [
        ("all", "全部"),
        ("codex", "Codex"),
        ("copilot", "Copilot"),
        ("openclaw", "Claw"),
        ("antigravity", "反重力"),
        ("claude", "Claude"),
        ("gemini", "Gemini"),
        ("muse", "Muse"),
    ]

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        ZStack(alignment: .leading) {
            VStack(spacing: 0) {
                if let detail = coordinator.activeDetail {
                    activeSessionHeader(detail)
                    pendingApprovalStrip(for: detail.session)
                    transcriptScrollView(detail)
                } else {
                    sessionDirectoryView
                }
                quoteAndComposerDock
            }
            .gesture(
                DragGesture(minimumDistance: 22, coordinateSpace: .local)
                    .onEnded { value in
                        if value.startLocation.x < 28 && value.translation.width > 65 {
                            coordinator.triggerHaptic(.light)
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                                showSessionDrawer = true
                            }
                        }
                    }
            )

            if showSessionDrawer {
                Color.black.opacity(0.55)
                    .ignoresSafeArea()
                    .onTapGesture {
                        withAnimation(.easeOut(duration: 0.2)) { showSessionDrawer = false }
                    }
                drawerSidebar
                    .frame(width: min(320, UIScreen.main.bounds.width * 0.84))
                    .transition(.move(edge: .leading))
            }
        }
        .sheet(isPresented: $showGitDiffSheet) {
            if let cwd = coordinator.activeDetail?.session.cwd, !cwd.isEmpty {
                WorkspaceGitDiffSheet(coordinator: coordinator, cwd: cwd) {
                    composerFocused = true
                }
            }
        }
        .alert("重命名会话", isPresented: Binding(
            get: { renamingSession != nil },
            set: { if !$0 { renamingSession = nil } }
        )) {
            TextField("新标题", text: $renameDraft)
            Button("取消", role: .cancel) { renamingSession = nil }
            Button("保存") {
                if let target = renamingSession {
                    Task { await coordinator.renameSession(target, newTitle: renameDraft) }
                }
                renamingSession = nil
            }
        }
    }

    private var sessionDirectoryView: some View {
        VStack(spacing: 10) {
            if !coordinator.authenticated && !coordinator.isOfflineFallback {
                authPromptBanner
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(harnessTabs, id: \.id) { tab in
                        let selected = coordinator.selectedHarnessFilter == tab.id
                        Button {
                            coordinator.selectedHarnessFilter = tab.id
                            coordinator.triggerHaptic(.light)
                        } label: {
                            Text(tab.title)
                                .font(.system(size: 13, weight: selected ? .semibold : .regular))
                                .foregroundStyle(selected ? Color.white : Color(white: 0.72))
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(
                                    Capsule().fill(selected ? Color.cyan.opacity(0.28) : Color.white.opacity(0.06))
                                )
                        }
                    }
                }
                .padding(.horizontal, 14)
            }
            .padding(.top, 6)

            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
                TextField("搜索 NAS 上的会话标题、路径或摘要…", text: $coordinator.searchQuery)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(.system(size: 14))
                if !coordinator.searchQuery.isEmpty {
                    Button {
                        coordinator.searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.white.opacity(0.06)))
            .padding(.horizontal, 14)

            List {
                ForEach(coordinator.filteredSessions) { item in
                    Button {
                        Task {
                            await coordinator.openSession(harness: item.harness, sessionId: item.sessionId)
                        }
                    } label: {
                        sessionRow(item)
                    }
                    .listRowBackground(Color(red: 0.06, green: 0.08, blue: 0.12))
                    .swipeActions(edge: .leading, allowsFullSwipe: true) {
                        Button {
                            Task { await coordinator.togglePinSession(item) }
                        } label: {
                            Label(item.pinned ? "取消置顶" : "置顶", systemImage: item.pinned ? "pin.slash.fill" : "pin.fill")
                        }
                        .tint(.yellow)
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button {
                            renameDraft = item.title
                            renamingSession = item
                        } label: {
                            Label("重命名", systemImage: "pencil")
                        }
                        .tint(.indigo)
                    }
                }
            }
            .listStyle(.plain)
            .refreshable {
                await coordinator.raceAndConnect(preserveCurrentRoute: true)
            }
        }
    }

    private var authPromptBanner: some View {
        HStack(spacing: 12) {
            Image(systemName: "key.radiowaves.forward.fill")
                .font(.system(size: 22))
                .foregroundStyle(.cyan)
            VStack(alignment: .leading, spacing: 3) {
                Text("已连通 \(coordinator.activeEndpoint.name) · 待登录鉴权")
                    .font(.system(size: 13.5, weight: .bold))
                    .foregroundStyle(.white)
                Text("保存一次密码到系统 Keychain，后续跨局域网 / Tailscale 与网页台自动免密登录")
                    .font(.system(size: 11.5))
                    .foregroundStyle(Color(white: 0.72))
            }
            Spacer(minLength: 4)
            Button("立即登录") {
                coordinator.showControlSheet = true
            }
            .buttonStyle(.borderedProminent)
            .tint(.cyan)
            .controlSize(.small)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 14).fill(Color.cyan.opacity(0.14)))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color.cyan.opacity(0.35), lineWidth: 1))
        .padding(.horizontal, 14)
        .padding(.top, 8)
    }

    private func sessionRow(_ item: HubSessionSummary) -> some View {
        let hasPending = coordinator.pendingInteractions.contains {
            $0.harness == item.harness && $0.sessionId == item.sessionId
        }
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(item.harnessDisplayName)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.cyan)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(Color.cyan.opacity(0.15)))

                if item.isRunning {
                    HStack(spacing: 4) {
                        ProgressView().controlSize(.mini)
                        Text("运行中")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.green)
                    }
                }
                if hasPending {
                    Text("待确认")
                        .font(.system(size: 10.5, weight: .bold))
                        .foregroundStyle(.orange)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color.orange.opacity(0.18)))
                }
                Spacer()
                if item.pinned {
                    Image(systemName: "pin.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(.yellow)
                }
            }
            Text(item.title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.white)
                .lineLimit(2)
            if !item.preview.isEmpty {
                Text(item.preview)
                    .font(.system(size: 13))
                    .foregroundStyle(Color(white: 0.65))
                    .lineLimit(2)
            }
            if !item.cwd.isEmpty {
                Text((item.cwd as NSString).lastPathComponent)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Color(white: 0.48))
            }
        }
        .padding(.vertical, 4)
    }

    private func activeSessionHeader(_ detail: HubSessionDetailPayload) -> some View {
        HStack(spacing: 8) {
            Button {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                    showSessionDrawer = true
                }
            } label: {
                Image(systemName: "sidebar.left")
                    .font(.system(size: 16, weight: .semibold))
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(Color.white.opacity(0.08)))
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(detail.session.harnessDisplayName)
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(.cyan)
                    if detail.session.isRunning || coordinator.liveStreamState.isStreaming {
                        Text("● 实时执行中")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.green)
                    }
                }
                Text(detail.session.title)
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)

            if !detail.session.cwd.isEmpty {
                Button {
                    coordinator.triggerHaptic(.light)
                    showGitDiffSheet = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.left.arrow.right.square")
                        Text("Diff")
                    }
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(.cyan)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color.cyan.opacity(0.16)))
                }
            }

            if detail.canInterrupt || detail.session.isRunning {
                Button("停止") {
                    Task { await coordinator.interruptActiveSession() }
                }
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.red)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Capsule().fill(Color.red.opacity(0.16)))
            }

            Menu {
                Button {
                    renameDraft = detail.session.title
                    renamingSession = detail.session
                } label: {
                    Label("重命名会话", systemImage: "pencil")
                }
                Button {
                    Task { await coordinator.togglePinSession(detail.session) }
                } label: {
                    Label(detail.session.pinned ? "取消置顶" : "置顶会话", systemImage: detail.session.pinned ? "pin.slash" : "pin")
                }
                if !detail.session.cwd.isEmpty {
                    Button {
                        UIPasteboard.general.string = detail.session.cwd
                        coordinator.triggerHaptic(.light)
                    } label: {
                        Label("复制工作目录路径", systemImage: "doc.on.doc")
                    }
                }
                Button {
                    coordinator.displayMode = .webStudio
                } label: {
                    Label("在网页工作台中查看", systemImage: "safari")
                }
                Divider()
                Button {
                    coordinator.activeDetail = nil
                    coordinator.liveSelectionDraft = nil
                } label: {
                    Label("返回全部会话列表", systemImage: "square.grid.2x2")
                }
            } label: {
                Image(systemName: "ellipsis.circle")
                    .font(.system(size: 16))
                    .frame(width: 32, height: 32)
                    .background(Circle().fill(Color.white.opacity(0.08)))
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(red: 0.05, green: 0.07, blue: 0.11))
    }

    @ViewBuilder
    private func pendingApprovalStrip(for session: HubSessionSummary) -> some View {
        let matching = coordinator.pendingInteractions.filter {
            $0.harness == session.harness && $0.sessionId == session.sessionId
        }
        ForEach(matching) { item in
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Image(systemName: "exclamationmark.bubble.fill")
                        .foregroundStyle(.orange)
                    Text(item.title)
                        .font(.system(size: 13.5, weight: .bold))
                        .foregroundStyle(.white)
                }
                if !item.prompt.isEmpty {
                    Text(item.prompt)
                        .font(.system(size: 13))
                        .foregroundStyle(Color(white: 0.86))
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        if item.options.isEmpty {
                            Button("批准继续") {
                                Task { await coordinator.respondToPendingInteraction(item, value: "accept") }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.cyan)
                            Button("拒绝") {
                                Task { await coordinator.respondToPendingInteraction(item, value: "decline") }
                            }
                            .buttonStyle(.bordered)
                        } else {
                            ForEach(item.options) { opt in
                                Button(opt.label) {
                                    Task { await coordinator.respondToPendingInteraction(item, value: opt.value) }
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(.cyan)
                            }
                        }
                    }
                }
                HStack(spacing: 8) {
                    TextField("或输入自定义回答…", text: Binding(
                        get: { customInteractionReply[item.requestId] ?? "" },
                        set: { customInteractionReply[item.requestId] = $0 }
                    ))
                    .font(.system(size: 13))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(RoundedRectangle(cornerRadius: 8).fill(Color.black.opacity(0.26)))

                    Button("提交") {
                        let reply = customInteractionReply[item.requestId] ?? ""
                        Task {
                            await coordinator.respondToPendingInteraction(item, value: reply)
                            customInteractionReply[item.requestId] = ""
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled((customInteractionReply[item.requestId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.orange.opacity(0.14)))
            .padding(.horizontal, 12)
            .padding(.top, 6)
        }
    }

    private func transcriptScrollView(_ detail: HubSessionDetailPayload) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 12) {
                    Text("提示：长按任意消息或代码行拖动选中局部文字，点「引用回复」即可精准追问；右上角 Diff 也可逐行点选引用")
                        .font(.system(size: 11.5))
                        .foregroundStyle(Color(white: 0.52))
                        .multilineTextAlignment(.center)
                        .padding(.top, 6)

                    ForEach(detail.messages) { msg in
                        messageCard(msg, harnessLabel: detail.session.harnessDisplayName)
                            .id(msg.id)
                    }

                    if coordinator.liveStreamState.isStreaming
                        || !coordinator.liveStreamState.liveText.isEmpty
                        || coordinator.liveStreamState.activeToolTitle != nil {
                        liveStreamingCard(harnessLabel: detail.session.harnessDisplayName)
                            .id("__live_stream_card__")
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 16)
            }
            .refreshable {
                await coordinator.openSession(
                    harness: detail.session.harness,
                    sessionId: detail.session.sessionId,
                    haptic: false
                )
            }
            .onChange(of: detail.messages.count) { _, _ in
                if let lastId = detail.messages.last?.id {
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo(lastId, anchor: .bottom)
                    }
                }
            }
            .onChange(of: coordinator.liveStreamState.liveText) { _, _ in
                proxy.scrollTo("__live_stream_card__", anchor: .bottom)
            }
        }
    }

    @ViewBuilder
    private func liveStreamingCard(harnessLabel: String) -> some View {
        let stream = coordinator.liveStreamState
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("\(harnessLabel) · 实时输出中")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(.green)
                Spacer()
                if let tool = stream.activeToolTitle {
                    Text(tool)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(.cyan)
                        .lineLimit(1)
                }
            }
            if !stream.liveReasoning.isEmpty {
                Text(stream.liveReasoning)
                    .font(.system(size: 12))
                    .foregroundStyle(Color(white: 0.62))
                    .lineLimit(4)
            }
            if !stream.liveCommentary.isEmpty {
                Text(stream.liveCommentary)
                    .font(.system(size: 13))
                    .foregroundStyle(Color(white: 0.78))
            }
            if !stream.liveText.isEmpty {
                Text(stream.liveText)
                    .font(.system(size: 15))
                    .foregroundStyle(.white)
                    .textSelection(.enabled)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 14).fill(Color(red: 0.07, green: 0.12, blue: 0.18)))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color.green.opacity(0.32), lineWidth: 1))
    }

    @ViewBuilder
    private func messageCard(_ msg: HubMessageItem, harnessLabel: String) -> some View {
        let isUser = msg.role == "user"
        let sourceTitle = isUser ? "你的提问" : "\(harnessLabel) · \(msg.roleLabel)"

        if msg.collapsible {
            DisclosureGroup {
                SelectableQuoteTextView(
                    text: msg.text,
                    sourceLabel: sourceTitle,
                    messageId: msg.id,
                    isMonospace: msg.role == "tool",
                    textColor: UIColor(white: 0.80, alpha: 1.0),
                    onQuoteReply: { item in
                        coordinator.addQuoteReply(item)
                        composerFocused = true
                    },
                    onSelectionDraftChange: { draft in
                        coordinator.liveSelectionDraft = draft
                    }
                )
                .padding(.top, 6)
            } label: {
                Text(msg.roleLabel)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(Color(white: 0.68))
            }
            .padding(10)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.white.opacity(0.04)))
        } else {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(sourceTitle)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(isUser ? Color.cyan : Color(white: 0.65))
                    Spacer()
                    Button {
                        coordinator.addQuoteReply(
                            QuoteReplyItem(sourceLabel: sourceTitle, messageId: msg.id, selectedText: msg.text)
                        )
                        composerFocused = true
                    } label: {
                        Image(systemName: "arrowshape.turn.up.left")
                            .font(.system(size: 11.5))
                            .foregroundStyle(Color.cyan.opacity(0.8))
                    }
                    .padding(.trailing, 4)

                    Button {
                        UIPasteboard.general.string = msg.text
                        coordinator.triggerHaptic(.light)
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 11.5))
                            .foregroundStyle(Color(white: 0.55))
                    }
                }

                RichMessageBodyView(
                    text: msg.text,
                    sourceLabel: sourceTitle,
                    messageId: msg.id,
                    onQuoteReply: { item in
                        coordinator.addQuoteReply(item)
                        composerFocused = true
                    },
                    onSelectionDraftChange: { draft in
                        coordinator.liveSelectionDraft = draft
                    }
                )
            }
            .padding(12)
            .background(
                RoundedRectangle(cornerRadius: 14).fill(
                    isUser
                        ? Color(red: 0.08, green: 0.18, blue: 0.28)
                        : Color(red: 0.08, green: 0.10, blue: 0.15)
                )
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14)
                    .stroke(isUser ? Color.cyan.opacity(0.28) : Color.white.opacity(0.07), lineWidth: 1)
            )
        }
    }

    private var quoteAndComposerDock: some View {
        VStack(spacing: 8) {
            // Floating instant Quote Pill whenever partial text is selected in any bubble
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
                        composerFocused = true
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
                .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color.cyan.opacity(0.4), lineWidth: 1))
                .padding(.horizontal, 10)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            // Attached Quote Chips above composer (supports 1 or multiple partial quotes!)
            if !coordinator.activeQuotes.isEmpty {
                VStack(spacing: 6) {
                    HStack {
                        Text("已引用 \(coordinator.activeQuotes.count) 处片段")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(.cyan)
                        Spacer()
                        if coordinator.activeQuotes.count > 1 {
                            Button("清空引用") {
                                coordinator.clearAllQuotes()
                            }
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                        }
                    }
                    ForEach(coordinator.activeQuotes) { quote in
                        HStack(alignment: .top, spacing: 8) {
                            Rectangle()
                                .fill(Color.cyan)
                                .frame(width: 3)
                                .clipShape(Capsule())
                            VStack(alignment: .leading, spacing: 2) {
                                Text("引用自 \(quote.sourceLabel)")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(.cyan)
                                Text(quote.collapsedPreview)
                                    .font(.system(size: 12))
                                    .foregroundStyle(Color(white: 0.88))
                                    .lineLimit(2)
                            }
                            Spacer(minLength: 4)
                            Button {
                                coordinator.removeQuoteReply(id: quote.id)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(8)
                        .background(RoundedRectangle(cornerRadius: 8).fill(Color.white.opacity(0.05)))
                    }
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 12).fill(Color(red: 0.07, green: 0.11, blue: 0.18)))
                .padding(.horizontal, 10)
            }

            composerToolbarStrip

            HStack(alignment: .bottom, spacing: 8) {
                TextField(
                    composerPlaceholderText,
                    text: $coordinator.composerText,
                    axis: .vertical
                )
                .lineLimit(1...6)
                .focused($composerFocused)
                .font(.system(size: 15))
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(RoundedRectangle(cornerRadius: 14).fill(Color.white.opacity(0.07)))
                .onChange(of: coordinator.composerText) { _, _ in
                    coordinator.persistCurrentDraft()
                }

                if composerFocused {
                    Button {
                        composerFocused = false
                    } label: {
                        Image(systemName: "keyboard.chevron.compact.down")
                            .font(.system(size: 16))
                            .foregroundStyle(.secondary)
                            .padding(.bottom, 8)
                    }
                }

                Button {
                    composerFocused = false
                    Task {
                        await coordinator.sendCurrentComposerTurn(newSessionHarness: newSessionHarness)
                    }
                } label: {
                    Image(systemName: coordinator.isSendingTurn ? "hourglass" : "arrow.up.circle.fill")
                        .font(.system(size: 30))
                        .foregroundStyle(
                            (coordinator.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && coordinator.activeQuotes.isEmpty)
                                ? Color.gray.opacity(0.45)
                                : Color.cyan
                        )
                }
                .disabled(
                    coordinator.isSendingTurn ||
                    (coordinator.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && coordinator.activeQuotes.isEmpty)
                )
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 8)
        }
        .padding(.top, 6)
        .background(Color(red: 0.04, green: 0.05, blue: 0.08))
    }

    private var composerPlaceholderText: String {
        if !coordinator.activeQuotes.isEmpty {
            return "针对上方引用片段输入回复…"
        }
        if coordinator.activeDetail?.canSteer == true {
            return "运行中实时纠偏（发送后直接引导当前轮次）…"
        }
        return "发消息给 NAS Harness Hub…"
    }

    private var composerToolbarStrip: some View {
        let currentHarness = coordinator.activeDetail?.session.harness ?? newSessionHarness
        let models = coordinator.models(for: currentHarness)
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if coordinator.activeDetail == nil {
                    Menu {
                        ForEach(harnessTabs.dropFirst(), id: \.id) { item in
                            Button(item.title) {
                                newSessionHarness = item.id
                                coordinator.selectedModelOverride = ""
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "terminal")
                            Text(HubSessionSummary.displayName(for: newSessionHarness))
                        }
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.cyan)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(Color.cyan.opacity(0.15)))
                    }

                    if !coordinator.workspaces.isEmpty {
                        Menu {
                            ForEach(coordinator.workspaces) { ws in
                                Button {
                                    coordinator.selectedWorkspacePath = ws.path
                                } label: {
                                    HStack {
                                        Text("\(ws.name) (\(ws.path))")
                                        if coordinator.selectedWorkspacePath == ws.path {
                                            Image(systemName: "checkmark")
                                        }
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "folder")
                                Text(selectedWorkspaceTitle)
                                    .lineLimit(1)
                            }
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(Color(white: 0.85))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(Color.white.opacity(0.08)))
                        }
                    }
                }

                if !models.isEmpty {
                    Menu {
                        Button("跟随会话默认模型") {
                            coordinator.selectedModelOverride = ""
                        }
                        Divider()
                        ForEach(models, id: \.self) { m in
                            Button {
                                coordinator.selectedModelOverride = m
                            } label: {
                                HStack {
                                    Text(m)
                                    if coordinator.selectedModelOverride == m {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "cpu")
                            Text(coordinator.selectedModelOverride.isEmpty ? "默认模型" : coordinator.selectedModelOverride)
                                .lineLimit(1)
                        }
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(Color(white: 0.82))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(Color.white.opacity(0.08)))
                    }
                }

                Menu {
                    if !coordinator.quickCommands.isEmpty {
                        Section("工作区快捷指令") {
                            ForEach(coordinator.quickCommands) { cmd in
                                Button(cmd.label) {
                                    insertPromptTemplate(cmd.prompt)
                                }
                            }
                        }
                    }
                    Section("常用手机快捷追问") {
                        Button("继续推进并做完整验证") {
                            insertPromptTemplate("请继续推进当前任务，完成后做完整验证并汇报结果。")
                        }
                        Button("检查当前工作区 Git 状态与改动") {
                            insertPromptTemplate("请检查当前工作区 git status / diff 并汇总改动要点。")
                        }
                        Button("运行测试并修复失败项") {
                            insertPromptTemplate("请运行相关测试套件，若有失败请定位根因并修复验证。")
                        }
                        Button("提交并推送本任务相关改动") {
                            insertPromptTemplate("验证通过后请仅提交本任务相关改动并推送到远端。")
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "bolt.fill")
                        Text("快捷指令")
                    }
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.yellow)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color.yellow.opacity(0.14)))
                }

                Button {
                    if let clip = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !clip.isEmpty {
                        coordinator.addQuoteReply(
                            QuoteReplyItem(sourceLabel: "剪贴板片段", messageId: "clipboard", selectedText: clip)
                        )
                        composerFocused = true
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "doc.on.clipboard")
                        Text("引用剪贴板")
                    }
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Color(white: 0.80))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color.white.opacity(0.08)))
                }
            }
            .padding(.horizontal, 10)
        }
    }

    private var selectedWorkspaceTitle: String {
        if let found = coordinator.workspaces.first(where: { $0.path == coordinator.selectedWorkspacePath }) {
            return found.name
        }
        return coordinator.workspaces.first?.name ?? "默认工作区"
    }

    private func insertPromptTemplate(_ text: String) {
        if coordinator.composerText.isEmpty {
            coordinator.composerText = text
        } else {
            coordinator.composerText += "\n" + text
        }
        coordinator.persistCurrentDraft()
        composerFocused = true
    }

    private var drawerSidebar: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("会话列表")
                    .font(.system(size: 16, weight: .bold))
                    .foregroundStyle(.white)
                Spacer()
                Button("+ 新建") {
                    coordinator.activeDetail = nil
                    showSessionDrawer = false
                }
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.cyan)
            }
            .padding(.horizontal, 14)
            .padding(.top, 14)

            List(coordinator.sessions) { item in
                Button {
                    showSessionDrawer = false
                    Task {
                        await coordinator.openSession(harness: item.harness, sessionId: item.sessionId)
                    }
                } label: {
                    sessionRow(item)
                }
                .listRowBackground(Color.clear)
            }
            .listStyle(.plain)
        }
        .background(Color(red: 0.05, green: 0.07, blue: 0.11).ignoresSafeArea())
    }
}
#endif
