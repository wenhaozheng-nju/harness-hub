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

    public init(
        updatedAt: Date = Date(),
        sessions: [HubSessionSummary] = [],
        transcripts: [String: HubSessionDetailPayload] = [:],
        drafts: [String: OfflineDraftItem] = [:]
    ) {
        self.updatedAt = updatedAt
        self.sessions = sessions
        self.transcripts = transcripts
        self.drafts = drafts
    }
}

public actor OfflineSnapshotStore {
    public let fileURL: URL
    private let maxSessions: Int
    private let maxTranscripts: Int
    private var db: OfflineSnapshotDatabase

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
        persist()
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
        persist()
    }

    public func transcript(for sessionKey: String) -> HubSessionDetailPayload? {
        db.transcripts[sessionKey]
    }

    public func saveDraft(sessionKey: String, quotes: [QuoteReplyItem], text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty && quotes.isEmpty {
            db.drafts.removeValue(forKey: sessionKey)
        } else {
            db.drafts[sessionKey] = OfflineDraftItem(
                sessionKey: sessionKey,
                quotes: quotes,
                text: text
            )
        }
        persist()
    }

    public func draft(for sessionKey: String) -> OfflineDraftItem? {
        db.drafts[sessionKey]
    }

    private func persist() {
        let dir = fileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        guard let encoded = try? JSONEncoder().encode(db) else { return }
        try? encoded.write(to: fileURL, options: .atomic)
    }
}
