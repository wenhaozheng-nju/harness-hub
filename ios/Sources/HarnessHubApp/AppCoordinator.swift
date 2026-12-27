#if os(iOS)
import Combine
import Foundation
import Observation
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit
import UserNotifications

public enum HubMainTab: String, CaseIterable, Identifiable, Hashable, Sendable {
    case sessions = "sessions"
    case assistant = "assistant"
    case runtime = "runtime"
    case skills = "skills"
    case kb = "kb"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .sessions: return "会话"
        case .assistant: return "助手"
        case .runtime: return "运行"
        case .skills: return "技能"
        case .kb: return "记忆"
        }
    }

    public var systemImage: String {
        switch self {
        case .sessions: return "bubble.left.and.bubble.right.fill"
        case .assistant: return "sparkles"
        case .runtime: return "waveform.path.ecg"
        case .skills: return "square.grid.2x2.fill"
        case .kb: return "books.vertical.fill"
        }
    }
}

@MainActor
private final class HubTabSelection: Observable {
    private let observation = ObservationRegistrar()
    private var selection: HubMainTab = .sessions

    var value: HubMainTab {
        get {
            observation.access(self, keyPath: \.value)
            return selection
        }
        set {
            guard selection != newValue else { return }
            observation.withMutation(of: self, keyPath: \.value) { selection = newValue }
        }
    }
}

public enum SessionGroupMode: String, CaseIterable, Identifiable, Codable, Sendable {
    case project = "project"
    case custom = "custom"
    case harness = "harness"
    case time = "time"
    case flat = "flat"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .project: return "项目"
        case .custom: return "分组"
        case .harness: return "引擎"
        case .time: return "时间"
        case .flat: return "平铺"
        }
    }
}

public struct FollowUpQueueItem: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var sessionKey: String
    public var harness: String
    public var sessionId: String
    public var prompt: String
    public var quotes: [QuoteReplyItem]
    public var createdAtMs: Double

    public init(
        id: String = UUID().uuidString,
        sessionKey: String,
        harness: String,
        sessionId: String,
        prompt: String,
        quotes: [QuoteReplyItem] = [],
        createdAtMs: Double = Date().timeIntervalSince1970 * 1000.0
    ) {
        self.id = id
        self.sessionKey = sessionKey
        self.harness = harness
        self.sessionId = sessionId
        self.prompt = prompt
        self.quotes = quotes
        self.createdAtMs = createdAtMs
    }
}

@MainActor
public final class HubComposerState: Observable {
    private let registrar = ObservationRegistrar()
    private var draft = ""
    private var ready = false

    public var text: String {
        get {
            registrar.access(self, keyPath: \.text)
            return draft
        }
        set {
            guard newValue != draft else { return }
            registrar.withMutation(of: self, keyPath: \.text) { draft = newValue }
            let hasNewText = newValue.contains { !$0.isWhitespace }
            if ready != hasNewText {
                registrar.withMutation(of: self, keyPath: \.hasText) { ready = hasNewText }
            }
        }
    }

    public var hasText: Bool {
        registrar.access(self, keyPath: \.hasText)
        return ready
    }
}

@MainActor
public final class AppCoordinator: ObservableObject {
    // MARK: Navigation & Global UI
    private let tabSelection = HubTabSelection()
    public var selectedTab: HubMainTab {
        get { tabSelection.value }
        set { tabSelection.value = newValue }
    }
    @Published public var appearanceMode: HubAppearanceMode = .dark
    @Published public var sessionNavigationPath: [HubSessionSummary] = []

    @Published public var showLaunchpadSheet = false
    @Published public var launchpadInitialHarness: String = "codex"
    @Published public var showControlSheet = false
    @Published public var showOfflineSheet = false
    @Published public var showJumpPalette = false
    @Published public var showActivityInbox = false
    @Published public var showDiffSheet = false
    @Published public var showCrossHarnessSheet = false
    @Published public var crossHarnessInitialTab: Int = 0
    private var resumableRelays: [String: (result: HubRelayResult, prompt: String)] = [:]

    private func relaySourceKey(_ source: HubSessionSummary?) -> String {
        "\(activeEndpoint.baseURLString)|\(source?.harness ?? "")|\(source?.sessionId ?? "")"
    }

    func resumableRelay(from source: HubSessionSummary?) -> (result: HubRelayResult, prompt: String)? {
        resumableRelays[relaySourceKey(source)]
    }

    func saveResumableRelay(_ result: HubRelayResult?, prompt: String, from source: HubSessionSummary?) {
        let key = relaySourceKey(source)
        if let result, result.isResumable {
            resumableRelays[key] = (result, prompt)
        } else {
            resumableRelays.removeValue(forKey: key)
        }
    }

    @Published public var toastMessage: String? = nil
    @Published public var toastIsError: Bool = false

    // MARK: Connection, Auth & Diagnostics
    @Published public var endpoints: [HubEndpoint] = []
    @Published public var pinnedEndpointId: String? = nil
    @Published public var activeEndpoint: HubEndpoint = HubEndpoint.defaultEndpoints[0]
    @Published public var probeResults: [EndpointProbeResult] = []
    @Published public var isOfflineFallback = false
    @Published public var sseConnected = false
    @Published public var lastErrorBanner: String? = nil

    @Published public var authenticated = false
    @Published public var username: String = "codex"
    @Published public var isLoggingIn = false
    @Published public var authErrorMessage: String? = nil
    @Published public var requireBiometricUnlock = false
    @Published public var isUnlocked = true

    @Published public var networkSummary: String = "正在检测网络接口…"
    @Published public var provisioningStatus: ProvisioningProfileStatus = ProvisioningProfileInspector.inspectMainBundle()

    // MARK: Bootstrap & Sessions
    @Published public var sessions: [HubSessionSummary] = []
    @Published public var groups: [HubSessionGroup] = []
    @Published public var groupColors: [HubGroupColor] = HubGroupColor.defaults
    @Published public var capabilities: [String: HubHarnessDescriptor] = [:]
    @Published public var modelsByHarness: [String: [String]] = [:]
    @Published public var modelOptionsByHarness: [String: [HubModelOption]] = [:]
    @Published public var workspaces: [HubWorkspaceOption] = []
    @Published public var codexProjects: [HubWorkspaceOption] = []
    @Published public var openclawAgents: [HubOpenClawAgent] = []
    @Published public var pendingInteractions: [HubPendingInteraction] = []
    private var interactionRevision = 0
    private var interactionSnapshotSequence: Int?
    @Published public var quickCommands: [HubQuickCommand] = []

    @Published public var activeDetail: HubSessionDetailPayload? = nil
    @Published public var isLoadingBootstrap = false
    @Published public var isLoadingSessionDetail = false
    @Published public var isSendingTurn = false
    @Published private var steeringTranscripts: [String: HubSteeringTranscript] = [:]

    // Session composer (strictly isolated from Assistant!)
    public let sessionComposer = HubComposerState()
    public var sessionComposerText: String {
        get { sessionComposer.text }
        set { sessionComposer.text = newValue }
    }
    @Published public var sessionQuotes: [QuoteReplyItem] = []
    @Published public var sessionImages: [HubImageUploadItem] = []
    @Published public var sessionLiveSelection: String? = nil
    @Published public var liveStreamState = LiveRunStreamState()
    @Published public var followUpQueue: [FollowUpQueueItem] = []
    @Published public var unreadSessionKeys: Set<String> = []
    @Published public var sessionGroupMode: SessionGroupMode = .project
    @Published public var collapsedGroupIds: Set<String> = []

    // MARK: Unified Assistant (strictly isolated quotes/images!)
    @Published public var assistantState = AssistantStateSnapshot()
    @Published public var assistantScores: AssistantModelScoresPayload? = nil
    @Published public var isLoadingAssistant = false
    @Published public var isSendingAssistant = false
    public let assistantComposer = HubComposerState()
    public var assistantComposerText: String {
        get { assistantComposer.text }
        set { assistantComposer.text = newValue }
    }
    @Published public var assistantQuotes: [QuoteReplyItem] = []
    @Published public var assistantImages: [HubImageUploadItem] = []
    @Published public var assistantLiveSelection: String? = nil

    // MARK: Runtime, Subscriptions & Bridge
    @Published public var overviewSnapshot: HubOverviewSnapshot? = nil
    @Published public var subscriptionsSnapshot: HubSubscriptionsSnapshot? = nil
    @Published public var bridgeDiagnostics: HubBridgeDiagnostics? = nil
    @Published public var isLoadingRuntime = false

    // MARK: Skills Matrix
    @Published public var skillsSnapshot: HubSkillsSnapshot? = nil
    @Published public var isLoadingSkills = false

    // MARK: Knowledge Base / SIM v2
    @Published public var kbSnapshot: HubKBSnapshot? = nil
    @Published public var kbReflectionReport: HubKBReflectionReport? = nil
    @Published public var isLoadingKB = false
    @Published public var isScanningKB = false

    // MARK: Diff Annotations (per-cwd)
    @Published public var diffAnnotations: [DiffAnnotation] = []
    private var diffAnnotationsCwd: String = ""

    // MARK: Offline Cache Readout
    @Published public var offlineDatabase: OfflineSnapshotDatabase = OfflineSnapshotDatabase()

    // MARK: Services & Internal State
    public let apiClient: HubAPIClient
    public let authStore = KeychainAuthStore()
    public let snapshotStore: OfflineSnapshotStore

    private let endpointRacer = EndpointRacer()
    private let endpointConfigStore = HubEndpointConfigStore()
    private let pathWatcher = NetworkPathWatcher()
    private var diffEngine = BackgroundRunDiffEngine()

    private var sseTask: Task<Void, Never>?
    private var sseClientId: String? = nil
    private var sseLastSeq: Int = 0
    private var toastTask: Task<Void, Never>?
    private var detailRefreshTask: Task<Void, Never>?
    private var openSessionRevision = 0
    private var recentTranscripts: [HubSessionDetailPayload] = []
    private var sessionDraftKey: String?
    private var sessionDrafts: [String: OfflineDraftItem?] = [:]
    private var bootstrapRefreshTask: Task<Void, Never>?
    private var assistantRefreshTask: Task<Void, Never>?
    private var deletedAssistantThreadIDs: Set<String> = []
    private var pendingAssistantThreadDeletes: Set<String> = []
    private var assistantSelectionRevision = 0
    private var assistantRefreshCount = 0
    private var pendingAssistantClientRequestId: String? = nil
    private var pendingAssistantDraftDigest: String? = nil
    private var drainingQueueSessionKeys: Set<String> = []
    private var previousRunningKeys: Set<String> = []
    private var sessionsRefreshSequence: UInt64 = 0
    private var sessionsRevision: UInt64 = 0
    private var runtimeRefreshSequence: UInt64 = 0
    private var skillsRefreshSequence: UInt64 = 0
    private var kbRefreshSequence: UInt64 = 0
    private let tabRefreshClock = ContinuousClock()
    private var lastTabRefresh: [HubMainTab: (endpoint: HubEndpoint, completedAt: ContinuousClock.Instant)] = [:]

    private let defaults = UserDefaults.standard
    private let biometricPrefKey = "harness_hub_ios_require_biometric_v1"
    private let appearancePrefKey = "harness_hub_ios_appearance_v2"
    private let groupModePrefKey = "harness_hub_ios_group_mode_v2"
    private let unreadKeysPrefKey = "harness_hub_ios_unread_v2"
    private let queuePrefKey = "harness_hub_ios_followup_queue_v2"

    public init(apiClient: HubAPIClient = HubAPIClient(), snapshotStore: OfflineSnapshotStore = OfflineSnapshotStore()) {
        self.apiClient = apiClient
        self.snapshotStore = snapshotStore
        let endpointState = endpointConfigStore.load(userDefaults: defaults)
        self.endpoints = endpointState.endpoints
        self.pinnedEndpointId = endpointState.pinnedEndpointId
        if let pinnedId = endpointState.pinnedEndpointId,
           let pinned = endpointState.endpoints.first(where: { $0.id == pinnedId }) {
            self.activeEndpoint = pinned
        } else if let first = endpointState.endpoints.first {
            self.activeEndpoint = first
        }

        self.requireBiometricUnlock = defaults.bool(forKey: biometricPrefKey)
        if let rawApp = defaults.string(forKey: appearancePrefKey),
           let mode = HubAppearanceMode(rawValue: rawApp) {
            self.appearanceMode = mode
        }
        if let rawGrp = defaults.string(forKey: groupModePrefKey),
           let gm = SessionGroupMode(rawValue: rawGrp) {
            self.sessionGroupMode = gm
        }
        if let savedUnread = defaults.array(forKey: unreadKeysPrefKey) as? [String] {
            self.unreadSessionKeys = Set(savedUnread)
        }
        if let qData = defaults.data(forKey: queuePrefKey),
           let savedQueue = try? JSONDecoder().decode([FollowUpQueueItem].self, from: qData) {
            self.followUpQueue = savedQueue
        }
    }

    // MARK: Computed Badges & Summaries

    public var totalActivityBadgeCount: Int {
        pendingInteractions.count + unreadSessionKeys.count
    }

    public var assistantAttentionCount: Int {
        let urgent: Set<String> = ["running", "awaiting_confirm", "waiting_input", "needs_escalation"]
        return assistantState.threads.filter { urgent.contains($0.status) }.count
    }

    public var runningSessionCount: Int {
        sessions.filter { $0.isRunning || $0.isWaitingInput }.count
    }

    public var activeEndpointLatencyMs: Int? {
        probeResults.first(where: { $0.endpoint.id == activeEndpoint.id })?.latencyMs
    }

    public var statusCapsuleText: String {
        if isOfflineFallback { return "离线快照" }
        if !authenticated { return "\(activeEndpoint.kind.badgeTitle) · 待登录" }
        if let ms = activeEndpointLatencyMs {
            return "\(activeEndpoint.kind.badgeTitle) \(ms)ms"
        }
        return activeEndpoint.kind.badgeTitle
    }

    // MARK: Haptics & Toast

    public func triggerHaptic(_ style: UIImpactFeedbackGenerator.FeedbackStyle = .light) {
        UIImpactFeedbackGenerator(style: style).impactOccurred()
    }

    public func triggerNotifyHaptic(_ type: UINotificationFeedbackGenerator.FeedbackType) {
        UINotificationFeedbackGenerator().notificationOccurred(type)
    }

    public func showToast(_ message: String, isError: Bool = false) {
        toastTask?.cancel()
        toastMessage = message
        toastIsError = isError
        if isError {
            triggerNotifyHaptic(.error)
        }
        toastTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_600_000_000)
            guard !Task.isCancelled else { return }
            self?.toastMessage = nil
        }
    }

    private func showRefreshError(_ error: Error) {
        guard !Task.isCancelled, !HubAPIClient.isCancellation(error) else { return }
        showToast(error.localizedDescription, isError: true)
    }

    // MARK: Appearance & Preferences

    public func setAppearanceMode(_ mode: HubAppearanceMode) {
        appearanceMode = mode
        defaults.set(mode.rawValue, forKey: appearancePrefKey)
    }

    public func setSessionGroupMode(_ mode: SessionGroupMode) {
        sessionGroupMode = mode
        defaults.set(mode.rawValue, forKey: groupModePrefKey)
    }

    public func toggleGroupCollapsed(_ groupId: String) {
        if collapsedGroupIds.contains(groupId) {
            collapsedGroupIds.remove(groupId)
        } else {
            collapsedGroupIds.insert(groupId)
        }
    }

    public func toggleAllGroupsCollapsed(allIds: [String]) {
        if collapsedGroupIds.count >= allIds.count && !allIds.isEmpty {
            collapsedGroupIds.removeAll()
        } else {
            collapsedGroupIds = Set(allIds)
        }
    }

    public func setRequireBiometricUnlock(_ enabled: Bool) {
        requireBiometricUnlock = enabled
        defaults.set(enabled, forKey: biometricPrefKey)
    }

    public func lockIfBiometricRequired() {
        if requireBiometricUnlock {
            isUnlocked = false
        }
    }

    // MARK: Lifecycle & Network Bootstrap

    public func bootstrapOnLaunch() async {
        provisioningStatus = ProvisioningProfileInspector.inspectMainBundle()
        offlineDatabase = await snapshotStore.snapshot()
        if sessions.isEmpty && !offlineDatabase.sessions.isEmpty {
            sessions = offlineDatabase.sessions
            groups = offlineDatabase.cachedGroups
            subscriptionsSnapshot = offlineDatabase.cachedSubscriptions
        }

        if requireBiometricUnlock {
            isUnlocked = await authStore.authenticateBiometricsIfNeeded(reason: "验证 Face ID 以解锁 Harness Hub")
            if !isUnlocked { return }
        } else {
            isUnlocked = true
        }

        await requestNotificationPermission()
        scheduleProvisioningRemindersIfNeeded()
        startNetworkWatcher()
        await raceAndConnect()
    }

    private func startNetworkWatcher() {
        pathWatcher.start { [weak self] _, _ in
            Task { @MainActor [weak self] in
                guard let self, self.isUnlocked else { return }
                await self.raceAndConnect()
            }
        }
    }

    public func raceAndConnect(forceIgnorePin: Bool = false) async {
        guard isUnlocked else { return }
        let netInfo = TailscaleDetector.inspectCurrentInterfaces()
        networkSummary = netInfo.summaryText

        let preferred = forceIgnorePin ? nil : pinnedEndpointId
        let report = await endpointRacer.raceAll(endpoints, preferredEndpointId: preferred)
        probeResults = report.results

        let winner: HubEndpoint?
        if let pinnedId = preferred,
           let pinnedResult = report.results.first(where: { $0.endpoint.id == pinnedId && $0.reachable }) {
            winner = pinnedResult.endpoint
        } else {
            winner = report.winner?.endpoint ?? report.results.first(where: { $0.reachable })?.endpoint
        }

        if let winner {
            let switched = winner.id != activeEndpoint.id || winner.baseURLString != activeEndpoint.baseURLString
            activeEndpoint = winner
            isOfflineFallback = false
            lastErrorBanner = nil
            await ensureAuthenticated()
            if authenticated {
                await refreshBootstrap(quiet: !switched)
                startForegroundSSE()
                if selectedTab == .assistant {
                    await refreshAssistantState(probe: false, quiet: true)
                }
            }
        } else {
            isOfflineFallback = true
            sseConnected = false
            let summary = report.results.prefix(2).compactMap { r in
                "\(r.endpoint.name): \(r.errorSummary ?? "不可达")"
            }.joined(separator: " · ")
            lastErrorBanner = summary.isEmpty ? "当前网络暂不可达，已切换离线快照" : "暂不可达（\(summary)）"
            offlineDatabase = await snapshotStore.snapshot()
            if sessions.isEmpty {
                sessions = offlineDatabase.sessions
            }
        }
    }

    // MARK: Endpoint CRUD

    private func persistEndpoints() {
        let state = HubEndpointConfigState(endpoints: endpoints, pinnedEndpointId: pinnedEndpointId)
        endpointConfigStore.save(state, userDefaults: defaults)
    }

    public func selectAndPinEndpoint(_ endpoint: HubEndpoint) async {
        pinnedEndpointId = endpoint.id
        activeEndpoint = endpoint
        persistEndpoints()
        isOfflineFallback = false
        lastErrorBanner = nil
        await ensureAuthenticated()
        if authenticated {
            await refreshBootstrap(quiet: false)
            startForegroundSSE()
        }
    }

    public func clearPinnedEndpoint() async {
        pinnedEndpointId = nil
        persistEndpoints()
        await raceAndConnect(forceIgnorePin: true)
    }

    public func addCustomEndpoint(name: String, baseURL: String, kind: HubRouteKind = .custom) -> String? {
        let trimmedURL = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard HubEndpoint.validateBaseURL(trimmedURL) != nil else {
            return "请输入有效的 http:// 或 https:// 地址"
        }
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "自定义节点" : name.trimmingCharacters(in: .whitespacesAndNewlines)
        let ep = HubEndpoint(
            id: "custom-\(UUID().uuidString.prefix(8))",
            name: cleanName,
            baseURLString: trimmedURL,
            healthPath: "/api/bridge-health",
            kind: kind,
            enabled: true,
            isBundledPreset: false
        )
        endpoints.append(ep)
        persistEndpoints()
        Task { await raceAndConnect() }
        return nil
    }

    public func updateEndpoint(_ endpoint: HubEndpoint) -> String? {
        guard HubEndpoint.validateBaseURL(endpoint.baseURLString) != nil else {
            return "请输入有效的 http:// 或 https:// 地址"
        }
        if let idx = endpoints.firstIndex(where: { $0.id == endpoint.id }) {
            endpoints[idx] = endpoint
            persistEndpoints()
            return nil
        }
        return "未找到该通道"
    }

    public func deleteEndpoint(id: String) {
        endpoints.removeAll { $0.id == id }
        if pinnedEndpointId == id { pinnedEndpointId = nil }
        persistEndpoints()
    }

    public func resetEndpointsToPresets() async {
        let state = endpointConfigStore.resetToBundledPresets(userDefaults: defaults)
        endpoints = state.endpoints
        pinnedEndpointId = nil
        showToast("已恢复默认预设通道")
        await raceAndConnect(forceIgnorePin: true)
    }

    // MARK: Auth

    public func ensureAuthenticated() async {
        let session = await apiClient.urlSession
        if let st = try? await apiClient.fetchAuthStatus(endpoint: activeEndpoint) {
            if let def = st.defaultUsername, !def.isEmpty, username.isEmpty {
                username = def
            }
            if st.authenticated {
                authenticated = true
                if let u = st.username, !u.isEmpty { username = u }
                authErrorMessage = nil
                return
            }
        }

        if let saved = authStore.loadCredentials() {
            username = saved.username
            let res = await authStore.login(endpoint: activeEndpoint, credentials: saved, session: session)
            if res.authenticated {
                authenticated = true
                authErrorMessage = nil
                return
            } else {
                authErrorMessage = res.errorMessage
            }
        }
        authenticated = false
    }

    public func loginWithPassword(username: String, password: String, saveToKeychain: Bool = true) async -> Bool {
        let cleanUser = username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "codex" : username.trimmingCharacters(in: .whitespacesAndNewlines)
        isLoggingIn = true
        authErrorMessage = nil
        defer { isLoggingIn = false }

        let creds = HubStoredCredentials(username: cleanUser, password: password)
        let session = await apiClient.urlSession
        let res = await authStore.login(endpoint: activeEndpoint, credentials: creds, session: session)
        if res.authenticated {
            if saveToKeychain {
                try? authStore.saveCredentials(creds)
            }
            self.username = cleanUser
            authenticated = true
            lastErrorBanner = nil
            triggerNotifyHaptic(.success)
            showToast("登录成功")
            await refreshBootstrap(quiet: false)
            startForegroundSSE()
            return true
        } else {
            authenticated = false
            authErrorMessage = res.errorMessage ?? "登录失败，请检查账号或密码"
            triggerNotifyHaptic(.error)
            return false
        }
    }

    public func logoutAndReset(clearKeychain: Bool = true) async {
        stopForegroundSSE()
        let session = await apiClient.urlSession
        await authStore.logout(endpoint: activeEndpoint, session: session)
        if clearKeychain {
            authStore.clearCredentials()
        }
        authenticated = false
        resumableRelays.removeAll()
        lastTabRefresh.removeAll()
        sessions = []
        openSessionRevision += 1
        detailRefreshTask?.cancel()
        sessionDraftKey = nil
        sessionDrafts.removeAll()
        activeDetail = nil
        recentTranscripts.removeAll()
        sessionNavigationPath = []
        pendingInteractions = []
        interactionRevision &+= 1
        interactionSnapshotSequence = nil
        steeringTranscripts.removeAll()
        assistantState = AssistantStateSnapshot()
        deletedAssistantThreadIDs.removeAll()
        assistantSelectionRevision += 1
        overviewSnapshot = nil
        subscriptionsSnapshot = nil
        skillsSnapshot = nil
        kbSnapshot = nil
        await snapshotStore.clearAllCaches(keepDrafts: false)
        offlineDatabase = await snapshotStore.snapshot()
        showToast(clearKeychain ? "已退出登录并清除钥匙串" : "已退出登录")
    }

    public func clearSavedKeychain() {
        authStore.clearCredentials()
        showToast("已清除保存的登录密码")
    }

    // MARK: Bootstrap & Sessions

    public func refreshBootstrap(quiet: Bool = true) async {
        guard authenticated else { return }
        if !quiet { isLoadingBootstrap = true }
        defer { if !quiet { isLoadingBootstrap = false } }
        let endpoint = activeEndpoint
        let pendingRevision = interactionRevision
        let listRevision = sessionsRevision
        do {
            let boot = try await apiClient.fetchBootstrap(endpoint: endpoint)
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint else { return }
            applyBootstrap(boot, applySessions: listRevision == sessionsRevision, applyInteractions: pendingRevision == interactionRevision)
            lastErrorBanner = nil
            isOfflineFallback = false
        } catch {
            guard !Task.isCancelled, endpoint == activeEndpoint else { return }
            if case HubAPIError.unauthorized = error {
                authenticated = false
                authErrorMessage = "登录已过期，请重新登录"
            } else if !quiet {
                showRefreshError(error)
            }
        }
    }

    private func applyBootstrap(_ boot: HubBootstrapPayload, applySessions: Bool, applyInteractions: Bool) {
        if applySessions {
            updateUnreadFromTransition(newSessions: boot.sessions)
            if sessions != boot.sessions { sessions = boot.sessions }
        }
        groups = boot.groups
        if !boot.groupColors.isEmpty { groupColors = boot.groupColors }
        capabilities = boot.capabilities
        modelsByHarness = boot.modelsByHarness
        modelOptionsByHarness = boot.models
        workspaces = boot.workspaces
        codexProjects = boot.codexProjects
        openclawAgents = boot.openclawAgents
        if applyInteractions { replacePendingInteractions(boot.pendingInteractions) }
        if let ov = boot.overview { overviewSnapshot = ov }
        if let sub = boot.subscriptions { subscriptionsSnapshot = sub }

        let listRevision = sessionsRevision
        Task {
            if applySessions, listRevision == sessionsRevision {
                await snapshotStore.saveSessions(boot.sessions)
            }
            await snapshotStore.saveGroups(boot.groups)
            if let sub = boot.subscriptions {
                await snapshotStore.saveSubscriptions(sub)
            }
            let snap = await snapshotStore.snapshot()
            await MainActor.run { self.offlineDatabase = snap }
        }
    }

    @discardableResult
    public func refreshSessions(fresh: Bool = true, quiet: Bool = false) async -> Bool {
        guard authenticated else { return false }
        let endpoint = activeEndpoint
        sessionsRefreshSequence &+= 1
        let requestSequence = sessionsRefreshSequence
        do {
            let list = try await apiClient.fetchSessions(endpoint: endpoint, fresh: fresh)
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint,
                  requestSequence == sessionsRefreshSequence else { return false }
            sessionsRevision &+= 1
            updateUnreadFromTransition(newSessions: list)
            if sessions != list { sessions = list }
            await snapshotStore.saveSessions(list)
            return true
        } catch {
            guard !Task.isCancelled, endpoint == activeEndpoint, requestSequence == sessionsRefreshSequence else { return false }
            if case HubAPIError.unauthorized = error {
                authenticated = false
                authErrorMessage = "登录已过期，请重新登录"
            } else if !quiet {
                showRefreshError(error)
            }
            return false
        }
    }

    public func refreshTabIfStale(_ tab: HubMainTab) async {
        guard authenticated, !isOfflineFallback, selectedTab == tab else { return }
        let endpoint = activeEndpoint
        // Rapidly passing through a tab should leave its cached contents available
        // without starting work that competes with the destination tab.
        try? await Task.sleep(for: .milliseconds(150))
        guard !Task.isCancelled, authenticated, !isOfflineFallback, selectedTab == tab,
              endpoint == activeEndpoint else { return }

        let interval: Duration = switch tab {
        case .sessions, .assistant: .seconds(12)
        case .runtime: .seconds(20)
        case .skills, .kb: .seconds(45)
        }
        if let last = lastTabRefresh[tab], last.endpoint == endpoint,
           last.completedAt.duration(to: tabRefreshClock.now) < interval { return }

        let refreshed: Bool
        switch tab {
        case .sessions:
            if activeDetail != nil { scheduleActiveDetailRefresh() }
            refreshed = await refreshSessions(fresh: false, quiet: true)
        case .assistant:
            guard assistantRefreshCount == 0 else { return }
            refreshed = await refreshAssistantState(probe: false, quiet: !assistantState.threads.isEmpty)
        case .runtime:
            guard !isLoadingRuntime else { return }
            refreshed = await refreshRuntimeAndSubscriptions(fresh: false)
        case .skills:
            guard !isLoadingSkills else { return }
            refreshed = await refreshSkills()
        case .kb:
            guard !isLoadingKB else { return }
            refreshed = await refreshKB()
        }
        if refreshed, !Task.isCancelled, endpoint == activeEndpoint {
            lastTabRefresh[tab] = (endpoint, tabRefreshClock.now)
        }
    }

    public func transcriptMessages(_ detail: HubSessionDetailPayload) -> [HubMessageItem] {
        steeringTranscripts[detail.session.id]?.messages(merging: detail.messages) ?? detail.messages
    }

    private func reconcileSteeringTranscript(for key: String, with messages: [HubMessageItem]) {
        guard var transcript = steeringTranscripts[key] else { return }
        transcript.reconcile(with: messages)
        if transcript != steeringTranscripts[key] { steeringTranscripts[key] = transcript }
    }

    private func rememberTranscript(_ detail: HubSessionDetailPayload) {
        recentTranscripts.removeAll { $0.session.id == detail.session.id }
        recentTranscripts.insert(detail, at: 0)
        if recentTranscripts.count > 6 { recentTranscripts.removeLast() }
    }

    private func rememberFocusedLiveRun() {
        let stream = liveStreamState
        guard stream.isStreaming || !stream.liveText.isEmpty, var detail = activeDetail,
              detail.session.harness == stream.targetHarness,
              detail.session.sessionId == stream.targetSessionId else { return }
        detail.liveRunActive = stream.isStreaming
        detail.activeRunId = stream.activeRunId ?? detail.activeRunId
        if stream.isStreaming {
            detail.activeTurnId = stream.activeTurnId ?? detail.activeTurnId
        } else {
            detail.terminalTurnId = stream.activeTurnId ?? detail.terminalTurnId
            detail.activeTurnId = nil
        }
        detail.liveAssistantText = stream.liveText
        detail.liveReasoningText = stream.isStreaming ? stream.reasoningText : ""
        rememberTranscript(detail)
    }

    private func restoreCachedLiveRun(_ detail: HubSessionDetailPayload) {
        guard detail.liveRunActive || !detail.liveAssistantText.isEmpty else { return }
        var stream = liveStreamState
        stream.liveText = detail.liveAssistantText
        stream.reasoningText = detail.liveReasoningText
        stream.activeRunId = detail.activeRunId
        stream.activeTurnId = detail.liveRunActive ? detail.activeTurnId : detail.terminalTurnId
        stream.isStreaming = detail.liveRunActive
        if stream != liveStreamState { liveStreamState = stream }
    }

    private func syncLiveRunFromDetail(_ detail: inout HubSessionDetailPayload, previous: HubSessionDetailPayload?) {
        var next = liveStreamState
        guard next.targetHarness == detail.session.harness, next.targetSessionId == detail.session.sessionId else { return }
        guard detail.liveRunActive else {
            let reply = next.liveText.trimmingCharacters(in: .whitespacesAndNewlines)
            let sameTerminal = detail.terminalTurnId != nil && detail.terminalTurnId == next.activeTurnId
            let unchangedHistory = detail.terminalTurnId == nil && !next.isStreaming &&
                previous?.session.id == detail.session.id && previous?.messages.last == detail.messages.last
            if !reply.isEmpty, sameTerminal || unchangedHistory {
                let observedThrough = previous?.messages.last?.createdAtMs ?? 0
                let lastUser = detail.messages.lastIndex { $0.role == "user" && !$0.systemContext }
                let currentTurn = detail.messages.suffix(from: lastUser.map { $0 + 1 } ?? detail.messages.startIndex)
                let nativeHasReply = currentTurn.contains {
                    $0.role == "assistant" && $0.phase != "commentary" &&
                        ($0.text.hasPrefix(reply) || (sameTerminal && !$0.text.isEmpty &&
                         $0.createdAtMs > observedThrough && $0.phase == "final_answer"))
                }
                if !nativeHasReply {
                    // The previously displayed text remains a live card until native history contains the reply.
                    detail.liveAssistantText = next.liveText
                    detail.terminalTurnId = detail.terminalTurnId ?? next.activeTurnId
                    let turn = next.activeTurnId
                    let run = next.activeRunId
                    next.reset()
                    next.liveText = detail.liveAssistantText
                    next.activeTurnId = turn
                    next.activeRunId = run
                    if next != liveStreamState { liveStreamState = next }
                    return
                }
            }
            next.reset()
            if next != liveStreamState { liveStreamState = next }
            return
        }

        let changedRun: Bool
        if let currentTurn = next.activeTurnId, let incomingTurn = detail.activeTurnId {
            changedRun = currentTurn != incomingTurn
        } else if let currentRun = next.activeRunId, let incomingRun = detail.activeRunId {
            changedRun = currentRun != incomingRun
        } else {
            changedRun = false
        }
        if changedRun { next.reset() }
        if !next.liveText.hasPrefix(detail.liveAssistantText) { next.liveText = detail.liveAssistantText }
        if !next.reasoningText.hasPrefix(detail.liveReasoningText) { next.reasoningText = detail.liveReasoningText }
        next.activeRunId = detail.activeRunId ?? next.activeRunId
        next.activeTurnId = detail.activeTurnId ?? next.activeTurnId
        next.isStreaming = detail.session.isRunning || !next.liveText.isEmpty || !next.reasoningText.isEmpty
        if next != liveStreamState { liveStreamState = next }
    }

    private static func retainObservedTranscriptTail(_ detail: inout HubSessionDetailPayload, previous: HubSessionDetailPayload?) {
        guard let previous, detail.session.id == previous.session.id,
              detail.activeTurnId == nil || previous.activeTurnId == nil || detail.activeTurnId == previous.activeTurnId else { return }
        let sameTerminal = detail.terminalTurnId != nil && detail.terminalTurnId == previous.terminalTurnId
        if let terminal = detail.terminalTurnId, previous.terminalTurnId != nil,
           !sameTerminal, terminal != previous.activeTurnId { return }
        if detail.messages.isEmpty && sameTerminal {
            detail.messages = previous.messages
            return
        }
        guard let last = detail.messages.last,
              let index = previous.messages.lastIndex(where: { $0.id == last.id && $0.role == last.role }) else { return }

        let known = previous.messages[index]
        let older = detail.session.updatedAtMs < previous.session.updatedAtMs
        let busy = (detail.liveRunActive || detail.session.isWaitingInput)
            && (previous.liveRunActive || previous.session.isWaitingInput)
        let extendsKnown = !last.text.isEmpty && known.text.count > last.text.count && known.text.hasPrefix(last.text)
        let sameAnchor = last.text == known.text || extendsKnown
        let sameUpdatedAt = detail.session.updatedAtMs > 0 && detail.session.updatedAtMs == previous.session.updatedAtMs
        let overlappingLag = sameAnchor && (sameTerminal || (sameUpdatedAt && last.createdAtMs > 0 && last.createdAtMs == known.createdAtMs))
        let retainTail = index < previous.messages.count - 1 && (older || (busy && last.createdAtMs > 0) || overlappingLag)
        let retainText = extendsKnown && (older || busy || overlappingLag)
        guard retainText || retainTail else { return }
        if retainText {
            detail.messages[detail.messages.count - 1] = known
        }
        if retainTail {
            let incomingIDs = Set(detail.messages.map(\.id))
            detail.messages.append(contentsOf: previous.messages[(index + 1)...].filter { !incomingIDs.contains($0.id) })
        }
        if detail.terminalTurnId == nil && !detail.liveRunActive {
            detail.terminalTurnId = previous.terminalTurnId
        }
        if older {
            detail.session.updatedAtMs = previous.session.updatedAtMs
            detail.session.status = previous.session.status
            detail.liveRunActive = previous.liveRunActive
            detail.activeTurnId = previous.activeTurnId
            detail.activeRunId = previous.activeRunId
            detail.canReply = previous.canReply
            detail.canSteer = previous.canSteer
            detail.canInterrupt = previous.canInterrupt
        }
    }

    public func openSession(_ summary: HubSessionSummary, pushIfNeeded: Bool = true, fresh: Bool = false) async {
        openSessionRevision += 1
        let revision = openSessionRevision
        let endpoint = activeEndpoint
        let isDifferentSession = sessionDraftKey != summary.id
        if isDifferentSession { rememberFocusedLiveRun() }
        sessionDraftKey = summary.id
        detailRefreshTask?.cancel()
        selectedTab = .sessions
        if pushIfNeeded, sessionNavigationPath.last?.id != summary.id {
            sessionNavigationPath = [summary]
        }
        markSessionRead(summary.id)
        isLoadingSessionDetail = true
        defer {
            if openSessionRevision == revision { isLoadingSessionDetail = false }
        }

        if isDifferentSession {
            activeDetail = recentTranscripts.first { $0.session.id == summary.id }
            quickCommands = []
            sessionComposerText = ""
            sessionQuotes = []
            sessionImages = []
            sessionLiveSelection = nil
            let saved = await snapshotStore.draft(for: summary.id)
            guard !Task.isCancelled, endpoint == activeEndpoint, openSessionRevision == revision else { return }
            let draft = sessionDrafts[summary.id] ?? saved
            sessionComposerText = draft?.text ?? ""
            sessionQuotes = draft?.quotes ?? []
        }

        if liveStreamState.targetHarness != summary.harness || liveStreamState.targetSessionId != summary.sessionId {
            liveStreamState.bind(harness: summary.harness, sessionId: summary.sessionId)
            if let detail = activeDetail { restoreCachedLiveRun(detail) }
        }
        if let cid = sseClientId {
            let ep = activeEndpoint
            let h = summary.harness
            let sid = summary.sessionId
            Task { try? await apiClient.setEventFocus(endpoint: ep, clientId: cid, harness: h, sessionId: sid) }
        }

        if activeDetail == nil, let cached = await snapshotStore.transcript(for: summary.id) {
            guard !Task.isCancelled, endpoint == activeEndpoint, openSessionRevision == revision else { return }
            activeDetail = cached
            restoreCachedLiveRun(cached)
        }
        guard !Task.isCancelled, endpoint == activeEndpoint, openSessionRevision == revision else { return }

        do {
            let pendingRevision = interactionRevision
            var detail = try await apiClient.fetchSessionDetail(
                endpoint: endpoint,
                harness: summary.harness,
                sessionId: summary.sessionId,
                limit: 0,
                fresh: fresh
            )
            guard !Task.isCancelled, endpoint == activeEndpoint, openSessionRevision == revision else { return }
            reconcileDetailInteractions(&detail, requestedAt: pendingRevision)
            Self.retainObservedTranscriptTail(&detail, previous: activeDetail)
            reconcileSteeringTranscript(for: detail.session.id, with: detail.messages)
            syncLiveRunFromDetail(&detail, previous: activeDetail)
            activeDetail = detail
            rememberTranscript(detail)
            await snapshotStore.saveTranscript(detail)
            let snapshots = await snapshotStore.snapshot()
            guard !Task.isCancelled, endpoint == activeEndpoint, openSessionRevision == revision else { return }
            offlineDatabase = snapshots
            if let cmds = try? await apiClient.fetchQuickCommands(endpoint: endpoint, cwd: detail.session.cwd, harness: detail.session.harness),
               !Task.isCancelled, endpoint == activeEndpoint, openSessionRevision == revision {
                quickCommands = cmds
            }
        } catch {
            guard !Task.isCancelled, !HubAPIClient.isCancellation(error), endpoint == activeEndpoint,
                  openSessionRevision == revision else { return }
            if activeDetail == nil, let cached = await snapshotStore.transcript(for: summary.id) {
                guard !Task.isCancelled, endpoint == activeEndpoint, openSessionRevision == revision else { return }
                activeDetail = cached
            }
            if fresh || activeDetail == nil {
                showRefreshError(error)
            }
        }
    }

    public func closeActiveSession() {
        rememberFocusedLiveRun()
        openSessionRevision += 1
        detailRefreshTask?.cancel()
        sessionDraftKey = nil
        isLoadingSessionDetail = false
        activeDetail = nil
        liveStreamState.unbind()
        if let cid = sseClientId {
            let ep = activeEndpoint
            Task { try? await apiClient.setEventFocus(endpoint: ep, clientId: cid, harness: "", sessionId: "") }
        }
    }

    public func persistSessionDraftDebounced() {
        guard let key = sessionDraftKey else { return }
        updateSessionDraft(key, text: sessionComposerText, quotes: sessionQuotes)
    }

    private func updateSessionDraft(_ key: String, text: String, quotes: [QuoteReplyItem]) {
        let empty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && quotes.isEmpty
        let draft = empty ? nil : OfflineDraftItem(sessionKey: key, quotes: quotes, text: text)
        sessionDrafts[key] = .some(draft)
        Task {
            guard sessionDrafts[key] == .some(draft) else { return }
            await snapshotStore.saveDraftDebounced(sessionKey: key, quotes: quotes, text: text)
        }
    }

    // MARK: Session Quote & Image Management (Isolated)

    public func appendSessionQuote(roleLabel: String, text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        sessionQuotes.append(QuoteReplyItem(sourceLabel: roleLabel, selectedText: trimmed))
        sessionLiveSelection = nil
        triggerHaptic(.light)
        persistSessionDraftDebounced()
    }

    public func removeSessionQuote(id: String) {
        sessionQuotes.removeAll { $0.id == id }
        persistSessionDraftDebounced()
    }

    public func clearSessionQuotes() {
        sessionQuotes.removeAll()
        persistSessionDraftDebounced()
    }

    // MARK: Launch New Session & Send / Steer / Queue

    public func launchNewSession(harness: String, request: HubSendTurnRequest) async -> Bool {
        guard authenticated else {
            showControlSheet = true
            return false
        }
        isSendingTurn = true
        defer { isSendingTurn = false }
        do {
            let resp = try await apiClient.sendTurn(endpoint: activeEndpoint, harness: harness, request: request)
            triggerNotifyHaptic(.success)
            showLaunchpadSheet = false
            let createdSummary = HubSessionSummary(
                harness: harness,
                sessionId: resp.sessionId,
                title: request.title?.isEmpty == false ? request.title! : String(request.prompt.prefix(40)),
                preview: request.prompt,
                cwd: request.cwd ?? "",
                model: request.model ?? "",
                status: "running",
                updatedAtMs: Date().timeIntervalSince1970 * 1000.0,
                sessionKey: resp.sessionKey,
                agentId: request.agentId,
                activeRunId: resp.runId
            )
            upsertSessionSummary(createdSummary)
            await openSession(createdSummary, pushIfNeeded: true)
            return true
        } catch {
            showToast(error.localizedDescription, isError: true)
            return false
        }
    }

    public func sendActiveSessionTurn(
        overrideModel: String? = nil,
        overrideEffort: String? = nil,
        overridePermission: String? = nil,
        overrideMode: String? = nil,
        steer: Bool = false
    ) async {
        guard !isSendingTurn, let detail = activeDetail, sessionDraftKey == detail.session.id else { return }
        let composed = QuotePromptFormatter.composePrompt(quotes: sessionQuotes, userInput: sessionComposerText)
        let hasImages = !sessionImages.isEmpty
        guard !composed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || hasImages else { return }

        let s = detail.session
        if hasImages && s.nativeDesktopConnected == true {
            showToast("Claude Desktop 连接仅接收文字，请在桌面添加图片", isError: true)
            return
        }
        var req = HubSendTurnRequest(prompt: composed)
        req.sessionId = s.sessionId
        req.sessionKey = s.sessionKey
        req.cwd = s.cwd.isEmpty ? nil : s.cwd
        req.agentId = s.agentId
        req.model = (overrideModel?.isEmpty == false) ? overrideModel : (s.model.isEmpty ? nil : s.model)
        req.reasoningEffort = (overrideEffort?.isEmpty == false) ? overrideEffort : (s.reasoningEffort.isEmpty ? nil : s.reasoningEffort)
        if let perm = overridePermission, !perm.isEmpty {
            applyPermissionField(perm, harness: s.harness, to: &req)
        }
        if let m = overrideMode, !m.isEmpty {
            applyModeField(m, harness: s.harness, to: &req)
        }
        req.images = sessionImages
        if steer {
            let isAntigravity = s.harness == "antigravity"
            let turnId = s.nativeDesktopConnected == true || isAntigravity ? detail.activeTurnId
                : (liveStreamState.activeTurnId ?? detail.activeTurnId)
            if let turnId, !turnId.isEmpty {
                req.expectedTurnId = turnId
            } else if !isAntigravity {
                showToast("活动轮次已变化，请刷新会话后再试", isError: true)
                scheduleActiveDetailRefresh()
                return
            }
            if isAntigravity { req.steer = true }
        }

        let prevText = sessionComposerText
        let prevQuotes = sessionQuotes
        let prevImages = sessionImages
        sessionComposerText = ""
        sessionQuotes = []
        sessionImages = []
        updateSessionDraft(s.id, text: "", quotes: [])
        isSendingTurn = true
        defer { isSendingTurn = false }

        let optimisticId = "optimistic-user-\(UUID().uuidString)"
        if steer {
            var transcript = steeringTranscripts[s.id, default: HubSteeringTranscript()]
            transcript.insert(HubMessageItem(id: optimisticId, role: "user", text: composed,
                                             createdAtMs: Date().timeIntervalSince1970 * 1000), existing: detail.messages)
            steeringTranscripts[s.id] = transcript
        }
        do {
            let resp = try await apiClient.sendTurn(endpoint: activeEndpoint, harness: s.harness, request: req)
            triggerHaptic(.medium)
            guard sessionDraftKey == s.id else { return }
            if steer {
                switch resp.delivery {
                case "held": showToast("Claude Desktop 暂扣消息，请在桌面确认")
                case "queued": showToast("已排队，将在当前轮次完成后发送")
                default: showToast(resp.steeringConfirmed ? "已插话引导当前轮次" : "已发送引导请求，等待原生会话确认")
                }
            } else if let rid = resp.runId, !rid.isEmpty {
                liveStreamState.bind(harness: s.harness, sessionId: s.sessionId)
                liveStreamState.isStreaming = true
                liveStreamState.activeRunId = rid
                liveStreamState.activeTurnId = resp.turnId
                liveStreamState.startedAt = Date()
            }
            scheduleActiveDetailRefresh()
        } catch {
            if steer, var transcript = steeringTranscripts[s.id] {
                transcript.remove(id: optimisticId)
                steeringTranscripts[s.id] = transcript.isEmpty ? nil : transcript
            }
            if sessionDraftKey == s.id {
                if sessionComposerText.isEmpty && sessionQuotes.isEmpty && sessionImages.isEmpty {
                    sessionComposerText = prevText
                    sessionQuotes = prevQuotes
                    sessionImages = prevImages
                    updateSessionDraft(s.id, text: prevText, quotes: prevQuotes)
                }
            } else if (sessionDrafts[s.id] ?? nil) == nil {
                updateSessionDraft(s.id, text: prevText, quotes: prevQuotes)
            }
            if case HubAPIError.busy(_, let message) = error {
                showToast(message.isEmpty ? "当前会话忙碌，可点击「排队」" : message, isError: true)
            } else {
                showToast(error.localizedDescription, isError: true)
            }
        }
    }

    private func applyPermissionField(_ permission: String, harness: String, to req: inout HubSendTurnRequest) {
        switch harness.lowercased() {
        case "codex", "copilot": req.sandbox = permission
        case "antigravity": req.agyPermission = permission
        case "claude": req.claudeMode = permission
        default: req.permission = permission
        }
    }

    private func applyModeField(_ mode: String, harness: String, to req: inout HubSendTurnRequest) {
        switch harness.lowercased() {
        case "codex": req.collaborationMode = mode
        case "copilot": req.copilotMode = mode
        case "antigravity": req.agyMode = mode
        case "muse": req.museMode = mode
        default: req.collaborationMode = mode
        }
    }

    public func interruptActiveSession() async {
        guard let detail = activeDetail else { return }
        do {
            try await apiClient.interruptSession(
                endpoint: activeEndpoint,
                harness: detail.session.harness,
                sessionId: detail.session.sessionId,
                turnId: detail.activeTurnId
            )
            triggerNotifyHaptic(.warning)
            showToast("已请求停止运行")
            scheduleActiveDetailRefresh()
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    // MARK: Follow-Up Queue

    private func persistFollowUpQueue() {
        if let data = try? JSONEncoder().encode(followUpQueue) {
            defaults.set(data, forKey: queuePrefKey)
        }
    }

    public func queuedItems(for sessionKey: String) -> [FollowUpQueueItem] {
        followUpQueue.filter { $0.sessionKey == sessionKey }
    }

    public func enqueueCurrentComposer(toFront: Bool = false) {
        guard let detail = activeDetail else { return }
        let trimmed = sessionComposerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !sessionQuotes.isEmpty else { return }
        let item = FollowUpQueueItem(
            sessionKey: detail.session.id,
            harness: detail.session.harness,
            sessionId: detail.session.sessionId,
            prompt: trimmed,
            quotes: sessionQuotes
        )
        if toFront {
            followUpQueue.insert(item, at: 0)
        } else {
            followUpQueue.append(item)
        }
        persistFollowUpQueue()
        sessionComposerText = ""
        sessionQuotes = []
        persistSessionDraftDebounced()
        triggerHaptic(.light)
        showToast(toFront ? "已排到队首，本轮完成后自动发送" : "已加入排队队列")
    }

    public func removeQueuedItem(id: String) {
        followUpQueue.removeAll { $0.id == id }
        persistFollowUpQueue()
    }

    public func moveQueuedItemToFront(id: String) {
        guard let idx = followUpQueue.firstIndex(where: { $0.id == id }) else { return }
        let item = followUpQueue.remove(at: idx)
        followUpQueue.insert(item, at: 0)
        persistFollowUpQueue()
    }

    public func popQueuedItemToComposer(id: String) {
        guard let idx = followUpQueue.firstIndex(where: { $0.id == id }) else { return }
        let item = followUpQueue.remove(at: idx)
        persistFollowUpQueue()
        sessionComposerText = item.prompt
        sessionQuotes = item.quotes
        persistSessionDraftDebounced()
    }

    private func drainFollowUpQueueIfReady(forSessionKey sessionKey: String) async {
        guard !drainingQueueSessionKeys.contains(sessionKey) else { return }
        guard let nextIdx = followUpQueue.firstIndex(where: { $0.sessionKey == sessionKey }) else { return }
        let item = followUpQueue[nextIdx]
        drainingQueueSessionKeys.insert(sessionKey)
        defer { drainingQueueSessionKeys.remove(sessionKey) }

        let composed = QuotePromptFormatter.composePrompt(quotes: item.quotes, userInput: item.prompt)
        var req = HubSendTurnRequest(prompt: composed)
        req.sessionId = item.sessionId
        if let s = sessions.first(where: { $0.id == sessionKey }) {
            req.sessionKey = s.sessionKey
            req.cwd = s.cwd.isEmpty ? nil : s.cwd
            req.agentId = s.agentId
        }
        do {
            _ = try await apiClient.sendTurn(endpoint: activeEndpoint, harness: item.harness, request: req)
            followUpQueue.removeAll { $0.id == item.id }
            persistFollowUpQueue()
            showToast("已自动发送下一条排队消息")
            if activeDetail?.session.id == sessionKey {
                scheduleActiveDetailRefresh()
            }
        } catch {
            showToast("排队消息发送失败：\(error.localizedDescription)", isError: true)
        }
    }

    // MARK: Session Organization (Pin / Rename / Group / Delete / Unread)

    public func togglePin(_ session: HubSessionSummary) async {
        do {
            try await apiClient.togglePin(
                endpoint: activeEndpoint,
                harness: session.harness,
                sessionId: session.sessionId,
                pinned: !session.pinned
            )
            triggerHaptic(.light)
            if let idx = sessions.firstIndex(where: { $0.id == session.id }) {
                sessions[idx].pinned.toggle()
            }
            if activeDetail?.session.id == session.id {
                activeDetail?.session.pinned.toggle()
            }
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func renameSession(_ session: HubSessionSummary, newTitle: String) async {
        let trimmed = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            try await apiClient.renameSession(
                endpoint: activeEndpoint,
                harness: session.harness,
                sessionId: session.sessionId,
                title: trimmed
            )
            if let idx = sessions.firstIndex(where: { $0.id == session.id }) {
                sessions[idx].title = trimmed
            }
            if activeDetail?.session.id == session.id {
                activeDetail?.session.title = trimmed
            }
            showToast("标题已更新")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func assignSessionGroup(_ session: HubSessionSummary, groupId: String) async {
        do {
            try await apiClient.assignSessionGroup(
                endpoint: activeEndpoint,
                harness: session.harness,
                sessionId: session.sessionId,
                groupId: groupId
            )
            let grp = groups.first(where: { $0.id == groupId })
            if let idx = sessions.firstIndex(where: { $0.id == session.id }) {
                sessions[idx].groupId = groupId
                sessions[idx].groupName = grp?.name ?? ""
                sessions[idx].groupColor = grp?.color ?? ""
                sessions[idx].groupIcon = grp?.icon ?? ""
            }
            if activeDetail?.session.id == session.id {
                activeDetail?.session.groupId = groupId
                activeDetail?.session.groupName = grp?.name ?? ""
                activeDetail?.session.groupColor = grp?.color ?? ""
            }
            showToast(groupId.isEmpty ? "已移出分组" : "已归入「\(grp?.name ?? "")」")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func deleteSession(_ session: HubSessionSummary) async {
        do {
            try await apiClient.deleteSession(
                endpoint: activeEndpoint,
                harness: session.harness,
                sessionId: session.sessionId
            )
            sessions.removeAll { $0.id == session.id }
            recentTranscripts.removeAll { $0.session.id == session.id }
            steeringTranscripts.removeValue(forKey: session.id)
            unreadSessionKeys.remove(session.id)
            persistUnreadKeys()
            if activeDetail?.session.id == session.id {
                activeDetail = nil
                sessionNavigationPath = []
            }
            await snapshotStore.removeTranscript(harness: session.harness, sessionId: session.sessionId)
            showToast("会话已删除")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func createGroup(name: String, color: String, icon: String = "") async -> HubSessionGroup? {
        do {
            let updatedGroups = try await apiClient.createGroup(endpoint: activeEndpoint, name: name, color: color, icon: icon)
            groups = updatedGroups
            let created = updatedGroups.first(where: { $0.name == name }) ?? updatedGroups.last
            showToast("已创建分组「\(created?.name ?? name)」")
            return created
        } catch {
            showToast(error.localizedDescription, isError: true)
            return nil
        }
    }

    public func updateGroup(id: String, name: String?, color: String?, icon: String? = nil) async {
        do {
            groups = try await apiClient.updateGroup(endpoint: activeEndpoint, id: id, name: name, color: color, icon: icon)
            showToast("分组已更新")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func deleteGroup(id: String) async {
        do {
            groups = try await apiClient.deleteGroup(endpoint: activeEndpoint, id: id)
            for idx in sessions.indices where sessions[idx].groupId == id {
                sessions[idx].groupId = ""
                sessions[idx].groupName = ""
                sessions[idx].groupColor = ""
            }
            showToast("分组已删除")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    private func persistUnreadKeys() {
        defaults.set(Array(unreadSessionKeys), forKey: unreadKeysPrefKey)
    }

    public func markSessionRead(_ key: String) {
        if unreadSessionKeys.remove(key) != nil {
            persistUnreadKeys()
        }
    }

    public func toggleSessionUnread(_ key: String) {
        if unreadSessionKeys.contains(key) {
            unreadSessionKeys.remove(key)
        } else {
            unreadSessionKeys.insert(key)
        }
        persistUnreadKeys()
    }

    public func markAllSessionsRead() {
        unreadSessionKeys.removeAll()
        persistUnreadKeys()
        showToast("已清除未读提醒")
    }

    private func updateUnreadFromTransition(newSessions: [HubSessionSummary]) {
        let focusedKey = (selectedTab == .sessions) ? activeDetail?.session.id : nil
        var nextRunning = Set<String>()
        var nextUnread = unreadSessionKeys
        for s in newSessions {
            if s.isRunning || s.isWaitingInput {
                nextRunning.insert(s.id)
            } else if previousRunningKeys.contains(s.id), s.id != focusedKey {
                nextUnread.insert(s.id)
            }
        }
        previousRunningKeys = nextRunning
        if nextUnread != unreadSessionKeys {
            unreadSessionKeys = nextUnread
            persistUnreadKeys()
        }
    }

    // MARK: Interactions

    @discardableResult
    public func respondToInteraction(_ item: HubPendingInteraction, payload: HubInteractionResponsePayload) async -> Bool {
        guard authenticated else { return false }
        let endpoint = activeEndpoint
        do {
            try await apiClient.respondToInteraction(
                endpoint: endpoint,
                requestId: item.requestId,
                harness: item.harness,
                sessionId: item.sessionId,
                payload: payload
            )
            guard authenticated, activeEndpoint == endpoint else { return false }
            triggerNotifyHaptic(.success)
            interactionRevision &+= 1
            pendingInteractions.removeAll { $0.requestId == item.requestId }
            activeDetail?.pendingInteractions.removeAll { $0.requestId == item.requestId }
            showToast("已提交确认")
            scheduleActiveDetailRefresh()
            return true
        } catch {
            guard !Task.isCancelled, authenticated, activeEndpoint == endpoint else { return false }
            showToast(error.localizedDescription, isError: true)
            return false
        }
    }

    public func quickApproveInteraction(_ item: HubPendingInteraction) async {
        if item.kind == "exit_plan_mode" {
            let approveId = item.actions.first?.id ?? "approve"
            await respondToInteraction(item, payload: .exitPlanMode(action: approveId, feedback: nil))
        } else {
            let approveDecision = item.actions.first?.id ?? "accept"
            await respondToInteraction(item, payload: .approval(decision: approveDecision))
        }
    }

    // MARK: Quick Commands, Assist & Media

    public func saveQuickCommand(id: String? = nil, label: String, prompt: String, scope: String, cwd: String, harness: String) async {
        do {
            quickCommands = try await apiClient.saveQuickCommand(
                endpoint: activeEndpoint,
                id: id,
                label: label,
                prompt: prompt,
                scope: scope,
                cwd: cwd,
                harness: harness
            )
            showToast("快捷指令已保存")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func deleteQuickCommand(id: String) async {
        do {
            quickCommands = try await apiClient.deleteQuickCommand(endpoint: activeEndpoint, id: id)
            showToast("已删除快捷指令")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func fetchAssistCatalog(harness: String, isChat: Bool, isRunning: Bool) async -> [HubSlashCommand] {
        (try? await apiClient.fetchAssistCatalog(endpoint: activeEndpoint, harness: harness, isChat: isChat, isRunning: isRunning)) ?? []
    }

    public func fetchAssistMentions(harness: String, cwd: String, query: String, category: String = "all") async -> [HubMentionItem] {
        (try? await apiClient.fetchAssistMentions(endpoint: activeEndpoint, harness: harness, cwd: cwd, query: query, category: category)) ?? []
    }

    public func loadAuthenticatedMediaData(path: String) async -> Data? {
        try? await apiClient.fetchMediaData(endpoint: activeEndpoint, relativeOrFullPath: path)
    }

    // MARK: Unified Assistant

    @discardableResult
    public func refreshAssistantState(threadId: String? = nil, probe: Bool = false, fresh: Bool = false, quiet: Bool = true) async -> Bool {
        guard authenticated else { return false }
        assistantRefreshCount += 1
        defer { assistantRefreshCount -= 1 }
        if !quiet { isLoadingAssistant = true }
        defer { if !quiet { isLoadingAssistant = false } }
        let targetId = threadId ?? assistantState.activeThread?.id ?? ""
        let selection = assistantSelectionRevision
        let endpoint = activeEndpoint
        do {
            var state = try await apiClient.fetchAssistantState(
                endpoint: endpoint,
                threadId: targetId,
                probe: probe,
                fresh: fresh
            )
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint else { return false }
            state.removeDeletedThreads(deletedAssistantThreadIDs)
            if selection != assistantSelectionRevision || deletedAssistantThreadIDs.contains(targetId) {
                state.activeThread = assistantState.activeThread
            }
            if assistantState != state {
                assistantState = state
            }
            await snapshotStore.saveAssistantThreads(state.threads)
            return true
        } catch {
            if !quiet, endpoint == activeEndpoint, selection == assistantSelectionRevision, !deletedAssistantThreadIDs.contains(targetId) {
                showRefreshError(error)
            }
            return false
        }
    }

    public func selectAssistantThread(_ threadId: String) async {
        guard !deletedAssistantThreadIDs.contains(threadId) else { return }
        assistantSelectionRevision += 1
        let selection = assistantSelectionRevision
        await refreshAssistantState(threadId: threadId, probe: false, fresh: false, quiet: false)
        let draft = await snapshotStore.assistantDraft(for: threadId)
        guard selection == assistantSelectionRevision, assistantState.activeThread?.id == threadId else { return }
        assistantComposerText = draft?.text ?? ""
        assistantQuotes = draft?.quotes ?? []
        assistantImages = []
        assistantLiveSelection = nil
    }

    public func createAssistantThread(title: String = "") async {
        do {
            let thread = try await apiClient.createAssistantThread(endpoint: activeEndpoint, title: title)
            guard !deletedAssistantThreadIDs.contains(thread.id) else { return }
            assistantSelectionRevision += 1
            assistantState.activeThread = thread
            assistantComposerText = ""
            assistantQuotes = []
            assistantImages = []
            await refreshAssistantState(threadId: thread.id, probe: false, fresh: false, quiet: true)
            triggerHaptic(.light)
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func renameAssistantThread(threadId: String, title: String) async {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            let updated = try await apiClient.renameAssistantThread(endpoint: activeEndpoint, threadId: threadId, title: trimmed)
            if assistantState.activeThread?.id == threadId {
                assistantState.activeThread = updated
            }
            if let idx = assistantState.threads.firstIndex(where: { $0.id == threadId }) {
                assistantState.threads[idx].title = updated.title
            }
            showToast("对话标题已更新")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func deleteAssistantThread(threadId: String) async {
        guard !deletedAssistantThreadIDs.contains(threadId),
              pendingAssistantThreadDeletes.insert(threadId).inserted else { return }
        defer { pendingAssistantThreadDeletes.remove(threadId) }
        do {
            try await apiClient.deleteAssistantThread(endpoint: activeEndpoint, threadId: threadId)
            applyAssistantThreadDeletion(threadId)
            showToast("已删除助手对话")
        } catch {
            if !deletedAssistantThreadIDs.contains(threadId) {
                showToast(error.localizedDescription, isError: true)
            }
        }
    }

    private func applyAssistantThreadDeletion(_ threadId: String) {
        guard authenticated, deletedAssistantThreadIDs.insert(threadId).inserted else { return }
        let removedActive = assistantState.activeThread?.id == threadId
        var state = assistantState
        state.removeDeletedThreads([threadId])
        assistantState = state
        if removedActive {
            assistantSelectionRevision += 1
            assistantComposerText = ""
            assistantQuotes = []
            assistantImages = []
            assistantLiveSelection = nil
        }
        let selection = assistantSelectionRevision
        Task {
            if removedActive, selection == assistantSelectionRevision,
               let next = assistantState.threads.first {
                await selectAssistantThread(next.id)
            }
            await snapshotStore.saveAssistantDraft(threadKey: threadId, quotes: [], text: "")
            await snapshotStore.saveAssistantThreads(assistantState.threads)
        }
    }

    public func updateAssistantPreferences(
        masterModel: String? = nil,
        dispatchMode: String? = nil,
        autoEscalate: Bool? = nil,
        autoFallbackMaster: Bool? = nil
    ) async {
        // Optimistic update
        if let m = masterModel { assistantState.preferences.masterModel = m }
        if let d = dispatchMode { assistantState.preferences.dispatchMode = (d == "plan") ? "plan" : "auto" }
        if let e = autoEscalate { assistantState.preferences.autoEscalate = e }
        if let f = autoFallbackMaster { assistantState.preferences.autoFallbackMaster = f }

        do {
            let updated = try await apiClient.updateAssistantPreferences(
                endpoint: activeEndpoint,
                masterModel: masterModel,
                dispatchMode: dispatchMode,
                autoEscalate: autoEscalate,
                autoFallbackMaster: autoFallbackMaster
            )
            assistantState.preferences = updated
        } catch {
            showToast(error.localizedDescription, isError: true)
            await refreshAssistantState(probe: false, quiet: true)
        }
    }

    public func loadAssistantModelScores() async {
        do {
            let scores = try await apiClient.fetchAssistantModelScores(endpoint: activeEndpoint)
            guard !Task.isCancelled else { return }
            assistantScores = scores
        } catch {
            showRefreshError(error)
        }
    }

    public func appendAssistantQuote(roleLabel: String, text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        assistantQuotes.append(QuoteReplyItem(sourceLabel: roleLabel, selectedText: trimmed))
        assistantLiveSelection = nil
        triggerHaptic(.light)
        persistAssistantDraftDebounced()
    }

    public func removeAssistantQuote(id: String) {
        assistantQuotes.removeAll { $0.id == id }
        persistAssistantDraftDebounced()
    }

    public func persistAssistantDraftDebounced() {
        let key = assistantState.activeThread?.id ?? "new"
        let text = assistantComposerText
        let quotes = assistantQuotes
        Task {
            await snapshotStore.saveAssistantDraftDebounced(threadKey: key, quotes: quotes, text: text)
        }
    }

    private func generateHex32RequestId() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private func discardSendToDeletedAssistantThread(_ id: String?) -> Bool {
        guard let id, deletedAssistantThreadIDs.contains(id) else { return false }
        pendingAssistantClientRequestId = nil
        pendingAssistantDraftDigest = nil
        return true
    }

    public func sendAssistantMessage(explicitPrompt: String? = nil, preferredHarness: String? = nil) async {
        guard authenticated else {
            showControlSheet = true
            return
        }
        guard !isSendingAssistant else { return }
        let bodyText = explicitPrompt ?? assistantComposerText
        let composed = explicitPrompt != nil ? bodyText : QuotePromptFormatter.composePrompt(quotes: assistantQuotes, userInput: bodyText)
        let imagesToSend = explicitPrompt != nil ? [] : assistantImages
        guard !composed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !imagesToSend.isEmpty else { return }

        let threadId = assistantState.activeThread?.id
        let digest = "\(threadId ?? "new")|\(composed)|\(imagesToSend.count)"
        let reqId: String
        if pendingAssistantDraftDigest == digest, let existing = pendingAssistantClientRequestId {
            reqId = existing
        } else {
            reqId = generateHex32RequestId()
            pendingAssistantClientRequestId = reqId
            pendingAssistantDraftDigest = digest
        }

        let prevText = assistantComposerText
        let prevQuotes = assistantQuotes
        let prevImages = assistantImages
        let selection = assistantSelectionRevision
        let draftKey = threadId ?? "new"
        if explicitPrompt == nil {
            assistantComposerText = ""
            assistantQuotes = []
            assistantImages = []
        }

        isSendingAssistant = true
        defer { isSendingAssistant = false }
        if explicitPrompt == nil {
            await snapshotStore.saveAssistantDraft(threadKey: draftKey, quotes: [], text: "")
        }

        func restoreFailedDraft() {
            guard explicitPrompt == nil, selection == assistantSelectionRevision,
                  assistantComposerText.isEmpty, assistantQuotes.isEmpty, assistantImages.isEmpty else { return }
            assistantComposerText = prevText
            assistantQuotes = prevQuotes
            assistantImages = prevImages
            persistAssistantDraftDebounced()
        }

        do {
            let thread = try await apiClient.sendAssistantMessage(
                endpoint: activeEndpoint,
                threadId: threadId,
                prompt: composed,
                images: imagesToSend,
                clientRequestId: reqId,
                masterModel: assistantState.preferences.masterModel,
                dispatchMode: assistantState.preferences.dispatchMode,
                autoEscalate: assistantState.preferences.autoEscalate,
                harness: preferredHarness
            )
            pendingAssistantClientRequestId = nil
            pendingAssistantDraftDigest = nil
            guard selection == assistantSelectionRevision, !deletedAssistantThreadIDs.contains(thread.id) else { return }
            assistantState.activeThread = thread
            if threadId == nil, !assistantComposerText.isEmpty || !assistantQuotes.isEmpty {
                persistAssistantDraftDebounced()
            }
            triggerHaptic(.medium)
            await refreshAssistantState(threadId: thread.id, probe: false, quiet: true)
        } catch HubAPIError.maintenanceDraining(let retrySec, _) {
            guard !discardSendToDeletedAssistantThread(threadId) else { return }
            // Drain recovery with idempotent receipt check
            let waitSec = min(max(retrySec, 1), 15)
            showToast("桥接维护排空中，\(waitSec) 秒后自动重试…")
            try? await Task.sleep(nanoseconds: UInt64(waitSec) * 1_000_000_000)
            guard !discardSendToDeletedAssistantThread(threadId) else { return }
            if let receipt = try? await apiClient.fetchAssistantReceipt(endpoint: activeEndpoint, clientRequestId: reqId),
               receipt.accepted, let thread = receipt.thread {
                pendingAssistantClientRequestId = nil
                pendingAssistantDraftDigest = nil
                guard selection == assistantSelectionRevision, !deletedAssistantThreadIDs.contains(thread.id) else { return }
                assistantState.activeThread = thread
                showToast("请求已被服务端接收")
                return
            }
            guard !discardSendToDeletedAssistantThread(threadId) else { return }
            // Retry once with same clientRequestId
            if let thread = try? await apiClient.sendAssistantMessage(
                endpoint: activeEndpoint,
                threadId: threadId,
                prompt: composed,
                images: imagesToSend,
                clientRequestId: reqId,
                masterModel: assistantState.preferences.masterModel,
                dispatchMode: assistantState.preferences.dispatchMode,
                autoEscalate: assistantState.preferences.autoEscalate,
                harness: preferredHarness
            ) {
                pendingAssistantClientRequestId = nil
                pendingAssistantDraftDigest = nil
                guard selection == assistantSelectionRevision, !deletedAssistantThreadIDs.contains(thread.id) else { return }
                assistantState.activeThread = thread
                return
            }
            guard !discardSendToDeletedAssistantThread(threadId) else { return }
            restoreFailedDraft()
            showToast("桥接仍在维护，请稍后重试", isError: true)
        } catch {
            guard !discardSendToDeletedAssistantThread(threadId) else { return }
            // Check receipt before restoring draft on ambiguous network failure
            if let receipt = try? await apiClient.fetchAssistantReceipt(endpoint: activeEndpoint, clientRequestId: reqId),
               receipt.accepted, let thread = receipt.thread {
                pendingAssistantClientRequestId = nil
                pendingAssistantDraftDigest = nil
                guard selection == assistantSelectionRevision, !deletedAssistantThreadIDs.contains(thread.id) else { return }
                assistantState.activeThread = thread
                showToast("已恢复发送回执")
                return
            }
            guard !discardSendToDeletedAssistantThread(threadId) else { return }
            restoreFailedDraft()
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func confirmAssistantTurn(threadId: String, turnId: String, overrides: AssistantTurnOverrides = AssistantTurnOverrides()) async {
        do {
            let updated = try await apiClient.confirmAssistantTurn(endpoint: activeEndpoint, threadId: threadId, turnId: turnId, overrides: overrides)
            guard !deletedAssistantThreadIDs.contains(threadId) else { return }
            if let updated, assistantState.activeThread?.id == updated.id {
                assistantState.activeThread = updated
            }
            triggerNotifyHaptic(.success)
            showToast("已确认并派发给引擎")
        } catch {
            guard !deletedAssistantThreadIDs.contains(threadId) else { return }
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func escalateAssistantTurn(threadId: String, turnId: String, overrides: AssistantTurnOverrides = AssistantTurnOverrides()) async {
        do {
            let updated = try await apiClient.escalateAssistantTurn(endpoint: activeEndpoint, threadId: threadId, turnId: turnId, overrides: overrides)
            guard !deletedAssistantThreadIDs.contains(threadId) else { return }
            if let updated, assistantState.activeThread?.id == updated.id {
                assistantState.activeThread = updated
            }
            triggerHaptic(.medium)
            showToast("已发起升级重试")
        } catch {
            guard !deletedAssistantThreadIDs.contains(threadId) else { return }
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func reverifyAssistantTurn(threadId: String, turnId: String, allowAutoEscalate: Bool = false) async {
        do {
            let updated = try await apiClient.reverifyAssistantTurn(endpoint: activeEndpoint, threadId: threadId, turnId: turnId, allowAutoEscalate: allowAutoEscalate)
            guard !deletedAssistantThreadIDs.contains(threadId) else { return }
            if let updated, assistantState.activeThread?.id == updated.id {
                assistantState.activeThread = updated
            }
            showToast("已重新发起验收")
        } catch {
            guard !deletedAssistantThreadIDs.contains(threadId) else { return }
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func stopAssistantTurn(threadId: String, turnId: String) async {
        do {
            let updated = try await apiClient.stopAssistantTurn(endpoint: activeEndpoint, threadId: threadId, turnId: turnId)
            guard !deletedAssistantThreadIDs.contains(threadId) else { return }
            if let updated, assistantState.activeThread?.id == updated.id {
                assistantState.activeThread = updated
            }
            triggerNotifyHaptic(.warning)
            showToast("已请求停止当前派活")
        } catch {
            guard !deletedAssistantThreadIDs.contains(threadId) else { return }
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func jumpToSessionFromAnywhere(harness: String, sessionId: String, title: String = "") async {
        if let existing = sessions.first(where: { $0.harness == harness && $0.sessionId == sessionId }) {
            await openSession(existing, pushIfNeeded: true)
        } else {
            let placeholder = HubSessionSummary(harness: harness, sessionId: sessionId, title: title.isEmpty ? sessionId : title)
            await openSession(placeholder, pushIfNeeded: true)
        }
    }

    // MARK: Runtime, Subscriptions & Bridge Diagnostics

    private enum RuntimeSection: Sendable {
        case overview(HubOverviewSnapshot)
        case subscriptions(HubSubscriptionsSnapshot)
        case diagnostics(HubBridgeDiagnostics)
    }

    @discardableResult
    public func refreshRuntimeAndSubscriptions(fresh: Bool = false) async -> Bool {
        guard authenticated else { return false }
        runtimeRefreshSequence &+= 1
        let requestSequence = runtimeRefreshSequence
        let endpoint = activeEndpoint
        let client = apiClient
        if !isLoadingRuntime { isLoadingRuntime = true }
        defer { if requestSequence == runtimeRefreshSequence { isLoadingRuntime = false } }

        return await withTaskGroup(of: RuntimeSection?.self) { group in
            group.addTask {
                (try? await client.fetchOverview(endpoint: endpoint, fresh: fresh)).map(RuntimeSection.overview)
            }
            group.addTask {
                (try? await client.fetchSubscriptions(endpoint: endpoint, fresh: fresh)).map(RuntimeSection.subscriptions)
            }
            group.addTask {
                (try? await client.fetchBridgeDiagnostics(endpoint: endpoint)).map(RuntimeSection.diagnostics)
            }
            var successfulSections = 0
            for await section in group {
                guard !Task.isCancelled, authenticated, endpoint == activeEndpoint,
                      requestSequence == runtimeRefreshSequence else {
                    group.cancelAll()
                    return false
                }
                if section != nil { successfulSections += 1 }
                switch section {
                case .overview(let overview):
                    if overviewSnapshot != overview { overviewSnapshot = overview }
                case .subscriptions(let subscriptions):
                    if subscriptionsSnapshot != subscriptions {
                        subscriptionsSnapshot = subscriptions
                        await snapshotStore.saveSubscriptions(subscriptions)
                    }
                case .diagnostics(let diagnostics):
                    if bridgeDiagnostics != diagnostics { bridgeDiagnostics = diagnostics }
                case nil:
                    break
                }
            }
            return successfulSections == 3
        }
    }

    public func loadModelOverviewIfNeeded() async {
        guard authenticated, !isOfflineFallback, overviewSnapshot == nil else { return }
        let endpoint = activeEndpoint
        guard let overview = try? await apiClient.fetchOverview(endpoint: endpoint, fresh: false),
              !Task.isCancelled, authenticated, endpoint == activeEndpoint,
              overviewSnapshot == nil else { return }
        overviewSnapshot = overview
    }

    // MARK: Skills Matrix

    @discardableResult
    public func refreshSkills() async -> Bool {
        guard authenticated else { return false }
        let endpoint = activeEndpoint
        skillsRefreshSequence &+= 1
        let requestSequence = skillsRefreshSequence
        if !isLoadingSkills { isLoadingSkills = true }
        defer { if requestSequence == skillsRefreshSequence { isLoadingSkills = false } }
        do {
            let snapshot = try await apiClient.fetchSkills(endpoint: endpoint)
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint, requestSequence == skillsRefreshSequence else { return false }
            if skillsSnapshot != snapshot { skillsSnapshot = snapshot }
            return true
        } catch {
            guard !Task.isCancelled, endpoint == activeEndpoint, requestSequence == skillsRefreshSequence else { return false }
            showRefreshError(error)
            return false
        }
    }

    public func fetchSkillDetail(folder: String) async throws -> HubSkillDetail {
        try await apiClient.fetchSkillDetail(endpoint: activeEndpoint, folder: folder)
    }

    public func linkSkill(folder: String, targetRoot: String) async -> Bool {
        do {
            try await apiClient.linkSkill(endpoint: activeEndpoint, folder: folder, targetRoot: targetRoot)
            triggerNotifyHaptic(.success)
            showToast("已建立软链接至 \(targetRoot)")
            await refreshSkills()
            return true
        } catch {
            showToast(error.localizedDescription, isError: true)
            return false
        }
    }

    // MARK: Knowledge Base / SIM v2

    @discardableResult
    public func refreshKB(
        search: String = "",
        domain: String = "",
        kind: String = "all",
        harness: String = "",
        includeNative: Bool = true
    ) async -> Bool {
        guard authenticated else { return false }
        kbRefreshSequence &+= 1
        let requestSequence = kbRefreshSequence
        let endpoint = activeEndpoint
        if !isLoadingKB { isLoadingKB = true }
        defer { if requestSequence == kbRefreshSequence { isLoadingKB = false } }
        do {
            let snapshot = try await apiClient.fetchKB(
                endpoint: endpoint,
                search: search,
                domain: domain,
                kind: kind,
                harness: harness,
                includeNative: includeNative
            )
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint,
                  requestSequence == kbRefreshSequence else { return false }
            if kbSnapshot != snapshot { kbSnapshot = snapshot }
            return true
        } catch {
            guard !Task.isCancelled, endpoint == activeEndpoint, requestSequence == kbRefreshSequence else { return false }
            showRefreshError(error)
            return false
        }
    }

    public func fetchKBDoc(name: String, offset: Int = 0, limit: Int = 400) async throws -> HubKBDocPage {
        try await apiClient.fetchKBDoc(endpoint: activeEndpoint, name: name, offset: offset, limit: limit)
    }

    public func appendKBAttempt(_ payload: HubKBAttemptInput) async -> Bool {
        do {
            try await apiClient.appendKBAttempt(endpoint: activeEndpoint, payload: payload)
            triggerNotifyHaptic(.success)
            showToast("已追加统一记忆记录")
            await refreshKB()
            return true
        } catch {
            showToast(error.localizedDescription, isError: true)
            return false
        }
    }

    public func verifyKBAttempt(attemptId: String, payload: HubKBAttemptVerifyInput) async -> Bool {
        do {
            try await apiClient.verifyKBAttempt(endpoint: activeEndpoint, attemptId: attemptId, payload: payload)
            triggerNotifyHaptic(.success)
            showToast("已回填核验结果")
            await refreshKB()
            return true
        } catch {
            showToast(error.localizedDescription, isError: true)
            return false
        }
    }

    public func rebuildKBIndex() async {
        isLoadingKB = true
        defer { isLoadingKB = false }
        do {
            try await apiClient.refreshKB(endpoint: activeEndpoint)
            guard !Task.isCancelled else { return }
            showToast("知识库索引已重建")
            await refreshKB()
        } catch {
            showRefreshError(error)
        }
    }

    public func scanKBReflection(hours: Int = 26) async {
        isScanningKB = true
        defer { isScanningKB = false }
        do {
            kbReflectionReport = try await apiClient.scanKBReflection(endpoint: activeEndpoint, hours: hours)
            showToast("已完成近 \(hours) 小时只读复盘扫描")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    // MARK: Diff Annotations & Cross-Harness Helpers

    public func syncDiffAnnotationsCwd(_ cwd: String) {
        if diffAnnotationsCwd != cwd {
            diffAnnotationsCwd = cwd
            diffAnnotations = []
        }
    }

    public func upsertDiffAnnotation(_ ann: DiffAnnotation) {
        if let idx = diffAnnotations.firstIndex(where: { $0.id == ann.id }) {
            diffAnnotations[idx] = ann
        } else {
            diffAnnotations.append(ann)
        }
        triggerHaptic(.light)
    }

    public func removeDiffAnnotation(id: String) {
        diffAnnotations.removeAll { $0.id == id }
    }

    public func dispatchDiffAnnotations(cwd: String, branch: String, sendImmediately: Bool) async {
        guard !diffAnnotations.isEmpty else { return }
        let prompt = DiffAnnotationFormatter.buildPrompt(cwd: cwd, branch: branch, annotations: diffAnnotations)
        if sessionComposerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            sessionComposerText = prompt
        } else {
            sessionComposerText += "\n\n" + prompt
        }
        showDiffSheet = false
        if sendImmediately {
            if activeDetail?.liveRunActive == true || activeDetail?.session.isRunning == true {
                enqueueCurrentComposer(toFront: false)
            } else {
                await sendActiveSessionTurn()
            }
            diffAnnotations = []
        } else {
            showToast("已将 \(diffAnnotations.count) 条批注填入输入框")
        }
    }

    public func insertRelayReplyIntoComposer(_ formattedText: String) {
        if sessionComposerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            sessionComposerText = formattedText
        } else {
            sessionComposerText += "\n\n" + formattedText
        }
        persistSessionDraftDebounced()
        showCrossHarnessSheet = false
        showToast("已插入跨端回复到输入框")
    }

    // MARK: Reconnecting Foreground SSE with afterSeq + Focus Binding

    public func startForegroundSSE() {
        stopForegroundSSE()
        guard authenticated, !isOfflineFallback else { return }

        let endpoint = activeEndpoint
        sseTask = Task { [weak self] in
            var backoffSec: UInt64 = 1
            while !Task.isCancelled {
                guard let self else { return }
                let seq = self.sseLastSeq
                var comps = URLComponents(string: endpoint.baseURLString)
                comps?.path = "/api/events"
                if seq > 0 {
                    comps?.queryItems = [URLQueryItem(name: "afterSeq", value: String(seq))]
                }
                guard let url = comps?.url else { return }

                var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 3600)
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                if seq > 0 {
                    req.setValue(String(seq), forHTTPHeaderField: "Last-Event-ID")
                }

                do {
                    let session = await self.apiClient.sseURLSession
                    let (bytes, response) = try await session.bytes(for: req)
                    guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
                            self.authenticated = false
                            self.sseConnected = false
                            return
                        }
                        throw URLError(.badServerResponse)
                    }

                    backoffSec = 1
                    self.sseConnected = true
                    var acc = HubSSEEventAccumulator()

                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        if let frame = acc.feedLine(line) {
                            self.handleSSEFrame(frame)
                        }
                    }
                    if let tail = acc.flush() {
                        self.handleSSEFrame(tail)
                    }
                } catch {
                    if Task.isCancelled { break }
                }

                self.sseConnected = false
                try? await Task.sleep(nanoseconds: backoffSec * 1_000_000_000)
                backoffSec = min(backoffSec * 2, 16)
            }
        }
    }

    public func stopForegroundSSE() {
        sseTask?.cancel()
        sseTask = nil
        sseConnected = false
    }

    private func handleSSEFrame(_ frame: HubSSEFrame) {
        if let seq = frame.seq, seq > sseLastSeq {
            sseLastSeq = seq
        }

        switch frame.type {
        case "ping":
            break

        case "connected":
            if let object = frame.decodedJSONObject(),
               let items = object["pendingInteractions"] as? [[String: Any]] {
                interactionSnapshotSequence = object["pendingInteractionsSeq"] as? Int ?? frame.seq
                replacePendingInteractions(items.compactMap(HubPendingInteraction.fromJSON))
            } else {
                interactionSnapshotSequence = nil
                scheduleBootstrapRefresh()
            }
            if let cid = frame.clientId, !cid.isEmpty {
                sseClientId = cid
                if let active = activeDetail?.session {
                    let ep = activeEndpoint
                    Task { try? await apiClient.setEventFocus(endpoint: ep, clientId: cid, harness: active.harness, sessionId: active.sessionId) }
                }
            }
            if frame.replayReset {
                scheduleBootstrapRefresh()
                if selectedTab == .assistant {
                    scheduleAssistantRefresh()
                }
            }

        case "sessions.sync":
            if let obj = frame.decodedJSONObject() {
                if let rawSessions = obj["sessions"] as? [[String: Any]] {
                    let parsed = rawSessions.compactMap(HubSessionSummary.fromJSON)
                    updateUnreadFromTransition(newSessions: parsed)
                    sessions = parsed
                }
                if let rawInts = obj["pendingInteractions"] as? [[String: Any]] {
                    let sequence = obj["pendingInteractionsSeq"] as? Int ?? frame.seq
                    if isNewInteractionEvent(sequence) {
                        interactionSnapshotSequence = sequence
                        replacePendingInteractions(rawInts.compactMap(HubPendingInteraction.fromJSON))
                    }
                }
            }

        case "session.snapshot":
            if let obj = frame.decodedJSONObject(),
               let sDict = obj["session"] as? [String: Any],
               let summary = HubSessionSummary.fromJSON(sDict) {
                upsertSessionSummary(summary)
                if activeDetail?.session.id == summary.id {
                    activeDetail?.session = summary
                    if let canSteer = frame.canSteer { activeDetail?.canSteer = canSteer }
                    if let tid = frame.turnId { activeDetail?.activeTurnId = tid }
                }
            }

        case "session.transcript":
            if let obj = frame.decodedJSONObject(),
               let h = frame.harness, let sid = frame.sessionId,
               let previous = activeDetail, previous.session.harness == h && previous.session.sessionId == sid,
               let rawMsgs = obj["messages"] as? [[String: Any]] {
                let parsed = rawMsgs.enumerated().compactMap { HubMessageItem.fromJSON($1, fallbackIndex: $0) }
                if parsed.isEmpty, !previous.messages.isEmpty {
                    scheduleActiveDetailRefresh()
                    return
                }
                var updated = previous
                if let first = parsed.first, obj["hasMoreMessages"] as? Bool == true,
                   let index = previous.messages.firstIndex(where: { $0.id == first.id && $0.role == first.role }) {
                    updated.messages = Array(previous.messages[..<index]) + parsed
                } else {
                    updated.messages = parsed
                }
                if let canReply = obj["canReply"] as? Bool { updated.canReply = canReply }
                if let canSteer = obj["canSteer"] as? Bool { updated.canSteer = canSteer }
                if obj["activeTurnId"] != nil { updated.activeTurnId = obj["activeTurnId"] as? String }
                if obj["terminalTurnId"] != nil { updated.terminalTurnId = obj["terminalTurnId"] as? String }
                if let sDict = obj["session"] as? [String: Any], let s = HubSessionSummary.fromJSON(sDict) {
                    updated.session = s
                    updated.liveRunActive = s.isRunning || s.isWaitingInput
                    upsertSessionSummary(s)
                }
                Self.retainObservedTranscriptTail(&updated, previous: previous)
                if !updated.liveRunActive {
                    syncLiveRunFromDetail(&updated, previous: previous)
                }
                reconcileSteeringTranscript(for: "\(h):\(sid)", with: updated.messages)
                activeDetail = updated
                rememberTranscript(updated)
            }

        case "session.transcript_unavailable", "session.updated":
            if let h = frame.harness, let sid = frame.sessionId,
               activeDetail?.session.harness == h && activeDetail?.session.sessionId == sid {
                scheduleActiveDetailRefresh()
            }

        case "session.deleted":
            if let h = frame.harness, let sid = frame.sessionId {
                let key = "\(h):\(sid)"
                sessions.removeAll { $0.id == key }
                recentTranscripts.removeAll { $0.session.id == key }
                steeringTranscripts.removeValue(forKey: key)
                unreadSessionKeys.remove(key)
                if activeDetail?.session.id == key {
                    activeDetail = nil
                    sessionNavigationPath = []
                }
            }

        case "meta.updated":
            if let obj = frame.decodedJSONObject(),
               let rawGroups = obj["groups"] as? [[String: Any]] {
                groups = rawGroups.compactMap(HubSessionGroup.fromJSON)
            }

        case "run.started", "run.delta", "run.commentary", "run.message",
             "run.reasoning", "run.reasoning_done", "run.tool", "run.progress", "run.heartbeat":
            liveStreamState.apply(frame)

        case "run.completed", "run.error":
            // Strictly session-scoped inside LiveRunStreamState.apply!
            liveStreamState.apply(frame)
            if let h = frame.harness, let sid = frame.sessionId {
                let key = "\(h):\(sid)"
                if activeDetail?.session.id == key {
                    scheduleActiveDetailRefresh()
                } else {
                    unreadSessionKeys.insert(key)
                    persistUnreadKeys()
                }
                Task { await drainFollowUpQueueIfReady(forSessionKey: key) }
            }
            scheduleBootstrapRefresh()

        case "interaction.requested":
            if isNewInteractionEvent(frame.seq), let obj = frame.decodedJSONObject(),
               let iDict = obj["interaction"] as? [String: Any],
               let item = HubPendingInteraction.fromJSON(iDict) {
                interactionSnapshotSequence = frame.seq ?? interactionSnapshotSequence
                interactionRevision &+= 1
                pendingInteractions.removeAll { $0.requestId == item.requestId }
                pendingInteractions.insert(item, at: 0)
                if let session = activeDetail?.session, item.belongs(to: session) {
                    activeDetail?.pendingInteractions.removeAll { $0.requestId == item.requestId }
                    activeDetail?.pendingInteractions.insert(item, at: 0)
                }
                triggerNotifyHaptic(.warning)
            }

        case "interaction.resolved":
            if isNewInteractionEvent(frame.seq), let reqId = frame.requestId {
                interactionSnapshotSequence = frame.seq ?? interactionSnapshotSequence
                interactionRevision &+= 1
                pendingInteractions.removeAll { $0.requestId == reqId }
                activeDetail?.pendingInteractions.removeAll { $0.requestId == reqId }
            }

        case "handoff.created", "relay.updated":
            if let active = activeDetail?.session,
               let obj = frame.decodedJSONObject(),
               let linkDict = obj["link"] as? [String: Any],
               let link = HubSessionLink.fromJSON(linkDict) {
                if (link.fromHarness == active.harness && link.fromSessionId == active.sessionId)
                    || (link.toHarness == active.harness && link.toSessionId == active.sessionId) {
                    activeDetail?.links.removeAll { $0.id == link.id }
                    activeDetail?.links.insert(link, at: 0)
                }
            }

        case "assistant.health.updated":
            if let obj = frame.decodedJSONObject(),
               let mhDict = obj["masterHealth"] as? [String: Any] {
                assistantState.masterHealth = AssistantMasterHealth.fromJSON(mhDict)
            }

        case "assistant.preferences.updated":
            if let obj = frame.decodedJSONObject(),
               let pDict = obj["preferences"] as? [String: Any] {
                let rev = (obj["preferencesRevision"] as? Int) ?? 0
                if rev >= assistantState.preferencesRevision {
                    assistantState.preferences = AssistantPreferences.fromJSON(pDict)
                    assistantState.preferencesRevision = rev
                }
            }

        case "assistant.thread.updated":
            if let obj = frame.decodedJSONObject(),
               let tDict = obj["thread"] as? [String: Any],
               let summary = AssistantThreadSummary.fromJSON(tDict),
               !deletedAssistantThreadIDs.contains(summary.id) {
                if let idx = assistantState.threads.firstIndex(where: { $0.id == summary.id }) {
                    assistantState.threads[idx] = summary
                } else {
                    assistantState.threads.insert(summary, at: 0)
                }
                assistantState.threads.sort { $0.updatedAtMs > $1.updatedAtMs }
                if assistantState.activeThread?.id == summary.id {
                    assistantState.activeThread?.title = summary.title
                }
            }

        case "assistant.thread.deleted":
            if let tid = frame.threadId {
                applyAssistantThreadDeletion(tid)
            }

        case "assistant.turn.updated", "assistant.acceptance.updated":
            if let obj = frame.decodedJSONObject(),
               let tid = frame.threadId,
               assistantState.activeThread?.id == tid,
               let turnDict = obj["turn"] as? [String: Any] {
                let turn = AssistantTurnItem.fromJSON(turnDict)
                upsertAssistantTurn(turn)
            } else {
                scheduleAssistantRefresh()
            }

        case "assistant.dispatch.progress":
            if let obj = frame.decodedJSONObject(),
               let tid = frame.threadId,
               let turnId = frame.turnId,
               assistantState.activeThread?.id == tid,
               let dDict = obj["dispatch"] as? [String: Any],
               let tIdx = assistantState.activeThread?.turns.firstIndex(where: { $0.id == turnId }) {
                let dispatch = AssistantDispatchSummary.fromJSON(dDict)
                if let dIdx = assistantState.activeThread?.turns[tIdx].dispatches.firstIndex(where: { $0.attempt == dispatch.attempt }) {
                    assistantState.activeThread?.turns[tIdx].dispatches[dIdx] = dispatch
                } else {
                    assistantState.activeThread?.turns[tIdx].dispatches.append(dispatch)
                }
            }

        case "assistant.turn.unavailable", "assistant.state.changed":
            scheduleAssistantRefresh()

        default:
            break
        }
    }

    private func upsertSessionSummary(_ summary: HubSessionSummary) {
        if let idx = sessions.firstIndex(where: { $0.id == summary.id }) {
            sessions[idx] = summary
        } else {
            sessions.insert(summary, at: 0)
        }
    }

    private func upsertAssistantTurn(_ turn: AssistantTurnItem) {
        guard var thread = assistantState.activeThread else { return }
        if let idx = thread.turns.firstIndex(where: { $0.id == turn.id }) {
            thread.turns[idx] = turn
        } else {
            thread.turns.append(turn)
        }
        assistantState.activeThread = thread
    }

    private func isNewInteractionEvent(_ sequence: Int?) -> Bool {
        guard let sequence, let last = interactionSnapshotSequence else { return true }
        return sequence > last
    }

    private func replacePendingInteractions(_ incoming: [HubPendingInteraction]) {
        interactionRevision &+= 1
        if pendingInteractions != incoming { pendingInteractions = incoming }
        if let session = activeDetail?.session {
            let scoped = incoming.filter { $0.belongs(to: session) }
            if activeDetail?.pendingInteractions != scoped { activeDetail?.pendingInteractions = scoped }
        }
    }

    private func reconcileDetailInteractions(_ detail: inout HubSessionDetailPayload, requestedAt revision: Int) {
        let session = detail.session
        if revision != interactionRevision {
            detail.pendingInteractions = pendingInteractions.filter { $0.belongs(to: session) }
            return
        }
        let reported = detail.pendingInteractions
        let reportedIDs = Set(reported.map(\.requestId))
        let otherSessions = pendingInteractions.filter { !$0.belongs(to: session) && !reportedIDs.contains($0.requestId) }
        pendingInteractions = reported + otherSessions
    }

    private func scheduleActiveDetailRefresh() {
        detailRefreshTask?.cancel()
        detailRefreshTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled, let self, let current = self.activeDetail?.session else { return }
            let requestedRevision = self.openSessionRevision
            let pendingRevision = self.interactionRevision
            if var freshDetail = try? await self.apiClient.fetchSessionDetail(
                endpoint: self.activeEndpoint,
                harness: current.harness,
                sessionId: current.sessionId,
                limit: 0
            ), !Task.isCancelled, self.openSessionRevision == requestedRevision, self.activeDetail?.session.id == current.id {
                self.reconcileDetailInteractions(&freshDetail, requestedAt: pendingRevision)
                Self.retainObservedTranscriptTail(&freshDetail, previous: self.activeDetail)
                if freshDetail.messages.isEmpty, let existing = self.activeDetail, !existing.messages.isEmpty,
                   existing.liveRunActive || freshDetail.liveRunActive {
                    freshDetail.messages = existing.messages
                }
                self.reconcileSteeringTranscript(for: current.id, with: freshDetail.messages)
                self.syncLiveRunFromDetail(&freshDetail, previous: self.activeDetail)
                self.activeDetail = freshDetail
                self.rememberTranscript(freshDetail)
                await self.snapshotStore.saveTranscript(freshDetail)
            }
        }
    }

    private func scheduleBootstrapRefresh() {
        bootstrapRefreshTask?.cancel()
        bootstrapRefreshTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard !Task.isCancelled, let self else { return }
            await self.refreshBootstrap(quiet: true)
        }
    }

    private func scheduleAssistantRefresh() {
        assistantRefreshTask?.cancel()
        assistantRefreshTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled, let self else { return }
            await self.refreshAssistantState(probe: false, quiet: true)
        }
    }

    // MARK: Background Refresh, Notifications & Deep Links

    public func performBackgroundCheckOnce() async {
        guard authenticated else { return }
        guard let boot = try? await apiClient.fetchBootstrap(endpoint: activeEndpoint) else { return }
        let alerts = diffEngine.ingest(
            sessions: boot.sessions,
            interactions: boot.pendingInteractions
        )
        for alert in alerts {
            await postLocalNotification(alert)
        }
        await snapshotStore.saveSessions(boot.sessions)
    }

    public func requestNotificationPermission() async {
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
    }

    public func sendTestNotification() async {
        let alert = NativeLocalNotificationAlert(
            id: "test-\(UUID().uuidString)",
            title: "Harness Hub 通知测试",
            body: "当代理完成任务或等待审批时，你会在这里收到即时推送。",
            deepLinkHash: "#/launchpad"
        )
        await postLocalNotification(alert)
        showToast("已发送本地测试通知")
    }

    private func postLocalNotification(_ alert: NativeLocalNotificationAlert) async {
        let content = UNMutableNotificationContent()
        content.title = alert.title
        content.body = alert.body
        content.sound = .default
        content.userInfo = ["hash": alert.deepLinkHash]
        let req = UNNotificationRequest(identifier: alert.id, content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(req)
    }

    private func scheduleProvisioningRemindersIfNeeded() {
        guard provisioningStatus.isFreePersonalCycle else { return }
        for item in provisioningStatus.reminderDates() {
            let comps = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: item.fireDate)
            let trigger = UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)
            let content = UNMutableNotificationContent()
            content.title = item.title
            content.body = item.body
            content.sound = .default
            let req = UNNotificationRequest(identifier: item.identifier, content: content, trigger: trigger)
            UNUserNotificationCenter.current().add(req)
        }
    }

    public func handleDeepLinkHash(_ hash: String) async {
        let dest = HubDeepLinkParser.parse(hash: hash)
        await navigate(to: dest)
    }

    public func navigate(to destination: HubNativeDestination) async {
        switch destination {
        case .sessions:
            selectedTab = .sessions
        case .session(let harness, let sessionId):
            await jumpToSessionFromAnywhere(harness: harness, sessionId: sessionId)
        case .launchpad(let harness):
            selectedTab = .sessions
            if let harness, !harness.isEmpty { launchpadInitialHarness = harness }
            showLaunchpadSheet = true
        case .assistant(let threadId):
            selectedTab = .assistant
            if let threadId, !threadId.isEmpty { await selectAssistantThread(threadId) }
        case .runtime:
            selectedTab = .runtime
        case .skills:
            selectedTab = .skills
        case .kb:
            selectedTab = .kb
        }
    }

    // MARK: Offline Cache Maintenance

    public func clearOfflineCache() async {
        recentTranscripts.removeAll()
        await snapshotStore.clearAllCaches(keepDrafts: true)
        offlineDatabase = await snapshotStore.snapshot()
        showToast("已清空离线快照缓存")
    }
}
#endif

