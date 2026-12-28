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

private struct OfflineDraftSidecarPayload: Codable, Equatable, Sendable {
    var updatedAt: Date
    var drafts: [String: OfflineDraftItem]
    var assistantDrafts: [String: OfflineDraftItem]

    init(
        updatedAt: Date = Date(),
        drafts: [String: OfflineDraftItem] = [:],
        assistantDrafts: [String: OfflineDraftItem] = [:]
    ) {
        self.updatedAt = updatedAt
        self.drafts = drafts
        self.assistantDrafts = assistantDrafts
    }
}

public actor OfflineSnapshotStore {
    public nonisolated let fileURL: URL
    public nonisolated let draftsFileURL: URL
    private let maxSessions: Int
    private let maxTranscripts: Int
    private let maxMessagesPerTranscript: Int
    private let maxStepTextChars: Int
    private var db: OfflineSnapshotDatabase
    private var pendingDatabasePersistTask: Task<Void, Never>?
    private var pendingDraftPersistTask: Task<Void, Never>?
    private var isDatabaseDirty: Bool = false
    private var isDraftsDirty: Bool = false

    public init(
        fileURL: URL? = nil,
        maxSessions: Int = 80,
        maxTranscripts: Int = 25,
        maxMessagesPerTranscript: Int = 180,
        maxStepTextChars: Int = 8192
    ) {
        let resolvedFileURL: URL
        if let fileURL {
            resolvedFileURL = fileURL
        } else {
            let baseDir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            let folder = baseDir.appendingPathComponent("HarnessHubIOS", isDirectory: true)
            try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            resolvedFileURL = folder.appendingPathComponent("offline-snapshots-v1.json")
        }
        self.fileURL = resolvedFileURL
        let sidecarURL = resolvedFileURL.deletingPathExtension().appendingPathExtension("drafts.json")
        self.draftsFileURL = sidecarURL
        self.maxSessions = maxSessions
        self.maxTranscripts = maxTranscripts
        self.maxMessagesPerTranscript = maxMessagesPerTranscript
        self.maxStepTextChars = maxStepTextChars

        var loadedDB: OfflineSnapshotDatabase
        if let data = try? Data(contentsOf: resolvedFileURL),
           let decoded = try? JSONDecoder().decode(OfflineSnapshotDatabase.self, from: data) {
            loadedDB = decoded
        } else {
            loadedDB = OfflineSnapshotDatabase()
        }

        if let draftData = try? Data(contentsOf: sidecarURL),
           let decodedDrafts = try? JSONDecoder().decode(OfflineDraftSidecarPayload.self, from: draftData) {
            loadedDB.drafts = decodedDrafts.drafts
            loadedDB.assistantDrafts = decodedDrafts.assistantDrafts
        } else if !loadedDB.drafts.isEmpty || !loadedDB.assistantDrafts.isEmpty {
            // Migrate legacy embedded drafts into the lightweight sidecar file once.
            let migrated = OfflineDraftSidecarPayload(
                updatedAt: loadedDB.updatedAt,
                drafts: loadedDB.drafts,
                assistantDrafts: loadedDB.assistantDrafts
            )
            if let encoded = try? JSONEncoder().encode(migrated) {
                try? encoded.write(to: sidecarURL, options: .atomic)
            }
        }
        self.db = loadedDB
    }

    public func snapshot() -> OfflineSnapshotDatabase {
        db
    }

    public func saveSessions(_ incoming: [HubSessionSummary]) {
        applySessionsInMemory(incoming)
        if isDatabaseDirty {
            persistDatabaseNow()
        }
    }

    public func saveSessionsDebounced(_ incoming: [HubSessionSummary], delayMs: UInt64 = 1200) {
        applySessionsInMemory(incoming)
        if isDatabaseDirty {
            scheduleDatabasePersist(delayMs: delayMs)
        }
    }

    private func applySessionsInMemory(_ incoming: [HubSessionSummary]) {
        guard !incoming.isEmpty else { return }
        let sorted = incoming.sorted { lhs, rhs in
            if lhs.pinned != rhs.pinned { return lhs.pinned && !rhs.pinned }
            return lhs.updatedAtMs > rhs.updatedAtMs
        }
        let trimmed = Array(sorted.prefix(maxSessions))
        guard db.sessions != trimmed else { return }
        db.sessions = trimmed
        db.updatedAt = Date()
        isDatabaseDirty = true
    }

    public func saveTranscript(_ detail: HubSessionDetailPayload) {
        applyTranscriptInMemory(detail)
        if isDatabaseDirty {
            persistDatabaseNow()
        }
    }

    public func saveTranscriptDebounced(_ detail: HubSessionDetailPayload, delayMs: UInt64 = 900) {
        applyTranscriptInMemory(detail)
        if isDatabaseDirty {
            scheduleDatabasePersist(delayMs: delayMs)
        }
    }

    private func compactTranscriptForOffline(_ detail: HubSessionDetailPayload) -> HubSessionDetailPayload {
        var copy = detail
        if copy.messages.count > maxMessagesPerTranscript {
            copy.totalMessageCount = max(copy.totalMessageCount, copy.messages.count)
            copy.messages = Array(copy.messages.suffix(maxMessagesPerTranscript))
            copy.hasMoreMessages = true
        }
        for idx in copy.messages.indices {
            let role = copy.messages[idx].role
            if (role == "tool" || role == "reasoning"), copy.messages[idx].text.count > maxStepTextChars {
                let prefix = String(copy.messages[idx].text.prefix(maxStepTextChars))
                copy.messages[idx].text = prefix + "\n… [离线缓存已截断]"
            }
        }
        return copy
    }

    private func applyTranscriptInMemory(_ detail: HubSessionDetailPayload) {
        let compacted = compactTranscriptForOffline(detail)
        let key = compacted.session.id
        db.transcripts[key] = compacted
        if db.transcripts.count > maxTranscripts {
            let sortedKeys = db.transcripts.values
                .sorted { $0.session.updatedAtMs > $1.session.updatedAtMs }
                .prefix(maxTranscripts)
                .map(\.session.id)
            let keep = Set(sortedKeys)
            db.transcripts = db.transcripts.filter { keep.contains($0.key) }
        }
        if let idx = db.sessions.firstIndex(where: { $0.id == key }) {
            db.sessions[idx] = compacted.session
        } else {
            db.sessions.insert(compacted.session, at: 0)
            if db.sessions.count > maxSessions {
                db.sessions = Array(db.sessions.prefix(maxSessions))
            }
        }
        db.updatedAt = Date()
        isDatabaseDirty = true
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
        let removedDraft = db.drafts.removeValue(forKey: key) != nil
        db.updatedAt = Date()
        isDatabaseDirty = true
        persistDatabaseNow()
        if removedDraft {
            isDraftsDirty = true
            persistDraftsNow()
        }
    }

    public func saveDraft(sessionKey: String, quotes: [QuoteReplyItem], text: String) {
        if updateDraft(in: &db.drafts, key: sessionKey, quotes: quotes, text: text) {
            isDraftsDirty = true
            persistDraftsNow()
        }
    }

    public func saveDraftDebounced(
        sessionKey: String,
        quotes: [QuoteReplyItem],
        text: String,
        delayMs: UInt64 = 350
    ) {
        if updateDraft(in: &db.drafts, key: sessionKey, quotes: quotes, text: text) {
            isDraftsDirty = true
            scheduleDraftPersist(delayMs: delayMs)
        }
    }

    public func draft(for sessionKey: String) -> OfflineDraftItem? {
        db.drafts[sessionKey]
    }

    public func saveAssistantDraft(threadKey: String, quotes: [QuoteReplyItem], text: String) {
        if updateDraft(in: &db.assistantDrafts, key: threadKey, quotes: quotes, text: text) {
            isDraftsDirty = true
            persistDraftsNow()
        }
    }

    public func saveAssistantDraftDebounced(
        threadKey: String,
        quotes: [QuoteReplyItem],
        text: String,
        delayMs: UInt64 = 350
    ) {
        if updateDraft(in: &db.assistantDrafts, key: threadKey, quotes: quotes, text: text) {
            isDraftsDirty = true
            scheduleDraftPersist(delayMs: delayMs)
        }
    }

    public func assistantDraft(for threadKey: String) -> OfflineDraftItem? {
        db.assistantDrafts[threadKey]
    }

    public func saveGroups(_ groups: [HubSessionGroup]) {
        db.cachedGroups = groups
        db.updatedAt = Date()
        isDatabaseDirty = true
        persistDatabaseNow()
    }

    public func cachedGroups() -> [HubSessionGroup] {
        db.cachedGroups
    }

    public func saveAssistantThreads(_ threads: [AssistantThreadSummary]) {
        db.cachedAssistantThreads = Array(threads.prefix(60))
        db.updatedAt = Date()
        isDatabaseDirty = true
        persistDatabaseNow()
    }

    public func cachedAssistantThreads() -> [AssistantThreadSummary] {
        db.cachedAssistantThreads
    }

    public func saveSubscriptions(_ snapshot: HubSubscriptionsSnapshot) {
        db.cachedSubscriptions = snapshot
        db.updatedAt = Date()
        isDatabaseDirty = true
        persistDatabaseNow()
    }

    public func cachedSubscriptions() -> HubSubscriptionsSnapshot? {
        db.cachedSubscriptions
    }

    public func clearAllCaches(keepDrafts: Bool = false) {
        pendingDatabasePersistTask?.cancel()
        pendingDatabasePersistTask = nil
        pendingDraftPersistTask?.cancel()
        pendingDraftPersistTask = nil
        db.sessions = []
        db.transcripts = [:]
        db.cachedGroups = []
        db.cachedAssistantThreads = []
        db.cachedSubscriptions = nil
        if !keepDrafts {
            db.drafts = [:]
            db.assistantDrafts = [:]
            isDraftsDirty = true
            persistDraftsNow()
        }
        db.updatedAt = Date()
        isDatabaseDirty = true
        persistDatabaseNow()
    }

    public func flush() {
        if pendingDraftPersistTask != nil || isDraftsDirty {
            persistDraftsNow()
        }
        if pendingDatabasePersistTask != nil || isDatabaseDirty {
            persistDatabaseNow()
        }
    }

    @discardableResult
    private func updateDraft(
        in map: inout [String: OfflineDraftItem],
        key: String,
        quotes: [QuoteReplyItem],
        text: String
    ) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty && quotes.isEmpty {
            return map.removeValue(forKey: key) != nil
        } else {
            if let existing = map[key], existing.text == text && existing.quotes == quotes {
                return false
            }
            map[key] = OfflineDraftItem(
                sessionKey: key,
                quotes: quotes,
                text: text
            )
            return true
        }
    }

    private func scheduleDraftPersist(delayMs: UInt64) {
        pendingDraftPersistTask?.cancel()
        pendingDraftPersistTask = Task {
            try? await Task.sleep(nanoseconds: delayMs * 1_000_000)
            guard !Task.isCancelled else { return }
            self.persistDraftsNow()
        }
    }

    private func persistDraftsNow() {
        pendingDraftPersistTask?.cancel()
        pendingDraftPersistTask = nil
        isDraftsDirty = false
        let dir = draftsFileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let payload = OfflineDraftSidecarPayload(
            updatedAt: Date(),
            drafts: db.drafts,
            assistantDrafts: db.assistantDrafts
        )
        guard let encoded = try? JSONEncoder().encode(payload) else { return }
        try? encoded.write(to: draftsFileURL, options: .atomic)
    }

    private func scheduleDatabasePersist(delayMs: UInt64) {
        pendingDatabasePersistTask?.cancel()
        pendingDatabasePersistTask = Task {
            try? await Task.sleep(nanoseconds: delayMs * 1_000_000)
            guard !Task.isCancelled else { return }
            self.persistDatabaseNow()
        }
    }

    private func persistDatabaseNow() {
        pendingDatabasePersistTask?.cancel()
        pendingDatabasePersistTask = nil
        isDatabaseDirty = false
        let dir = fileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var snapshotCopy = db
        snapshotCopy.drafts = [:]
        snapshotCopy.assistantDrafts = [:]
        guard let encoded = try? JSONEncoder().encode(snapshotCopy) else { return }
        try? encoded.write(to: fileURL, options: .atomic)
    }
}
