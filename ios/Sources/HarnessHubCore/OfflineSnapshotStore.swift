import Foundation

public struct OfflineDraftItem: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var sessionKey: String
    public var quotes: [QuoteReplyItem]
    public var text: String
    public var updatedAt: Date

    public init(
        id: String = UUID().uuidString,
        sessionKey: String,
        quotes: [QuoteReplyItem] = [],
        text: String,
        updatedAt: Date = Date()
    ) {
        self.id = id
        self.sessionKey = sessionKey
        self.quotes = quotes
        self.text = text
        self.updatedAt = updatedAt
    }
}

public struct OfflineSnapshotDatabase: Codable, Equatable, Sendable {
    public var updatedAt: Date
    public var sessions: [HubSessionSummary]
    public var transcripts: [String: HubSessionDetailPayload]
    public var drafts: [String: OfflineDraftItem]
    public var assistantDrafts: [String: OfflineDraftItem]
    public var cachedGroups: [HubSessionGroup]
    public var cachedAssistantThreads: [AssistantThreadSummary]
    public var cachedSubscriptions: HubSubscriptionsSnapshot?

    public init(
        updatedAt: Date = Date(),
        sessions: [HubSessionSummary] = [],
        transcripts: [String: HubSessionDetailPayload] = [:],
        drafts: [String: OfflineDraftItem] = [:],
        assistantDrafts: [String: OfflineDraftItem] = [:],
        cachedGroups: [HubSessionGroup] = [],
        cachedAssistantThreads: [AssistantThreadSummary] = [],
        cachedSubscriptions: HubSubscriptionsSnapshot? = nil
    ) {
        self.updatedAt = updatedAt
        self.sessions = sessions
        self.transcripts = transcripts
        self.drafts = drafts
        self.assistantDrafts = assistantDrafts
        self.cachedGroups = cachedGroups
        self.cachedAssistantThreads = cachedAssistantThreads
        self.cachedSubscriptions = cachedSubscriptions
    }

    private enum CodingKeys: String, CodingKey {
        case updatedAt
        case sessions
        case transcripts
        case drafts
        case assistantDrafts
        case cachedGroups
        case cachedAssistantThreads
        case cachedSubscriptions
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.updatedAt = (try? c.decodeIfPresent(Date.self, forKey: .updatedAt)) ?? Date()
        self.sessions = (try? c.decodeIfPresent([HubSessionSummary].self, forKey: .sessions)) ?? []
        self.transcripts = (try? c.decodeIfPresent([String: HubSessionDetailPayload].self, forKey: .transcripts)) ?? [:]
        self.drafts = (try? c.decodeIfPresent([String: OfflineDraftItem].self, forKey: .drafts)) ?? [:]
        self.assistantDrafts = (try? c.decodeIfPresent([String: OfflineDraftItem].self, forKey: .assistantDrafts)) ?? [:]
        self.cachedGroups = (try? c.decodeIfPresent([HubSessionGroup].self, forKey: .cachedGroups)) ?? []
        self.cachedAssistantThreads = (try? c.decodeIfPresent([AssistantThreadSummary].self, forKey: .cachedAssistantThreads)) ?? []
        self.cachedSubscriptions = try? c.decodeIfPresent(HubSubscriptionsSnapshot.self, forKey: .cachedSubscriptions)
    }
}

public actor OfflineSnapshotStore {
    public let fileURL: URL
    private let maxSessions: Int
    private let maxTranscripts: Int
    private var db: OfflineSnapshotDatabase
    private var pendingPersistTask: Task<Void, Never>?

    public init(fileURL: URL? = nil, maxSessions: Int = 80, maxTranscripts: Int = 25) {
        if let fileURL {
            self.fileURL = fileURL
        } else {
            let baseDir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            let folder = baseDir.appendingPathComponent("HarnessHubIOS", isDirectory: true)
            try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            self.fileURL = folder.appendingPathComponent("offline-snapshots-v1.json")
        }
        self.maxSessions = maxSessions
        self.maxTranscripts = maxTranscripts
        if let data = try? Data(contentsOf: self.fileURL),
           let decoded = try? JSONDecoder().decode(OfflineSnapshotDatabase.self, from: data) {
            self.db = decoded
        } else {
            self.db = OfflineSnapshotDatabase()
        }
    }

    public func snapshot() -> OfflineSnapshotDatabase {
        db
    }

    public func saveSessions(_ incoming: [HubSessionSummary]) {
        guard !incoming.isEmpty else { return }
        let sorted = incoming.sorted { lhs, rhs in
            if lhs.pinned != rhs.pinned { return lhs.pinned && !rhs.pinned }
            return lhs.updatedAtMs > rhs.updatedAtMs
        }
        db.sessions = Array(sorted.prefix(maxSessions))
        db.updatedAt = Date()
        persistNow()
    }

    public func saveTranscript(_ detail: HubSessionDetailPayload) {
        let key = detail.session.id
        db.transcripts[key] = detail
        if db.transcripts.count > maxTranscripts {
            let sortedKeys = db.transcripts.values
                .sorted { $0.session.updatedAtMs > $1.session.updatedAtMs }
                .prefix(maxTranscripts)
                .map(\.session.id)
            let keep = Set(sortedKeys)
            db.transcripts = db.transcripts.filter { keep.contains($0.key) }
        }
        if let idx = db.sessions.firstIndex(where: { $0.id == key }) {
            db.sessions[idx] = detail.session
        } else {
            db.sessions.insert(detail.session, at: 0)
            if db.sessions.count > maxSessions {
                db.sessions = Array(db.sessions.prefix(maxSessions))
            }
        }
        db.updatedAt = Date()
        persistNow()
    }

    public func transcript(for sessionKey: String) -> HubSessionDetailPayload? {
        db.transcripts[sessionKey]
    }

    public func hasCachedTranscript(harness: String, sessionId: String) -> Bool {
        db.transcripts["\(harness):\(sessionId)"] != nil
    }

    public func hasCachedTranscript(sessionKey: String) -> Bool {
        db.transcripts[sessionKey] != nil
    }

    public func removeTranscript(harness: String, sessionId: String) {
        let key = "\(harness):\(sessionId)"
        db.transcripts.removeValue(forKey: key)
        db.sessions.removeAll { $0.id == key }
        db.drafts.removeValue(forKey: key)
        db.updatedAt = Date()
        persistNow()
    }

    public func saveDraft(sessionKey: String, quotes: [QuoteReplyItem], text: String) {
        updateDraft(in: &db.drafts, key: sessionKey, quotes: quotes, text: text)
        persistNow()
    }

    public func saveDraftDebounced(
        sessionKey: String,
        quotes: [QuoteReplyItem],
        text: String,
        delayMs: UInt64 = 350
    ) {
        updateDraft(in: &db.drafts, key: sessionKey, quotes: quotes, text: text)
        schedulePersist(delayMs: delayMs)
    }

    public func draft(for sessionKey: String) -> OfflineDraftItem? {
        db.drafts[sessionKey]
    }

    public func saveAssistantDraft(threadKey: String, quotes: [QuoteReplyItem], text: String) {
        updateDraft(in: &db.assistantDrafts, key: threadKey, quotes: quotes, text: text)
        persistNow()
    }

    public func saveAssistantDraftDebounced(
        threadKey: String,
        quotes: [QuoteReplyItem],
        text: String,
        delayMs: UInt64 = 350
    ) {
        updateDraft(in: &db.assistantDrafts, key: threadKey, quotes: quotes, text: text)
        schedulePersist(delayMs: delayMs)
    }

    public func assistantDraft(for threadKey: String) -> OfflineDraftItem? {
        db.assistantDrafts[threadKey]
    }

    public func saveGroups(_ groups: [HubSessionGroup]) {
        db.cachedGroups = groups
        db.updatedAt = Date()
        persistNow()
    }

    public func cachedGroups() -> [HubSessionGroup] {
        db.cachedGroups
    }

    public func saveAssistantThreads(_ threads: [AssistantThreadSummary]) {
        db.cachedAssistantThreads = Array(threads.prefix(60))
        db.updatedAt = Date()
        persistNow()
    }

    public func cachedAssistantThreads() -> [AssistantThreadSummary] {
        db.cachedAssistantThreads
    }

    public func saveSubscriptions(_ snapshot: HubSubscriptionsSnapshot) {
        db.cachedSubscriptions = snapshot
        db.updatedAt = Date()
        persistNow()
    }

    public func cachedSubscriptions() -> HubSubscriptionsSnapshot? {
        db.cachedSubscriptions
    }

    public func clearAllCaches(keepDrafts: Bool = false) {
        pendingPersistTask?.cancel()
        pendingPersistTask = nil
        db.sessions = []
        db.transcripts = [:]
        db.cachedGroups = []
        db.cachedAssistantThreads = []
        db.cachedSubscriptions = nil
        if !keepDrafts {
            db.drafts = [:]
            db.assistantDrafts = [:]
        }
        db.updatedAt = Date()
        persistNow()
    }

    public func flush() {
        persistNow()
    }

    private func updateDraft(
        in map: inout [String: OfflineDraftItem],
        key: String,
        quotes: [QuoteReplyItem],
        text: String
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty && quotes.isEmpty {
            map.removeValue(forKey: key)
        } else {
            map[key] = OfflineDraftItem(
                sessionKey: key,
                quotes: quotes,
                text: text
            )
        }
    }

    private func schedulePersist(delayMs: UInt64) {
        pendingPersistTask?.cancel()
        pendingPersistTask = Task {
            try? await Task.sleep(nanoseconds: delayMs * 1_000_000)
            guard !Task.isCancelled else { return }
            self.persistNow()
        }
    }

    private func persistNow() {
        pendingPersistTask?.cancel()
        pendingPersistTask = nil
        let dir = fileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        guard let encoded = try? JSONEncoder().encode(db) else { return }
        try? encoded.write(to: fileURL, options: .atomic)
    }
}
