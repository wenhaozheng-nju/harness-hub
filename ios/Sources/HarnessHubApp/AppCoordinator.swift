#if os(iOS)
import Combine
import Foundation
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit
import UserNotifications
import WebKit

public enum WorkbenchDisplayMode: String, CaseIterable, Identifiable {
    case nativeChat = "会话"
    case unifiedAssistant = "助手"
    case webStudio = "网页台"

    public var id: String { rawValue }
}

@MainActor
public final class AppCoordinator: ObservableObject {
    @Published public var displayMode: WorkbenchDisplayMode = .nativeChat
    @Published public var endpoints: [HubEndpoint]
    @Published public var activeEndpoint: HubEndpoint
    @Published public var probeResults: [EndpointProbeResult] = []
    @Published public var tailscaleStatus = TailscaleStatusSnapshot(isTunnelActive: false)
    @Published public var isProbing = false
    @Published public var isOfflineFallback = false

    @Published public var authenticated = false
    @Published public var defaultUsername: String = "codex"
    @Published public var isUnlocked = false
    @Published public var sessions: [HubSessionSummary] = []
    @Published public var selectedHarnessFilter: String = "all"
    @Published public var searchQuery: String = ""
    @Published public var activeDetail: HubSessionDetailPayload?
    @Published public var pendingInteractions: [HubPendingInteraction] = []
    @Published public var workspaces: [HubWorkspaceOption] = []
    @Published public var selectedWorkspacePath: String = ""
    @Published public var modelsByHarness: [String: [String]] = [:]
    @Published public var selectedModelOverride: String = ""
    @Published public var quickCommands: [HubQuickCommand] = []
    @Published public var liveStreamState = LiveRunStreamState()

    /// Native Unified Assistant state
    @Published public var assistantState = AssistantStateSnapshot()
    @Published public var assistantComposerText: String = ""
    @Published public var assistantDispatchMode: String = "auto"
    @Published public var assistantMasterModel: String = ""
    @Published public var isSendingAssistant = false

    /// Partial-selection Quote-Reply state (shared composer experience)
    @Published public var activeQuotes: [QuoteReplyItem] = []
    @Published public var liveSelectionDraft: QuoteReplyItem?
    @Published public var composerText: String = ""
    @Published public var isSendingTurn = false
    @Published public var lastErrorBanner: String?

    @Published public var provisioningStatus: ProvisioningProfileStatus
    @Published public var showControlSheet = false
    @Published public var showOfflineSheet = false
    @Published public var offlineDatabase = OfflineSnapshotDatabase()
    @Published public var webTargetURL: URL?

    public let keychainStore = KeychainAuthStore()
    public let apiClient = HubAPIClient()
    public let offlineStore = OfflineSnapshotStore()
    private let racer = EndpointRacer(timeoutInterval: 2.4)
    private let pathWatcher = NetworkPathWatcher()
    private var sseTask: Task<Void, Never>?
    private var lastSseSeq: Int = 0
    private var backgroundDiff = BackgroundRunDiffEngine()
    public weak var activeWebView: WKWebView?

    private static let endpointsDefaultsKey = "harness_hub_ios_endpoints_v1"
    private static let activeEndpointIdKey = "harness_hub_ios_active_ep_v1"

    public init() {
        let saved: [HubEndpoint]
        if let raw = UserDefaults.standard.data(forKey: Self.endpointsDefaultsKey),
           let decoded = try? JSONDecoder().decode([HubEndpoint].self, from: raw),
           !decoded.isEmpty {
            saved = decoded
        } else {
            saved = HubEndpoint.defaultEndpoints
        }
        self.endpoints = saved
        let savedActiveId = UserDefaults.standard.string(forKey: Self.activeEndpointIdKey)
        let initial = saved.first { $0.id == savedActiveId } ?? saved[0]
        self.activeEndpoint = initial
        self.provisioningStatus = ProvisioningProfileInspector.inspectMainBundle()
        self.webTargetURL = initial.baseURL
    }

    public func bootstrapOnLaunch() async {
        isUnlocked = await keychainStore.authenticateBiometricsIfNeeded()
        guard isUnlocked else { return }

        offlineDatabase = await offlineStore.snapshot()
        requestNotificationAuthorization()
        scheduleSignatureExpiryReminders()

        pathWatcher.start { [weak self] isSatisfied, ts in
            Task { @MainActor in
                guard let self else { return }
                let changedTunnel = self.tailscaleStatus.isTunnelActive != ts.isTunnelActive
                self.tailscaleStatus = ts
                if isSatisfied && (changedTunnel || self.isOfflineFallback) {
                    await self.raceAndConnect(preserveCurrentRoute: true)
                }
            }
        }

        await raceAndConnect(preserveCurrentRoute: false)
    }

    public func raceAndConnect(preserveCurrentRoute: Bool = true) async {
        isProbing = true
        let report = await racer.raceAll(endpoints)
        isProbing = false
        probeResults = report.results
        tailscaleStatus = report.tailscale

        guard let winner = report.winner else {
            isOfflineFallback = true
            offlineDatabase = await offlineStore.snapshot()
            if sessions.isEmpty {
                sessions = offlineDatabase.sessions
            }
            lastErrorBanner = "NAS 服务器暂不可达（已切换本地离线快照）"
            return
        }

        isOfflineFallback = false
        lastErrorBanner = nil
        await switchEndpoint(to: winner.endpoint, preserveCurrentRoute: preserveCurrentRoute)
    }

    public func switchEndpoint(to endpoint: HubEndpoint, preserveCurrentRoute: Bool = true) async {
        activeEndpoint = endpoint
        UserDefaults.standard.set(endpoint.id, forKey: Self.activeEndpointIdKey)

        // Ensure NAS session cookie is valid on this origin via Keychain silent login
        await ensureAuthenticated(on: endpoint)

        let prevURL = preserveCurrentRoute ? (activeWebView?.url ?? webTargetURL) : nil
        if let activeSession = activeDetail?.session {
            webTargetURL = HubRoutePreserver.buildSessionDeepLink(
                baseURLString: endpoint.baseURLString,
                harness: activeSession.harness,
                sessionId: activeSession.sessionId
            )
        } else {
            webTargetURL = HubRoutePreserver.buildTargetURL(
                baseURLString: endpoint.baseURLString,
                preservingFrom: prevURL
            )
        }

        await refreshHubData()
        restartForegroundSSE()
    }

    public func saveEndpoints(_ updated: [HubEndpoint]) {
        endpoints = updated
        if let data = try? JSONEncoder().encode(updated) {
            UserDefaults.standard.set(data, forKey: Self.endpointsDefaultsKey)
        }
    }

    public func ensureAuthenticated(on endpoint: HubEndpoint) async {
        if let status = try? await apiClient.checkAuthStatus(endpoint: endpoint) {
            if let defUser = status.defaultUsername, !defUser.isEmpty {
                defaultUsername = defUser
            }
            if status.authenticated {
                authenticated = true
                await syncSharedCookiesToWebKit()
                return
            }
        }
        guard let creds = keychainStore.loadCredentials(), !creds.password.isEmpty else {
            authenticated = false
            return
        }
        let loginRes = await keychainStore.login(endpoint: endpoint, credentials: creds)
        authenticated = loginRes.authenticated
        if let cookie = loginRes.sessionCookie {
            await WKWebsiteDataStore.default().httpCookieStore.setCookie(cookie)
        } else {
            await syncSharedCookiesToWebKit()
        }
    }

    public func syncSharedCookiesToWebKit() async {
        let store = WKWebsiteDataStore.default().httpCookieStore
        for cookie in HTTPCookieStorage.shared.cookies ?? [] where cookie.name == "harness_hub_session" {
            await store.setCookie(cookie)
        }
    }

    public func models(for harness: String) -> [String] {
        if let list = modelsByHarness[harness], !list.isEmpty {
            return list
        }
        return modelsByHarness["all"] ?? []
    }

    public func refreshHubData() async {
        do {
            let boot = try await apiClient.fetchBootstrap(endpoint: activeEndpoint)
            sessions = boot.sessions
            workspaces = boot.workspaces
            if selectedWorkspacePath.isEmpty, let firstWs = boot.workspaces.first?.path {
                selectedWorkspacePath = firstWs
            }
            modelsByHarness = boot.modelsByHarness
            pendingInteractions = boot.pendingInteractions
            authenticated = true
            isOfflineFallback = false
            lastErrorBanner = nil
            await offlineStore.saveSessions(boot.sessions)

            if let current = activeDetail?.session {
                await openSession(harness: current.harness, sessionId: current.sessionId, haptic: false)
            }
            if let ints = try? await apiClient.fetchPendingInteractions(endpoint: activeEndpoint) {
                pendingInteractions = ints
                _ = backgroundDiff.ingest(sessions: boot.sessions, interactions: ints)
            }
            if let cmds = try? await apiClient.fetchQuickCommands(
                endpoint: activeEndpoint,
                cwd: activeDetail?.session.cwd ?? selectedWorkspacePath,
                harness: activeDetail?.session.harness ?? ""
            ) {
                quickCommands = cmds
            }
            offlineDatabase = await offlineStore.snapshot()
        } catch HubAPIError.unauthorized {
            authenticated = false
            lastErrorBanner = nil
        } catch {
            offlineDatabase = await offlineStore.snapshot()
            if sessions.isEmpty {
                sessions = offlineDatabase.sessions
            }
            lastErrorBanner = error.localizedDescription
        }
    }

    public func openSession(harness: String, sessionId: String, haptic: Bool = true) async {
        if haptic { triggerHaptic(.light) }
        let isSameSession = (activeDetail?.session.harness == harness && activeDetail?.session.sessionId == sessionId)
        if !isSameSession {
            liveStreamState.reset()
        }
        webTargetURL = HubRoutePreserver.buildSessionDeepLink(
            baseURLString: activeEndpoint.baseURLString,
            harness: harness,
            sessionId: sessionId
        )
        let key = "\(harness):\(sessionId)"
        if !isSameSession {
            if let draft = await offlineStore.draft(for: key) {
                activeQuotes = draft.quotes
                composerText = draft.text
            } else {
                activeQuotes = []
                composerText = ""
            }
            liveSelectionDraft = nil
        }

        do {
            let detail = try await apiClient.fetchSessionDetail(
                endpoint: activeEndpoint,
                harness: harness,
                sessionId: sessionId
            )
            activeDetail = detail
            if !detail.session.isRunning {
                liveStreamState.reset()
            }
            await offlineStore.saveTranscript(detail)
            if !detail.session.cwd.isEmpty,
               let cmds = try? await apiClient.fetchQuickCommands(
                   endpoint: activeEndpoint,
                   cwd: detail.session.cwd,
                   harness: harness
               ) {
                quickCommands = cmds
            }
        } catch {
            if let cached = await offlineStore.transcript(for: key) {
                activeDetail = cached
                isOfflineFallback = true
            } else {
                lastErrorBanner = error.localizedDescription
            }
        }
    }

    // MARK: - Partial-Message Selection Quote-Reply

    public func addQuoteReply(_ item: QuoteReplyItem, replaceAll: Bool = false) {
        guard !item.selectedText.isEmpty else { return }
        if replaceAll {
            activeQuotes = [item]
        } else if !activeQuotes.contains(where: { $0.selectedText == item.selectedText }) {
            activeQuotes.append(item)
        }
        liveSelectionDraft = nil
        triggerHaptic(.medium)
        persistCurrentDraft()
    }

    public func removeQuoteReply(id: String) {
        activeQuotes.removeAll { $0.id == id }
        persistCurrentDraft()
    }

    public func clearAllQuotes() {
        activeQuotes.removeAll()
        persistCurrentDraft()
    }

    public func persistCurrentDraft() {
        let key = activeDetail?.session.id ?? "launchpad"
        let quotes = activeQuotes
        let text = composerText
        Task {
            await offlineStore.saveDraft(sessionKey: key, quotes: quotes, text: text)
        }
    }

    public func sendCurrentComposerTurn(newSessionHarness: String = "codex") async {
        let finalPrompt = QuotePromptFormatter.composePrompt(quotes: activeQuotes, userInput: composerText)
        guard !finalPrompt.isEmpty, !isSendingTurn else { return }

        isSendingTurn = true
        triggerHaptic(.medium)
        let targetHarness = activeDetail?.session.harness ?? newSessionHarness
        let targetSid = activeDetail?.session.sessionId
        let targetKey = activeDetail?.session.sessionKey
        let targetAgent = activeDetail?.session.agentId
        let chosenWs = selectedWorkspacePath.isEmpty ? workspaces.first?.path : selectedWorkspacePath
        let targetCwd = (activeDetail?.session.cwd.isEmpty == false) ? activeDetail?.session.cwd : chosenWs
        let expectedTurn = (activeDetail?.canSteer == true) ? activeDetail?.activeTurnId : nil
        let modelParam = selectedModelOverride.isEmpty ? nil : selectedModelOverride

        do {
            let sent = try await apiClient.sendTurn(
                endpoint: activeEndpoint,
                harness: targetHarness,
                sessionId: targetSid,
                sessionKey: targetKey,
                agentId: targetAgent,
                cwd: targetCwd,
                model: modelParam,
                expectedTurnId: expectedTurn,
                prompt: finalPrompt
            )
            activeQuotes.removeAll()
            composerText = ""
            liveStreamState.isStreaming = true
            await offlineStore.saveDraft(sessionKey: "\(targetHarness):\(sent.sessionId)", quotes: [], text: "")
            triggerNotificationHaptic(.success)
            await openSession(harness: targetHarness, sessionId: sent.sessionId, haptic: false)
            await refreshHubData()
        } catch {
            lastErrorBanner = "发送失败：\(error.localizedDescription)"
            triggerNotificationHaptic(.error)
        }
        isSendingTurn = false
    }

    public func respondToPendingInteraction(_ item: HubPendingInteraction, value: String) async {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            try await apiClient.respondToInteraction(
                endpoint: activeEndpoint,
                interaction: item,
                decisionValue: trimmed
            )
            pendingInteractions.removeAll { $0.requestId == item.requestId }
            triggerNotificationHaptic(.success)
            await refreshHubData()
        } catch {
            lastErrorBanner = error.localizedDescription
            triggerNotificationHaptic(.error)
        }
    }

    public func interruptActiveSession() async {
        guard let detail = activeDetail else { return }
        try? await apiClient.interruptSession(
            endpoint: activeEndpoint,
            harness: detail.session.harness,
            sessionId: detail.session.sessionId,
            turnId: detail.activeTurnId,
            runId: detail.activeRunId
        )
        liveStreamState.reset()
        triggerHaptic(.rigid)
        await refreshHubData()
    }

    public func togglePinSession(_ item: HubSessionSummary) async {
        try? await apiClient.updateSessionMeta(
            endpoint: activeEndpoint,
            harness: item.harness,
            sessionId: item.sessionId,
            pinned: !item.pinned
        )
        triggerHaptic(.light)
        await refreshHubData()
    }

    public func renameSession(_ item: HubSessionSummary, newTitle: String) async {
        let clean = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        try? await apiClient.updateSessionMeta(
            endpoint: activeEndpoint,
            harness: item.harness,
            sessionId: item.sessionId,
            title: clean
        )
        triggerHaptic(.light)
        await refreshHubData()
    }

    // MARK: - Unified Assistant Methods

    public func refreshAssistantState() async {
        let currentId = assistantState.activeThread?.id ?? ""
        if let snap = try? await apiClient.fetchAssistantState(endpoint: activeEndpoint, threadId: currentId) {
            assistantState = snap
            if assistantMasterModel.isEmpty {
                assistantMasterModel = snap.selectedMasterModel
            }
        }
    }

    public func selectAssistantThread(_ threadId: String) async {
        triggerHaptic(.light)
        if let detail = try? await apiClient.fetchAssistantThread(endpoint: activeEndpoint, threadId: threadId) {
            assistantState.activeThread = detail
        }
    }

    public func startNewAssistantThread() {
        triggerHaptic(.light)
        assistantState.activeThread = nil
    }

    public func sendAssistantTurn() async {
        let finalPrompt = QuotePromptFormatter.composePrompt(quotes: activeQuotes, userInput: assistantComposerText)
        guard !finalPrompt.isEmpty, !isSendingAssistant else { return }
        isSendingAssistant = true
        triggerHaptic(.medium)
        do {
            let updated = try await apiClient.sendAssistantMessage(
                endpoint: activeEndpoint,
                threadId: assistantState.activeThread?.id,
                prompt: finalPrompt,
                dispatchMode: assistantDispatchMode,
                masterModel: assistantMasterModel
            )
            assistantState.activeThread = updated
            activeQuotes.removeAll()
            assistantComposerText = ""
            triggerNotificationHaptic(.success)
            await refreshAssistantState()
        } catch {
            lastErrorBanner = "统一助手发送失败：\(error.localizedDescription)"
            triggerNotificationHaptic(.error)
        }
        isSendingAssistant = false
    }

    public func triggerAssistantTurnAction(threadId: String, turnId: String, action: String) async {
        triggerHaptic(.medium)
        do {
            try await apiClient.performAssistantTurnAction(
                endpoint: activeEndpoint,
                threadId: threadId,
                turnId: turnId,
                action: action
            )
            await selectAssistantThread(threadId)
        } catch {
            lastErrorBanner = error.localizedDescription
        }
    }

    // MARK: - Foreground SSE & Background Polling + Native Notifications

    public func restartForegroundSSE() {
        sseTask?.cancel()
        guard authenticated else { return }
        let ep = activeEndpoint
        let seq = lastSseSeq
        sseTask = Task { [weak self] in
            guard let self else { return }
            let qs = seq > 0 ? "?afterSeq=\(seq)" : ""
            guard let url = URL(string: ep.baseURLString + "/api/events" + qs) else { return }
            var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 3600)
            req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            do {
                let (bytes, response) = try await URLSession.shared.bytes(for: req)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { return }
                for try await line in bytes.lines {
                    if Task.isCancelled { break }
                    guard let frame = HubSSEFrameParser.parseDataLine(line) else { continue }
                    if let fSeq = frame.seq, fSeq > self.lastSseSeq {
                        self.lastSseSeq = fSeq
                    }
                    if let cur = self.activeDetail?.session,
                       frame.harness == nil || frame.harness == cur.harness,
                       frame.sessionId == nil || frame.sessionId == cur.sessionId {
                        switch frame.type {
                        case "run.started", "run.delta", "run.message", "run.commentary", "run.reasoning", "run.tool":
                            self.liveStreamState.apply(frame)
                        default:
                            break
                        }
                    }
                    switch frame.type {
                    case "run.completed", "run.error":
                        self.liveStreamState.apply(frame)
                        await self.refreshHubData()
                    case "sessions.sync", "interaction.requested", "interaction.resolved":
                        await self.refreshHubData()
                    case "assistant.updated":
                        await self.refreshAssistantState()
                    case "session.transcript", "session.transcript_unavailable":
                        if let cur = self.activeDetail?.session,
                           cur.harness == frame.harness,
                           cur.sessionId == frame.sessionId {
                            await self.openSession(harness: cur.harness, sessionId: cur.sessionId, haptic: false)
                        }
                    default:
                        break
                    }
                }
            } catch {}
        }
    }

    public func stopForegroundSSE() {
        sseTask?.cancel()
        sseTask = nil
    }

    public func performBackgroundCheckOnce() async {
        guard let sessions = try? await apiClient.fetchSessions(endpoint: activeEndpoint, limit: 60),
              let ints = try? await apiClient.fetchPendingInteractions(endpoint: activeEndpoint)
        else {
            return
        }
        let alerts = backgroundDiff.ingest(sessions: sessions, interactions: ints)
        for alert in alerts {
            postLocalNotification(
                id: alert.id,
                title: alert.title,
                body: alert.body,
                deepLinkHash: alert.deepLinkHash
            )
        }
    }

    public func requestNotificationAuthorization() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    public func postLocalNotification(id: String, title: String, body: String, deepLinkHash: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.userInfo = ["id": id, "hash": deepLinkHash]
        let req = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }

    public func scheduleSignatureExpiryReminders() {
        provisioningStatus = ProvisioningProfileInspector.inspectMainBundle()
        let center = UNUserNotificationCenter.current()
        let reminders = provisioningStatus.reminderDates()
        guard !reminders.isEmpty else { return }
        center.removePendingNotificationRequests(withIdentifiers: reminders.map(\.identifier))
        for item in reminders {
            let content = UNMutableNotificationContent()
            content.title = item.title
            content.body = item.body
            content.sound = .default
            let comps = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: item.fireDate)
            let trigger = UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)
            center.add(UNNotificationRequest(identifier: item.identifier, content: content, trigger: trigger))
        }
    }

    public func handleDeepLinkHash(_ hash: String) async {
        let clean = hash.trimmingCharacters(in: CharacterSet(charactersIn: "#/ "))
        let parts = clean.split(separator: "/").map(String.init)
        if parts.count >= 3, parts[0] == "session" {
            await openSession(harness: parts[1], sessionId: parts[2..<parts.count].joined(separator: "/"))
        } else if !hash.isEmpty {
            displayMode = .webStudio
            webTargetURL = URL(string: "\(activeEndpoint.baseURLString)/\(hash.hasPrefix("#") ? hash : "#" + hash)")
        }
    }

    public func triggerHaptic(_ style: UIImpactFeedbackGenerator.FeedbackStyle) {
        UIImpactFeedbackGenerator(style: style).impactOccurred()
    }

    public func triggerNotificationHaptic(_ type: UINotificationFeedbackGenerator.FeedbackType) {
        UINotificationFeedbackGenerator().notificationOccurred(type)
    }

    public var filteredSessions: [HubSessionSummary] {
        sessions.filter { item in
            let matchesHarness = selectedHarnessFilter == "all" || item.harness == selectedHarnessFilter
            guard matchesHarness else { return false }
            let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !q.isEmpty else { return true }
            return item.title.lowercased().contains(q)
                || item.preview.lowercased().contains(q)
                || item.cwd.lowercased().contains(q)
        }
    }
}
#endif
