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

public extension HubTheme {
    static func cleanModelDisplayLabel(
        _ rawIdOrLabel: String,
        options: [HubModelOption] = []
    ) -> String {
        HubModelDisplayFormatter.cleanModelDisplayLabel(rawIdOrLabel, options: options)
    }
}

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
    public var permissionOverride: String?
    public var modeOverride: String?
    public var createdAtMs: Double

    public init(
        id: String = UUID().uuidString,
        sessionKey: String,
        harness: String,
        sessionId: String,
        prompt: String,
        quotes: [QuoteReplyItem] = [],
        permissionOverride: String? = nil,
        modeOverride: String? = nil,
        createdAtMs: Double = Date().timeIntervalSince1970 * 1000.0
    ) {
        self.id = id
        self.sessionKey = sessionKey
        self.harness = harness
        self.sessionId = sessionId
        self.prompt = prompt
        self.quotes = quotes
        self.permissionOverride = permissionOverride
        self.modeOverride = modeOverride
        self.createdAtMs = createdAtMs
    }
}

@MainActor
public final class HubComposerState: Observable {
    private let observation = ObservationRegistrar()
    private var draft = ""
    private var ready = false

    public var text: String {
        get {
            observation.access(self, keyPath: \.text)
            return draft
        }
        set {
            guard draft != newValue else { return }
            let newReadiness = newValue.utf16.contains { unit in
                guard let scalar = Unicode.Scalar(unit) else { return true }
                return !CharacterSet.whitespacesAndNewlines.contains(scalar)
            }
            observation.withMutation(of: self, keyPath: \.text) { draft = newValue }
            if ready != newReadiness {
                observation.withMutation(of: self, keyPath: \.hasText) { ready = newReadiness }
            }
        }
    }

    // The rest of the dock only reads readiness. Typing another character into a
    // nonempty draft invalidates the editor without recomputing its surrounding views.
    public var hasText: Bool {
        observation.access(self, keyPath: \.hasText)
        return ready
    }
}

@MainActor
public final class HubLiveStreamState: ObservableObject {
    @Published public private(set) var state = LiveRunStreamState()
    @Published public private(set) var canSteer: Bool? = nil
    private var pending: LiveRunStreamState? = nil
    private var publishTask: Task<Void, Never>? = nil
    private var lastPublishedAt = ContinuousClock.now

    /// Input controls subscribe to run status, while the transcript consumes token updates.
    struct ComposerStatus: Equatable {
        var isStreaming = false
        var canSteer: Bool?
        var turnId: String?
    }

    func composerStatus(harness: String, sessionId: String) -> AnyPublisher<ComposerStatus, Never> {
        $state.combineLatest($canSteer)
            .map { state, canSteer in
                guard state.targetHarness == harness, state.targetSessionId == sessionId else {
                    return ComposerStatus()
                }
                return ComposerStatus(isStreaming: state.isStreaming, canSteer: canSteer, turnId: state.activeTurnId)
            }
            .removeDuplicates()
            .eraseToAnyPublisher()
    }

    public func replace(with next: LiveRunStreamState) {
        publishTask?.cancel()
        publishTask = nil
        pending = nil
        state = next
        lastPublishedAt = .now
    }

    public func apply(_ frame: HubSSEFrame) {
        if frame.type == "run.started",
           (frame.decodedJSONObject()?["replayed"] as? Bool) == true {
            return
        }
        guard let targetHarness = state.targetHarness,
              let targetSessionId = state.targetSessionId,
              frame.harness == targetHarness,
              frame.sessionId == targetSessionId else {
            return
        }
        var next = pending ?? state
        next.apply(frame)
        if let explicitSteer = frame.canSteer {
            canSteer = explicitSteer
        } else if (frame.type == "run.completed" && !frame.stillRunning) || frame.type == "run.error" {
            canSteer = false
        }
        if frame.type == "run.started" || frame.type == "run.completed" || frame.type == "run.error"
            || (frame.type != "run.delta" && frame.type != "run.reasoning" && frame.type != "run.reasoning_done" && frame.type != "run.progress") {
            if next != state {
                replace(with: next)
            } else {
                publishTask?.cancel()
                publishTask = nil
                pending = nil
            }
            return
        }
        if next == state && pending == nil { return }
        pending = next
        let elapsed = lastPublishedAt.duration(to: .now)
        if elapsed >= .milliseconds(100) {
            flush()
        } else if publishTask == nil {
            publishTask = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(100))
                guard !Task.isCancelled else { return }
                self?.flush()
            }
        }
    }

    public func flush() {
        publishTask?.cancel()
        publishTask = nil
        guard let next = pending else { return }
        pending = nil
        if state != next { state = next }
        lastPublishedAt = .now
    }

    public func reset() {
        var next = pending ?? state
        next.reset()
        canSteer = nil
        replace(with: next)
    }

    public func bind(harness: String, sessionId: String) {
        var next = state
        next.bind(harness: harness, sessionId: sessionId)
        canSteer = nil
        replace(with: next)
    }

    public func unbind() {
        var next = state
        next.unbind()
        canSteer = nil
        replace(with: next)
    }

    public func markStarted(runId: String?, turnId: String?, canSteer: Bool? = nil) {
        var next = state
        next.isStreaming = true
        next.activeRunId = runId
        next.activeTurnId = turnId
        next.startedAt = Date()
        if let canSteer {
            self.canSteer = canSteer
        }
        replace(with: next)
    }

    var currentSnapshot: LiveRunStreamState { pending ?? state }

    func restoreCachedDetail(_ detail: HubSessionDetailPayload) {
        guard detail.liveRunActive || !detail.liveAssistantText.isEmpty else { return }
        var stream = currentSnapshot
        stream.liveText = detail.liveAssistantText
        stream.reasoningText = detail.liveReasoningText
        stream.activeRunId = detail.activeRunId
        stream.activeTurnId = detail.liveRunActive ? detail.activeTurnId : detail.terminalTurnId
        stream.isStreaming = detail.liveRunActive
        if stream != state || pending != nil { replace(with: stream) }
    }

    func syncDetail(_ detail: inout HubSessionDetailPayload, previous: HubSessionDetailPayload?) {
        var next = currentSnapshot
        guard next.targetHarness == detail.session.harness, next.targetSessionId == detail.session.sessionId else { return }
        guard detail.liveRunActive else {
            if canSteer != nil { canSteer = nil }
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
                    if next != state || pending != nil { replace(with: next) }
                    return
                }
            }
            next.reset()
            if next != state || pending != nil { replace(with: next) }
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
        if canSteer != detail.canSteer { canSteer = detail.canSteer }
        if next != state || pending != nil { replace(with: next) }
    }

    public func syncTurnMetadata(runId: String?, turnId: String?, canSteer: Bool?) {
        var next = pending ?? state
        if let runId, !runId.isEmpty {
            next.activeRunId = runId
        }
        if let turnId, !turnId.isEmpty {
            next.activeTurnId = turnId
        }
        if let canSteer {
            self.canSteer = canSteer
        }
        replace(with: next)
    }
}

public enum HubJumpSheetDestination: Equatable, Sendable {
    case diff
    case crossHarness(initialTab: Int)
    case launchpad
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
    @Published public var pendingJumpSheet: HubJumpSheetDestination? = nil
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
    @Published public var sessions: [HubSessionSummary] = [] {
        didSet { sessionsRevision &+= 1 }
    }
    @Published public var groups: [HubSessionGroup] = []
    @Published public var groupColors: [HubGroupColor] = HubGroupColor.defaults
    @Published public var capabilities: [String: HubHarnessDescriptor] = [:]
    @Published public var modelsByHarness: [String: [String]] = [:]
    @Published public var modelOptionsByHarness: [String: [HubModelOption]] = [:]
    @Published public var workspaces: [HubWorkspaceOption] = []
    @Published public var codexProjects: [HubWorkspaceOption] = []
    @Published public var openclawAgents: [HubOpenClawAgent] = []
    @Published public var pendingInteractions: [HubPendingInteraction] = []
    public private(set) var interactionRevision = 0
    private var interactionSnapshotSequence: Int?
    @Published public var quickCommands: [HubQuickCommand] = []

    @Published public var activeDetail: HubSessionDetailPayload? = nil
    @Published public private(set) var activeDetailIsCachedPreview: Bool = false
    @Published public private(set) var transcriptRevision: UInt64 = 0
    @Published public private(set) var pausedQueueReasons: [String: String] = [:]
    @Published public var isLoadingBootstrap = false
    @Published public var isLoadingSessionDetail = false
    @Published public var isSendingTurn = false
    @Published private var steeringTranscripts: [String: HubSteeringTranscript] = [:] {
        didSet { transcriptRevision &+= 1 }
    }

    // Session composer (strictly isolated from Assistant!)
    public let sessionComposer = HubComposerState()
    public var sessionComposerText: String {
        get { sessionComposer.text }
        set { sessionComposer.text = newValue }
    }
    @Published public var sessionQuotes: [QuoteReplyItem] = []
    @Published public var sessionImages: [HubImageUploadItem] = []
    @Published public var sessionLiveSelection: String? = nil
    public let liveStream = HubLiveStreamState()
    public var liveStreamState: LiveRunStreamState { liveStream.state }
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

    // MARK: Native Artifact / Video / Document Preview
    @Published public var activeArtifactPreview: HubArtifactPreviewRequest? = nil
    private var modalArtifactPresenters: [(id: UUID, handler: @MainActor (HubArtifactPreviewRequest) -> Void)] = []

    // MARK: Offline Cache Readout
    @Published public var offlineDatabase: OfflineSnapshotDatabase = OfflineSnapshotDatabase()
    @Published public var isLoadingFullHistory = false

    // MARK: Services & Internal State
    private static let initialSessionMessageWindow = 160
    public let apiClient: HubAPIClient
    public let authStore = KeychainAuthStore()
    public let snapshotStore: OfflineSnapshotStore

    private let endpointRacer: EndpointRacer
    private let endpointConfigStore = HubEndpointConfigStore()
    private var lastBundledPresets: [String: HubEndpoint] = [:]
    private let pathWatcher = NetworkPathWatcher()
    private var diffEngine = BackgroundRunDiffEngine()

    private struct AssistantRefreshInFlightKey: Equatable {
        var endpoint: HubEndpoint
        var targetId: String
        var probe: Bool
        var fresh: Bool
    }

    private var sseTask: Task<Void, Never>?
    private var sseWatchdogTask: Task<Void, Never>?
    private var sseClientId: String? = nil
    private var sseFocusRevision = 0
    private var sseLastSeq: Int = 0
    private var lastSSEFrameAt: Date = .distantPast
    private var lastSSEDataAt: Date = .distantPast
    private var lastWatchdogBootstrapAt: Date = .distantPast
    private var lastWatchdogDetailRefreshAt: Date = .distantPast
    private var lastWatchdogAssistantRefreshAt: Date = .distantPast
    private var lastUserComposerEditAt: Date = .distantPast
    private var hasActiveMarkedTextComposition: Bool = false
    private var hasConnectedSSEOnce: Bool = false
    private let tabRefreshClock = ContinuousClock()
    private var lastTabRefresh: [HubMainTab: (endpoint: HubEndpoint, completedAt: ContinuousClock.Instant)] = [:]
    private var toastTask: Task<Void, Never>?
    private var detailRefreshTask: Task<Void, Never>?
    private var postSendFallbackRefreshTask: Task<Void, Never>?
    private var detailRefreshGeneration: UInt64 = 0
    private var detailRefreshPending = false
    private var sessionDraftPersistTask: Task<Void, Never>?
    private var assistantDraftPersistTask: Task<Void, Never>?
    private var bootstrapRefreshTask: Task<Void, Never>?
    private var assistantRefreshTask: Task<Void, Never>?
    private var modelCatalogEnsureTask: Task<Void, Never>?
    private var lastFreshCatalogProbeAt: [String: Date] = [:]
    private var isDetailRefreshRunning = false
    private var isBootstrapRefreshRunning = false
    private var isAssistantRefreshRunning = false
    private var deltaCoalescer = HubSSEDeltaCoalescer()
    private var deltaFlushTask: Task<Void, Never>?
    private var deletedAssistantThreadIDs: Set<String> = []
    private var pendingAssistantThreadDeletes: Set<String> = []
    private var assistantSelectionRevision = 0
    private var assistantRefreshCount = 0
    private var nonQuietAssistantRefreshCount = 0
    private var inFlightAssistantRefreshTask: Task<Bool, Never>? = nil
    private var inFlightAssistantRefreshKey: AssistantRefreshInFlightKey? = nil
    private var inFlightAssistantRefreshId: UInt64 = 0
    private var inFlightAssistantRefreshWaiters: Int = 0
    private var lastAssistantRefreshFailure: (id: UInt64, error: any Error)? = nil
    private var lastReportedAssistantFailureId: UInt64 = 0
    private var pendingAssistantClientRequestId: String? = nil
    private var pendingAssistantDraftDigest: String? = nil
    private var drainingQueueSessionKeys: Set<String> = []
    private var previousRunningKeys: Set<String> = []
    private var sessionsRefreshSequence: UInt64 = 0
    public private(set) var sessionsRevision: UInt64 = 0
    private var runtimeRefreshSequence: UInt64 = 0
    private var skillsRefreshSequence: UInt64 = 0
    private var kbRefreshSequence: UInt64 = 0
    private var openingSessionKey: String? = nil
    private var openSessionSeq: UInt64 = 0
    private var fullHistorySeq: UInt64 = 0
    private var sendTurnSeq: UInt64 = 0
    private var sendAssistantSeq: UInt64 = 0
    private var isBootstrappingOnLaunch: Bool = false
    private var raceConnectSeq: UInt64 = 0
    private var inMemoryTranscriptCache: [String: HubSessionDetailPayload] = [:]
    private var inMemoryDraftCache: [String: OfflineDraftItem] = [:]
    private var inMemoryAssistantDraftCache: [String: OfflineDraftItem] = [:]
    private var fullHistoryLoadedSessionKeys: Set<String> = []
    private var unreadPersistTask: Task<Void, Never>? = nil

    private let defaults = UserDefaults.standard
    private let biometricPrefKey = "harness_hub_ios_require_biometric_v1"
    private let appearancePrefKey = "harness_hub_ios_appearance_v2"
    private let groupModePrefKey = "harness_hub_ios_group_mode_v2"
    private let unreadKeysPrefKey = "harness_hub_ios_unread_v2"
    private let queuePrefKey = "harness_hub_ios_followup_queue_v2"

    public init(
        apiClient: HubAPIClient = HubAPIClient(),
        snapshotStore: OfflineSnapshotStore = OfflineSnapshotStore(),
        endpointRacer: EndpointRacer = EndpointRacer()
    ) {
        self.apiClient = apiClient
        self.snapshotStore = snapshotStore
        self.endpointRacer = endpointRacer
        let endpointState = endpointConfigStore.load(userDefaults: defaults)
        self.endpoints = endpointState.endpoints
        self.pinnedEndpointId = endpointState.pinnedEndpointId
        self.lastBundledPresets = endpointState.lastBundledPresets
        if let pinnedId = endpointState.pinnedEndpointId,
           let pinned = endpointState.endpoints.first(where: { $0.id == pinnedId }) {
            self.activeEndpoint = pinned
        } else if let first = endpointState.endpoints.first {
            self.activeEndpoint = first
        }

        let requireBio = defaults.bool(forKey: biometricPrefKey)
        self.requireBiometricUnlock = requireBio
        self.isUnlocked = !requireBio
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
        HubArtifactLinkDispatcher.openHandler = { [weak self] request in
            guard let self else { return false }
            self.presentArtifactPreview(request)
            return true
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

    public func requestSheetAfterJumpPalette(_ destination: HubJumpSheetDestination) {
        pendingJumpSheet = destination
        showJumpPalette = false
    }

    public func presentPendingJumpSheetIfNeeded() {
        guard let next = pendingJumpSheet else { return }
        pendingJumpSheet = nil
        switch next {
        case .diff:
            showDiffSheet = true
        case let .crossHarness(initialTab):
            crossHarnessInitialTab = initialTab
            showCrossHarnessSheet = true
        case .launchpad:
            showLaunchpadSheet = true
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
        guard !isBootstrappingOnLaunch else { return }
        isBootstrappingOnLaunch = true
        defer { isBootstrappingOnLaunch = false }
        provisioningStatus = ProvisioningProfileInspector.inspectMainBundle()
        offlineDatabase = await snapshotStore.snapshot()
        inMemoryTranscriptCache = offlineDatabase.transcripts
        inMemoryDraftCache = offlineDatabase.drafts
        if sessions.isEmpty && !offlineDatabase.sessions.isEmpty {
            sessions = offlineDatabase.sessions
            groups = offlineDatabase.cachedGroups
            subscriptionsSnapshot = offlineDatabase.cachedSubscriptions
        }

        if requireBiometricUnlock {
            isUnlocked = await authStore.authenticateBiometricsIfNeeded(
                reason: "验证 Face ID 以解锁 Harness Hub",
                force: requireBiometricUnlock
            )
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
        pathWatcher.start(emitInitial: false) { [weak self] _, _ in
            Task { @MainActor [weak self] in
                guard let self, self.isUnlocked else { return }
                await self.raceAndConnect()
            }
        }
    }

    public func raceAndConnect(forceIgnorePin: Bool = false) async {
        guard isUnlocked else { return }
        raceConnectSeq &+= 1
        let seq = raceConnectSeq
        let netInfo = TailscaleDetector.inspectCurrentInterfaces()
        networkSummary = netInfo.summaryText

        let preferred = forceIgnorePin ? nil : pinnedEndpointId
        let report = await endpointRacer.raceAll(endpoints, preferredEndpointId: preferred)
        guard !Task.isCancelled, seq == raceConnectSeq else { return }
        probeResults = report.results

        let winner = EndpointSelectionPolicy.selectWinner(
            from: report,
            currentEndpoint: activeEndpoint,
            pinnedEndpointId: pinnedEndpointId,
            forceIgnorePin: forceIgnorePin,
            hasActiveConnection: authenticated && !isOfflineFallback
        )

        if let winner {
            let switched = winner.id != activeEndpoint.id || winner.baseURLString != activeEndpoint.baseURLString
            let wasOffline = isOfflineFallback
            if switched {
                prepareForTransportRouteSwitch()
            }
            activeEndpoint = winner
            isOfflineFallback = false
            lastErrorBanner = nil
            await ensureAuthenticated()
            guard !Task.isCancelled, seq == raceConnectSeq else { return }
            if authenticated {
                await refreshBootstrap(quiet: !switched)
                let sseStale = !sseConnected || Date().timeIntervalSince(lastSSEFrameAt) > 20
                if switched || wasOffline || sseStale {
                    startForegroundSSE()
                }
                if activeDetail != nil {
                    scheduleActiveDetailRefresh()
                } else if let pendingSession = sessionNavigationPath.last {
                    Task { await openSession(pendingSession, pushIfNeeded: false, switchToSessionsTab: false) }
                }
                if selectedTab == .assistant || !assistantState.threads.isEmpty {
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
        let state = HubEndpointConfigState(
            endpoints: endpoints,
            pinnedEndpointId: pinnedEndpointId,
            lastBundledPresets: lastBundledPresets
        )
        endpointConfigStore.save(state, userDefaults: defaults)
    }

    /// Switches the active network transport route (for example NAS LAN <-> Mac LAN <-> HTTPS)
    /// without popping open sessions, switching tabs, or clearing unsent drafts.
    private func prepareForTransportRouteSwitch() {
        stopForegroundSSE()
        cancelActiveDetailRefresh()
        postSendFallbackRefreshTask?.cancel()
        postSendFallbackRefreshTask = nil
        bootstrapRefreshTask?.cancel()
        bootstrapRefreshTask = nil
        assistantRefreshTask?.cancel()
        assistantRefreshTask = nil
        inFlightAssistantRefreshTask?.cancel()
        inFlightAssistantRefreshTask = nil
        inFlightAssistantRefreshKey = nil
        inFlightAssistantRefreshWaiters = 0
        isBootstrapRefreshRunning = false
        isAssistantRefreshRunning = false

        openSessionSeq &+= 1
        openingSessionKey = nil
        isLoadingSessionDetail = false
        fullHistorySeq &+= 1
        isLoadingFullHistory = false

        sseLastSeq = 0
        sseClientId = nil
        lastSSEFrameAt = .distantPast
        lastSSEDataAt = .distantPast
        lastWatchdogBootstrapAt = .distantPast
        lastWatchdogDetailRefreshAt = .distantPast
        lastWatchdogAssistantRefreshAt = .distantPast
        hasConnectedSSEOnce = false
        lastTabRefresh.removeAll()
        interactionSnapshotSequence = nil
    }

    private func resetSessionScopedCaches() {
        resumableRelays.removeAll()
        stopForegroundSSE()
        cancelActiveDetailRefresh()
        postSendFallbackRefreshTask?.cancel()
        postSendFallbackRefreshTask = nil
        sessionDraftPersistTask?.cancel()
        sessionDraftPersistTask = nil
        assistantDraftPersistTask?.cancel()
        assistantDraftPersistTask = nil
        bootstrapRefreshTask?.cancel()
        bootstrapRefreshTask = nil
        assistantRefreshTask?.cancel()
        assistantRefreshTask = nil
        inFlightAssistantRefreshTask?.cancel()
        inFlightAssistantRefreshTask = nil
        inFlightAssistantRefreshKey = nil
        inFlightAssistantRefreshWaiters = 0
        isBootstrapRefreshRunning = false
        isAssistantRefreshRunning = false
        unreadPersistTask?.cancel()
        unreadPersistTask = nil

        sseLastSeq = 0
        sseClientId = nil
        lastSSEFrameAt = .distantPast
        lastSSEDataAt = .distantPast
        lastWatchdogBootstrapAt = .distantPast
        lastWatchdogDetailRefreshAt = .distantPast
        lastWatchdogAssistantRefreshAt = .distantPast
        lastUserComposerEditAt = .distantPast
        hasActiveMarkedTextComposition = false
        hasConnectedSSEOnce = false
        lastTabRefresh.removeAll()

        sessions = []
        sessionsRevision &+= 1
        previousRunningKeys.removeAll()
        drainingQueueSessionKeys.removeAll()
        pausedQueueReasons.removeAll()
        modelCatalogEnsureTask?.cancel()
        modelCatalogEnsureTask = nil
        lastFreshCatalogProbeAt.removeAll()
        groups = []
        capabilities = [:]
        modelsByHarness = [:]
        modelOptionsByHarness = [:]
        workspaces = []
        codexProjects = []
        openclawAgents = []
        quickCommands = []
        pendingInteractions = []
        interactionRevision &+= 1
        interactionSnapshotSequence = nil

        activeDetail = nil
        activeDetailIsCachedPreview = false
        transcriptRevision &+= 1
        sessionNavigationPath = []
        openingSessionKey = nil
        openSessionSeq &+= 1
        isLoadingSessionDetail = false
        fullHistorySeq &+= 1
        isLoadingFullHistory = false
        sendTurnSeq &+= 1
        isSendingTurn = false
        isLoadingBootstrap = false
        fullHistoryLoadedSessionKeys.removeAll()
        steeringTranscripts.removeAll()

        sessionComposerText = ""
        sessionQuotes = []
        sessionImages = []
        sessionLiveSelection = nil
        liveStream.unbind()

        unreadSessionKeys.removeAll()
        followUpQueue.removeAll()
        persistFollowUpQueue()
        defaults.removeObject(forKey: unreadKeysPrefKey)

        assistantState = AssistantStateSnapshot()
        assistantScores = nil
        deletedAssistantThreadIDs.removeAll()
        pendingAssistantThreadDeletes.removeAll()
        assistantSelectionRevision += 1
        sendAssistantSeq &+= 1
        isSendingAssistant = false
        isLoadingAssistant = false
        pendingAssistantClientRequestId = nil
        pendingAssistantDraftDigest = nil
        assistantComposerText = ""
        assistantQuotes = []
        assistantImages = []
        assistantLiveSelection = nil
        inMemoryAssistantDraftCache.removeAll()

        runtimeRefreshSequence &+= 1
        isLoadingRuntime = false
        skillsRefreshSequence &+= 1
        isLoadingSkills = false
        kbRefreshSequence &+= 1
        isLoadingKB = false
        isScanningKB = false
        overviewSnapshot = nil
        subscriptionsSnapshot = nil
        bridgeDiagnostics = nil
        skillsSnapshot = nil
        kbSnapshot = nil
        kbReflectionReport = nil

        diffEngine.reset()
        diffAnnotations = []
        diffAnnotationsCwd = ""

        inMemoryTranscriptCache.removeAll()
        inMemoryDraftCache.removeAll()
        NotificationCenter.default.post(name: Notification.Name("io.harnesshub.ios.sessionCachesDidReset"), object: nil)
    }

    public func selectAndPinEndpoint(_ endpoint: HubEndpoint) async {
        let switched = endpoint.id != activeEndpoint.id || endpoint.baseURLString != activeEndpoint.baseURLString
        if switched {
            prepareForTransportRouteSwitch()
        }
        pinnedEndpointId = endpoint.id
        activeEndpoint = endpoint
        persistEndpoints()
        isOfflineFallback = false
        lastErrorBanner = nil
        await ensureAuthenticated()
        if authenticated {
            await refreshBootstrap(quiet: true)
            startForegroundSSE()
            if activeDetail != nil {
                scheduleActiveDetailRefresh()
            } else if let pendingSession = sessionNavigationPath.last {
                Task { await openSession(pendingSession, pushIfNeeded: false, switchToSessionsTab: false) }
            }
            if selectedTab == .assistant || !assistantState.threads.isEmpty {
                await refreshAssistantState(probe: false, quiet: true)
            }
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
            let wasActive = endpoint.id == activeEndpoint.id
            let urlChanged = endpoint.baseURLString != activeEndpoint.baseURLString
            endpoints[idx] = endpoint
            persistEndpoints()
            if wasActive {
                if !endpoint.enabled {
                    if pinnedEndpointId == endpoint.id {
                        pinnedEndpointId = nil
                        persistEndpoints()
                    }
                    prepareForTransportRouteSwitch()
                    Task { await raceAndConnect(forceIgnorePin: true) }
                } else if urlChanged {
                    activeEndpoint = endpoint
                    prepareForTransportRouteSwitch()
                    Task { await raceAndConnect() }
                } else {
                    activeEndpoint = endpoint
                }
            }
            return nil
        }
        return "未找到该通道"
    }

    public func deleteEndpoint(id: String) {
        let wasActive = id == activeEndpoint.id
        endpoints.removeAll { $0.id == id }
        if pinnedEndpointId == id { pinnedEndpointId = nil }
        persistEndpoints()
        if wasActive {
            if let fallback = endpoints.first(where: { $0.enabled }) ?? endpoints.first {
                prepareForTransportRouteSwitch()
                activeEndpoint = fallback
                Task { await raceAndConnect(forceIgnorePin: true) }
            } else {
                resetSessionScopedCaches()
                authenticated = false
                isOfflineFallback = true
                lastErrorBanner = "没有可用通道，请添加或恢复默认通道"
            }
        }
    }

    public func resetEndpointsToPresets() async {
        let state = endpointConfigStore.resetToBundledPresets(userDefaults: defaults)
        endpoints = state.endpoints
        pinnedEndpointId = nil
        lastBundledPresets = state.lastBundledPresets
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
        resetSessionScopedCaches()
        await snapshotStore.clearAllCaches(keepDrafts: false)
        offlineDatabase = await snapshotStore.snapshot()
        showToast(clearKeychain ? "已退出登录并清除钥匙串" : "已退出登录")
    }

    public func clearSavedKeychain() {
        authStore.clearCredentials()
        showToast("已清除保存的登录密码")
    }

    // MARK: Bootstrap & Sessions

    public func refreshBootstrap(fresh: Bool = false, quiet: Bool = true) async {
        guard authenticated else { return }
        if !quiet { isLoadingBootstrap = true }
        defer { if !quiet { isLoadingBootstrap = false } }
        let endpoint = activeEndpoint
        let pendingRevision = interactionRevision
        let listRevision = sessionsRevision
        do {
            let boot = try await apiClient.fetchBootstrap(endpoint: endpoint, fresh: fresh)
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint else { return }
            lastWatchdogBootstrapAt = Date()
            applyBootstrap(boot, applySessions: listRevision == sessionsRevision, applyInteractions: pendingRevision == interactionRevision)
            if lastErrorBanner != nil { lastErrorBanner = nil }
            if isOfflineFallback { isOfflineFallback = false }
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

    public func resolvedModelOptions(for harness: String) -> [HubModelOption] {
        HubUnifiedModelCatalog.modelsForHarness(
            harness,
            modelOptionsByHarness: modelOptionsByHarness,
            capabilities: capabilities,
            modelsByHarness: modelsByHarness,
            scoredHarnesses: assistantScores?.harnesses ?? [:],
            overviewModels: overviewSnapshot?.models ?? []
        )
    }

    public var unifiedModelCatalog: [HubModelOption] {
        HubUnifiedModelCatalog.mergeAll(
            modelOptionsByHarness: modelOptionsByHarness,
            capabilities: capabilities,
            modelsByHarness: modelsByHarness,
            scoredHarnesses: assistantScores?.harnesses ?? [:],
            overviewModels: overviewSnapshot?.models ?? []
        )
    }

    public func ensureModelsLoaded(for harness: String? = nil, forceFresh: Bool = false) async {
        guard authenticated, !isOfflineFallback else { return }
        let now = Date()
        let probeKey: String
        let needsRefresh: Bool
        if let rawHarness = harness?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !rawHarness.isEmpty {
            probeKey = rawHarness
            let hasDirectModels = !(modelOptionsByHarness[rawHarness]?.isEmpty ?? true)
                || !(capabilities[rawHarness]?.models.isEmpty ?? true)
                || !(assistantScores?.harnesses[rawHarness]?.isEmpty ?? true)
            let skipAdapterProbe = rawHarness == "muse" || rawHarness == "gemini"
            needsRefresh = forceFresh || capabilities.isEmpty || (!hasDirectModels && !skipAdapterProbe)
        } else {
            probeKey = "__all__"
            needsRefresh = forceFresh || capabilities.isEmpty || modelOptionsByHarness.isEmpty
        }

        if !forceFresh, let lastProbe = lastFreshCatalogProbeAt[probeKey], now.timeIntervalSince(lastProbe) < 20 {
            return
        }
        guard needsRefresh else { return }
        lastFreshCatalogProbeAt[probeKey] = now

        if let inflight = modelCatalogEnsureTask {
            await inflight.value
            return
        }

        let endpoint = activeEndpoint
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.modelCatalogEnsureTask = nil }
            await self.refreshBootstrap(fresh: true, quiet: true)
            guard !Task.isCancelled, self.authenticated, self.activeEndpoint == endpoint else { return }
            if self.assistantScores == nil {
                await self.loadAssistantModelScores()
            }
            if self.assistantState.masterModels.isEmpty {
                _ = await self.refreshAssistantState(probe: false, fresh: false, quiet: true)
            }
        }
        modelCatalogEnsureTask = task
        await task.value
    }

    private func applyBootstrap(_ boot: HubBootstrapPayload, applySessions: Bool, applyInteractions: Bool) {
        if applySessions {
            updateUnreadFromTransition(newSessions: boot.sessions)
            if sessions != boot.sessions { sessions = boot.sessions }
        }
        if groups != boot.groups { groups = boot.groups }
        if !boot.groupColors.isEmpty && groupColors != boot.groupColors { groupColors = boot.groupColors }

        // Preserve non-empty per-harness model/effort lists across transient adapter timeouts on the same endpoint
        var mergedCapabilities = boot.capabilities
        for (h, prevCap) in capabilities {
            if var incomingCap = mergedCapabilities[h] {
                if incomingCap.models.isEmpty && !prevCap.models.isEmpty {
                    incomingCap.models = prevCap.models
                }
                if incomingCap.efforts.isEmpty && !prevCap.efforts.isEmpty {
                    incomingCap.efforts = prevCap.efforts
                }
                if incomingCap.defaultModel.isEmpty && !prevCap.defaultModel.isEmpty {
                    incomingCap.defaultModel = prevCap.defaultModel
                }
                mergedCapabilities[h] = incomingCap
            } else {
                mergedCapabilities[h] = prevCap
            }
        }
        var mergedModelOptions = boot.models
        for (h, prevModels) in modelOptionsByHarness where !prevModels.isEmpty {
            if mergedModelOptions[h]?.isEmpty ?? true {
                mergedModelOptions[h] = prevModels
            } else if let incoming = mergedModelOptions[h] {
                mergedModelOptions[h] = HubUnifiedModelCatalog.mergeOptionLists(
                    primary: incoming,
                    secondary: prevModels,
                    harness: h
                )
            }
        }
        var mergedModelIds = boot.modelsByHarness
        for (h, opts) in mergedModelOptions where !opts.isEmpty {
            mergedModelIds[h] = opts.map(\.id)
        }

        if capabilities != mergedCapabilities { capabilities = mergedCapabilities }
        if modelsByHarness != mergedModelIds { modelsByHarness = mergedModelIds }
        if modelOptionsByHarness != mergedModelOptions { modelOptionsByHarness = mergedModelOptions }
        if workspaces != boot.workspaces { workspaces = boot.workspaces }
        if codexProjects != boot.codexProjects { codexProjects = boot.codexProjects }
        if openclawAgents != boot.openclawAgents { openclawAgents = boot.openclawAgents }
        if applyInteractions { replacePendingInteractions(boot.pendingInteractions) }
        if let ov = boot.overview, overviewSnapshot != ov { overviewSnapshot = ov }
        if let sub = boot.subscriptions, subscriptionsSnapshot != sub { subscriptionsSnapshot = sub }

        let showOffline = showOfflineSheet || isOfflineFallback
        let listRevision = sessionsRevision
        Task {
            if applySessions, listRevision == sessionsRevision {
                await snapshotStore.saveSessionsDebounced(boot.sessions)
            }
            await snapshotStore.saveGroups(boot.groups)
            if let sub = boot.subscriptions {
                await snapshotStore.saveSubscriptions(sub)
            }
            if showOffline {
                let snap = await snapshotStore.snapshot()
                await MainActor.run { self.offlineDatabase = snap }
            }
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
            await snapshotStore.saveSessionsDebounced(list)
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

    private func cacheInMemoryTranscript(_ detail: HubSessionDetailPayload) {
        let key = detail.session.id
        reconcileSteeringTranscript(for: key, with: detail.messages)
        inMemoryTranscriptCache[key] = detail
        if inMemoryTranscriptCache.count > 20 {
            let keepKeys = Set(
                inMemoryTranscriptCache.values
                    .sorted { $0.session.updatedAtMs > $1.session.updatedAtMs }
                    .prefix(16)
                    .map(\.session.id)
            )
            inMemoryTranscriptCache = inMemoryTranscriptCache.filter {
                keepKeys.contains($0.key) || $0.key == activeDetail?.session.id
            }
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

    private static func mergePrefixWithTailMessages(
        existing: [HubMessageItem],
        incomingTail: [HubMessageItem]
    ) -> [HubMessageItem] {
        guard !existing.isEmpty else { return incomingTail }
        guard !incomingTail.isEmpty else { return existing }
        var tailIds = Set<String>()
        tailIds.reserveCapacity(incomingTail.count)
        for m in incomingTail { tailIds.insert(m.id) }

        if let firstOverlapIdx = existing.firstIndex(where: { tailIds.contains($0.id) }) {
            let prefix = existing[..<firstOverlapIdx]
            var merged: [HubMessageItem] = []
            merged.reserveCapacity(prefix.count + incomingTail.count)
            merged.append(contentsOf: prefix)
            merged.append(contentsOf: incomingTail)
            return merged
        }
        return incomingTail
    }

    private static func retainObservedTranscriptTail(_ detail: inout HubSessionDetailPayload, previous: HubSessionDetailPayload?) {
        guard let previous, detail.session.id == previous.session.id,
              detail.activeTurnId == nil || previous.activeTurnId == nil || detail.activeTurnId == previous.activeTurnId else { return }
        let sameTerminal = detail.terminalTurnId != nil && detail.terminalTurnId == previous.terminalTurnId
        if let terminal = detail.terminalTurnId, previous.terminalTurnId != nil,
           !sameTerminal, terminal != previous.activeTurnId { return }
        if detail.messages.isEmpty && sameTerminal {
            detail.messages = previous.messages
            detail.totalMessageCount = max(detail.totalMessageCount, previous.totalMessageCount, detail.messages.count)
            detail.hasMoreMessages = detail.totalMessageCount > detail.messages.count && (detail.hasMoreMessages || previous.hasMoreMessages)
            return
        }
        guard let last = detail.messages.last,
              let index = previous.messages.lastIndex(where: { $0.id == last.id && $0.role == last.role }) else { return }

        let known = previous.messages[index]
        let older = detail.session.updatedAtMs < previous.session.updatedAtMs
        let busy = detail.liveRunActive && previous.liveRunActive
        let sameUpdatedAt = detail.session.updatedAtMs > 0 && detail.session.updatedAtMs == previous.session.updatedAtMs
        let extendsKnown = !last.text.isEmpty && known.text.count > last.text.count && known.text.hasPrefix(last.text)
        let sameAnchor = last.text == known.text || extendsKnown
        let overlappingLag = sameAnchor && (sameTerminal
            || (sameUpdatedAt && last.createdAtMs > 0 && last.createdAtMs == known.createdAtMs))
        let tail = previous.messages.dropFirst(index + 1).filter {
            last.createdAtMs <= 0 || $0.createdAtMs <= 0 || $0.createdAtMs >= last.createdAtMs
        }
        let retainTail = !tail.isEmpty && (older || (busy && last.createdAtMs > 0) || overlappingLag)
        let retainText = extendsKnown && (older || busy || overlappingLag)
        guard retainText || retainTail else { return }
        if retainText {
            detail.messages[detail.messages.count - 1] = known
        }
        if retainTail {
            let incomingIDs = Set(detail.messages.map(\.id))
            detail.messages.append(contentsOf: tail.filter { !incomingIDs.contains($0.id) })
        }
        if detail.terminalTurnId == nil && !detail.liveRunActive {
            detail.terminalTurnId = previous.terminalTurnId
        }
        detail.totalMessageCount = max(detail.totalMessageCount, previous.totalMessageCount, detail.messages.count)
        detail.hasMoreMessages = detail.totalMessageCount > detail.messages.count && (detail.hasMoreMessages || previous.hasMoreMessages)
    }

    private func rememberFocusedLiveRun() {
        let stream = liveStream.currentSnapshot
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
        cacheInMemoryTranscript(detail)
    }

    public func openSession(
        _ summary: HubSessionSummary,
        pushIfNeeded: Bool = true,
        fresh: Bool = false,
        switchToSessionsTab: Bool? = nil
    ) async {
        guard fresh || openingSessionKey != summary.id else { return }
        let switchingSession = activeDetail?.session.id != summary.id
        if switchingSession { rememberFocusedLiveRun() }
        cancelActiveDetailRefresh()
        openSessionSeq &+= 1
        let reqSeq = openSessionSeq
        openingSessionKey = summary.id
        isLoadingSessionDetail = true
        defer {
            if openSessionSeq == reqSeq {
                openingSessionKey = nil
                isLoadingSessionDetail = false
                drainActiveDetailRefresh()
            }
        }

        // Populate cached draft & transcript synchronously BEFORE pushing NavigationStack so transition frame 1 is instant!
        if switchingSession {
            if let memDraft = inMemoryDraftCache[summary.id] {
                sessionComposerText = memDraft.text
                sessionQuotes = memDraft.quotes
            } else {
                sessionComposerText = ""
                sessionQuotes = []
            }
            sessionImages = []
            sessionLiveSelection = nil

            if let memCached = inMemoryTranscriptCache[summary.id] {
                activeDetailIsCachedPreview = true
                activeDetail = memCached
                transcriptRevision &+= 1
            } else {
                activeDetailIsCachedPreview = false
                activeDetail = nil
                transcriptRevision &+= 1
            }
        }

        // Bind session-scoped live stream state synchronously
        if switchingSession
            || liveStream.state.targetHarness != summary.harness
            || liveStream.state.targetSessionId != summary.sessionId {
            liveStream.bind(harness: summary.harness, sessionId: summary.sessionId)
            if let detail = activeDetail { liveStream.restoreCachedDetail(detail) }
        }

        if switchToSessionsTab ?? pushIfNeeded {
            selectedTab = .sessions
        }
        if pushIfNeeded {
            if sessionNavigationPath.last?.id != summary.id {
                sessionNavigationPath = [summary]
            }
        }
        markSessionRead(summary.id)

        sendEventFocus(harness: summary.harness, sessionId: summary.sessionId)

        // Drafts are hydrated during bootstrap and kept current by every composer edit.
        // A missing in-memory draft can represent a recently sent message.
        let endpoint = activeEndpoint
        if switchingSession, activeDetail == nil,
           let diskCached = await snapshotStore.transcript(for: summary.id) {
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint, openSessionSeq == reqSeq else { return }
            cacheInMemoryTranscript(diskCached)
            activeDetailIsCachedPreview = true
            activeDetail = diskCached
            liveStream.restoreCachedDetail(diskCached)
            transcriptRevision &+= 1
        }

        do {
            let pendingRevision = interactionRevision
            var detail = try await apiClient.fetchSessionDetail(
                endpoint: endpoint,
                harness: summary.harness,
                sessionId: summary.sessionId,
                limit: Self.initialSessionMessageWindow,
                fresh: fresh
            )
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint, openSessionSeq == reqSeq else { return }
            lastWatchdogDetailRefreshAt = Date()
            reconcileDetailInteractions(&detail, requestedAt: pendingRevision)
            Self.retainObservedTranscriptTail(&detail, previous: activeDetail)
            if detail.messages.isEmpty, detail.totalMessageCount > 0,
               let cached = activeDetail, cached.session.id == summary.id, !cached.messages.isEmpty {
                detail.messages = cached.messages
                detail.hasMoreMessages = detail.totalMessageCount > cached.messages.count
            }
            if fullHistoryLoadedSessionKeys.contains(summary.id), detail.hasMoreMessages,
               let cached = activeDetail, cached.session.id == summary.id, !cached.hasMoreMessages,
               !detail.messages.isEmpty {
                let merged = Self.mergePrefixWithTailMessages(existing: cached.messages, incomingTail: detail.messages)
                // Reuse a complete cached prefix only when the new tail overlaps it and
                // the merged ranges cover the server's reported transcript.
                if merged.count == detail.totalMessageCount {
                    detail.messages = merged
                    detail.hasMoreMessages = false
                }
            }
            if detail.hasMoreMessages { fullHistoryLoadedSessionKeys.remove(summary.id) }
            liveStream.syncDetail(&detail, previous: activeDetail)
            cacheInMemoryTranscript(detail)
            activeDetailIsCachedPreview = false
            activeDetail = detail
            transcriptRevision &+= 1

            let endpointSnapshot = activeEndpoint
            let savedDetail = detail
            Task { [weak self] in
                guard let self else { return }
                await self.snapshotStore.saveTranscriptDebounced(savedDetail)
                if self.showOfflineSheet || self.isOfflineFallback {
                    let snap = await self.snapshotStore.snapshot()
                    self.offlineDatabase = snap
                }
                if let cmds = try? await self.apiClient.fetchQuickCommands(
                    endpoint: endpointSnapshot,
                    cwd: savedDetail.session.cwd,
                    harness: savedDetail.session.harness
                ), self.authenticated, endpointSnapshot == self.activeEndpoint, self.activeDetail?.session.id == savedDetail.session.id {
                    self.quickCommands = cmds
                }
            }
        } catch {
            guard !Task.isCancelled, !HubAPIClient.isCancellation(error), endpoint == activeEndpoint,
                  openSessionSeq == reqSeq else { return }
            if let cached = inMemoryTranscriptCache[summary.id] {
                activeDetailIsCachedPreview = false
                if activeDetail != cached {
                    activeDetail = cached
                    transcriptRevision &+= 1
                }
            } else if let cached = await snapshotStore.transcript(for: summary.id) {
                guard !Task.isCancelled, authenticated, endpoint == activeEndpoint, openSessionSeq == reqSeq else { return }
                cacheInMemoryTranscript(cached)
                activeDetailIsCachedPreview = false
                activeDetail = cached
                transcriptRevision &+= 1
            }
            if fresh || activeDetail == nil {
                showRefreshError(error)
            }
        }
    }

    public func loadFullActiveSessionHistory() async {
        guard authenticated, let current = activeDetail?.session, !isLoadingFullHistory else { return }
        cancelActiveDetailRefresh()
        let endpoint = activeEndpoint
        let requestedOpenSeq = openSessionSeq
        fullHistorySeq &+= 1
        let reqHistorySeq = fullHistorySeq
        isLoadingFullHistory = true
        defer {
            if fullHistorySeq == reqHistorySeq {
                isLoadingFullHistory = false
                drainActiveDetailRefresh()
            }
        }
        do {
            var fullDetail = try await apiClient.fetchSessionDetail(
                endpoint: endpoint,
                harness: current.harness,
                sessionId: current.sessionId,
                limit: 0,
                fresh: false
            )
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint,
                  fullHistorySeq == reqHistorySeq,
                  openSessionSeq == requestedOpenSeq, activeDetail?.session.id == current.id else { return }
            Self.retainObservedTranscriptTail(&fullDetail, previous: activeDetail)
            fullDetail.hasMoreMessages = false
            liveStream.syncDetail(&fullDetail, previous: activeDetail)
            fullHistoryLoadedSessionKeys.insert(current.id)
            cacheInMemoryTranscript(fullDetail)
            activeDetail = fullDetail
            transcriptRevision &+= 1
            Task { [weak self] in
                await self?.snapshotStore.saveTranscriptDebounced(fullDetail)
            }
        } catch {
            guard !Task.isCancelled, endpoint == activeEndpoint else { return }
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func closeActiveSession() {
        rememberFocusedLiveRun()
        cancelActiveDetailRefresh()
        postSendFallbackRefreshTask?.cancel()
        postSendFallbackRefreshTask = nil
        openSessionSeq &+= 1
        openingSessionKey = nil
        isLoadingSessionDetail = false
        fullHistorySeq &+= 1
        isLoadingFullHistory = false
        activeDetail = nil
        activeDetailIsCachedPreview = false
        transcriptRevision &+= 1
        liveStream.unbind()
        sendEventFocus(harness: "", sessionId: "")
    }

    private func sendEventFocus(harness: String, sessionId: String) {
        guard let clientId = sseClientId else { return }
        // Capture intent on the main actor before independent requests can race.
        sseFocusRevision += 1
        let revision = sseFocusRevision
        let endpoint = activeEndpoint
        Task {
            try? await apiClient.setEventFocus(
                endpoint: endpoint, clientId: clientId, harness: harness, sessionId: sessionId, revision: revision
            )
        }
    }

    public func noteUserComposerEdit(hasMarkedText: Bool = false, at now: Date = Date()) {
        lastUserComposerEditAt = now
        hasActiveMarkedTextComposition = hasMarkedText
    }

    public func clearMarkedTextComposition() {
        hasActiveMarkedTextComposition = false
    }

    public func persistSessionDraftDebounced() {
        noteUserComposerEdit(hasMarkedText: hasActiveMarkedTextComposition)
        guard let key = openingSessionKey ?? activeDetail?.session.id else { return }
        updateSessionDraft(key: key, text: sessionComposerText, quotes: sessionQuotes)
    }

    private func updateSessionDraft(key: String, text: String, quotes: [QuoteReplyItem]) {
        let isEmpty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && quotes.isEmpty
        let draft = isEmpty ? nil : OfflineDraftItem(sessionKey: key, quotes: quotes, text: text)
        inMemoryDraftCache[key] = draft
        sessionDraftPersistTask?.cancel()
        sessionDraftPersistTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled, let self, self.inMemoryDraftCache[key] == draft else { return }
            await self.snapshotStore.saveDraftDebounced(sessionKey: key, quotes: quotes, text: text)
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
        if !request.images.isEmpty && capabilities[harness.lowercased()]?.supportsImageInput != true {
            showToast("当前引擎不支持图片输入，请先移除图片附件", isError: true)
            return false
        }
        sendTurnSeq &+= 1
        let reqSendSeq = sendTurnSeq
        isSendingTurn = true
        defer {
            if sendTurnSeq == reqSendSeq {
                isSendingTurn = false
            }
        }
        do {
            let resp = try await apiClient.sendTurn(endpoint: activeEndpoint, harness: harness, request: request)
            guard !Task.isCancelled, authenticated, sendTurnSeq == reqSendSeq else { return false }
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
            if activeDetail?.session.id == createdSummary.id {
                activeDetail?.liveRunActive = true
                if let tid = resp.turnId, !tid.isEmpty {
                    activeDetail?.activeTurnId = tid
                }
                if let cs = resp.canSteer {
                    activeDetail?.canSteer = cs
                }
            }
            liveStream.bind(harness: harness, sessionId: resp.sessionId)
            liveStream.markStarted(
                runId: resp.runId,
                turnId: resp.turnId,
                canSteer: resp.canSteer
            )
            return true
        } catch {
            showToast(error.localizedDescription, isError: true)
            return false
        }
    }

    public func isSessionBusy(_ detail: HubSessionDetailPayload? = nil) -> Bool {
        let d = detail ?? activeDetail
        guard let d else { return false }
        let streamMatches = liveStream.state.targetHarness == d.session.harness
            && liveStream.state.targetSessionId == d.session.sessionId
        return d.liveRunActive || d.session.isRunning || (streamMatches && liveStream.state.isStreaming)
    }

    public func canSteerActiveSession(_ detail: HubSessionDetailPayload? = nil) -> Bool {
        let d = detail ?? activeDetail
        guard let d else { return false }
        guard isSessionBusy(d) else { return false }
        if d.session.isWaitingInput { return false }
        if !d.pendingInteractions.isEmpty { return false }
        if pendingInteractions.contains(where: { $0.belongs(to: d.session) }) {
            return false
        }
        let streamMatches = liveStream.state.targetHarness == d.session.harness
            && liveStream.state.targetSessionId == d.session.sessionId
        let h = d.session.harness.lowercased()
        if h == "antigravity" {
            return d.canReply && d.canSteer && sessionImages.isEmpty
        }
        let desktopConnected = d.session.nativeDesktopConnected == true
        let effectiveCanSteer = desktopConnected ? d.canSteer : ((streamMatches ? liveStream.canSteer : nil) ?? d.canSteer)
        let turnId = (desktopConnected ? d.activeTurnId : ((streamMatches ? liveStream.state.activeTurnId : nil) ?? d.activeTurnId)) ?? ""
        guard effectiveCanSteer, !turnId.isEmpty else { return false }
        if h == "copilot" || h == "codex" || d.session.nativeDesktopConnected == true {
            return sessionImages.isEmpty
        }
        return true
    }

    public func sendActiveSessionTurn(
        overrideModel: String? = nil,
        overrideEffort: String? = nil,
        overridePermission: String? = nil,
        overrideMode: String? = nil,
        overrideContextPreset: String? = nil,
        overrideNetworkAccess: Bool? = nil,
        overrideDeliverChannel: String? = nil,
        steer: Bool = false
    ) async {
        guard !isSendingTurn, let detail = activeDetail else { return }
        let composed = QuotePromptFormatter.composePrompt(quotes: sessionQuotes, userInput: sessionComposerText)
        let hasImages = !sessionImages.isEmpty
        guard !composed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || hasImages else { return }

        let s = detail.session
        if hasImages && s.nativeDesktopConnected == true {
            showToast("Claude Desktop 连接仅接收文字，请在桌面添加图片", isError: true)
            return
        }
        if hasImages && capabilities[s.harness.lowercased()]?.supportsImageInput != true {
            showToast("当前引擎不支持图片输入，请先移除图片附件", isError: true)
            return
        }
        let streamMatches = liveStream.state.targetHarness == s.harness
            && liveStream.state.targetSessionId == s.sessionId
        let effectiveSteer = steer || (isSessionBusy(detail) && canSteerActiveSession(detail))
        var req = HubSendTurnRequest(prompt: composed)
        req.sessionId = s.sessionId
        req.sessionKey = s.sessionKey
        req.cwd = s.cwd.isEmpty ? nil : s.cwd
        req.agentId = s.agentId
        req.model = (overrideModel?.isEmpty == false) ? overrideModel : (s.model.isEmpty ? nil : s.model)
        let effortVal = (overrideEffort?.isEmpty == false) ? overrideEffort : (s.reasoningEffort.isEmpty ? nil : s.reasoningEffort)
        if s.harness.lowercased() == "openclaw" {
            req.thinking = effortVal
            if let ch = overrideDeliverChannel, !ch.isEmpty {
                req.deliverChannel = ch
            }
        } else {
            req.reasoningEffort = effortVal
        }
        if s.harness.lowercased() == "muse" {
            let preset = (overrideContextPreset?.isEmpty == false) ? overrideContextPreset : (s.contextPreset.isEmpty ? nil : s.contextPreset)
            req.contextPreset = preset
        }
        if s.harness.lowercased() == "codex" {
            if let na = overrideNetworkAccess {
                req.networkAccess = na
            }
        }
        if let perm = overridePermission, !perm.isEmpty {
            applyPermissionField(perm, harness: s.harness, to: &req)
        }
        if let m = overrideMode, !m.isEmpty {
            applyModeField(m, harness: s.harness, to: &req)
        }
        req.images = sessionImages
        let prevText = sessionComposerText
        let prevQuotes = sessionQuotes
        let prevImages = sessionImages
        sessionComposerText = ""
        sessionQuotes = []
        sessionImages = []
        updateSessionDraft(key: s.id, text: "", quotes: [])
        sendTurnSeq &+= 1
        let reqSendSeq = sendTurnSeq
        isSendingTurn = true
        defer {
            if sendTurnSeq == reqSendSeq {
                isSendingTurn = false
            }
        }

        if effectiveSteer {
            req.steer = true
            let isAntigravity = s.harness == "antigravity"
            var candidateTurnId = s.nativeDesktopConnected == true || isAntigravity ? detail.activeTurnId
                : ((streamMatches ? liveStream.state.activeTurnId : nil) ?? detail.activeTurnId)
            if !isAntigravity && (candidateTurnId ?? "").isEmpty {
                if let fresh = try? await apiClient.fetchSessionDetail(
                    endpoint: activeEndpoint,
                    harness: s.harness,
                    sessionId: s.sessionId,
                    limit: 1,
                    fresh: true
                ) {
                    candidateTurnId = fresh.activeTurnId
                    if activeDetail?.session.id == s.id, let tid = fresh.activeTurnId, !tid.isEmpty {
                        activeDetail?.activeTurnId = tid
                    }
                }
            }
            if let turnId = candidateTurnId, !turnId.isEmpty {
                req.expectedTurnId = turnId
            }
        }

        let optimisticId = "optimistic-user-\(UUID().uuidString)"
        if effectiveSteer {
            let previousMessages = activeDetail?.session.id == s.id ? activeDetail?.messages ?? [] : detail.messages
            var transcript = steeringTranscripts[s.id, default: HubSteeringTranscript()]
            transcript.insert(HubMessageItem(id: optimisticId, role: "user", text: composed,
                                             createdAtMs: Date().timeIntervalSince1970 * 1000,
                                             turnId: req.expectedTurnId), existing: previousMessages)
            steeringTranscripts[s.id] = transcript
        }
        do {
            let resp: HubSendTurnResponse
            do {
                resp = try await apiClient.sendTurn(endpoint: activeEndpoint, harness: s.harness, request: req)
            } catch let retryableErr as HubAPIError where effectiveSteer && s.harness.lowercased() == "codex" {
                let isConflict: Bool
                switch retryableErr {
                case .busy:
                    isConflict = true
                case let .httpStatus(code, _):
                    isConflict = (code == 409)
                default:
                    isConflict = false
                }
                guard isConflict else { throw retryableErr }

                if activeDetail?.session.id == s.id {
                    scheduleActiveDetailRefresh()
                }
                throw retryableErr
            }
            guard !Task.isCancelled, authenticated, sendTurnSeq == reqSendSeq else { return }
            triggerHaptic(.medium)
            if effectiveSteer || resp.steered || resp.queued || resp.delivery == "queued" || resp.delivery == "held" {
                if let tid = resp.turnId, !tid.isEmpty, activeDetail?.session.id == s.id {
                    activeDetail?.activeTurnId = tid
                }
                if !resp.steeringConfirmed {
                    if effectiveSteer, var transcript = steeringTranscripts[s.id] {
                        transcript.remove(id: optimisticId)
                        steeringTranscripts[s.id] = transcript.isEmpty ? nil : transcript
                    }
                    switch resp.delivery {
                    case "held": showToast("Claude Desktop 暂扣消息，请在桌面确认")
                    case "queued": showToast("已排队，将在当前轮次完成后发送")
                    default:
                        if resp.queued {
                            showToast("已排队，将在当前轮次完成后发送")
                        } else {
                            showToast("已发送引导请求，等待原生会话确认")
                        }
                    }
                } else {
                    showToast("已插话引导当前轮次")
                }
            } else if let rid = resp.runId, !rid.isEmpty {
                if activeDetail?.session.id == s.id {
                    activeDetail?.liveRunActive = true
                    activeDetail?.session.status = "running"
                    if let tid = resp.turnId, !tid.isEmpty {
                        activeDetail?.activeTurnId = tid
                    }
                    if let cs = resp.canSteer {
                        activeDetail?.canSteer = cs
                    }
                }
                if activeDetail?.session.id == s.id {
                    liveStream.bind(harness: s.harness, sessionId: s.sessionId)
                    liveStream.markStarted(
                        runId: rid,
                        turnId: resp.turnId,
                        canSteer: resp.canSteer
                    )
                }
            }
            if activeDetail?.session.id == s.id {
                let hasLiveRunId = !(resp.runId ?? "").isEmpty
                let isQueuedOrSteered = effectiveSteer || resp.steered || resp.queued || resp.delivery == "queued" || resp.delivery == "held"
                if sseConnected && hasLiveRunId && !isQueuedOrSteered {
                    schedulePostSendDetailFallback(forSessionKey: s.id)
                } else {
                    scheduleActiveDetailRefresh()
                }
            }
        } catch {
            guard sendTurnSeq == reqSendSeq else { return }
            if effectiveSteer, var transcript = steeringTranscripts[s.id] {
                transcript.remove(id: optimisticId)
                steeringTranscripts[s.id] = transcript.isEmpty ? nil : transcript
            }
            let isCurrent = (openingSessionKey ?? activeDetail?.session.id) == s.id
            if isCurrent {
                if sessionComposerText.isEmpty && sessionQuotes.isEmpty && sessionImages.isEmpty {
                    sessionComposerText = prevText
                    sessionQuotes = prevQuotes
                    sessionImages = prevImages
                    updateSessionDraft(key: s.id, text: prevText, quotes: prevQuotes)
                }
            } else if inMemoryDraftCache[s.id] == nil {
                updateSessionDraft(key: s.id, text: prevText, quotes: prevQuotes)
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
        case "claude", "claude-mac": req.claudeMode = permission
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
        let streamMatches = liveStream.state.targetHarness == detail.session.harness
            && liveStream.state.targetSessionId == detail.session.sessionId
        let liveTurnId = streamMatches ? liveStream.state.activeTurnId : nil
        let liveRunId = streamMatches ? liveStream.state.activeRunId : nil
        do {
            try await apiClient.interruptSession(
                endpoint: activeEndpoint,
                harness: detail.session.harness,
                sessionId: detail.session.sessionId,
                turnId: liveTurnId ?? detail.activeTurnId,
                runId: liveRunId ?? detail.activeRunId ?? detail.session.activeRunId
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

    public func enqueueCurrentComposer(toFront: Bool = false, permission: String = "", mode: String = "") {
        guard let detail = activeDetail else { return }
        if !sessionImages.isEmpty {
            showToast("排队消息暂不支持图片附件，请先移除图片或直接发送", isError: true)
            return
        }
        let trimmed = sessionComposerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !sessionQuotes.isEmpty else { return }
        let item = FollowUpQueueItem(
            sessionKey: detail.session.id,
            harness: detail.session.harness,
            sessionId: detail.session.sessionId,
            prompt: trimmed,
            quotes: sessionQuotes,
            permissionOverride: permission.isEmpty ? nil : permission,
            modeOverride: mode.isEmpty ? nil : mode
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

    public func resumeFollowUpQueue(forSessionKey sessionKey: String) {
        pausedQueueReasons.removeValue(forKey: sessionKey)
        if activeDetail?.session.id == sessionKey && isSessionBusy(activeDetail) {
            showToast("已恢复队列，当前轮次完成后自动发送")
            return
        }
        Task { await drainFollowUpQueueIfReady(forSessionKey: sessionKey) }
    }

    private func drainFollowUpQueueIfReady(forSessionKey sessionKey: String) async {
        guard pausedQueueReasons[sessionKey] == nil else { return }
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
        if let permission = item.permissionOverride {
            applyPermissionField(permission, harness: item.harness, to: &req)
        }
        if let mode = item.modeOverride {
            applyModeField(mode, harness: item.harness, to: &req)
        }
        do {
            let resp = try await apiClient.sendTurn(endpoint: activeEndpoint, harness: item.harness, request: req)
            followUpQueue.removeAll { $0.id == item.id }
            persistFollowUpQueue()
            showToast("已自动发送下一条排队消息")
            if activeDetail?.session.id == sessionKey {
                if sseConnected && !(resp.runId ?? "").isEmpty && !resp.queued && resp.delivery != "queued" && resp.delivery != "held" {
                    schedulePostSendDetailFallback(forSessionKey: sessionKey)
                } else {
                    scheduleActiveDetailRefresh()
                }
            }
        } catch {
            pausedQueueReasons[sessionKey] = "发送失败，队列已暂停：\(error.localizedDescription)"
            showToast("排队消息发送失败，已暂停队列：\(error.localizedDescription)", isError: true)
        }
    }

    // MARK: Session Organization (Pin / Rename / Group / Delete / Unread)

    public func togglePin(_ session: HubSessionSummary) async {
        let sessionKey = (session.sessionKey?.isEmpty == false) ? session.sessionKey : nil
        do {
            try await apiClient.togglePin(
                endpoint: activeEndpoint,
                harness: session.harness,
                sessionId: session.sessionId,
                pinned: !session.pinned,
                sessionKey: sessionKey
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
        let sessionKey = (session.sessionKey?.isEmpty == false) ? session.sessionKey : nil
        do {
            try await apiClient.assignSessionGroup(
                endpoint: activeEndpoint,
                harness: session.harness,
                sessionId: session.sessionId,
                groupId: groupId,
                sessionKey: sessionKey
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
                activeDetail?.session.groupIcon = grp?.icon ?? ""
            }
            showToast(groupId.isEmpty ? "已移出分组" : "已归入「\(grp?.name ?? "")」")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    private func purgeLocalSessionState(harness: String, sessionId: String) {
        let key = "\(harness):\(sessionId)"
        sessions.removeAll { $0.id == key }
        if unreadSessionKeys.remove(key) != nil {
            persistUnreadKeys()
        }
        inMemoryTranscriptCache.removeValue(forKey: key)
        inMemoryDraftCache.removeValue(forKey: key)
        fullHistoryLoadedSessionKeys.remove(key)
        steeringTranscripts.removeValue(forKey: key)
        pausedQueueReasons.removeValue(forKey: key)
        if activeDetail?.session.id == key {
            cancelActiveDetailRefresh()
            openSessionSeq &+= 1
            openingSessionKey = nil
            isLoadingSessionDetail = false
            activeDetail = nil
            activeDetailIsCachedPreview = false
            transcriptRevision &+= 1
            sessionNavigationPath = []
            liveStream.unbind()
        }
    }

    public func deleteSession(_ session: HubSessionSummary) async {
        do {
            try await apiClient.deleteSession(
                endpoint: activeEndpoint,
                harness: session.harness,
                sessionId: session.sessionId
            )
            purgeLocalSessionState(harness: session.harness, sessionId: session.sessionId)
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
                sessions[idx].groupIcon = ""
            }
            if activeDetail?.session.groupId == id {
                activeDetail?.session.groupId = ""
                activeDetail?.session.groupName = ""
                activeDetail?.session.groupColor = ""
                activeDetail?.session.groupIcon = ""
            }
            showToast("分组已删除")
        } catch {
            showToast(error.localizedDescription, isError: true)
        }
    }

    private func persistUnreadKeys() {
        unreadPersistTask?.cancel()
        let snapshot = Array(unreadSessionKeys)
        unreadPersistTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled, let self else { return }
            self.defaults.set(snapshot, forKey: self.unreadKeysPrefKey)
        }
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
        let approveId = item.preferredApproveActionId
        if item.kind == "exit_plan_mode" {
            await respondToInteraction(item, payload: .exitPlanMode(action: approveId, feedback: nil))
        } else {
            await respondToInteraction(item, payload: .approval(decision: approveId))
        }
    }

    // MARK: Quick Commands, Assist, Voice & Media

    public func transcribeVoiceAudio(
        audioData: Data,
        mimeType: String = "audio/wav",
        locale: String = "auto"
    ) async throws -> HubVoiceTranscribeResponse {
        try await apiClient.transcribeVoiceAudio(
            endpoint: activeEndpoint,
            audioData: audioData,
            mimeType: mimeType,
            locale: locale
        )
    }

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

    private var assistCatalogCache: [String: (commands: [HubSlashCommand], fetchedAt: Date)] = [:]

    public func fetchAssistCatalog(harness: String, isChat: Bool, isRunning: Bool) async -> [HubSlashCommand] {
        let cacheKey = "\(activeEndpoint.id)|\(harness)|\(isChat ? 1 : 0)|\(isRunning ? 1 : 0)"
        let now = Date()
        if let hit = assistCatalogCache[cacheKey], now.timeIntervalSince(hit.fetchedAt) < 30 {
            return hit.commands
        }
        let fetched = (try? await apiClient.fetchAssistCatalog(endpoint: activeEndpoint, harness: harness, isChat: isChat, isRunning: isRunning)) ?? []
        if !fetched.isEmpty {
            if assistCatalogCache.count >= 24 { assistCatalogCache.removeAll(keepingCapacity: true) }
            assistCatalogCache[cacheKey] = (fetched, now)
        }
        return fetched
    }

    public func fetchAssistMentions(harness: String, cwd: String, query: String, category: String = "all") async -> [HubMentionItem] {
        (try? await apiClient.fetchAssistMentions(endpoint: activeEndpoint, harness: harness, cwd: cwd, query: query, category: category)) ?? []
    }

    public var currentArtifactFallbackCwd: String {
        let sessionCwd = (activeDetail?.session.cwd ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let validSessionCwd = (!sessionCwd.isEmpty && !sessionCwd.hasPrefix("__")) ? sessionCwd : ""

        var validAssistantCwd = ""
        if let thread = assistantState.activeThread {
            for turn in thread.turns.reversed() {
                if let dispCwd = turn.dispatches.reversed()
                    .map({ $0.cwd.trimmingCharacters(in: .whitespacesAndNewlines) })
                    .first(where: { !$0.isEmpty && !$0.hasPrefix("__") }) {
                    validAssistantCwd = dispCwd
                    break
                }
                if let routeCwd = turn.routing?.projectCwd.trimmingCharacters(in: .whitespacesAndNewlines),
                   !routeCwd.isEmpty && !routeCwd.hasPrefix("__") {
                    validAssistantCwd = routeCwd
                    break
                }
            }
            if validAssistantCwd.isEmpty,
               let linkedCwd = thread.linkedSessions
                .sorted(by: { $0.lastUsedAtMs > $1.lastUsedAtMs })
                .map({ $0.cwd.trimmingCharacters(in: .whitespacesAndNewlines) })
                .first(where: { !$0.isEmpty && !$0.hasPrefix("__") }) {
                validAssistantCwd = linkedCwd
            }
        }

        if selectedTab == .assistant {
            return !validAssistantCwd.isEmpty ? validAssistantCwd : validSessionCwd
        }
        return !validSessionCwd.isEmpty ? validSessionCwd : validAssistantCwd
    }

    public func resolveArtifactPreviewCwd(
        _ request: HubArtifactPreviewRequest,
        preferredCwd: String = ""
    ) -> HubArtifactPreviewRequest {
        let existing = request.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if !existing.isEmpty && !existing.hasPrefix("__") {
            return HubArtifactPreviewRequest(path: request.path, cwd: existing)
        }
        let pref = preferredCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedCwd = (!pref.isEmpty && !pref.hasPrefix("__")) ? pref : currentArtifactFallbackCwd
        return HubArtifactPreviewRequest(path: request.path, cwd: resolvedCwd)
    }

    public func registerModalArtifactPresenter(
        id: UUID,
        handler: @escaping @MainActor (HubArtifactPreviewRequest) -> Void
    ) {
        modalArtifactPresenters.removeAll { $0.id == id }
        modalArtifactPresenters.append((id: id, handler: handler))
    }

    public func unregisterModalArtifactPresenter(id: UUID) {
        modalArtifactPresenters.removeAll { $0.id == id }
    }

    public func presentArtifactPreview(path: String, cwd: String = "") {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveCwd = (!trimmedCwd.isEmpty && !trimmedCwd.hasPrefix("__")) ? trimmedCwd : currentArtifactFallbackCwd
        let resolved: HubArtifactPreviewRequest
        if let candidate = HubArtifactReference.resolve(
            raw: path,
            cwd: effectiveCwd,
            bareName: true,
            allowDeferredBareRelative: true
        ) {
            resolved = resolveArtifactPreviewCwd(candidate, preferredCwd: effectiveCwd)
        } else {
            let clean = HubArtifactReference.stripLineAnchor(from: path.trimmingCharacters(in: .whitespacesAndNewlines))
            guard !clean.isEmpty else { return }
            resolved = HubArtifactPreviewRequest(path: clean, cwd: effectiveCwd)
        }
        if let topModal = modalArtifactPresenters.last {
            topModal.handler(resolved)
        } else {
            activeArtifactPreview = resolved
        }
        triggerHaptic(.light)
    }

    public func presentArtifactPreview(_ request: HubArtifactPreviewRequest, preferredCwd: String = "") {
        let resolved = resolveArtifactPreviewCwd(request, preferredCwd: preferredCwd)
        if let topModal = modalArtifactPresenters.last {
            topModal.handler(resolved)
        } else {
            activeArtifactPreview = resolved
        }
        triggerHaptic(.light)
    }

    @discardableResult
    public func handleIncomingArtifactURL(_ url: URL, preferredCwd: String = "") -> Bool {
        let fallback = preferredCwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? currentArtifactFallbackCwd
            : preferredCwd
        guard let req = HubArtifactReference.extractFromOpenURL(
            url,
            activeBaseURL: activeEndpoint.baseURL,
            fallbackCwd: fallback
        ) else {
            return false
        }
        presentArtifactPreview(req, preferredCwd: fallback)
        return true
    }

    public func loadAuthenticatedMediaData(path: String) async -> Data? {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        let isServerOrRemote = lower.hasPrefix("/api/")
            || lower.hasPrefix("http://")
            || lower.hasPrefix("https://")
            || lower.hasPrefix("data:")
        if !isServerOrRemote,
           let artifactReq = HubArtifactReference.resolve(
               raw: trimmed,
               cwd: currentArtifactFallbackCwd,
               bareName: true,
               allowDeferredBareRelative: true
           ) {
            let ext = HubArtifactReference.fileExtension(for: artifactReq.path)
            if HubArtifactReference.imageExtensions.contains(ext),
               let mediaURL = try? apiClient.buildMediaFileURL(
                   endpoint: activeEndpoint,
                   path: artifactReq.path,
                   cwd: artifactReq.cwd
               ) {
                return try? await apiClient.fetchMediaData(
                    endpoint: activeEndpoint,
                    relativeOrFullPath: mediaURL.absoluteString
                )
            }
            if let artifactURL = try? apiClient.buildArtifactURL(
                endpoint: activeEndpoint,
                path: artifactReq.path,
                cwd: artifactReq.cwd,
                download: false
            ) {
                return try? await apiClient.fetchMediaData(
                    endpoint: activeEndpoint,
                    relativeOrFullPath: artifactURL.absoluteString
                )
            }
        }
        return try? await apiClient.fetchMediaData(endpoint: activeEndpoint, relativeOrFullPath: trimmed)
    }

    // MARK: Unified Assistant

    @discardableResult
    public func refreshAssistantState(threadId: String? = nil, probe: Bool = false, fresh: Bool = false, quiet: Bool = true) async -> Bool {
        guard authenticated else { return false }
        assistantRefreshCount += 1
        defer { assistantRefreshCount -= 1 }
        if !quiet {
            nonQuietAssistantRefreshCount += 1
            isLoadingAssistant = true
        }
        defer {
            if !quiet {
                nonQuietAssistantRefreshCount = max(0, nonQuietAssistantRefreshCount - 1)
                if nonQuietAssistantRefreshCount == 0 {
                    isLoadingAssistant = false
                }
            }
        }
        let targetId = threadId ?? assistantState.activeThread?.id ?? ""
        let selection = assistantSelectionRevision
        let endpoint = activeEndpoint

        if fresh {
            do {
                var state = try await apiClient.fetchAssistantState(
                    endpoint: endpoint,
                    threadId: targetId,
                    probe: probe,
                    fresh: true
                )
                guard !Task.isCancelled, authenticated, endpoint == activeEndpoint else { return false }
                lastWatchdogAssistantRefreshAt = Date()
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

        let key = AssistantRefreshInFlightKey(
            endpoint: endpoint,
            targetId: targetId,
            probe: probe,
            fresh: false
        )
        let reqId: UInt64
        let sharedTask: Task<Bool, Never>
        if let existingTask = inFlightAssistantRefreshTask,
           inFlightAssistantRefreshKey == key,
           !existingTask.isCancelled {
            reqId = inFlightAssistantRefreshId
            inFlightAssistantRefreshWaiters += 1
            sharedTask = existingTask
        } else {
            inFlightAssistantRefreshId &+= 1
            let newId = inFlightAssistantRefreshId
            reqId = newId
            let newTask = Task { @MainActor [weak self] () -> Bool in
                guard let self else { return false }
                do {
                    var state = try await self.apiClient.fetchAssistantState(
                        endpoint: endpoint,
                        threadId: targetId,
                        probe: probe,
                        fresh: false
                    )
                    guard !Task.isCancelled, self.authenticated, endpoint == self.activeEndpoint else {
                        if self.inFlightAssistantRefreshId == newId {
                            self.inFlightAssistantRefreshTask = nil
                            self.inFlightAssistantRefreshKey = nil
                            self.inFlightAssistantRefreshWaiters = 0
                        }
                        return false
                    }
                    self.lastWatchdogAssistantRefreshAt = Date()
                    state.removeDeletedThreads(self.deletedAssistantThreadIDs)
                    if selection != self.assistantSelectionRevision || self.deletedAssistantThreadIDs.contains(targetId) {
                        state.activeThread = self.assistantState.activeThread
                    }
                    if self.assistantState != state {
                        self.assistantState = state
                    }
                    await self.snapshotStore.saveAssistantThreads(state.threads)
                    if self.inFlightAssistantRefreshId == newId {
                        self.inFlightAssistantRefreshTask = nil
                        self.inFlightAssistantRefreshKey = nil
                        self.inFlightAssistantRefreshWaiters = 0
                    }
                    return true
                } catch {
                    self.lastAssistantRefreshFailure = (id: newId, error: error)
                    if self.inFlightAssistantRefreshId == newId {
                        self.inFlightAssistantRefreshTask = nil
                        self.inFlightAssistantRefreshKey = nil
                        self.inFlightAssistantRefreshWaiters = 0
                    }
                    return false
                }
            }
            inFlightAssistantRefreshKey = key
            inFlightAssistantRefreshWaiters = 1
            inFlightAssistantRefreshTask = newTask
            sharedTask = newTask
        }

        let ok = await withTaskCancellationHandler {
            await sharedTask.value
        } onCancel: {
            Task { @MainActor [weak self] in
                guard let self, self.inFlightAssistantRefreshId == reqId else { return }
                self.inFlightAssistantRefreshWaiters -= 1
                if self.inFlightAssistantRefreshWaiters <= 0 {
                    self.inFlightAssistantRefreshTask?.cancel()
                    self.inFlightAssistantRefreshTask = nil
                    self.inFlightAssistantRefreshKey = nil
                    self.inFlightAssistantRefreshWaiters = 0
                }
            }
        }
        guard !Task.isCancelled, authenticated, endpoint == activeEndpoint else { return false }
        if !ok, !quiet,
           let failure = lastAssistantRefreshFailure,
           failure.id == reqId,
           lastReportedAssistantFailureId != reqId,
           selection == assistantSelectionRevision,
           !deletedAssistantThreadIDs.contains(targetId) {
            lastReportedAssistantFailureId = reqId
            showRefreshError(failure.error)
        }
        return ok
    }

    public func selectAssistantThread(_ threadId: String) async {
        guard !deletedAssistantThreadIDs.contains(threadId) else { return }
        let previousKey = assistantState.activeThread?.id ?? "new"
        assistantSelectionRevision += 1
        let selection = assistantSelectionRevision
        let endpoint = activeEndpoint

        if previousKey != threadId {
            let prevText = assistantComposerText
            let prevQuotes = assistantQuotes
            let prevEmpty = prevText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && prevQuotes.isEmpty
            inMemoryAssistantDraftCache[previousKey] = prevEmpty ? nil : OfflineDraftItem(sessionKey: previousKey, quotes: prevQuotes, text: prevText)
            Task {
                await snapshotStore.saveAssistantDraft(threadKey: previousKey, quotes: prevQuotes, text: prevText)
            }

            let cachedDraft = inMemoryAssistantDraftCache[threadId]
            assistantComposerText = cachedDraft?.text ?? ""
            assistantQuotes = cachedDraft?.quotes ?? []
            assistantImages = []
            assistantLiveSelection = nil

            if cachedDraft == nil {
                let draft = await snapshotStore.assistantDraft(for: threadId)
                guard !Task.isCancelled, authenticated, endpoint == activeEndpoint,
                      selection == assistantSelectionRevision else { return }
                if assistantComposerText.isEmpty,
                   assistantQuotes.isEmpty,
                   inMemoryAssistantDraftCache[threadId] == nil,
                   let draft {
                    inMemoryAssistantDraftCache[threadId] = draft
                    assistantComposerText = draft.text
                    assistantQuotes = draft.quotes
                }
            }
        }

        await refreshAssistantState(threadId: threadId, probe: false, fresh: false, quiet: false)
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
        inMemoryAssistantDraftCache[threadId] = nil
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
        guard authenticated else { return }
        let endpoint = activeEndpoint
        do {
            let scores = try await apiClient.fetchAssistantModelScores(endpoint: endpoint)
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint else { return }
            assistantScores = scores
        } catch {
            guard !Task.isCancelled, endpoint == activeEndpoint else { return }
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
        noteUserComposerEdit(hasMarkedText: hasActiveMarkedTextComposition)
        let key = assistantState.activeThread?.id ?? "new"
        let text = assistantComposerText
        let quotes = assistantQuotes
        let isEmpty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && quotes.isEmpty
        let draft = isEmpty ? nil : OfflineDraftItem(sessionKey: key, quotes: quotes, text: text)
        inMemoryAssistantDraftCache[key] = draft
        assistantDraftPersistTask?.cancel()
        assistantDraftPersistTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled, let self, self.inMemoryAssistantDraftCache[key] == draft else { return }
            await self.snapshotStore.saveAssistantDraftDebounced(threadKey: key, quotes: quotes, text: text)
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
        let imagesDigest = imagesToSend.map { img in
            var hash: UInt64 = 0xcbf29ce484222325
            for byte in img.mimeType.utf8 { hash ^= UInt64(byte); hash &*= 0x100000001b3 }
            hash ^= 0x7c; hash &*= 0x100000001b3
            for byte in img.base64Data.utf8 { hash ^= UInt64(byte); hash &*= 0x100000001b3 }
            return "\(img.byteCount):\(String(hash, radix: 16))"
        }.joined(separator: ",")
        let digest = "\(threadId ?? "new")|\(composed)|\(imagesToSend.count)|\(imagesDigest)"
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
            inMemoryAssistantDraftCache[draftKey] = nil
        }

        sendAssistantSeq &+= 1
        let reqSendSeq = sendAssistantSeq
        isSendingAssistant = true
        defer {
            if sendAssistantSeq == reqSendSeq {
                isSendingAssistant = false
            }
        }
        if explicitPrompt == nil {
            await snapshotStore.saveAssistantDraft(threadKey: draftKey, quotes: [], text: "")
        }

        func restoreFailedDraft() {
            guard sendAssistantSeq == reqSendSeq,
                  explicitPrompt == nil, assistantSelectionRevision == selection,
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
            guard !Task.isCancelled, authenticated, sendAssistantSeq == reqSendSeq else { return }
            pendingAssistantClientRequestId = nil
            pendingAssistantDraftDigest = nil
            guard !deletedAssistantThreadIDs.contains(thread.id) else { return }
            assistantState.activeThread = thread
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
                guard !deletedAssistantThreadIDs.contains(thread.id) else { return }
                assistantState.activeThread = thread
                showToast("请求已被服务端接收")
                await refreshAssistantState(threadId: thread.id, probe: false, quiet: true)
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
                guard !deletedAssistantThreadIDs.contains(thread.id) else { return }
                assistantState.activeThread = thread
                await refreshAssistantState(threadId: thread.id, probe: false, quiet: true)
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
                guard !deletedAssistantThreadIDs.contains(thread.id) else { return }
                assistantState.activeThread = thread
                showToast("已恢复发送回执")
                await refreshAssistantState(threadId: thread.id, probe: false, quiet: true)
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
            if let updated {
                if assistantState.activeThread?.id == updated.id { assistantState.activeThread = updated }
                let summary = AssistantThreadSummary(
                    id: updated.id,
                    title: updated.title,
                    createdAtMs: updated.createdAtMs,
                    updatedAtMs: updated.updatedAtMs,
                    turnCount: updated.turns.count,
                    linkedSessionCount: updated.linkedSessions.count,
                    preview: updated.turns.last?.userPrompt ?? "",
                    status: updated.turns.last?.status ?? "idle"
                )
                if let idx = assistantState.threads.firstIndex(where: { $0.id == updated.id }) {
                    assistantState.threads[idx] = summary
                } else {
                    assistantState.threads.insert(summary, at: 0)
                }
                assistantState.threads.sort { $0.updatedAtMs > $1.updatedAtMs }
                let verdict = updated.turns.first(where: { $0.id == turnId })?.dispatches.last?.acceptance?.verdict ?? ""
                let verdictLabel: String
                switch verdict {
                case "passed": verdictLabel = "已达验收"
                case "partial": verdictLabel = "部分达成"
                case "failed": verdictLabel = "未通过"
                case "unverified": verdictLabel = "待复核"
                default: verdictLabel = ""
                }
                showToast(verdictLabel.isEmpty ? "已完成重新验收" : "重新验收完成：\(verdictLabel)")
                return
            }
            showToast("已完成重新验收")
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
        guard authenticated, !isOfflineFallback else { return }
        let endpoint = activeEndpoint
        if overviewSnapshot == nil {
            if let overview = try? await apiClient.fetchOverview(endpoint: endpoint, fresh: false),
               !Task.isCancelled, authenticated, endpoint == activeEndpoint,
               overviewSnapshot == nil {
                overviewSnapshot = overview
            }
        }
        if capabilities.isEmpty || modelOptionsByHarness.isEmpty || assistantScores == nil {
            await ensureModelsLoaded(forceFresh: false)
        }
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
        guard authenticated else { return }
        let endpoint = activeEndpoint
        isLoadingKB = true
        defer { isLoadingKB = false }
        do {
            try await apiClient.refreshKB(endpoint: endpoint)
            guard !Task.isCancelled, authenticated, endpoint == activeEndpoint else { return }
            showToast("知识库索引已重建")
            await refreshKB()
        } catch {
            guard !Task.isCancelled, endpoint == activeEndpoint else { return }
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

    private enum PredecodedSSEPayload: Sendable {
        case raw
        case connected(pendingInteractions: [HubPendingInteraction]?, pendingSeq: Int?)
        case sessionsSync(sessions: [HubSessionSummary]?, pendingInteractions: [HubPendingInteraction]?, pendingSeq: Int?)
        case sessionSnapshot(summary: HubSessionSummary)
        case sessionTranscript(messages: [HubMessageItem], summary: HubSessionSummary?, canReply: Bool?, terminalTurnId: String?)
        case metaUpdated(groups: [HubSessionGroup])
        case assistantHealthUpdated(health: AssistantMasterHealth)
        case assistantThreadUpdated(summary: AssistantThreadSummary)
        case assistantTurnUpdated(threadId: String, turn: AssistantTurnItem)
        case assistantDispatchProgress(threadId: String, turnId: String, dispatch: AssistantDispatchSummary)
    }

    nonisolated private static func predecodeSSEFrame(_ frame: HubSSEFrame) -> PredecodedSSEPayload {
        switch frame.type {
        case "connected":
            if let object = frame.decodedJSONObject(),
               let items = object["pendingInteractions"] as? [[String: Any]] {
                let seq = object["pendingInteractionsSeq"] as? Int ?? frame.seq
                return .connected(pendingInteractions: items.compactMap(HubPendingInteraction.fromJSON), pendingSeq: seq)
            }
            return .connected(pendingInteractions: nil, pendingSeq: nil)

        case "sessions.sync":
            guard let obj = frame.decodedJSONObject() else { return .raw }
            let parsedSessions = (obj["sessions"] as? [[String: Any]])?.compactMap(HubSessionSummary.fromJSON)
            let parsedInts = (obj["pendingInteractions"] as? [[String: Any]])?.compactMap(HubPendingInteraction.fromJSON)
            let seq = obj["pendingInteractionsSeq"] as? Int ?? frame.seq
            return .sessionsSync(sessions: parsedSessions, pendingInteractions: parsedInts, pendingSeq: seq)

        case "session.snapshot":
            guard let obj = frame.decodedJSONObject(),
                  let sDict = obj["session"] as? [String: Any],
                  let summary = HubSessionSummary.fromJSON(sDict) else { return .raw }
            return .sessionSnapshot(summary: summary)

        case "session.transcript":
            guard let obj = frame.decodedJSONObject(),
                  let rawMsgs = obj["messages"] as? [[String: Any]] else { return .raw }
            let parsed = rawMsgs.enumerated().compactMap { HubMessageItem.fromJSON($1, fallbackIndex: $0) }
            let summary = (obj["session"] as? [String: Any]).flatMap(HubSessionSummary.fromJSON)
            return .sessionTranscript(messages: parsed, summary: summary, canReply: obj["canReply"] as? Bool,
                                      terminalTurnId: HubJSON.optStr(obj, "terminalTurnId"))

        case "meta.updated":
            guard let obj = frame.decodedJSONObject(),
                  let rawGroups = obj["groups"] as? [[String: Any]] else { return .raw }
            return .metaUpdated(groups: rawGroups.compactMap(HubSessionGroup.fromJSON))

        case "assistant.health.updated":
            guard let obj = frame.decodedJSONObject(),
                  let mhDict = obj["masterHealth"] as? [String: Any] else { return .raw }
            return .assistantHealthUpdated(health: AssistantMasterHealth.fromJSON(mhDict))

        case "assistant.thread.updated":
            guard let obj = frame.decodedJSONObject(),
                  let tDict = obj["thread"] as? [String: Any],
                  let summary = AssistantThreadSummary.fromJSON(tDict) else { return .raw }
            return .assistantThreadUpdated(summary: summary)

        case "assistant.turn.updated", "assistant.acceptance.updated":
            guard let tid = frame.threadId,
                  let obj = frame.decodedJSONObject(),
                  let turnDict = obj["turn"] as? [String: Any] else { return .raw }
            return .assistantTurnUpdated(threadId: tid, turn: AssistantTurnItem.fromJSON(turnDict))

        case "assistant.dispatch.progress":
            guard let tid = frame.threadId,
                  let turnId = frame.turnId,
                  let obj = frame.decodedJSONObject(),
                  let dDict = obj["dispatch"] as? [String: Any] else { return .raw }
            return .assistantDispatchProgress(threadId: tid, turnId: turnId, dispatch: AssistantDispatchSummary.fromJSON(dDict))

        default:
            return .raw
        }
    }

    public func startForegroundSSE() {
        stopForegroundSSE()
        guard authenticated, !isOfflineFallback else { return }

        lastSSEFrameAt = Date()
        startForegroundWatchdog()
        let endpoint = activeEndpoint
        let apiClient = self.apiClient
        sseTask = Task.detached(priority: .userInitiated) { [weak self] in
            var backoffSec: UInt64 = 1
            while !Task.isCancelled {
                guard let coord = self else { return }
                let seq = await MainActor.run { coord.sseLastSeq }
                let trimmedBase = endpoint.baseURLString.hasSuffix("/") ? String(endpoint.baseURLString.dropLast()) : endpoint.baseURLString
                var comps = URLComponents(string: trimmedBase + "/api/events")
                var query = [URLQueryItem(name: "format", value: "console")]
                if seq > 0 {
                    query.append(URLQueryItem(name: "afterSeq", value: String(seq)))
                }
                comps?.queryItems = query
                guard let url = comps?.url else { return }

                var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                if seq > 0 {
                    req.setValue(String(seq), forHTTPHeaderField: "Last-Event-ID")
                }

                do {
                    let session = await apiClient.sseURLSession
                    let (bytes, response) = try await session.bytes(for: req)
                    guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
                            await MainActor.run {
                                coord.authenticated = false
                                coord.sseConnected = false
                            }
                            return
                        }
                        throw URLError(.badServerResponse)
                    }

                    backoffSec = 1
                    await MainActor.run {
                        if !coord.sseConnected { coord.sseConnected = true }
                        coord.lastSSEFrameAt = Date()
                    }
                    var lineDecoder = HubSSEByteLineDecoder()
                    var acc = HubSSEEventAccumulator()

                    for try await byte in bytes {
                        if Task.isCancelled { break }
                        if let line = lineDecoder.feedByte(byte),
                           let frame = acc.feedLine(line) {
                            let predecoded = Self.predecodeSSEFrame(frame)
                            await MainActor.run {
                                coord.handleSSEFrame(frame, predecoded: predecoded)
                            }
                        }
                    }
                    if let remainingLine = lineDecoder.finish(),
                       let frame = acc.feedLine(remainingLine) {
                        let predecoded = Self.predecodeSSEFrame(frame)
                        await MainActor.run {
                            coord.handleSSEFrame(frame, predecoded: predecoded)
                        }
                    }
                    if let tail = acc.flush() {
                        let predecoded = Self.predecodeSSEFrame(tail)
                        await MainActor.run {
                            coord.handleSSEFrame(tail, predecoded: predecoded)
                        }
                    }
                } catch {
                    if Task.isCancelled { break }
                }

                await MainActor.run {
                    if coord.sseConnected { coord.sseConnected = false }
                }
                try? await Task.sleep(nanoseconds: backoffSec * 1_000_000_000)
                backoffSec = min(backoffSec * 2, 8)
            }
        }
    }

    private func startForegroundWatchdog() {
        sseWatchdogTask?.cancel()
        sseWatchdogTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                guard !Task.isCancelled, let self else { return }
                guard self.authenticated, !self.isOfflineFallback else { continue }
                let now = Date()
                let frameSilenceSec = now.timeIntervalSince(self.lastSSEFrameAt)
                let dataSilenceSec = now.timeIntervalSince(self.lastSSEDataAt)
                let activeTurnRunning = self.assistantState.activeThread?.turns.contains(where: {
                    ["routing", "dispatching", "worker_running", "verifying"].contains($0.status)
                }) ?? false
                let activeSessionRunning = self.isSessionBusy()
                let runningSessions = self.sessions.reduce(into: 0) { count, item in
                    if item.isRunning { count += 1 }
                }
                let composing = HubWatchdogPolicy.isComposingInput(
                    sseConnected: self.sseConnected,
                    hasMarkedText: self.hasActiveMarkedTextComposition,
                    sinceLastComposerEditSec: now.timeIntervalSince(self.lastUserComposerEditAt)
                )
                let decision = HubWatchdogPolicy.evaluate(
                    sseConnected: self.sseConnected,
                    frameSilenceSec: frameSilenceSec,
                    dataSilenceSec: dataSilenceSec,
                    runningSessionCount: runningSessions,
                    activeSessionRunning: activeSessionRunning,
                    activeTurnRunning: activeTurnRunning,
                    assistantAttentionCount: self.assistantAttentionCount,
                    assistantTabSelected: self.selectedTab == .assistant,
                    hasAssistantThreads: !self.assistantState.threads.isEmpty,
                    hasActiveDetail: self.activeDetail != nil,
                    isComposingInput: composing,
                    sinceLastBootstrapSec: now.timeIntervalSince(self.lastWatchdogBootstrapAt),
                    sinceLastDetailSec: now.timeIntervalSince(self.lastWatchdogDetailRefreshAt),
                    sinceLastAssistantSec: now.timeIntervalSince(self.lastWatchdogAssistantRefreshAt)
                )
                if decision.reconnectSSE {
                    self.lastWatchdogBootstrapAt = now
                    if decision.refreshActiveDetail {
                        self.lastWatchdogDetailRefreshAt = now
                    }
                    if decision.refreshAssistant {
                        self.lastWatchdogAssistantRefreshAt = now
                    }
                    self.startForegroundSSE()
                    self.scheduleBootstrapRefresh()
                    if decision.refreshActiveDetail {
                        self.scheduleActiveDetailRefresh()
                    }
                    if decision.refreshAssistant {
                        self.scheduleAssistantRefresh()
                    }
                    return
                }
                if decision.refreshBootstrap && !self.isBootstrapRefreshRunning {
                    self.lastWatchdogBootstrapAt = now
                    self.scheduleBootstrapRefresh()
                }
                if decision.refreshActiveDetail && !self.isDetailRefreshRunning {
                    self.lastWatchdogDetailRefreshAt = now
                    self.scheduleActiveDetailRefresh()
                }
                if decision.refreshAssistant && !self.isAssistantRefreshRunning {
                    self.lastWatchdogAssistantRefreshAt = now
                    self.scheduleAssistantRefresh()
                }
            }
        }
    }

    public func stopForegroundSSE() {
        sseTask?.cancel()
        sseTask = nil
        sseWatchdogTask?.cancel()
        sseWatchdogTask = nil
        deltaFlushTask?.cancel()
        deltaFlushTask = nil
        _ = deltaCoalescer.flush()
        sseConnected = false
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
            guard assistantRefreshCount == 0 || inFlightAssistantRefreshTask != nil else { return }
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

    private func handleSSEFrame(_ frame: HubSSEFrame, predecoded: PredecodedSSEPayload = .raw) {
        lastSSEFrameAt = Date()
        if frame.type != "ping" {
            lastSSEDataAt = lastSSEFrameAt
        }
        if let seq = frame.seq, seq > sseLastSeq {
            sseLastSeq = seq
        }
        if frame.type == "ping" {
            return
        }

        let (flushed, immediate) = deltaCoalescer.ingest(frame)
        if let flushed {
            applyImmediateSSEFrame(flushed, predecoded: .raw)
        }
        if let immediate {
            deltaFlushTask?.cancel()
            deltaFlushTask = nil
            applyImmediateSSEFrame(immediate, predecoded: predecoded)
        } else if deltaCoalescer.hasBufferedFrame && deltaFlushTask == nil {
            deltaFlushTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 35_000_000)
                guard !Task.isCancelled, let self else { return }
                self.deltaFlushTask = nil
                self.flushPendingDeltaFrames()
            }
        }
    }

    private func flushPendingDeltaFrames() {
        deltaFlushTask?.cancel()
        deltaFlushTask = nil
        if let pending = deltaCoalescer.flush() {
            applyImmediateSSEFrame(pending, predecoded: .raw)
        }
    }

    private func applyImmediateSSEFrame(_ frame: HubSSEFrame, predecoded: PredecodedSSEPayload = .raw) {
        switch frame.type {
        case "ping":
            break

        case "connected":
            let wasReconnect = hasConnectedSSEOnce
            hasConnectedSSEOnce = true
            if case let .connected(items, seq) = predecoded, let items {
                interactionSnapshotSequence = seq
                replacePendingInteractions(items)
            } else if case .raw = predecoded,
                      let object = frame.decodedJSONObject(),
                      let items = object["pendingInteractions"] as? [[String: Any]] {
                interactionSnapshotSequence = object["pendingInteractionsSeq"] as? Int ?? frame.seq
                replacePendingInteractions(items.compactMap(HubPendingInteraction.fromJSON))
            } else {
                interactionSnapshotSequence = nil
                scheduleBootstrapRefresh()
            }
            if let cid = frame.clientId, !cid.isEmpty {
                sseClientId = cid
                // The live target is bound before detail loading begins, including on a cold open.
                let target = liveStream.state
                if let harness = target.targetHarness, let sessionId = target.targetSessionId {
                    sendEventFocus(harness: harness, sessionId: sessionId)
                }
            }
            if frame.replayReset || wasReconnect {
                let now = Date()
                lastWatchdogBootstrapAt = now
                scheduleBootstrapRefresh()
                if activeDetail != nil {
                    lastWatchdogDetailRefreshAt = now
                    scheduleActiveDetailRefresh()
                }
                if selectedTab == .assistant || !assistantState.threads.isEmpty {
                    lastWatchdogAssistantRefreshAt = now
                    scheduleAssistantRefresh()
                }
            }

        case "sessions.sync":
            if case let .sessionsSync(parsedSessions, parsedInts, seq) = predecoded {
                if let parsed = parsedSessions {
                    updateUnreadFromTransition(newSessions: parsed)
                    if sessions != parsed {
                        sessions = parsed
                    }
                }
                if let ints = parsedInts {
                    if isNewInteractionEvent(seq) {
                        interactionSnapshotSequence = seq
                        replacePendingInteractions(ints)
                    }
                }
            } else if let obj = frame.decodedJSONObject() {
                if let rawSessions = obj["sessions"] as? [[String: Any]] {
                    let parsed = rawSessions.compactMap(HubSessionSummary.fromJSON)
                    updateUnreadFromTransition(newSessions: parsed)
                    if sessions != parsed {
                        sessions = parsed
                    }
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
            let decodedSummary: HubSessionSummary?
            if case let .sessionSnapshot(s) = predecoded {
                decodedSummary = s
            } else if let obj = frame.decodedJSONObject(),
                      let sDict = obj["session"] as? [String: Any] {
                decodedSummary = HubSessionSummary.fromJSON(sDict)
            } else {
                decodedSummary = nil
            }
            if let summary = decodedSummary {
                upsertSessionSummary(summary)
                if var detail = activeDetail, detail.session.id == summary.id {
                    let prevSession = detail.session
                    let wasBusy = detail.liveRunActive
                        || prevSession.isRunning
                        || prevSession.isWaitingInput
                    let progressed = summary.updatedAtMs > prevSession.updatedAtMs
                        || (!summary.progressText.isEmpty && summary.progressText != prevSession.progressText)
                        || (!summary.isRunning && !summary.isWaitingInput && !summary.preview.isEmpty && summary.preview != prevSession.preview)
                    detail.session = summary
                    let stillBusy = summary.isRunning || summary.isWaitingInput
                    detail.liveRunActive = stillBusy
                    if !stillBusy {
                        detail.canSteer = false
                        detail.activeTurnId = nil
                        if wasBusy || progressed {
                            scheduleActiveDetailRefresh()
                        } else {
                            liveStream.reset()
                        }
                    } else {
                        if let tid = frame.turnId, !tid.isEmpty {
                            detail.activeTurnId = tid
                        }
                        if let canSteer = frame.canSteer {
                            detail.canSteer = canSteer
                        }
                        let liveStreamingActive = liveStream.state.isStreaming
                            && liveStream.state.targetHarness == summary.harness
                            && liveStream.state.targetSessionId == summary.sessionId
                        if progressed && !liveStreamingActive {
                            scheduleActiveDetailRefresh()
                        }
                    }
                    if activeDetail != detail {
                        activeDetail = detail
                    }
                }
            }

        case "session.transcript":
            if let h = frame.harness, let sid = frame.sessionId,
               var detail = activeDetail,
               detail.session.harness == h && detail.session.sessionId == sid {
                postSendFallbackRefreshTask?.cancel()
                postSendFallbackRefreshTask = nil
                let parsed: [HubMessageItem]
                let sessionSummary: HubSessionSummary?
                let canReply: Bool?
                let terminalTurnId: String?
                if case let .sessionTranscript(msgs, sum, replyAllowed, terminal) = predecoded {
                    parsed = msgs
                    sessionSummary = sum
                    canReply = replyAllowed
                    terminalTurnId = terminal
                } else if let obj = frame.decodedJSONObject(),
                          let rawMsgs = obj["messages"] as? [[String: Any]] {
                    parsed = rawMsgs.enumerated().compactMap { HubMessageItem.fromJSON($1, fallbackIndex: $0) }
                    sessionSummary = (obj["session"] as? [String: Any]).flatMap(HubSessionSummary.fromJSON)
                    canReply = obj["canReply"] as? Bool
                    terminalTurnId = HubJSON.optStr(obj, "terminalTurnId")
                } else {
                    break
                }
                let mergedMessages = Self.mergePrefixWithTailMessages(existing: detail.messages, incomingTail: parsed)
                let previous = detail
                detail.messages = mergedMessages
                detail.terminalTurnId = terminalTurnId
                if let tid = frame.turnId, !tid.isEmpty {
                    detail.activeTurnId = tid
                }
                if let canSteer = frame.canSteer {
                    detail.canSteer = canSteer
                }
                if let canReply {
                    detail.canReply = canReply
                }
                var busyChanged = false
                if let s = sessionSummary {
                    detail.session = s
                    upsertSessionSummary(s)
                    let stillBusy = s.isRunning || s.isWaitingInput
                    busyChanged = detail.liveRunActive != stillBusy
                    detail.liveRunActive = stillBusy
                    if !stillBusy {
                        detail.canSteer = false
                        detail.activeTurnId = nil
                    }
                }
                Self.retainObservedTranscriptTail(&detail, previous: previous)
                if !detail.liveRunActive {
                    liveStream.syncDetail(&detail, previous: previous)
                }
                if activeDetail != detail {
                    activeDetail = detail
                    if previous.messages != detail.messages || busyChanged {
                        transcriptRevision &+= 1
                    }
                    cacheInMemoryTranscript(detail)
                }
            }

        case "session.transcript_unavailable", "session.updated":
            if let h = frame.harness, let sid = frame.sessionId,
               activeDetail?.session.harness == h && activeDetail?.session.sessionId == sid {
                scheduleActiveDetailRefresh()
            }

        case "session.deleted":
            if let h = frame.harness, let sid = frame.sessionId {
                purgeLocalSessionState(harness: h, sessionId: sid)
            }

        case "meta.updated":
            if case let .metaUpdated(parsedGroups) = predecoded {
                if groups != parsedGroups { groups = parsedGroups }
            } else if let obj = frame.decodedJSONObject(),
                      let rawGroups = obj["groups"] as? [[String: Any]] {
                let parsedGroups = rawGroups.compactMap(HubSessionGroup.fromJSON)
                if groups != parsedGroups { groups = parsedGroups }
            }

        case "run.started", "run.delta", "run.commentary", "run.message",
             "run.reasoning", "run.reasoning_done", "run.tool", "run.progress", "run.heartbeat":
            if frame.type == "run.started", frame.replayed {
                break
            }
            liveStream.apply(frame)
            if frame.type == "run.progress", frame.turnId?.hasPrefix("claude-desktop:") == true,
               let sid = frame.sessionId, activeDetail?.session.sessionId == sid,
               activeDetail?.session.harness == "claude-mac", activeDetail?.session.nativeDesktopConnected == true {
                activeDetail?.activeTurnId = frame.turnId
                if let canSteer = frame.canSteer { activeDetail?.canSteer = canSteer }
            }
            if frame.type == "run.started",
               let h = frame.harness, let sid = frame.sessionId,
               var detail = activeDetail,
               detail.session.harness == h && detail.session.sessionId == sid {
                detail.liveRunActive = true
                detail.session.status = "running"
                if let tid = frame.turnId, !tid.isEmpty {
                    detail.activeTurnId = tid
                }
                if let cs = frame.canSteer {
                    detail.canSteer = cs
                }
                if activeDetail != detail {
                    activeDetail = detail
                }
            }

        case "run.completed", "run.error":
            // Strictly session-scoped inside LiveRunStreamState.apply!
            liveStream.apply(frame)
            if let h = frame.harness, let sid = frame.sessionId {
                let key = "\(h):\(sid)"
                if activeDetail?.session.id == key {
                    scheduleActiveDetailRefresh()
                } else {
                    unreadSessionKeys.insert(key)
                    persistUnreadKeys()
                }
                let statusLower = frame.status?.lowercased() ?? ""
                let isInterruptedOrErrored = frame.type == "run.error"
                    || frame.interrupted
                    || frame.aborted
                    || statusLower == "error"
                    || statusLower == "failed"
                    || statusLower == "interrupted"
                    || statusLower == "aborted"
                    || (frame.error?.isEmpty == false)
                if isInterruptedOrErrored {
                    if followUpQueue.contains(where: { $0.sessionKey == key }) {
                        pausedQueueReasons[key] = frame.type == "run.error"
                            ? "当前轮次出错，队列已暂停"
                            : "当前轮次已中断或异常结束，队列已暂停"
                        showToast("当前轮次异常或已停止，后续排队消息已暂停")
                    }
                } else if pausedQueueReasons[key] == nil {
                    Task { await drainFollowUpQueueIfReady(forSessionKey: key) }
                }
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
            if case let .assistantHealthUpdated(health) = predecoded {
                if assistantState.masterHealth != health {
                    assistantState.masterHealth = health
                }
            } else if let obj = frame.decodedJSONObject(),
                      let mhDict = obj["masterHealth"] as? [String: Any] {
                let health = AssistantMasterHealth.fromJSON(mhDict)
                if assistantState.masterHealth != health {
                    assistantState.masterHealth = health
                }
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
            let resolvedSummary: AssistantThreadSummary? = {
                if case let .assistantThreadUpdated(summary) = predecoded { return summary }
                guard let obj = frame.decodedJSONObject(),
                      let tDict = obj["thread"] as? [String: Any] else { return nil }
                return AssistantThreadSummary.fromJSON(tDict)
            }()
            if let summary = resolvedSummary,
               !deletedAssistantThreadIDs.contains(summary.id) {
                if let idx = assistantState.threads.firstIndex(where: { $0.id == summary.id }) {
                    if assistantState.threads[idx] != summary {
                        assistantState.threads[idx] = summary
                        assistantState.threads.sort { $0.updatedAtMs > $1.updatedAtMs }
                    }
                } else {
                    assistantState.threads.insert(summary, at: 0)
                    assistantState.threads.sort { $0.updatedAtMs > $1.updatedAtMs }
                }
                if assistantState.activeThread?.id == summary.id,
                   assistantState.activeThread?.title != summary.title {
                    assistantState.activeThread?.title = summary.title
                }
            }

        case "assistant.thread.deleted":
            if let tid = frame.threadId {
                applyAssistantThreadDeletion(tid)
            }

        case "assistant.turn.updated", "assistant.acceptance.updated":
            let resolvedTurn: (String, AssistantTurnItem)? = {
                if case let .assistantTurnUpdated(tid, turn) = predecoded {
                    return (tid, turn)
                }
                guard let tid = frame.threadId,
                      let obj = frame.decodedJSONObject(),
                      let turnDict = obj["turn"] as? [String: Any] else { return nil }
                return (tid, AssistantTurnItem.fromJSON(turnDict))
            }()
            if let (tid, turn) = resolvedTurn,
               assistantState.activeThread?.id == tid {
                upsertAssistantTurn(turn)
                if let tIdx = assistantState.threads.firstIndex(where: { $0.id == tid }),
                   let active = assistantState.activeThread {
                    assistantState.threads[tIdx].status = active.turns.last?.status ?? assistantState.threads[tIdx].status
                    assistantState.threads[tIdx].turnCount = active.turns.count
                    assistantState.threads[tIdx].updatedAtMs = max(assistantState.threads[tIdx].updatedAtMs, Date().timeIntervalSince1970 * 1000)
                }
            } else {
                scheduleAssistantRefresh()
            }

        case "assistant.dispatch.progress":
            let resolvedDispatch: (String, String, AssistantDispatchSummary)? = {
                if case let .assistantDispatchProgress(tid, turnId, dispatch) = predecoded {
                    return (tid, turnId, dispatch)
                }
                guard let tid = frame.threadId,
                      let turnId = frame.turnId,
                      let obj = frame.decodedJSONObject(),
                      let dDict = obj["dispatch"] as? [String: Any] else { return nil }
                return (tid, turnId, AssistantDispatchSummary.fromJSON(dDict))
            }()
            if let (tid, turnId, dispatch) = resolvedDispatch,
               assistantState.activeThread?.id == tid,
               let tIdx = assistantState.activeThread?.turns.firstIndex(where: { $0.id == turnId }) {
                if let dIdx = assistantState.activeThread?.turns[tIdx].dispatches.firstIndex(where: { $0.attempt == dispatch.attempt }) {
                    if assistantState.activeThread?.turns[tIdx].dispatches[dIdx] != dispatch {
                        assistantState.activeThread?.turns[tIdx].dispatches[dIdx] = dispatch
                    }
                } else {
                    assistantState.activeThread?.turns[tIdx].dispatches.append(dispatch)
                }
            } else if selectedTab == .assistant {
                scheduleAssistantRefresh()
            }

        case "assistant.turn.unavailable", "assistant.state.changed":
            scheduleAssistantRefresh()

        default:
            break
        }
    }

    private func upsertSessionSummary(_ summary: HubSessionSummary) {
        if let idx = sessions.firstIndex(where: { $0.id == summary.id }) {
            if sessions[idx] != summary {
                sessions[idx] = summary
            }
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

    private func schedulePostSendDetailFallback(forSessionKey sessionKey: String) {
        postSendFallbackRefreshTask?.cancel()
        let baselineTranscriptRev = transcriptRevision
        let baselineDetailGen = detailRefreshGeneration
        let requestedOpenSeq = openSessionSeq
        let endpoint = activeEndpoint
        postSendFallbackRefreshTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled, let self,
                  self.authenticated,
                  self.activeEndpoint == endpoint,
                  self.openSessionSeq == requestedOpenSeq,
                  self.activeDetail?.session.id == sessionKey else { return }
            self.postSendFallbackRefreshTask = nil
            guard self.detailRefreshGeneration == baselineDetailGen,
                  !self.isDetailRefreshRunning,
                  self.transcriptRevision == baselineTranscriptRev else { return }
            self.scheduleActiveDetailRefresh()
        }
    }

    private func cancelActiveDetailRefresh() {
        detailRefreshGeneration &+= 1
        detailRefreshTask?.cancel()
        detailRefreshTask = nil
        detailRefreshPending = false
        isDetailRefreshRunning = false
    }

    private func drainActiveDetailRefresh() {
        guard detailRefreshPending, !isLoadingSessionDetail, !isLoadingFullHistory else { return }
        detailRefreshPending = false
        scheduleActiveDetailRefresh()
    }

    private func scheduleActiveDetailRefresh() {
        postSendFallbackRefreshTask?.cancel()
        postSendFallbackRefreshTask = nil
        if isLoadingSessionDetail || isLoadingFullHistory {
            detailRefreshPending = true
            return
        }
        if detailRefreshTask != nil {
            // Let the current fetch publish its transcript. Remember invalidations
            // received during I/O so one follow-up can fetch the newer state.
            if isDetailRefreshRunning { detailRefreshPending = true }
            return
        }
        detailRefreshGeneration &+= 1
        let generation = detailRefreshGeneration
        detailRefreshTask = Task { [weak self] in
            defer {
                if let self, self.detailRefreshGeneration == generation {
                    self.detailRefreshTask = nil
                    self.isDetailRefreshRunning = false
                    self.drainActiveDetailRefresh()
                }
            }
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled, let self, self.authenticated, let current = self.activeDetail?.session else { return }
            self.isDetailRefreshRunning = true
            let endpoint = self.activeEndpoint
            let requestedOpenSeq = self.openSessionSeq
            let pendingRevision = self.interactionRevision
            let hasFullHistory = self.fullHistoryLoadedSessionKeys.contains(current.id)
            let requestedLimit = Self.initialSessionMessageWindow
            if var freshDetail = try? await self.apiClient.fetchSessionDetail(
                endpoint: endpoint,
                harness: current.harness,
                sessionId: current.sessionId,
                limit: requestedLimit
            ) {
                guard !Task.isCancelled, self.authenticated, endpoint == self.activeEndpoint,
                      self.openSessionSeq == requestedOpenSeq,
                      self.activeDetail?.session.id == current.id else { return }
                self.lastWatchdogDetailRefreshAt = Date()
                self.reconcileDetailInteractions(&freshDetail, requestedAt: pendingRevision)
                Self.retainObservedTranscriptTail(&freshDetail, previous: self.activeDetail)
                if let existing = self.activeDetail,
                   existing.messages.count > freshDetail.messages.count {
                    freshDetail.messages = Self.mergePrefixWithTailMessages(
                        existing: existing.messages,
                        incomingTail: freshDetail.messages
                    )
                    freshDetail.hasMoreMessages = !hasFullHistory && freshDetail.totalMessageCount > freshDetail.messages.count
                } else if hasFullHistory {
                    freshDetail.hasMoreMessages = false
                }
                self.liveStream.syncDetail(&freshDetail, previous: self.activeDetail)
                self.cacheInMemoryTranscript(freshDetail)
                if self.activeDetailIsCachedPreview {
                    self.activeDetailIsCachedPreview = false
                }
                if self.activeDetail != freshDetail {
                    let messagesChanged = self.activeDetail?.messages != freshDetail.messages
                        || self.activeDetail?.session.id != freshDetail.session.id
                        || self.activeDetail?.liveRunActive != freshDetail.liveRunActive
                    self.activeDetail = freshDetail
                    if messagesChanged {
                        self.transcriptRevision &+= 1
                    }
                }
                await self.snapshotStore.saveTranscriptDebounced(freshDetail)
            }
        }
    }

    private func scheduleBootstrapRefresh() {
        bootstrapRefreshTask?.cancel()
        bootstrapRefreshTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard !Task.isCancelled, let self else { return }
            self.isBootstrapRefreshRunning = true
            defer { self.isBootstrapRefreshRunning = false }
            await self.refreshBootstrap(quiet: true)
        }
    }

    private func scheduleAssistantRefresh() {
        assistantRefreshTask?.cancel()
        assistantRefreshTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled, let self else { return }
            self.isAssistantRefreshRunning = true
            defer { self.isAssistantRefreshRunning = false }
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
        await snapshotStore.clearAllCaches(keepDrafts: true)
        offlineDatabase = await snapshotStore.snapshot()
        showToast("已清空离线快照缓存")
    }
}
#endif

