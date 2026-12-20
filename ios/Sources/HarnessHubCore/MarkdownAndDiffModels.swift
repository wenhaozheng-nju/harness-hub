import Foundation

// MARK: - Markdown Block Parser (Prose + Fenced Code Blocks)

public enum MarkdownContentSegment: Identifiable, Equatable, Sendable {
    case prose(id: String, text: String)
    case codeBlock(id: String, language: String, code: String)

    public var id: String {
        switch self {
        case let .prose(id, _): return id
        case let .codeBlock(id, _, _): return id
        }
    }
}

public enum MarkdownBlockParser {
    /// Splits Markdown text into alternating prose and fenced code block segments so native iOS
    /// bubbles can render dedicated syntax/monospace cards with 1-tap copy AND partial-selection Quote-Reply.
    public static func parse(_ raw: String, messageId: String = "m") -> [MarkdownContentSegment] {
        let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n")
        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)

        var segments: [MarkdownContentSegment] = []
        var proseBuffer: [String] = []
        var codeBuffer: [String] = []
        var inCodeFence = false
        var fenceLang = ""
        var fenceMarker = "```"
        var index = 0

        func flushProse() {
            let joined = proseBuffer.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            proseBuffer.removeAll(keepingCapacity: true)
            guard !joined.isEmpty else { return }
            segments.append(.prose(id: "\(messageId)-p-\(index)", text: joined))
            index += 1
        }

        func flushCode() {
            let joined = codeBuffer.joined(separator: "\n")
            codeBuffer.removeAll(keepingCapacity: true)
            let cleanCode = joined.trimmingCharacters(in: CharacterSet.newlines)
            guard !cleanCode.isEmpty else { return }
            segments.append(.codeBlock(id: "\(messageId)-c-\(index)", language: fenceLang, code: cleanCode))
            index += 1
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if !inCodeFence {
                if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                    flushProse()
                    inCodeFence = true
                    fenceMarker = trimmed.hasPrefix("~~~") ? "~~~" : "```"
                    fenceLang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                } else {
                    proseBuffer.append(line)
                }
            } else {
                if trimmed.hasPrefix(fenceMarker) && trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces).isEmpty {
                    flushCode()
                    inCodeFence = false
                    fenceLang = ""
                } else {
                    codeBuffer.append(line)
                }
            }
        }

        if inCodeFence {
            flushCode()
        } else {
            flushProse()
        }

        if segments.isEmpty {
            let fallback = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
            if !fallback.isEmpty {
                segments.append(.prose(id: "\(messageId)-p-0", text: fallback))
            }
        }
        return segments
    }
}

// MARK: - Unified Git Diff Parser

public struct DiffLineItem: Identifiable, Equatable, Sendable {
    public enum Kind: String, Equatable, Sendable {
        case meta
        case hunkHeader
        case addition
        case deletion
        case context
    }

    public var id: String
    public var kind: Kind
    public var oldLineNumber: Int?
    public var newLineNumber: Int?
    public var text: String

    public init(id: String, kind: Kind, oldLineNumber: Int? = nil, newLineNumber: Int? = nil, text: String) {
        self.id = id
        self.kind = kind
        self.oldLineNumber = oldLineNumber
        self.newLineNumber = newLineNumber
        self.text = text
    }
}

public struct DiffFileEntry: Identifiable, Equatable, Sendable {
    public var id: String { filePath }
    public var filePath: String
    public var path: String { filePath }
    public var additions: Int
    public var deletions: Int
    public var rawPatch: String
    public var lines: [DiffLineItem]

    public init(filePath: String, additions: Int, deletions: Int, rawPatch: String) {
        self.filePath = filePath
        self.additions = additions
        self.deletions = deletions
        self.rawPatch = rawPatch
        self.lines = UnifiedDiffParser.parseLines(rawPatch, filePrefix: filePath)
    }
}

public enum UnifiedDiffParser {
    public static func parseLines(_ patch: String, filePrefix: String = "f") -> [DiffLineItem] {
        let rawLines = patch.replacingOccurrences(of: "\r\n", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map(String.init)
        var out: [DiffLineItem] = []
        var oldNum: Int?
        var newNum: Int?

        for (idx, line) in rawLines.enumerated() {
            let lineId = "\(filePrefix):\(idx)"
            if line.hasPrefix("@@") {
                let headerBody = line.split(separator: "@@").first(where: { $0.contains("-") || $0.contains("+") }) ?? ""
                let tokens = headerBody.split(separator: " ")
                for tok in tokens {
                    if tok.hasPrefix("-"), let start = Int(tok.dropFirst().split(separator: ",").first ?? "") {
                        oldNum = start
                    } else if tok.hasPrefix("+"), let start = Int(tok.dropFirst().split(separator: ",").first ?? "") {
                        newNum = start
                    }
                }
                out.append(DiffLineItem(id: lineId, kind: .hunkHeader, text: line))
            } else if line.hasPrefix("diff --git") || line.hasPrefix("index ") || line.hasPrefix("--- ") || line.hasPrefix("+++ ") {
                out.append(DiffLineItem(id: lineId, kind: .meta, text: line))
            } else if line.hasPrefix("+") {
                let curNew = newNum
                if let n = newNum { newNum = n + 1 }
                out.append(DiffLineItem(id: lineId, kind: .addition, oldLineNumber: nil, newLineNumber: curNew, text: line))
            } else if line.hasPrefix("-") {
                let curOld = oldNum
                if let o = oldNum { oldNum = o + 1 }
                out.append(DiffLineItem(id: lineId, kind: .deletion, oldLineNumber: curOld, newLineNumber: nil, text: line))
            } else {
                let curOld = oldNum
                let curNew = newNum
                if let o = oldNum { oldNum = o + 1 }
                if let n = newNum { newNum = n + 1 }
                out.append(DiffLineItem(id: lineId, kind: .context, oldLineNumber: curOld, newLineNumber: curNew, text: line))
            }
        }
        return out
    }
    public static func parse(_ diffText: String) -> [DiffFileEntry] {
        let normalized = diffText.replacingOccurrences(of: "\r\n", with: "\n")
        guard !normalized.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return []
        }

        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var entries: [DiffFileEntry] = []
        var currentFile: String?
        var currentLines: [String] = []
        var adds = 0
        var dels = 0

        func flushCurrent() {
            guard let file = currentFile, !file.isEmpty else { return }
            let patch = currentLines.joined(separator: "\n").trimmingCharacters(in: .newlines)
            entries.append(DiffFileEntry(filePath: file, additions: adds, deletions: dels, rawPatch: patch))
            currentFile = nil
            currentLines.removeAll(keepingCapacity: true)
            adds = 0
            dels = 0
        }

        for line in lines {
            if line.hasPrefix("diff --git ") {
                flushCurrent()
                let parts = line.split(separator: " ")
                if let last = parts.last {
                    let raw = String(last)
                    currentFile = raw.hasPrefix("b/") ? String(raw.dropFirst(2)) : raw
                } else {
                    currentFile = "unknown"
                }
                currentLines.append(line)
            } else if currentFile != nil {
                if line.hasPrefix("+++ b/") {
                    currentFile = String(line.dropFirst(6))
                } else if line.hasPrefix("+") && !line.hasPrefix("+++") {
                    adds += 1
                } else if line.hasPrefix("-") && !line.hasPrefix("---") {
                    dels += 1
                }
                currentLines.append(line)
            }
        }
        flushCurrent()

        if entries.isEmpty {
            let plusCount = lines.filter { $0.hasPrefix("+") && !$0.hasPrefix("+++") }.count
            let minusCount = lines.filter { $0.hasPrefix("-") && !$0.hasPrefix("---") }.count
            entries.append(
                DiffFileEntry(
                    filePath: "workspace.diff",
                    additions: plusCount,
                    deletions: minusCount,
                    rawPatch: normalized
                )
            )
        }
        return entries
    }
}

// MARK: - Unified Assistant Models

public struct AssistantDispatchSummary: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var harness: String
    public var sessionId: String
    public var status: String
    public var title: String
    public var summaryText: String

    public init(
        id: String,
        harness: String,
        sessionId: String = "",
        status: String = "running",
        title: String = "",
        summaryText: String = ""
    ) {
        self.id = id
        self.harness = harness
        self.sessionId = sessionId
        self.status = status
        self.title = title
        self.summaryText = summaryText
    }

    public static func fromJSON(_ dict: [String: Any], index: Int) -> AssistantDispatchSummary {
        let harness = (dict["harness"] as? String) ?? "codex"
        let sid = dict["sessionId"].map { String(describing: $0) } ?? ""
        let rawId = (dict["id"] as? String) ?? "\(harness)-\(sid)-\(index)"
        let status = (dict["status"] as? String) ?? "running"
        let title = (dict["title"] as? String) ?? (dict["task"] as? String) ?? HubSessionSummary.displayName(for: harness)
        let summary = (dict["reply"] as? String)
            ?? (dict["summary"] as? String)
            ?? (dict["progressText"] as? String)
            ?? ""
        return AssistantDispatchSummary(
            id: rawId,
            harness: harness,
            sessionId: sid,
            status: status,
            title: title,
            summaryText: summary
        )
    }
}

public struct AssistantTurnItem: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var userPrompt: String
    public var assistantReply: String
    public var status: String
    public var dispatchMode: String
    public var masterModel: String
    public var errorText: String
    public var dispatches: [AssistantDispatchSummary]
    public var updatedAtMs: Double

    public var isBusy: Bool {
        ["routing", "dispatching", "verifying", "running", "planning", "queued"].contains(status.lowercased())
    }

    public var needsConfirmation: Bool {
        status == "awaiting_confirmation" || status == "pending_confirm"
    }

    public var replyText: String {
        if !assistantReply.isEmpty { return assistantReply }
        return errorText
    }

    public var canConfirm: Bool { needsConfirmation }
    public var canEscalate: Bool { !isBusy && dispatchMode != "swarm" && !dispatches.isEmpty }
    public var canReverify: Bool { !isBusy && status == "completed" && !dispatches.isEmpty }
    public var canStop: Bool { isBusy }

    public struct DispatchBadgeOverview: Equatable, Sendable {
        public var modeBadge: String
        public var workerCount: Int
        public var headline: String
    }

    public var dispatch: DispatchBadgeOverview {
        let badge: String
        switch dispatchMode.lowercased() {
        case "direct": badge = "直答"
        case "single": badge = "单代理"
        case "swarm": badge = "蜂群协作"
        default: badge = dispatches.count > 1 ? "智能蜂群" : (dispatches.isEmpty ? "智能直答" : "智能路由")
        }
        let titles = dispatches.map { "\($0.title) (\($0.status))" }.joined(separator: " · ")
        return DispatchBadgeOverview(modeBadge: badge, workerCount: dispatches.count, headline: titles)
    }

    public init(
        id: String,
        userPrompt: String,
        assistantReply: String = "",
        status: String = "completed",
        dispatchMode: String = "auto",
        masterModel: String = "",
        errorText: String = "",
        dispatches: [AssistantDispatchSummary] = [],
        updatedAtMs: Double = 0
    ) {
        self.id = id
        self.userPrompt = userPrompt
        self.assistantReply = assistantReply
        self.status = status
        self.dispatchMode = dispatchMode
        self.masterModel = masterModel
        self.errorText = errorText
        self.dispatches = dispatches
        self.updatedAtMs = updatedAtMs
    }

    public static func fromJSON(_ dict: [String: Any], fallbackIndex: Int) -> AssistantTurnItem {
        let id = dict["id"].map { String(describing: $0) } ?? "turn-\(fallbackIndex)"
        let prompt = (dict["userPrompt"] as? String) ?? (dict["prompt"] as? String) ?? ""
        let reply = (dict["assistantReply"] as? String) ?? (dict["finalReply"] as? String) ?? ""
        let status = (dict["status"] as? String) ?? "completed"
        let mode = (dict["dispatchMode"] as? String) ?? "auto"
        let used = (dict["masterModelUsed"] as? String) ?? ""
        let req = (dict["masterModelRequested"] as? String) ?? ""
        let err = (dict["errorText"] as? String) ?? ""
        let updated = (dict["updatedAtMs"] as? NSNumber)?.doubleValue ?? 0
        let rawDispatches = (dict["dispatches"] as? [[String: Any]]) ?? []
        let dispatches = rawDispatches.enumerated().map { idx, d in
            AssistantDispatchSummary.fromJSON(d, index: idx)
        }
        return AssistantTurnItem(
            id: id,
            userPrompt: prompt,
            assistantReply: reply,
            status: status,
            dispatchMode: mode,
            masterModel: used.isEmpty ? req : used,
            errorText: err,
            dispatches: dispatches,
            updatedAtMs: updated
        )
    }
}

public struct AssistantThreadSummary: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var preview: String
    public var status: String
    public var updatedAtMs: Double

    public init(id: String, title: String, preview: String = "", status: String = "idle", updatedAtMs: Double = 0) {
        self.id = id
        self.title = title
        self.preview = preview
        self.status = status
        self.updatedAtMs = updatedAtMs
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantThreadSummary? {
        guard let rawId = dict["id"] else { return nil }
        let id = String(describing: rawId)
        guard !id.isEmpty else { return nil }
        let title = (dict["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return AssistantThreadSummary(
            id: id,
            title: (title?.isEmpty == false) ? title! : "新助手对话",
            preview: (dict["lastPreview"] as? String) ?? (dict["preview"] as? String) ?? "",
            status: (dict["status"] as? String) ?? "idle",
            updatedAtMs: (dict["updatedAtMs"] as? NSNumber)?.doubleValue ?? 0
        )
    }
}

public struct AssistantThreadDetail: Codable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var turns: [AssistantTurnItem]

    public init(id: String, title: String, turns: [AssistantTurnItem]) {
        self.id = id
        self.title = title
        self.turns = turns
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantThreadDetail? {
        guard let rawId = dict["id"] else { return nil }
        let id = String(describing: rawId)
        guard !id.isEmpty else { return nil }
        let title = (dict["title"] as? String) ?? "统一助手"
        let rawTurns = (dict["turns"] as? [[String: Any]]) ?? []
        let turns = rawTurns.enumerated().map { idx, t in
            AssistantTurnItem.fromJSON(t, fallbackIndex: idx)
        }
        return AssistantThreadDetail(id: id, title: title, turns: turns)
    }
}

public struct AssistantStateSnapshot: Sendable {
    public var threads: [AssistantThreadSummary]
    public var activeThread: AssistantThreadDetail?
    public var masterModels: [String]
    public var selectedMasterModel: String
    public var dispatchMode: String

    public init(
        threads: [AssistantThreadSummary] = [],
        activeThread: AssistantThreadDetail? = nil,
        masterModels: [String] = [],
        selectedMasterModel: String = "",
        dispatchMode: String = "auto"
    ) {
        self.threads = threads
        self.activeThread = activeThread
        self.masterModels = masterModels
        self.selectedMasterModel = selectedMasterModel
        self.dispatchMode = dispatchMode
    }
}
