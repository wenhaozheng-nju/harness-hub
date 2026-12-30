import Foundation

// MARK: - Core Session & Transcript Models

public struct HubSessionSummary: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var harness: String
    public var sessionId: String
    public var title: String
    public var preview: String
    public var cwd: String
    public var model: String
    public var status: String
    public var updatedAtMs: Double
    public var pinned: Bool
    public var sessionKey: String?
    public var agentId: String?
    public var groupId: String
    public var groupName: String
    public var groupColor: String
    public var groupIcon: String
    public var origin: String
    public var progressText: String
    public var waitingPrompt: String
    public var activeRunId: String?
    public var reasoningEffort: String
    public var permission: String
    public var canDelete: Bool
    public var deleteMode: String
    public var contextPreset: String
    public var networkAccess: Bool?
    public var nativeDesktopConnected: Bool?
    public var nativeDesktopDelivery: String?

    public var id: String { "\(harness):\(sessionId)" }

    public var isRunning: Bool {
        status == "running"
    }

    public var isWaitingInput: Bool {
        status == "waiting_input"
    }

    public var harnessDisplayName: String {
        Self.displayName(for: harness)
    }

    public static func displayName(for harness: String) -> String {
        switch harness.lowercased() {
        case "codex": return "Codex"
        case "openclaw": return "OpenClaw"
        case "copilot": return "Copilot"
        case "antigravity": return "反重力"
        case "muse": return "Muse"
        case "claude": return "Claude Win"
        case "claude-mac": return "Claude Mac"
        case "gemini": return "Gemini"
        default: return harness
        }
    }

    public init(
        harness: String,
        sessionId: String,
        title: String,
        preview: String = "",
        cwd: String = "",
        model: String = "",
        status: String = "idle",
        updatedAtMs: Double = 0,
        pinned: Bool = false,
        sessionKey: String? = nil,
        agentId: String? = nil,
        groupId: String = "",
        groupName: String = "",
        groupColor: String = "",
        groupIcon: String = "",
        origin: String = "",
        progressText: String = "",
        waitingPrompt: String = "",
        activeRunId: String? = nil,
        reasoningEffort: String = "",
        permission: String = "",
        canDelete: Bool = false,
        deleteMode: String = "",
        contextPreset: String = "",
        networkAccess: Bool? = nil,
        nativeDesktopConnected: Bool? = nil,
        nativeDesktopDelivery: String? = nil
    ) {
        self.harness = harness
        self.sessionId = sessionId
        self.title = title
        self.preview = preview
        self.cwd = cwd
        self.model = model
        self.status = status
        self.updatedAtMs = updatedAtMs
        self.pinned = pinned
        self.sessionKey = sessionKey
        self.agentId = agentId
        self.groupId = groupId
        self.groupName = groupName
        self.groupColor = groupColor
        self.groupIcon = groupIcon
        self.origin = origin
        self.progressText = progressText
        self.waitingPrompt = waitingPrompt
        self.activeRunId = activeRunId
        self.reasoningEffort = reasoningEffort
        self.permission = permission
        self.canDelete = canDelete
        self.deleteMode = deleteMode
        self.contextPreset = contextPreset
        self.networkAccess = networkAccess
        self.nativeDesktopConnected = nativeDesktopConnected
        self.nativeDesktopDelivery = nativeDesktopDelivery
    }

    private enum CodingKeys: String, CodingKey {
        case harness, sessionId, title, preview, cwd, model, status, updatedAtMs, pinned
        case sessionKey, agentId, groupId, groupName, groupColor, groupIcon, origin
        case progressText, waitingPrompt, activeRunId, reasoningEffort, permission
        case canDelete, deleteMode, contextPreset, networkAccess, nativeDesktopConnected, nativeDesktopDelivery
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.harness = try c.decode(String.self, forKey: .harness)
        self.sessionId = try c.decode(String.self, forKey: .sessionId)
        self.title = try c.decode(String.self, forKey: .title)
        self.preview = (try? c.decodeIfPresent(String.self, forKey: .preview)) ?? ""
        self.cwd = (try? c.decodeIfPresent(String.self, forKey: .cwd)) ?? ""
        self.model = (try? c.decodeIfPresent(String.self, forKey: .model)) ?? ""
        self.status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "idle"
        self.updatedAtMs = (try? c.decodeIfPresent(Double.self, forKey: .updatedAtMs)) ?? 0
        self.pinned = (try? c.decodeIfPresent(Bool.self, forKey: .pinned)) ?? false
        self.sessionKey = try? c.decodeIfPresent(String.self, forKey: .sessionKey)
        self.agentId = try? c.decodeIfPresent(String.self, forKey: .agentId)
        self.groupId = (try? c.decodeIfPresent(String.self, forKey: .groupId)) ?? ""
        self.groupName = (try? c.decodeIfPresent(String.self, forKey: .groupName)) ?? ""
        self.groupColor = (try? c.decodeIfPresent(String.self, forKey: .groupColor)) ?? ""
        self.groupIcon = (try? c.decodeIfPresent(String.self, forKey: .groupIcon)) ?? ""
        self.origin = (try? c.decodeIfPresent(String.self, forKey: .origin)) ?? ""
        self.progressText = (try? c.decodeIfPresent(String.self, forKey: .progressText)) ?? ""
        self.waitingPrompt = (try? c.decodeIfPresent(String.self, forKey: .waitingPrompt)) ?? ""
        self.activeRunId = try? c.decodeIfPresent(String.self, forKey: .activeRunId)
        self.reasoningEffort = (try? c.decodeIfPresent(String.self, forKey: .reasoningEffort)) ?? ""
        self.permission = (try? c.decodeIfPresent(String.self, forKey: .permission)) ?? ""
        self.canDelete = (try? c.decodeIfPresent(Bool.self, forKey: .canDelete)) ?? false
        self.deleteMode = (try? c.decodeIfPresent(String.self, forKey: .deleteMode)) ?? ""
        self.contextPreset = (try? c.decodeIfPresent(String.self, forKey: .contextPreset)) ?? ""
        self.networkAccess = try? c.decodeIfPresent(Bool.self, forKey: .networkAccess)
        self.nativeDesktopConnected = try? c.decodeIfPresent(Bool.self, forKey: .nativeDesktopConnected)
        self.nativeDesktopDelivery = try? c.decodeIfPresent(String.self, forKey: .nativeDesktopDelivery)
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSessionSummary? {
        let harness = HubJSON.trimmedStr(dict, "harness")
        let sid = HubJSON.trimmedStr(dict, "id", "sessionId")
        guard !harness.isEmpty, !sid.isEmpty else { return nil }
        let title = HubJSON.trimmedStr(dict, "title", "explicitName", default: sid)
        let permission = HubJSON.trimmedStr(dict, "permission", "sandbox", "claudeMode", "agyPermission", "permissionMode")
        let effort = HubJSON.trimmedStr(dict, "reasoningEffort", "thinking")
        let origin = HubJSON.trimmedStr(dict, "origin")
        let deleteMode = HubJSON.trimmedStr(dict, "deleteMode")
        let lowerDeleteMode = deleteMode.lowercased()
        let explicitCanDelete = HubJSON.optBool(dict, "canDelete")
        let resolvedCanDelete: Bool
        if let explicitCanDelete {
            resolvedCanDelete = explicitCanDelete && lowerDeleteMode != "none" && lowerDeleteMode != "disabled"
        } else if !lowerDeleteMode.isEmpty {
            resolvedCanDelete = lowerDeleteMode != "none" && lowerDeleteMode != "disabled"
        } else {
            let lowerOrigin = origin.lowercased()
            let lowerHarness = harness.lowercased()
            resolvedCanDelete = lowerOrigin == "hub" || lowerHarness == "muse" || lowerHarness == "gemini"
        }
        return HubSessionSummary(
            harness: harness,
            sessionId: sid,
            title: title,
            preview: HubJSON.str(dict, "preview"),
            cwd: HubJSON.trimmedStr(dict, "cwd"),
            model: HubJSON.trimmedStr(dict, "model"),
            status: HubJSON.trimmedStr(dict, "status", default: "idle"),
            updatedAtMs: HubJSON.double(dict, "updatedAtMs"),
            pinned: HubJSON.bool(dict, "pinned"),
            sessionKey: HubJSON.optStr(dict, "sessionKey"),
            agentId: HubJSON.optStr(dict, "agentId"),
            groupId: HubJSON.trimmedStr(dict, "groupId"),
            groupName: HubJSON.trimmedStr(dict, "groupName"),
            groupColor: HubJSON.trimmedStr(dict, "groupColor"),
            groupIcon: HubJSON.trimmedStr(dict, "groupIcon"),
            origin: origin,
            progressText: HubJSON.trimmedStr(dict, "progressText"),
            waitingPrompt: HubJSON.trimmedStr(dict, "waitingPrompt", "errorText"),
            activeRunId: HubJSON.optStr(dict, "activeRunId"),
            reasoningEffort: effort,
            permission: permission,
            canDelete: resolvedCanDelete,
            deleteMode: deleteMode,
            contextPreset: HubJSON.trimmedStr(dict, "contextPreset"),
            networkAccess: HubJSON.optBool(dict, "networkAccess"),
            nativeDesktopConnected: HubJSON.optBool(dict, "nativeDesktopConnected"),
            nativeDesktopDelivery: HubJSON.optStr(dict, "nativeDesktopDelivery")
        )
    }
}

public struct HubMessageItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var role: String
    public var text: String
    public var title: String?
    public var status: String
    public var createdAtMs: Double
    public var collapsible: Bool
    public var images: [HubMessageImage]
    public var phase: String
    public var systemContext: Bool
    public var toolName: String?
    public var timestampMs: Double
    public var turnId: String?

    public init(
        id: String,
        role: String,
        text: String,
        title: String? = nil,
        status: String = "completed",
        createdAtMs: Double = 0,
        collapsible: Bool = false,
        images: [HubMessageImage] = [],
        phase: String = "",
        systemContext: Bool = false,
        toolName: String? = nil,
        timestampMs: Double? = nil,
        turnId: String? = nil
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.title = title
        self.status = status
        self.createdAtMs = createdAtMs
        self.collapsible = collapsible
        self.images = images
        self.phase = phase
        self.systemContext = systemContext
        self.toolName = toolName
        self.timestampMs = timestampMs ?? createdAtMs
        self.turnId = turnId
    }

    private enum CodingKeys: String, CodingKey {
        case id, role, text, title, status, createdAtMs, collapsible
        case images, phase, systemContext, toolName, timestampMs, turnId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.role = try c.decode(String.self, forKey: .role)
        self.text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
        self.title = try? c.decodeIfPresent(String.self, forKey: .title)
        self.status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "completed"
        let created = (try? c.decodeIfPresent(Double.self, forKey: .createdAtMs)) ?? 0
        self.createdAtMs = created
        self.collapsible = (try? c.decodeIfPresent(Bool.self, forKey: .collapsible)) ?? false
        self.images = (try? c.decodeIfPresent([HubMessageImage].self, forKey: .images)) ?? []
        self.phase = (try? c.decodeIfPresent(String.self, forKey: .phase)) ?? ""
        self.systemContext = (try? c.decodeIfPresent(Bool.self, forKey: .systemContext)) ?? false
        self.toolName = try? c.decodeIfPresent(String.self, forKey: .toolName)
        self.timestampMs = (try? c.decodeIfPresent(Double.self, forKey: .timestampMs)) ?? created
        self.turnId = try? c.decodeIfPresent(String.self, forKey: .turnId)
    }

    public var roleLabel: String {
        switch role {
        case "user": return "你"
        case "assistant": return phase == "commentary" ? "进展说明" : "助手回复"
        case "reasoning": return "思考过程"
        case "tool":
            if let t = title, !t.isEmpty { return "工具 · \(t)" }
            if let n = toolName, !n.isEmpty { return "工具 · \(n)" }
            return "工具调用"
        case "system": return "系统"
        default: return role
        }
    }

    public static func fromJSON(_ dict: [String: Any], fallbackIndex: Int) -> HubMessageItem? {
        let text = HubJSON.str(dict, "text")
        let role = HubJSON.trimmedStr(dict, "role", default: "assistant")
        let images = HubJSON.dictArray(dict, "images").compactMap(HubMessageImage.fromJSON)
        // Preserve image-only messages and tool rows!
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && images.isEmpty && role != "tool" {
            return nil
        }
        let rawId = HubJSON.trimmedStr(dict, "id", default: "msg-\(fallbackIndex)")
        let ts = HubJSON.double(dict, "createdAtMs", "timestampMs", "ts")
        let title = HubJSON.optStr(dict, "title")
        let toolName = HubJSON.optStr(dict, "toolName", "name", "tool")
        return HubMessageItem(
            id: rawId,
            role: role,
            text: text,
            title: title,
            status: HubJSON.trimmedStr(dict, "status", default: "completed"),
            createdAtMs: ts,
            collapsible: HubJSON.optBool(dict, "collapsible") ?? (role == "reasoning" || role == "tool"),
            images: images,
            phase: HubJSON.trimmedStr(dict, "phase"),
            systemContext: HubJSON.bool(dict, "systemContext", "isSystemContext"),
            toolName: toolName,
            timestampMs: ts,
            turnId: HubJSON.optStr(dict, "turnId")
        )
    }

    public static func fallbackReplyIndices(in messages: [HubMessageItem], isRunning: Bool) -> Set<Int> {
        var fallbackReplies = Set<Int>()
        var turnId: String?
        var hasPrimaryReply = false
        var lastCommentary: Int?

        func finishTurn() {
            if !hasPrimaryReply, let lastCommentary { fallbackReplies.insert(lastCommentary) }
            hasPrimaryReply = false
            lastCommentary = nil
        }

        for (index, item) in messages.enumerated() {
            if Task.isCancelled { return [] }
            if item.systemContext { continue }
            let itemTurnId = item.turnId.flatMap { $0.isEmpty ? nil : $0 }
            let sameTurn = itemTurnId != nil && itemTurnId == turnId
            // Steering messages share the turn ID of the work already in progress.
            if !sameTurn && (item.role == "user" || (itemTurnId != nil && turnId != nil)) {
                finishTurn()
                turnId = nil
            }
            if let itemTurnId { turnId = itemTurnId }
            if item.role == "user" { lastCommentary = nil }
            if item.role == "assistant" {
                if item.phase == "commentary" && item.images.isEmpty {
                    lastCommentary = index
                } else if !item.images.isEmpty || !MarkdownBlockParser.stripProtocolNoise(item.text).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    hasPrimaryReply = true
                }
            }
        }
        if !isRunning { finishTurn() }
        return fallbackReplies
    }
}

/// Keeps a just-sent steering prompt visible until the session transcript catches up.
public struct HubSteeringTranscript: Equatable, Sendable {
    private struct Entry: Equatable, Sendable {
        let prompt: HubMessageItem
        let previousUserIDs: Set<String>
        var canonicalID: String?
    }

    private var entries: [Entry] = []

    public init() {}

    public var isEmpty: Bool { entries.isEmpty }

    public mutating func insert(_ prompt: HubMessageItem, existing: [HubMessageItem]) {
        let userIDs = Set(existing.lazy.filter { $0.role == "user" }.map(\.id))
        entries.append(Entry(prompt: prompt, previousUserIDs: userIDs))
        if entries.count > 32 { entries.removeFirst(entries.count - 32) }
    }

    public mutating func remove(id: String) {
        entries.removeAll { $0.prompt.id == id }
    }

    public mutating func reconcile(with messages: [HubMessageItem]) {
        let visibleIDs = Set(messages.map(\.id))
        var accounted = Set(entries.compactMap(\.canonicalID))
        for index in entries.indices {
            let entry = entries[index]
            if let id = entry.canonicalID, visibleIDs.contains(id) { continue }
            let expected = normalizedText(entry.prompt.text)
            if let match = messages.first(where: {
                $0.role == "user" && !accounted.contains($0.id) && !entry.previousUserIDs.contains($0.id) &&
                    ($0.createdAtMs == 0 || $0.createdAtMs >= entry.prompt.createdAtMs - 2_000) &&
                    normalizedText($0.text) == expected
            }) {
                entries[index].canonicalID = match.id
                accounted.insert(match.id)
            }
        }
    }

    public func messages(merging messages: [HubMessageItem]) -> [HubMessageItem] {
        guard !entries.isEmpty else { return messages }
        let aliases = Dictionary(uniqueKeysWithValues: entries.compactMap { entry in
            entry.canonicalID.map { ($0, entry.prompt.id) }
        })
        let liveIDs = Set(messages.map(\.id))
        let canonical = messages.map { message in
            guard let id = aliases[message.id] else { return message }
            var result = message
            result.id = id
            return result
        }
        // A truncated or older snapshot can still omit a prompt that has already been observed.
        let firstTimestamp = messages.first(where: { $0.createdAtMs > 0 })?.createdAtMs
        let unmatched = entries.filter { entry in
            guard let id = entry.canonicalID else { return true }
            guard !liveIDs.contains(id) else { return false }
            guard let firstTimestamp, entry.prompt.createdAtMs > 0 else {
                return messages.isEmpty
            }
            return firstTimestamp <= entry.prompt.createdAtMs
        }
        return canonical + unmatched.map(\.prompt)
    }

    private func normalizedText(_ text: String) -> String {
        MarkdownBlockParser.stripProtocolNoise(text).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

public struct HubPendingInteraction: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var requestId: String
    public var harness: String
    public var sessionId: String
    public var runId: String
    public var turnId: String
    public var title: String
    public var prompt: String
    public var message: String
    public var kind: String
    public var options: [HubInteractionOption]
    public var actions: [HubInteractionAction]
    public var questions: [HubInteractionQuestion]
    public var formFields: [HubInteractionFormField]
    public var detailsPreview: String
    public var createdAtMs: Double

    public var id: String { requestId }

    private static let nonApprovingActionIds: Set<String> = [
        "decline", "deny", "reject", "cancel", "dismiss",
    ]

    /// Selects the primary non-danger approving action ID for quick-approve controls.
    /// Avoids picking decline/deny actions when backends list them first (e.g. Copilot).
    public var preferredApproveActionId: String {
        let approving = actions.filter { action in
            let style = action.style.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let id = action.id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return style != "danger" && !Self.nonApprovingActionIds.contains(id)
        }
        if let primary = approving.first(where: {
            $0.style.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "primary"
        }) {
            return primary.id
        }
        if let firstApproving = approving.first {
            return firstApproving.id
        }
        return kind == "exit_plan_mode" ? "approve" : "accept"
    }

    public func belongs(to session: HubSessionSummary) -> Bool {
        guard harness.caseInsensitiveCompare(session.harness) == .orderedSame else { return false }
        if !sessionId.isEmpty { return sessionId == session.sessionId || sessionId == session.sessionKey }
        return !runId.isEmpty && runId == session.activeRunId
    }

    public init(
        requestId: String,
        harness: String,
        sessionId: String,
        title: String,
        prompt: String,
        kind: String = "approval",
        options: [HubInteractionOption] = [],
        runId: String = "",
        turnId: String = "",
        message: String? = nil,
        actions: [HubInteractionAction] = [],
        questions: [HubInteractionQuestion] = [],
        formFields: [HubInteractionFormField] = [],
        detailsPreview: String = "",
        createdAtMs: Double = 0
    ) {
        self.requestId = requestId
        self.harness = harness
        self.sessionId = sessionId
        self.runId = runId
        self.turnId = turnId
        self.title = title
        self.prompt = prompt
        self.message = message ?? prompt
        self.kind = kind
        self.options = options
        self.actions = actions
        self.questions = questions
        self.formFields = formFields
        self.detailsPreview = detailsPreview
        self.createdAtMs = createdAtMs
    }

    private enum CodingKeys: String, CodingKey {
        case requestId, harness, sessionId, runId, turnId, title, prompt, message, kind
        case options, actions, questions, formFields, detailsPreview, createdAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.requestId = try c.decode(String.self, forKey: .requestId)
        self.harness = try c.decode(String.self, forKey: .harness)
        self.sessionId = (try? c.decodeIfPresent(String.self, forKey: .sessionId)) ?? ""
        self.runId = (try? c.decodeIfPresent(String.self, forKey: .runId)) ?? ""
        self.turnId = (try? c.decodeIfPresent(String.self, forKey: .turnId)) ?? ""
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        let prompt = (try? c.decodeIfPresent(String.self, forKey: .prompt)) ?? ""
        self.prompt = prompt
        self.message = (try? c.decodeIfPresent(String.self, forKey: .message)) ?? prompt
        self.kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "approval"
        self.options = (try? c.decodeIfPresent([HubInteractionOption].self, forKey: .options)) ?? []
        self.actions = (try? c.decodeIfPresent([HubInteractionAction].self, forKey: .actions)) ?? []
        self.questions = (try? c.decodeIfPresent([HubInteractionQuestion].self, forKey: .questions)) ?? []
        self.formFields = (try? c.decodeIfPresent([HubInteractionFormField].self, forKey: .formFields)) ?? []
        self.detailsPreview = (try? c.decodeIfPresent(String.self, forKey: .detailsPreview)) ?? ""
        self.createdAtMs = (try? c.decodeIfPresent(Double.self, forKey: .createdAtMs)) ?? 0
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubPendingInteraction? {
        let requestId = HubJSON.trimmedStr(dict, "requestId")
        let harness = HubJSON.trimmedStr(dict, "harness")
        guard !requestId.isEmpty, !harness.isEmpty else { return nil }
        let sessionId = HubJSON.trimmedStr(dict, "sessionId")
        let kind = HubJSON.trimmedStr(dict, "kind", default: "approval")
        let title = HubJSON.trimmedStr(dict, "title", default: "\(HubSessionSummary.displayName(for: harness)) 需要你的确认")
        let rawMessage = HubJSON.trimmedStr(dict, "message", "prompt")

        let actions = HubJSON.dictArray(dict, "actions").compactMap(HubInteractionAction.fromJSON)
        let questions = HubJSON.dictArray(dict, "questions").enumerated().map { idx, q in
            HubInteractionQuestion.fromJSON(q, index: idx)
        }
        let formFields = HubInteractionFormField.listFromSchema(HubJSON.dict(dict, "schema"))

        var parsedOptions: [HubInteractionOption] = []
        if let rawOpts = dict["options"] as? [[String: Any]] {
            parsedOptions = rawOpts.enumerated().compactMap { HubInteractionOption.fromJSON($1, index: $0) }
        }
        if parsedOptions.isEmpty, let firstQ = questions.first {
            parsedOptions = firstQ.options
        }

        var prompt = rawMessage
        if prompt.isEmpty, let firstQ = questions.first {
            prompt = firstQ.question.isEmpty ? firstQ.header : firstQ.question
        }

        let detailsPreview = formatDetailsPreview(HubJSON.dict(dict, "details"))

        return HubPendingInteraction(
            requestId: requestId,
            harness: harness,
            sessionId: sessionId,
            title: title,
            prompt: prompt,
            kind: kind,
            options: parsedOptions,
            runId: HubJSON.trimmedStr(dict, "runId"),
            turnId: HubJSON.trimmedStr(dict, "turnId"),
            message: rawMessage.isEmpty ? prompt : rawMessage,
            actions: actions,
            questions: questions,
            formFields: formFields,
            detailsPreview: detailsPreview,
            createdAtMs: HubJSON.double(dict, "createdAtMs")
        )
    }

    private static func formatDetailsPreview(_ details: [String: Any]?) -> String {
        guard let details, !details.isEmpty else { return "" }
        var lines: [String] = []
        if let cmd = HubJSON.optStr(details, "command", "cmd") {
            lines.append("$ \(cmd)")
        }
        if let cwd = HubJSON.optStr(details, "cwd", "workdir") {
            lines.append("工作区：\(cwd)")
        }
        if let filePath = HubJSON.optStr(details, "filePath", "path", "file") {
            lines.append("文件：\(filePath)")
        }
        let files = HubJSON.strArray(details, "files", "paths")
        if !files.isEmpty {
            lines.append("文件：\(files.prefix(6).joined(separator: ", "))")
        }
        if let reason = HubJSON.optStr(details, "reason", "description") {
            lines.append("说明：\(reason)")
        }
        if let patch = HubJSON.optStr(details, "patch", "diff", "plan") {
            let trimmed = patch.count > 1200 ? String(patch.prefix(1200)) + "\n…" : patch
            lines.append(trimmed)
        }
        if lines.isEmpty,
           let data = try? JSONSerialization.data(withJSONObject: details, options: [.sortedKeys]),
           let text = String(data: data, encoding: .utf8) {
            return text.count > 800 ? String(text.prefix(800)) + "…" : text
        }
        return lines.joined(separator: "\n")
    }
}

public struct HubWorkspaceOption: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public var name: String
    public var path: String

    public init(name: String, path: String) {
        self.name = name
        self.path = path
    }

    public static func fromAny(_ raw: Any) -> HubWorkspaceOption? {
        if let str = raw as? String {
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            let last = (trimmed as NSString).lastPathComponent
            return HubWorkspaceOption(name: last.isEmpty ? trimmed : last, path: trimmed)
        }
        if let dict = raw as? [String: Any] {
            let path = HubJSON.trimmedStr(dict, "path", "cwd", "id")
            guard !path.isEmpty else { return nil }
            let rawName = HubJSON.trimmedStr(dict, "name", "label")
            let fallback = (path as NSString).lastPathComponent
            return HubWorkspaceOption(name: rawName.isEmpty ? (fallback.isEmpty ? path : fallback) : rawName, path: path)
        }
        return nil
    }
}

public struct HubQuickCommand: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var prompt: String
    public var scope: String
    public var cwd: String
    public var harness: String
    public var updatedAtMs: Double

    public init(
        id: String,
        label: String,
        prompt: String,
        scope: String = "global",
        cwd: String = "",
        harness: String = "",
        updatedAtMs: Double = 0
    ) {
        self.id = id
        self.label = label
        self.prompt = prompt
        self.scope = scope
        self.cwd = cwd
        self.harness = harness
        self.updatedAtMs = updatedAtMs
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, prompt, scope, cwd, harness, updatedAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.label = try c.decode(String.self, forKey: .label)
        self.prompt = try c.decode(String.self, forKey: .prompt)
        self.scope = (try? c.decodeIfPresent(String.self, forKey: .scope)) ?? "global"
        self.cwd = (try? c.decodeIfPresent(String.self, forKey: .cwd)) ?? ""
        self.harness = (try? c.decodeIfPresent(String.self, forKey: .harness)) ?? ""
        self.updatedAtMs = (try? c.decodeIfPresent(Double.self, forKey: .updatedAtMs)) ?? 0
    }

    public static func fromJSON(_ dict: [String: Any], index: Int) -> HubQuickCommand? {
        let prompt = HubJSON.trimmedStr(dict, "prompt", "command")
        guard !prompt.isEmpty else { return nil }
        let label = HubJSON.trimmedStr(dict, "label", "title", "name", default: String(prompt.prefix(18)))
        let id = HubJSON.trimmedStr(dict, "id", default: "qc-\(index)")
        return HubQuickCommand(
            id: id,
            label: label,
            prompt: prompt,
            scope: HubJSON.trimmedStr(dict, "scope", default: "global"),
            cwd: HubJSON.trimmedStr(dict, "cwd"),
            harness: HubJSON.trimmedStr(dict, "harness"),
            updatedAtMs: HubJSON.double(dict, "updatedAtMs", "createdAtMs")
        )
    }
}

public struct HubBootstrapPayload: Sendable {
    public var sessions: [HubSessionSummary]
    public var workspaces: [HubWorkspaceOption]
    public var codexProjects: [HubWorkspaceOption]
    public var modelsByHarness: [String: [String]]
    public var models: [String: [HubModelOption]]
    public var capabilities: [String: HubHarnessDescriptor]
    public var openclawAgents: [HubOpenClawAgent]
    public var groups: [HubSessionGroup]
    public var groupColors: [HubGroupColor]
    public var overview: HubOverviewSnapshot?
    public var subscriptions: HubSubscriptionsSnapshot?
    public var activeRunsCount: Int
    public var pendingInteractions: [HubPendingInteraction]

    public init(
        sessions: [HubSessionSummary] = [],
        workspaces: [HubWorkspaceOption] = [],
        codexProjects: [HubWorkspaceOption] = [],
        modelsByHarness: [String: [String]] = [:],
        models: [String: [HubModelOption]] = [:],
        capabilities: [String: HubHarnessDescriptor] = [:],
        openclawAgents: [HubOpenClawAgent] = [],
        groups: [HubSessionGroup] = [],
        groupColors: [HubGroupColor] = HubGroupColor.defaults,
        overview: HubOverviewSnapshot? = nil,
        subscriptions: HubSubscriptionsSnapshot? = nil,
        activeRunsCount: Int = 0,
        pendingInteractions: [HubPendingInteraction] = []
    ) {
        self.sessions = sessions
        self.workspaces = workspaces
        self.codexProjects = codexProjects
        self.modelsByHarness = modelsByHarness
        self.models = models
        self.capabilities = capabilities
        self.openclawAgents = openclawAgents
        self.groups = groups
        self.groupColors = groupColors
        self.overview = overview
        self.subscriptions = subscriptions
        self.activeRunsCount = activeRunsCount
        self.pendingInteractions = pendingInteractions
    }
}

public struct HubSessionDetailPayload: Codable, Equatable, Sendable {
    public var session: HubSessionSummary
    public var messages: [HubMessageItem]
    public var totalMessageCount: Int
    public var hasMoreMessages: Bool
    public var artifacts: [HubSessionArtifact]
    public var links: [HubSessionLink]
    public var incomingLinks: [HubSessionLink]
    public var outgoingLinks: [HubSessionLink]
    public var canReply: Bool
    public var canInterrupt: Bool
    public var canSteer: Bool
    public var activeTurnId: String?
    public var activeRunId: String?
    public var terminalTurnId: String?
    public var liveRunActive: Bool
    public var liveAssistantText: String
    public var liveReasoningText: String
    public var desktopSyncText: String
    public var externalUrl: String
    public var copilotAppUrl: String
    public var pendingInteractions: [HubPendingInteraction]

    public init(
        session: HubSessionSummary,
        messages: [HubMessageItem],
        totalMessageCount: Int = 0,
        hasMoreMessages: Bool = false,
        artifacts: [HubSessionArtifact] = [],
        links: [HubSessionLink] = [],
        incomingLinks: [HubSessionLink] = [],
        outgoingLinks: [HubSessionLink] = [],
        canReply: Bool = true,
        canInterrupt: Bool = false,
        canSteer: Bool = false,
        activeTurnId: String? = nil,
        activeRunId: String? = nil,
        terminalTurnId: String? = nil,
        liveRunActive: Bool = false,
        liveAssistantText: String = "",
        liveReasoningText: String = "",
        desktopSyncText: String = "",
        externalUrl: String = "",
        copilotAppUrl: String = "",
        pendingInteractions: [HubPendingInteraction] = []
    ) {
        self.session = session
        self.messages = messages
        self.totalMessageCount = max(totalMessageCount, messages.count)
        self.hasMoreMessages = hasMoreMessages
        self.artifacts = artifacts
        self.links = links
        self.incomingLinks = incomingLinks
        self.outgoingLinks = outgoingLinks
        self.canReply = canReply
        self.canInterrupt = canInterrupt
        self.canSteer = canSteer
        self.activeTurnId = activeTurnId
        self.activeRunId = activeRunId
        self.terminalTurnId = terminalTurnId
        self.liveRunActive = liveRunActive
        self.liveAssistantText = liveAssistantText
        self.liveReasoningText = liveReasoningText
        self.desktopSyncText = desktopSyncText
        self.externalUrl = externalUrl
        self.copilotAppUrl = copilotAppUrl
        self.pendingInteractions = pendingInteractions
    }

    private enum CodingKeys: String, CodingKey {
        case session, messages, totalMessageCount, hasMoreMessages
        case artifacts, links, incomingLinks, outgoingLinks
        case canReply, canInterrupt, canSteer, activeTurnId, activeRunId, terminalTurnId
        case liveRunActive, liveAssistantText, liveReasoningText
        case desktopSyncText, externalUrl, copilotAppUrl, pendingInteractions
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedSession = try c.decode(HubSessionSummary.self, forKey: .session)
        let decodedMessages = (try? c.decodeIfPresent([HubMessageItem].self, forKey: .messages)) ?? []
        self.session = decodedSession
        self.messages = decodedMessages
        let decodedTotal = (try? c.decodeIfPresent(Int.self, forKey: .totalMessageCount)) ?? 0
        self.totalMessageCount = max(decodedTotal, decodedMessages.count)
        self.hasMoreMessages = (try? c.decodeIfPresent(Bool.self, forKey: .hasMoreMessages)) ?? false
        self.artifacts = (try? c.decodeIfPresent([HubSessionArtifact].self, forKey: .artifacts)) ?? []
        self.links = (try? c.decodeIfPresent([HubSessionLink].self, forKey: .links)) ?? []
        self.incomingLinks = (try? c.decodeIfPresent([HubSessionLink].self, forKey: .incomingLinks)) ?? []
        self.outgoingLinks = (try? c.decodeIfPresent([HubSessionLink].self, forKey: .outgoingLinks)) ?? []
        self.canReply = (try? c.decodeIfPresent(Bool.self, forKey: .canReply)) ?? true
        self.canInterrupt = (try? c.decodeIfPresent(Bool.self, forKey: .canInterrupt)) ?? false
        self.canSteer = (try? c.decodeIfPresent(Bool.self, forKey: .canSteer)) ?? false
        self.activeTurnId = try? c.decodeIfPresent(String.self, forKey: .activeTurnId)
        self.activeRunId = try? c.decodeIfPresent(String.self, forKey: .activeRunId)
        self.terminalTurnId = try? c.decodeIfPresent(String.self, forKey: .terminalTurnId)
        self.liveRunActive = (try? c.decodeIfPresent(Bool.self, forKey: .liveRunActive)) ?? false
        self.liveAssistantText = (try? c.decodeIfPresent(String.self, forKey: .liveAssistantText)) ?? ""
        self.liveReasoningText = (try? c.decodeIfPresent(String.self, forKey: .liveReasoningText)) ?? ""
        self.desktopSyncText = (try? c.decodeIfPresent(String.self, forKey: .desktopSyncText)) ?? ""
        self.externalUrl = (try? c.decodeIfPresent(String.self, forKey: .externalUrl)) ?? ""
        self.copilotAppUrl = (try? c.decodeIfPresent(String.self, forKey: .copilotAppUrl)) ?? ""
        self.pendingInteractions = (try? c.decodeIfPresent([HubPendingInteraction].self, forKey: .pendingInteractions)) ?? []
    }
}

// MARK: - Typed Request / Response & Error Models

public struct HubAuthStatus: Equatable, Sendable {
    public var authenticated: Bool
    public var username: String?
    public var defaultUsername: String?

    public init(authenticated: Bool, username: String? = nil, defaultUsername: String? = nil) {
        self.authenticated = authenticated
        self.username = username
        self.defaultUsername = defaultUsername
    }
}

public struct HubSendTurnRequest: Equatable, Sendable {
    public var sessionId: String?
    public var sessionKey: String?
    public var agentId: String?
    public var cwd: String?
    public var projectId: String?
    public var title: String?
    public var model: String?
    public var reasoningEffort: String?
    public var thinking: String?
    public var permission: String?
    public var sandbox: String?
    public var claudeMode: String?
    public var permissionMode: String?
    public var agyPermission: String?
    public var agyMode: String?
    public var copilotMode: String?
    public var collaborationMode: String?
    public var museMode: String?
    public var contextPreset: String?
    public var deliverChannel: String?
    public var networkAccess: Bool?
    public var expectedTurnId: String?
    public var steer: Bool
    public var images: [HubImageUploadItem]
    public var prompt: String

    public init(
        sessionId: String? = nil,
        sessionKey: String? = nil,
        agentId: String? = nil,
        cwd: String? = nil,
        projectId: String? = nil,
        title: String? = nil,
        model: String? = nil,
        reasoningEffort: String? = nil,
        thinking: String? = nil,
        permission: String? = nil,
        sandbox: String? = nil,
        claudeMode: String? = nil,
        permissionMode: String? = nil,
        agyPermission: String? = nil,
        agyMode: String? = nil,
        copilotMode: String? = nil,
        collaborationMode: String? = nil,
        museMode: String? = nil,
        contextPreset: String? = nil,
        deliverChannel: String? = nil,
        networkAccess: Bool? = nil,
        expectedTurnId: String? = nil,
        steer: Bool = false,
        images: [HubImageUploadItem] = [],
        prompt: String
    ) {
        self.sessionId = sessionId
        self.sessionKey = sessionKey
        self.agentId = agentId
        self.cwd = cwd
        self.projectId = projectId
        self.title = title
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.thinking = thinking
        self.permission = permission
        self.sandbox = sandbox
        self.claudeMode = claudeMode
        self.permissionMode = permissionMode
        self.agyPermission = agyPermission
        self.agyMode = agyMode
        self.copilotMode = copilotMode
        self.collaborationMode = collaborationMode
        self.museMode = museMode
        self.contextPreset = contextPreset
        self.deliverChannel = deliverChannel
        self.networkAccess = networkAccess
        self.expectedTurnId = expectedTurnId
        self.steer = steer
        self.images = images
        self.prompt = prompt
    }

    public func toJSON() -> [String: Any] {
        var body: [String: Any] = ["prompt": prompt]
        if let v = sessionId, !v.isEmpty { body["sessionId"] = v }
        if let v = sessionKey, !v.isEmpty { body["sessionKey"] = v }
        if let v = agentId, !v.isEmpty { body["agentId"] = v }
        if let v = cwd, !v.isEmpty { body["cwd"] = v }
        if let v = projectId, !v.isEmpty { body["projectId"] = v }
        if let v = title, !v.isEmpty { body["title"] = v }
        if let v = model, !v.isEmpty { body["model"] = v }
        if let v = reasoningEffort, !v.isEmpty { body["reasoningEffort"] = v }
        if let v = thinking, !v.isEmpty { body["thinking"] = v }
        if let v = permission, !v.isEmpty { body["permission"] = v }
        if let v = sandbox, !v.isEmpty { body["sandbox"] = v }
        if let v = claudeMode, !v.isEmpty { body["claudeMode"] = v }
        if let v = permissionMode, !v.isEmpty { body["permissionMode"] = v }
        if let v = agyPermission, !v.isEmpty { body["agyPermission"] = v }
        if let v = agyMode, !v.isEmpty { body["agyMode"] = v }
        if let v = copilotMode, !v.isEmpty { body["copilotMode"] = v }
        if let v = collaborationMode, !v.isEmpty { body["collaborationMode"] = v }
        if let v = museMode, !v.isEmpty { body["museMode"] = v }
        if let v = contextPreset, !v.isEmpty { body["contextPreset"] = v }
        if let v = deliverChannel, !v.isEmpty { body["deliverChannel"] = v }
        if let v = networkAccess { body["networkAccess"] = v }
        if let v = expectedTurnId, !v.isEmpty { body["expectedTurnId"] = v }
        if steer { body["steer"] = true }
        if !images.isEmpty {
            body["images"] = images.map { $0.toRequestJSON() }
        }
        return body
    }
}

public struct HubSendTurnResponse: Equatable, Sendable {
    public var sessionId: String
    public var sessionKey: String?
    public var runId: String?
    public var turnId: String?
    public var status: String
    public var steered: Bool
    public var queued: Bool
    public var delivery: String?
    public var canSteer: Bool?
    public var externalUrl: String?
    public var artifactUrl: String?
    public var steeringConfirmed: Bool { steered && !queued && delivery != "held" && delivery != "pending" && delivery != "queued" }

    public init(
        sessionId: String,
        sessionKey: String? = nil,
        runId: String? = nil,
        turnId: String? = nil,
        status: String = "running",
        steered: Bool = false,
        queued: Bool = false,
        delivery: String? = nil,
        canSteer: Bool? = nil,
        externalUrl: String? = nil,
        artifactUrl: String? = nil
    ) {
        self.sessionId = sessionId
        self.sessionKey = sessionKey
        self.runId = runId
        self.turnId = turnId
        self.status = status
        self.steered = steered
        self.queued = queued
        self.delivery = delivery
        self.canSteer = canSteer
        self.externalUrl = externalUrl
        self.artifactUrl = artifactUrl
    }
}

public struct AssistantTurnOverrides: Codable, Equatable, Sendable {
    public var harness: String?
    public var projectCwd: String?
    public var projectId: String?
    public var agentId: String?
    public var model: String?
    public var reasoningEffort: String?
    public var mode: String?
    public var permission: String?
    public var handoffPrompt: String?
    public var reason: String?

    public init(
        harness: String? = nil,
        projectCwd: String? = nil,
        projectId: String? = nil,
        agentId: String? = nil,
        model: String? = nil,
        reasoningEffort: String? = nil,
        mode: String? = nil,
        permission: String? = nil,
        handoffPrompt: String? = nil,
        reason: String? = nil
    ) {
        self.harness = harness
        self.projectCwd = projectCwd
        self.projectId = projectId
        self.agentId = agentId
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.mode = mode
        self.permission = permission
        self.handoffPrompt = handoffPrompt
        self.reason = reason
    }

    public func toJSON() -> [String: Any] {
        var out: [String: Any] = [:]
        if let v = harness, !v.isEmpty { out["harness"] = v }
        if let v = projectCwd, !v.isEmpty { out["projectCwd"] = v }
        if let v = projectId, !v.isEmpty { out["projectId"] = v }
        if let v = agentId, !v.isEmpty { out["agentId"] = v }
        if let v = model, !v.isEmpty { out["model"] = v }
        if let v = reasoningEffort, !v.isEmpty { out["reasoningEffort"] = v }
        if let v = mode, !v.isEmpty { out["mode"] = v }
        if let v = permission, !v.isEmpty { out["permission"] = v }
        if let v = handoffPrompt, !v.isEmpty { out["handoffPrompt"] = v }
        if let v = reason, !v.isEmpty { out["reason"] = v }
        return out
    }
}

public struct HubKBAttemptInput: Codable, Equatable, Sendable {
    public var problemId: String
    public var attemptId: String
    public var action: String
    public var artifactKind: String
    public var artifactRef: String
    public var rationale: String
    public var predicted: String
    public var observedStatus: String
    public var observed: String
    public var harness: String
    public var problem: String?
    public var domain: String?
    public var scope: String?
    public var transferMode: String?
    public var fixedTargets: [String]
    public var missedTargets: [String]
    public var evidence: String?
    public var model: String?
    public var installState: String?

    public init(
        problemId: String,
        attemptId: String,
        action: String,
        artifactKind: String,
        artifactRef: String,
        rationale: String,
        predicted: String,
        observedStatus: String,
        observed: String,
        harness: String = "codex",
        problem: String? = nil,
        domain: String? = nil,
        scope: String? = nil,
        transferMode: String? = nil,
        fixedTargets: [String] = [],
        missedTargets: [String] = [],
        evidence: String? = nil,
        model: String? = nil,
        installState: String? = nil
    ) {
        self.problemId = problemId
        self.attemptId = attemptId
        self.action = action
        self.artifactKind = artifactKind
        self.artifactRef = artifactRef
        self.rationale = rationale
        self.predicted = predicted
        self.observedStatus = observedStatus
        self.observed = observed
        self.harness = harness
        self.problem = problem
        self.domain = domain
        self.scope = scope
        self.transferMode = transferMode
        self.fixedTargets = fixedTargets
        self.missedTargets = missedTargets
        self.evidence = evidence
        self.model = model
        self.installState = installState
    }

    public func toJSON() -> [String: Any] {
        var body: [String: Any] = [
            "problemId": problemId,
            "attemptId": attemptId,
            "action": action,
            "artifactKind": artifactKind,
            "artifactRef": artifactRef,
            "rationale": rationale,
            "predicted": predicted,
            "observedStatus": observedStatus,
            "observed": observed,
            "harness": harness,
        ]
        if let v = problem, !v.isEmpty { body["problem"] = v }
        if let v = domain, !v.isEmpty { body["domain"] = v }
        if let v = scope, !v.isEmpty { body["scope"] = v }
        if let v = transferMode, !v.isEmpty { body["transferMode"] = v }
        if !fixedTargets.isEmpty { body["fixedTargets"] = fixedTargets }
        if !missedTargets.isEmpty { body["missedTargets"] = missedTargets }
        if let v = evidence, !v.isEmpty { body["evidence"] = v }
        if let v = model, !v.isEmpty { body["model"] = v }
        if let v = installState, !v.isEmpty { body["installState"] = v }
        return body
    }
}

public struct HubKBAttemptVerifyInput: Codable, Equatable, Sendable {
    public var observedStatus: String
    public var observed: String
    public var harness: String
    public var fixedTargets: [String]
    public var missedTargets: [String]?
    public var clearMissed: Bool
    public var evidence: String?
    public var installState: String?
    public var model: String?
    public var decision: String?
    public var source: String?

    public init(
        observedStatus: String,
        observed: String,
        harness: String = "codex",
        fixedTargets: [String] = [],
        missedTargets: [String]? = nil,
        clearMissed: Bool = false,
        evidence: String? = nil,
        installState: String? = nil,
        model: String? = nil,
        decision: String? = nil,
        source: String? = nil
    ) {
        self.observedStatus = observedStatus
        self.observed = observed
        self.harness = harness
        self.fixedTargets = fixedTargets
        self.missedTargets = missedTargets
        self.clearMissed = clearMissed
        self.evidence = evidence
        self.installState = installState
        self.model = model
        self.decision = decision
        self.source = source
    }

    public func toJSON() -> [String: Any] {
        var body: [String: Any] = [
            "observedStatus": observedStatus,
            "observed": observed,
            "harness": harness,
            "clearMissed": clearMissed,
        ]
        if !fixedTargets.isEmpty { body["fixedTargets"] = fixedTargets }
        if let missed = missedTargets { body["missedTargets"] = missed }
        if let v = evidence, !v.isEmpty { body["evidence"] = v }
        if let v = installState, !v.isEmpty { body["installState"] = v }
        if let v = model, !v.isEmpty { body["model"] = v }
        if let v = decision, !v.isEmpty { body["decision"] = v }
        if let v = source, !v.isEmpty { body["source"] = v }
        return body
    }

    public static func resolveVerifyMissedTargets(
        clearMissed: Bool,
        missedTargetsText: String,
        initialMissedTargetsText: String
    ) -> (clearMissed: Bool, missedTargets: [String]?) {
        let trimmedMissed = missedTargetsText.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedInitial = initialMissedTargetsText.trimmingCharacters(in: .whitespacesAndNewlines)
        if clearMissed || (trimmedMissed.isEmpty && !trimmedInitial.isEmpty) {
            return (true, nil)
        }
        if trimmedMissed == trimmedInitial {
            return (false, nil)
        }
        let parsed = trimmedMissed
            .replacingOccurrences(of: "，", with: ",")
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return (false, parsed)
    }
}

public enum HubAPIError: LocalizedError, Equatable, Sendable {
    case invalidEndpoint
    case unauthorized
    case busy(activeTurnId: String?, message: String)
    case maintenanceDraining(retryAfterSec: Int, message: String)
    case httpStatus(Int, String)

    public var errorDescription: String? {
        switch self {
        case .invalidEndpoint:
            return "无效的 NAS Harness Hub 服务器地址"
        case .unauthorized:
            return "登录态未生效或已过期，请在设置中配置 NAS 登录密码"
        case let .busy(_, message):
            return message.isEmpty ? "当前会话正在执行中，请稍候或使用引导" : message
        case let .maintenanceDraining(retryAfterSec, message):
            if !message.isEmpty { return message }
            return retryAfterSec > 0
                ? "Harness Hub 正在维护排空中，请约 \(retryAfterSec) 秒后重试"
                : "Harness Hub 正在维护排空中，请稍后重试"
        case let .httpStatus(code, message):
            return message.isEmpty ? "请求失败 (HTTP \(code))" : message
        }
    }
}

// MARK: - Complete Native REST Client

/// Pure native REST client connecting to the Harness Hub server (/api/*).
public actor HubAPIClient {
    private static let pathAllowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
    private let session: URLSession
    private let sseSession: URLSession

    public init(session: URLSession? = nil, sseSession: URLSession? = nil) {
        if let session {
            self.session = session
        } else {
            let cfg = URLSessionConfiguration.default
            cfg.httpCookieAcceptPolicy = .always
            cfg.httpShouldSetCookies = true
            cfg.httpCookieStorage = .shared
            cfg.httpMaximumConnectionsPerHost = 12
            cfg.timeoutIntervalForRequest = 20
            cfg.timeoutIntervalForResource = 120
            self.session = URLSession(configuration: cfg)
        }
        if let sseSession {
            self.sseSession = sseSession
        } else if let session {
            self.sseSession = session
        } else {
            let sseCfg = URLSessionConfiguration.default
            sseCfg.httpCookieAcceptPolicy = .always
            sseCfg.httpShouldSetCookies = true
            sseCfg.httpCookieStorage = .shared
            sseCfg.httpMaximumConnectionsPerHost = 6
            sseCfg.timeoutIntervalForRequest = 60
            sseCfg.timeoutIntervalForResource = 0
            self.sseSession = URLSession(configuration: sseCfg)
        }
    }

    public var urlSession: URLSession {
        session
    }

    public var sseURLSession: URLSession {
        sseSession
    }

    public nonisolated static func isCancellation(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        let networkError = error as NSError
        return networkError.domain == NSURLErrorDomain && networkError.code == NSURLErrorCancelled
    }

    // MARK: Auth

    public func fetchAuthStatus(endpoint: HubEndpoint) async throws -> HubAuthStatus {
        let data = try await performGET(endpoint: endpoint, path: "/api/auth/status", allow401: true)
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubAuthStatus(
            authenticated: HubJSON.bool(obj, "authenticated"),
            username: HubJSON.optStr(obj, "username"),
            defaultUsername: HubJSON.optStr(obj, "defaultUsername")
        )
    }

    public func checkAuthStatus(endpoint: HubEndpoint) async throws -> (authenticated: Bool, username: String?, defaultUsername: String?) {
        let status = try await fetchAuthStatus(endpoint: endpoint)
        return (status.authenticated, status.username, status.defaultUsername)
    }

    public func logout(endpoint: HubEndpoint) async throws {
        _ = try await performJSON(endpoint: endpoint, method: "POST", path: "/api/auth/logout", body: [:], timeout: 10)
        if let baseURL = endpoint.baseURL {
            for storage in [session.configuration.httpCookieStorage, HTTPCookieStorage.shared].compactMap({ $0 }) {
                for cookie in storage.cookies(for: baseURL) ?? [] {
                    storage.deleteCookie(cookie)
                }
            }
        }
    }

    // MARK: SSE Focus

    public func setEventFocus(
        endpoint: HubEndpoint, clientId: String, harness: String, sessionId: String, revision: Int? = nil
    ) async throws {
        guard !clientId.isEmpty else { return }
        var body: [String: Any] = ["clientId": clientId, "harness": harness, "sessionId": sessionId]
        if let revision { body["revision"] = revision }
        _ = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/events/focus",
            body: body,
            timeout: 10
        )
    }

    // MARK: Bootstrap & Sessions

    public func fetchBootstrap(endpoint: HubEndpoint, fresh: Bool = false) async throws -> HubBootstrapPayload {
        let path = fresh ? "/api/bootstrap?fresh=1" : "/api/bootstrap"
        let data = try await performGET(endpoint: endpoint, path: path, timeout: 25)
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return HubBootstrapPayload()
        }
        let sessions = HubJSON.dictArray(obj, "sessions").compactMap(HubSessionSummary.fromJSON)
        let overviewDict = HubJSON.dict(obj, "overview")
        let overview = overviewDict.map(HubOverviewSnapshot.fromJSON)
        let subsDict = HubJSON.dict(obj, "subscriptions") ?? overviewDict.flatMap { HubJSON.dict($0, "subscriptions") }
        let subscriptions = subsDict.map(HubSubscriptionsSnapshot.fromJSON)

        let rawWorkspaces = (obj["workspaces"] as? [Any]) ?? (overviewDict?["workspaces"] as? [Any]) ?? []
        var seenPaths = Set<String>()
        let workspaces = rawWorkspaces.compactMap(HubWorkspaceOption.fromAny).filter {
            seenPaths.insert($0.path).inserted
        }
        let codexProjects = ((obj["codexProjects"] as? [Any]) ?? []).compactMap(HubWorkspaceOption.fromAny)

        var capabilities: [String: HubHarnessDescriptor] = [:]
        if let capMap = HubJSON.dict(obj, "capabilities") {
            for (h, raw) in capMap {
                if let d = raw as? [String: Any] {
                    capabilities[h] = HubHarnessDescriptor.fromJSON(harness: h, dict: d)
                }
            }
        }
        for h in HubHarnessDescriptor.allHarnessIds where capabilities[h] == nil {
            capabilities[h] = HubHarnessDescriptor.defaultDescriptor(for: h)
        }

        var models: [String: [HubModelOption]] = [:]
        var modelsByHarness: [String: [String]] = [:]
        if let modelsDict = HubJSON.dict(obj, "models") {
            for (harness, rawArr) in modelsDict {
                if let list = rawArr as? [Any] {
                    let parsed = list.compactMap(HubModelOption.fromAny)
                    if !parsed.isEmpty {
                        let merged = HubUnifiedModelCatalog.mergeOptionLists(
                            primary: parsed,
                            secondary: capabilities[harness]?.models ?? [],
                            harness: harness
                        )
                        models[harness] = merged
                        modelsByHarness[harness] = merged.map(\.id)
                    }
                }
            }
        }
        for (h, desc) in capabilities {
            if !desc.models.isEmpty {
                let merged = HubUnifiedModelCatalog.mergeOptionLists(
                    primary: models[h] ?? [],
                    secondary: desc.models,
                    harness: h
                )
                models[h] = merged
                modelsByHarness[h] = merged.map(\.id)
            }
        }
        if let overviewModels = overview?.models, !overviewModels.isEmpty {
            if models["copilot"]?.isEmpty ?? true {
                let mergedCopilot = HubUnifiedModelCatalog.mergeOptionLists(
                    primary: models["copilot"] ?? [],
                    secondary: overviewModels,
                    harness: "copilot"
                )
                models["copilot"] = mergedCopilot
                modelsByHarness["copilot"] = mergedCopilot.map(\.id)
            }
            if modelsByHarness.isEmpty {
                models["all"] = overviewModels
                modelsByHarness["all"] = overviewModels.map(\.id)
            }
        }

        let openclawAgents = HubJSON.dictArray(obj, "openclawAgents").compactMap(HubOpenClawAgent.fromJSON)
        let groups = HubJSON.dictArray(obj, "groups").compactMap(HubSessionGroup.fromJSON)
        let parsedColors = HubJSON.dictArray(obj, "groupColors").compactMap(HubGroupColor.fromJSON)
        let groupColors = parsedColors.isEmpty ? HubGroupColor.defaults : parsedColors
        let pending = HubJSON.dictArray(obj, "pendingInteractions").compactMap(HubPendingInteraction.fromJSON)
        let activeRunsCount = (obj["activeRuns"] as? [Any])?.count ?? overview?.activeRunsCount ?? 0

        return HubBootstrapPayload(
            sessions: sessions,
            workspaces: workspaces,
            codexProjects: codexProjects,
            modelsByHarness: modelsByHarness,
            models: models,
            capabilities: capabilities,
            openclawAgents: openclawAgents,
            groups: groups,
            groupColors: groupColors,
            overview: overview,
            subscriptions: subscriptions,
            activeRunsCount: activeRunsCount,
            pendingInteractions: pending
        )
    }

    public func fetchSessions(
        endpoint: HubEndpoint,
        harness: String = "all",
        search: String = "",
        fresh: Bool = false,
        limit: Int = 120
    ) async throws -> [HubSessionSummary] {
        var items = [
            URLQueryItem(name: "harness", value: harness),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        if !search.isEmpty { items.append(URLQueryItem(name: "search", value: search)) }
        if fresh { items.append(URLQueryItem(name: "fresh", value: "1")) }
        let url = try buildURL(endpoint: endpoint, path: "/api/sessions", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
        return HubJSON.dictArray(obj, "sessions").compactMap(HubSessionSummary.fromJSON)
    }

    public func fetchSessionDetail(
        endpoint: HubEndpoint,
        harness: String,
        sessionId: String,
        limit: Int? = nil,
        fresh: Bool = false
    ) async throws -> HubSessionDetailPayload {
        let encH = try encodePathSegment(harness)
        let encS = try encodePathSegment(sessionId)
        var items: [URLQueryItem] = []
        if let limit {
            items.append(URLQueryItem(name: "limit", value: limit <= 0 ? "all" : String(limit)))
        }
        if fresh {
            items.append(URLQueryItem(name: "fresh", value: "1"))
        }
        let url = try buildURL(endpoint: endpoint, path: "/api/sessions/\(encH)/\(encS)", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw HubAPIError.httpStatus(500, "会话详情解析失败")
        }
        let sessionDict = HubJSON.dict(obj, "session") ?? ["harness": harness, "id": sessionId]
        let summary = HubSessionSummary.fromJSON(sessionDict)
            ?? HubSessionSummary(harness: harness, sessionId: sessionId, title: sessionId)
        let messages = HubJSON.dictArray(obj, "messages").enumerated().compactMap { idx, item in
            HubMessageItem.fromJSON(item, fallbackIndex: idx)
        }
        let artifacts = HubJSON.dictArray(obj, "artifacts").enumerated().compactMap { idx, item in
            HubSessionArtifact.fromJSON(item, fallbackIndex: idx)
        }
        let linksBundle = HubSessionLinksBundle.fromJSON(obj)
        let liveRunObj = HubJSON.dict(obj, "liveRun")
        let liveRunStatus = liveRunObj.flatMap { HubJSON.optStr($0, "status") }?.lowercased() ?? ""
        let liveRunIsRunning =
            liveRunStatus == "running"
            || liveRunStatus == "waiting_input"
            || (liveRunObj != nil && liveRunStatus.isEmpty && (summary.isRunning || summary.isWaitingInput))
        let activeRunId = HubJSON.optStr(obj, "activeRunId")
            ?? (liveRunIsRunning ? liveRunObj.flatMap { HubJSON.optStr($0, "runId", "id") } : nil)
            ?? summary.activeRunId
        let liveRunActive = liveRunIsRunning || summary.isRunning || summary.isWaitingInput
        let liveAssistantText = liveRunIsRunning ? (liveRunObj.map { HubJSON.str($0, "assistantText", "text") } ?? "") : ""
        let liveReasoningText = liveRunIsRunning ? (liveRunObj.map { HubJSON.str($0, "reasoningText", "reasoning") } ?? "") : ""
        let desktopSyncText: String
        if let ds = HubJSON.dict(obj, "desktopSync") ?? HubJSON.dict(sessionDict, "desktopSync") {
            desktopSyncText = HubJSON.trimmedStr(ds, "summary", "message", "status")
        } else {
            desktopSyncText = HubJSON.trimmedStr(obj, "desktopSyncText")
        }
        let externalUrl = HubJSON.trimmedStr(obj, "externalUrl", "artifactUrl", "museUrl",
                                             default: HubJSON.trimmedStr(sessionDict, "externalUrl", "artifactUrl", "museUrl"))
        let copilotAppUrl = HubJSON.trimmedStr(obj, "copilotAppUrl",
                                               default: HubJSON.trimmedStr(sessionDict, "copilotAppUrl"))
        let pendingInteractions = HubJSON.dictArray(obj, "pendingInteractions").compactMap(HubPendingInteraction.fromJSON)
        let canReply = HubJSON.bool(obj, "canReply", default: true)
        let activeTurnId = HubJSON.optStr(obj, "activeTurnId")
            ?? (liveRunIsRunning ? liveRunObj.flatMap { HubJSON.optStr($0, "turnId") } : nil)
        let resolvedCanSteer = HubJSON.bool(obj, "canSteer")
        let parsedTotalCount = max(
            HubJSON.int(obj, "totalMessageCount"),
            HubJSON.int(sessionDict, "totalMessageCount"),
            HubJSON.int(sessionDict, "stepCount"),
            messages.count
        )
        let isFiniteWindow: Bool = {
            guard let limit else { return false }
            return limit > 0
        }()
        let parsedHasMore = HubJSON.bool(obj, "hasMoreMessages", default: isFiniteWindow && parsedTotalCount > messages.count)

        return HubSessionDetailPayload(
            session: summary,
            messages: messages,
            totalMessageCount: parsedTotalCount,
            hasMoreMessages: parsedHasMore,
            artifacts: artifacts,
            links: linksBundle.allSessionLinks,
            incomingLinks: linksBundle.incoming,
            outgoingLinks: linksBundle.outgoing,
            canReply: canReply,
            canInterrupt: HubJSON.bool(obj, "canInterrupt", default: summary.isRunning),
            canSteer: resolvedCanSteer,
            activeTurnId: activeTurnId,
            activeRunId: activeRunId,
            terminalTurnId: HubJSON.optStr(obj, "terminalTurnId"),
            liveRunActive: liveRunActive,
            liveAssistantText: liveAssistantText,
            liveReasoningText: liveReasoningText,
            desktopSyncText: desktopSyncText,
            externalUrl: externalUrl,
            copilotAppUrl: copilotAppUrl,
            pendingInteractions: pendingInteractions
        )
    }

    public func sendTurn(
        endpoint: HubEndpoint,
        harness: String,
        request: HubSendTurnRequest
    ) async throws -> HubSendTurnResponse {
        let encH = try encodePathSegment(harness.lowercased())
        let data = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/sessions/\(encH)/send",
            body: request.toJSON(),
            timeout: 45
        )
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        let delivery = HubJSON.optStr(obj, "delivery")
        let status = HubJSON.trimmedStr(obj, "status", default: "running")
        return HubSendTurnResponse(
            sessionId: HubJSON.trimmedStr(obj, "sessionId", default: request.sessionId ?? ""),
            sessionKey: HubJSON.optStr(obj, "sessionKey") ?? request.sessionKey,
            runId: HubJSON.optStr(obj, "runId"),
            turnId: HubJSON.optStr(obj, "turnId"),
            status: status,
            steered: HubJSON.bool(obj, "steered") || (harness.lowercased() != "claude-mac" && HubJSON.bool(obj, "accepted")),
            queued: HubJSON.bool(obj, "queued") || delivery == "queued" || status == "queued",
            delivery: delivery,
            canSteer: HubJSON.optBool(obj, "canSteer"),
            externalUrl: HubJSON.optStr(obj, "externalUrl", "museUrl"),
            artifactUrl: HubJSON.optStr(obj, "artifactUrl")
        )
    }

    /// Backwards-compatible convenience wrapper for simple turn sends.
    public func sendTurn(
        endpoint: HubEndpoint,
        harness: String,
        sessionId: String?,
        sessionKey: String? = nil,
        agentId: String? = nil,
        cwd: String? = nil,
        title: String? = nil,
        model: String? = nil,
        expectedTurnId: String? = nil,
        prompt: String
    ) async throws -> (sessionId: String, runId: String?) {
        let req = HubSendTurnRequest(
            sessionId: sessionId,
            sessionKey: sessionKey,
            agentId: agentId,
            cwd: cwd,
            title: title,
            model: model,
            expectedTurnId: expectedTurnId,
            prompt: prompt
        )
        let resp = try await sendTurn(endpoint: endpoint, harness: harness, request: req)
        return (resp.sessionId, resp.runId)
    }

    public func interruptSession(
        endpoint: HubEndpoint,
        harness: String,
        sessionId: String,
        turnId: String? = nil,
        runId: String? = nil
    ) async throws {
        let encH = try encodePathSegment(harness)
        let encS = try encodePathSegment(sessionId)
        var body: [String: Any] = [:]
        if let turnId, !turnId.isEmpty { body["turnId"] = turnId }
        do {
            _ = try await performJSON(
                endpoint: endpoint,
                method: "POST",
                path: "/api/sessions/\(encH)/\(encS)/interrupt",
                body: body,
                timeout: 15
            )
        } catch {
            if let runId, !runId.isEmpty {
                try await interruptRun(endpoint: endpoint, runId: runId)
            } else {
                throw error
            }
        }
    }

    public func interruptRun(endpoint: HubEndpoint, runId: String) async throws {
        let enc = try encodePathSegment(runId)
        _ = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/runs/\(enc)/interrupt",
            body: [:],
            timeout: 15
        )
    }

    public func renameSession(endpoint: HubEndpoint, harness: String, sessionId: String, title: String) async throws {
        try await updateSessionMeta(endpoint: endpoint, harness: harness, sessionId: sessionId, title: title)
    }

    public func togglePin(
        endpoint: HubEndpoint,
        harness: String,
        sessionId: String,
        pinned: Bool,
        sessionKey: String? = nil
    ) async throws {
        try await updateSessionMeta(
            endpoint: endpoint,
            harness: harness,
            sessionId: sessionId,
            pinned: pinned,
            sessionKey: sessionKey
        )
    }

    public func assignSessionGroup(
        endpoint: HubEndpoint,
        harness: String,
        sessionId: String,
        groupId: String?,
        sessionKey: String? = nil
    ) async throws {
        try await updateSessionMeta(
            endpoint: endpoint,
            harness: harness,
            sessionId: sessionId,
            groupId: groupId ?? "",
            sessionKey: sessionKey
        )
    }

    public func updateSessionMeta(
        endpoint: HubEndpoint,
        harness: String,
        sessionId: String,
        title: String? = nil,
        pinned: Bool? = nil,
        groupId: String? = nil,
        sessionKey: String? = nil
    ) async throws {
        let encH = try encodePathSegment(harness)
        let encS = try encodePathSegment(sessionId)
        var body: [String: Any] = [:]
        if let title { body["title"] = title }
        if let pinned { body["pinned"] = pinned }
        if let groupId { body["groupId"] = groupId }
        if let sessionKey, !sessionKey.isEmpty { body["sessionKey"] = sessionKey }
        _ = try await performJSON(
            endpoint: endpoint,
            method: "PATCH",
            path: "/api/sessions/\(encH)/\(encS)",
            body: body,
            timeout: 15
        )
    }

    public func deleteSession(endpoint: HubEndpoint, harness: String, sessionId: String) async throws {
        let encH = try encodePathSegment(harness)
        let encS = try encodePathSegment(sessionId)
        _ = try await performJSON(
            endpoint: endpoint,
            method: "DELETE",
            path: "/api/sessions/\(encH)/\(encS)",
            body: nil,
            timeout: 20
        )
    }

    // MARK: Groups

    public func fetchGroups(endpoint: HubEndpoint) async throws -> (groups: [HubSessionGroup], colors: [HubGroupColor]) {
        let data = try await performGET(endpoint: endpoint, path: "/api/groups")
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return ([], HubGroupColor.defaults)
        }
        let groups = HubJSON.dictArray(obj, "groups").compactMap(HubSessionGroup.fromJSON)
        let parsedColors = HubJSON.dictArray(obj, "colors").compactMap(HubGroupColor.fromJSON)
        return (groups, parsedColors.isEmpty ? HubGroupColor.defaults : parsedColors)
    }

    public func createGroup(
        endpoint: HubEndpoint,
        name: String,
        color: String? = nil,
        icon: String? = nil
    ) async throws -> [HubSessionGroup] {
        var body: [String: Any] = ["name": name]
        if let color, !color.isEmpty { body["color"] = color }
        if let icon, !icon.isEmpty { body["icon"] = icon }
        let data = try await performJSON(endpoint: endpoint, method: "POST", path: "/api/groups", body: body)
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubJSON.dictArray(obj, "groups").compactMap(HubSessionGroup.fromJSON)
    }

    public func updateGroup(
        endpoint: HubEndpoint,
        id: String,
        name: String? = nil,
        color: String? = nil,
        icon: String? = nil
    ) async throws -> [HubSessionGroup] {
        let enc = try encodePathSegment(id)
        var body: [String: Any] = [:]
        if let name { body["name"] = name }
        if let color { body["color"] = color }
        if let icon { body["icon"] = icon }
        let data = try await performJSON(endpoint: endpoint, method: "PATCH", path: "/api/groups/\(enc)", body: body)
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubJSON.dictArray(obj, "groups").compactMap(HubSessionGroup.fromJSON)
    }

    public func deleteGroup(endpoint: HubEndpoint, id: String) async throws -> [HubSessionGroup] {
        let enc = try encodePathSegment(id)
        let data = try await performJSON(endpoint: endpoint, method: "DELETE", path: "/api/groups/\(enc)", body: nil)
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubJSON.dictArray(obj, "groups").compactMap(HubSessionGroup.fromJSON)
    }

    // MARK: Interactions

    public func fetchPendingInteractions(
        endpoint: HubEndpoint,
        harness: String = "",
        sessionId: String = ""
    ) async throws -> [HubPendingInteraction] {
        var items: [URLQueryItem] = []
        if !harness.isEmpty { items.append(URLQueryItem(name: "harness", value: harness)) }
        if !sessionId.isEmpty { items.append(URLQueryItem(name: "sessionId", value: sessionId)) }
        let url = try buildURL(endpoint: endpoint, path: "/api/interactions", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
        return HubJSON.dictArray(obj, "interactions").compactMap(HubPendingInteraction.fromJSON)
    }

    public func respondToInteraction(
        endpoint: HubEndpoint,
        requestId: String,
        harness: String? = nil,
        sessionId: String? = nil,
        payload: HubInteractionResponsePayload
    ) async throws {
        let encReq = try encodePathSegment(requestId)
        let path: String
        if let harness, !harness.isEmpty, let sessionId, !sessionId.isEmpty {
            let encH = try encodePathSegment(harness)
            let encS = try encodePathSegment(sessionId)
            path = "/api/sessions/\(encH)/\(encS)/interactions/\(encReq)/respond"
        } else {
            path = "/api/interactions/\(encReq)/respond"
        }
        _ = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: path,
            body: payload.toJSON(),
            timeout: 20
        )
    }

    /// Backwards-compatible overload for simple approval / text-answer responses.
    public func respondToInteraction(
        endpoint: HubEndpoint,
        requestId: String,
        decision: String? = nil,
        answer: String? = nil
    ) async throws {
        try await respondToInteraction(
            endpoint: endpoint,
            requestId: requestId,
            payload: .raw(decision: decision, answer: answer, value: answer ?? decision)
        )
    }

    // MARK: Quick Commands & Composer Assist

    public func fetchQuickCommands(
        endpoint: HubEndpoint,
        cwd: String = "",
        harness: String = ""
    ) async throws -> [HubQuickCommand] {
        var items: [URLQueryItem] = []
        if !cwd.isEmpty { items.append(URLQueryItem(name: "cwd", value: cwd)) }
        if !harness.isEmpty { items.append(URLQueryItem(name: "harness", value: harness)) }
        let url = try buildURL(endpoint: endpoint, path: "/api/quick-commands", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
        return HubJSON.dictArray(obj, "commands").enumerated().compactMap { HubQuickCommand.fromJSON($1, index: $0) }
    }

    public func saveQuickCommand(
        endpoint: HubEndpoint,
        id: String? = nil,
        label: String,
        prompt: String,
        scope: String = "global",
        cwd: String = "",
        harness: String = ""
    ) async throws -> [HubQuickCommand] {
        var body: [String: Any] = [
            "label": label,
            "prompt": prompt,
            "scope": scope,
        ]
        if let id, !id.isEmpty { body["id"] = id }
        if !cwd.isEmpty { body["cwd"] = cwd }
        if !harness.isEmpty { body["harness"] = harness }
        let data = try await performJSON(endpoint: endpoint, method: "POST", path: "/api/quick-commands", body: body)
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubJSON.dictArray(obj, "commands").enumerated().compactMap { HubQuickCommand.fromJSON($1, index: $0) }
    }

    public func deleteQuickCommand(endpoint: HubEndpoint, id: String) async throws -> [HubQuickCommand] {
        let enc = try encodePathSegment(id)
        let data = try await performJSON(endpoint: endpoint, method: "DELETE", path: "/api/quick-commands/\(enc)", body: nil)
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubJSON.dictArray(obj, "commands").enumerated().compactMap { HubQuickCommand.fromJSON($1, index: $0) }
    }

    public func fetchAssistCatalog(
        endpoint: HubEndpoint,
        harness: String,
        isChat: Bool = false,
        isRunning: Bool = false
    ) async throws -> [HubSlashCommand] {
        let items = [
            URLQueryItem(name: "harness", value: harness),
            URLQueryItem(name: "isChat", value: isChat ? "1" : "0"),
            URLQueryItem(name: "isRunning", value: isRunning ? "1" : "0"),
        ]
        let url = try buildURL(endpoint: endpoint, path: "/api/assist/catalog", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
        return HubJSON.dictArray(obj, "commands").enumerated().compactMap { HubSlashCommand.fromJSON($1, index: $0) }
    }

    public func fetchAssistMentions(
        endpoint: HubEndpoint,
        harness: String,
        cwd: String = "",
        query: String = "",
        category: String = "all",
        limit: Int = 28
    ) async throws -> [HubMentionItem] {
        var items = [
            URLQueryItem(name: "harness", value: harness),
            URLQueryItem(name: "category", value: category),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        if !cwd.isEmpty { items.append(URLQueryItem(name: "cwd", value: cwd)) }
        if !query.isEmpty { items.append(URLQueryItem(name: "q", value: query)) }
        let url = try buildURL(endpoint: endpoint, path: "/api/assist/mentions", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
        return HubJSON.dictArray(obj, "items").enumerated().compactMap { HubMentionItem.fromJSON($1, index: $0) }
    }

    // MARK: Authenticated Media & Artifact Preview

    public nonisolated func buildArtifactURL(
        endpoint: HubEndpoint,
        path: String,
        cwd: String = "",
        download: Bool = false
    ) throws -> URL {
        let trimmedPath = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPath.isEmpty else { throw HubAPIError.invalidEndpoint }
        var items = [URLQueryItem(name: "path", value: trimmedPath)]
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedCwd.isEmpty && !trimmedCwd.hasPrefix("__") {
            items.append(URLQueryItem(name: "cwd", value: trimmedCwd))
        }
        if download {
            items.append(URLQueryItem(name: "download", value: "1"))
        }
        return try buildURL(endpoint: endpoint, path: "/api/media/artifact", queryItems: items)
    }

    public nonisolated func buildMediaFileURL(
        endpoint: HubEndpoint,
        path: String,
        cwd: String = ""
    ) throws -> URL {
        let trimmedPath = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPath.isEmpty else { throw HubAPIError.invalidEndpoint }
        var items = [URLQueryItem(name: "path", value: trimmedPath)]
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedCwd.isEmpty && !trimmedCwd.hasPrefix("__") {
            items.append(URLQueryItem(name: "cwd", value: trimmedCwd))
        }
        return try buildURL(endpoint: endpoint, path: "/api/media/file", queryItems: items)
    }

    public func cookies(for url: URL) -> [HTTPCookie] {
        var byKey: [String: HTTPCookie] = [:]
        for cookie in (session.configuration.httpCookieStorage?.cookies(for: url) ?? []) {
            byKey["\(cookie.domain)|\(cookie.path)|\(cookie.name)"] = cookie
        }
        for cookie in (HTTPCookieStorage.shared.cookies(for: url) ?? []) {
            byKey["\(cookie.domain)|\(cookie.path)|\(cookie.name)"] = cookie
        }
        return Array(byKey.values)
    }

    public func headArtifact(
        endpoint: HubEndpoint,
        path: String,
        cwd: String = ""
    ) async throws -> (statusCode: Int, contentType: String, contentLength: Int64, filename: String) {
        let url = try buildArtifactURL(endpoint: endpoint, path: path, cwd: cwd, download: false)
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "HEAD"
        let (_, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw HubAPIError.httpStatus(0, "非 HTTP 响应")
        }
        let rawContentType = http.value(forHTTPHeaderField: "Content-Type") ?? ""
        let baseContentType = rawContentType
            .split(separator: ";", maxSplits: 1)
            .first
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? ""
        let headerLength = http.value(forHTTPHeaderField: "Content-Length")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap(Int64.init)
        let contentLength = headerLength ?? max(0, http.expectedContentLength)
        let disposition = http.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        let filename = Self.parseContentDispositionFilename(disposition) ?? HubArtifactReference.filename(for: path)
        return (http.statusCode, baseContentType, contentLength, filename)
    }

    public func fetchArtifactRange(
        endpoint: HubEndpoint,
        path: String,
        cwd: String = "",
        maxBytes: Int = 262_144
    ) async throws -> (data: Data, truncated: Bool) {
        let cappedMax = max(1, maxBytes)
        let url = try buildArtifactURL(endpoint: endpoint, path: path, cwd: cwd, download: false)
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        req.httpMethod = "GET"
        req.setValue("bytes=0-\(cappedMax - 1)", forHTTPHeaderField: "Range")
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw HubAPIError.httpStatus(0, "非 HTTP 响应")
        }
        if http.statusCode == 416 {
            return (Data(), false)
        }
        if http.statusCode == 401 {
            throw HubAPIError.unauthorized
        }
        guard (200..<300).contains(http.statusCode) else {
            let errObj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
            throw HubAPIError.httpStatus(http.statusCode, HubJSON.trimmedStr(errObj, "error"))
        }
        var totalSize: Int64? = nil
        if let contentRange = http.value(forHTTPHeaderField: "Content-Range"),
           let slash = contentRange.lastIndex(of: "/") {
            let totalPart = contentRange[contentRange.index(after: slash)...].trimmingCharacters(in: .whitespacesAndNewlines)
            totalSize = Int64(totalPart)
        }
        if data.count > cappedMax {
            return (Data(data.prefix(cappedMax)), true)
        }
        let isTruncated = (totalSize.map { $0 > Int64(data.count) } ?? false)
        return (data, isTruncated)
    }

    public func downloadArtifactToTempFile(
        endpoint: HubEndpoint,
        path: String,
        cwd: String = "",
        suggestedFilename: String = ""
    ) async throws -> URL {
        let url = try buildArtifactURL(endpoint: endpoint, path: path, cwd: cwd, download: true)
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 300)
        req.httpMethod = "GET"
        let (tempLocation, response) = try await session.download(for: req)
        guard let http = response as? HTTPURLResponse else {
            try? FileManager.default.removeItem(at: tempLocation)
            throw HubAPIError.httpStatus(0, "非 HTTP 响应")
        }
        if http.statusCode == 401 {
            try? FileManager.default.removeItem(at: tempLocation)
            throw HubAPIError.unauthorized
        }
        guard (200..<300).contains(http.statusCode) else {
            let errData = (try? Data(contentsOf: tempLocation)) ?? Data()
            try? FileManager.default.removeItem(at: tempLocation)
            let errObj = (try? JSONSerialization.jsonObject(with: errData)) as? [String: Any] ?? [:]
            throw HubAPIError.httpStatus(http.statusCode, HubJSON.trimmedStr(errObj, "error"))
        }

        let disposition = http.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        let rawName = !suggestedFilename.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? suggestedFilename
            : (Self.parseContentDispositionFilename(disposition) ?? HubArtifactReference.filename(for: path))
        let safeFilename = Self.sanitizeDownloadFilename(rawName, fallbackPath: path)

        let cachesBase = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? tempLocation.deletingLastPathComponent()
        let bucketDir = cachesBase
            .appendingPathComponent("HarnessHubArtifacts", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: bucketDir, withIntermediateDirectories: true)
        let destURL = bucketDir.appendingPathComponent(safeFilename, isDirectory: false)
        if FileManager.default.fileExists(atPath: destURL.path) {
            try? FileManager.default.removeItem(at: destURL)
        }
        try FileManager.default.moveItem(at: tempLocation, to: destURL)
        return destURL
    }

    private static func parseContentDispositionFilename(_ header: String) -> String? {
        guard !header.isEmpty else { return nil }
        for part in header.split(separator: ";") {
            let trimmed = part.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.lowercased().hasPrefix("filename*=") {
                var val = String(trimmed.dropFirst("filename*=".count))
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\"' "))
                if let quoteRange = val.range(of: "''") {
                    val = String(val[quoteRange.upperBound...])
                }
                if let decoded = val.removingPercentEncoding, !decoded.isEmpty {
                    return decoded
                }
                if !val.isEmpty { return val }
            }
        }
        for part in header.split(separator: ";") {
            let trimmed = part.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.lowercased().hasPrefix("filename=") {
                let val = String(trimmed.dropFirst("filename=".count))
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\"' "))
                if !val.isEmpty { return val }
            }
        }
        return nil
    }

    private static func sanitizeDownloadFilename(_ raw: String, fallbackPath: String) -> String {
        let candidate = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleaned = candidate
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .replacingOccurrences(of: "\u{0000}", with: "")
            .trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        if !cleaned.isEmpty {
            return cleaned
        }
        let ext = HubArtifactReference.fileExtension(for: fallbackPath)
        return ext.isEmpty ? "artifact" : "artifact.\(ext)"
    }

    public func fetchMediaData(endpoint: HubEndpoint, relativeOrFullPath: String) async throws -> Data {
        let trimmed = relativeOrFullPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw HubAPIError.invalidEndpoint }
        let url: URL
        if trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") {
            guard let direct = URL(string: trimmed) else { throw HubAPIError.invalidEndpoint }
            url = direct
        } else {
            guard endpoint.baseURL != nil else { throw HubAPIError.invalidEndpoint }
            let cleanPath = trimmed.hasPrefix("/") ? trimmed : "/" + trimmed
            guard let resolved = URL(string: endpoint.baseURLString + cleanPath) else {
                throw HubAPIError.invalidEndpoint
            }
            url = resolved
        }
        var req = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 30)
        req.httpMethod = "GET"
        return try await performRequest(req)
    }

    // MARK: Workspace Diff

    public func fetchWorkspaceDiff(
        endpoint: HubEndpoint,
        cwd: String,
        file: String = ""
    ) async throws -> HubWorkspaceDiffPayload {
        var items = [URLQueryItem(name: "cwd", value: cwd)]
        if !file.isEmpty { items.append(URLQueryItem(name: "file", value: file)) }
        let url = try buildURL(endpoint: endpoint, path: "/api/workspace/diff", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return HubWorkspaceDiffPayload(isGitRepo: false, cwd: cwd)
        }
        return HubWorkspaceDiffPayload.fromJSON(obj)
    }

    // MARK: Unified Assistant

    public func fetchAssistantState(
        endpoint: HubEndpoint,
        threadId: String = "",
        probe: Bool = false,
        fresh: Bool = false
    ) async throws -> AssistantStateSnapshot {
        var items = [URLQueryItem(name: "probe", value: probe ? "1" : "0")]
        if !threadId.isEmpty { items.append(URLQueryItem(name: "threadId", value: threadId)) }
        if fresh { items.append(URLQueryItem(name: "fresh", value: "1")) }
        let url = try buildURL(endpoint: endpoint, path: "/api/assistant/state", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return AssistantStateSnapshot()
        }
        return AssistantStateSnapshot.fromJSON(obj)
    }

    public func fetchAssistantModelScores(endpoint: HubEndpoint) async throws -> AssistantModelScoresPayload {
        let data = try await performGET(endpoint: endpoint, path: "/api/assistant/model-scores", timeout: 25)
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return AssistantModelScoresPayload()
        }
        return AssistantModelScoresPayload.fromJSON(obj)
    }

    public func updateAssistantPreferences(
        endpoint: HubEndpoint,
        masterModel: String? = nil,
        dispatchMode: String? = nil,
        autoEscalate: Bool? = nil,
        autoFallbackMaster: Bool? = nil
    ) async throws -> AssistantPreferences {
        var body: [String: Any] = [:]
        if let masterModel, !masterModel.isEmpty { body["masterModel"] = masterModel }
        if let dispatchMode {
            body["dispatchMode"] = (dispatchMode == "plan") ? "plan" : "auto"
        }
        if let autoEscalate { body["autoEscalate"] = autoEscalate }
        if let autoFallbackMaster { body["autoFallbackMaster"] = autoFallbackMaster }
        let data = try await performJSON(
            endpoint: endpoint,
            method: "PATCH",
            path: "/api/assistant/preferences",
            body: body
        )
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        let prefsDict = HubJSON.dict(obj, "preferences") ?? obj
        return AssistantPreferences.fromJSON(prefsDict)
    }

    public func createAssistantThread(endpoint: HubEndpoint, title: String = "") async throws -> AssistantThreadDetail {
        let body: [String: Any] = title.isEmpty ? [:] : ["title": title]
        let data = try await performJSON(endpoint: endpoint, method: "POST", path: "/api/assistant/threads", body: body)
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let thDict = HubJSON.dict(obj, "thread"),
              let detail = AssistantThreadDetail.fromJSON(thDict)
        else {
            throw HubAPIError.httpStatus(500, "无法解析新建统一助手对话")
        }
        return detail
    }

    public func renameAssistantThread(endpoint: HubEndpoint, threadId: String, title: String) async throws -> AssistantThreadDetail {
        let enc = try encodePathSegment(threadId)
        let data = try await performJSON(
            endpoint: endpoint,
            method: "PATCH",
            path: "/api/assistant/threads/\(enc)",
            body: ["title": title]
        )
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let thDict = HubJSON.dict(obj, "thread"),
              let detail = AssistantThreadDetail.fromJSON(thDict)
        else {
            throw HubAPIError.httpStatus(500, "无法解析重命名后的对话")
        }
        return detail
    }

    public func deleteAssistantThread(endpoint: HubEndpoint, threadId: String) async throws {
        let enc = try encodePathSegment(threadId)
        _ = try await performJSON(endpoint: endpoint, method: "DELETE", path: "/api/assistant/threads/\(enc)", body: nil)
    }

    public func fetchAssistantThread(endpoint: HubEndpoint, threadId: String) async throws -> AssistantThreadDetail {
        let enc = try encodePathSegment(threadId)
        let data = try await performGET(endpoint: endpoint, path: "/api/assistant/threads/\(enc)")
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let thDict = HubJSON.dict(obj, "thread"),
              let detail = AssistantThreadDetail.fromJSON(thDict)
        else {
            throw HubAPIError.httpStatus(500, "无法解析统一助手对话")
        }
        return detail
    }

    public func sendAssistantMessage(
        endpoint: HubEndpoint,
        threadId: String?,
        prompt: String,
        images: [HubImageUploadItem] = [],
        clientRequestId: String? = nil,
        masterModel: String = "",
        dispatchMode: String = "auto",
        autoEscalate: Bool? = nil,
        harness: String? = nil
    ) async throws -> AssistantThreadDetail {
        let target = (threadId?.isEmpty == false) ? threadId! : "new"
        let enc = try encodePathSegment(target)
        let normalizedMode = (dispatchMode == "plan") ? "plan" : "auto"
        var body: [String: Any] = [
            "prompt": prompt,
            "dispatchMode": normalizedMode,
        ]
        if !masterModel.isEmpty { body["masterModel"] = masterModel }
        if let clientRequestId, !clientRequestId.isEmpty { body["clientRequestId"] = clientRequestId }
        if let autoEscalate { body["autoEscalate"] = autoEscalate }
        if let harness, !harness.isEmpty { body["harness"] = harness }
        if !images.isEmpty { body["images"] = images.map { $0.toRequestJSON() } }

        let data = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/assistant/threads/\(enc)/messages",
            body: body,
            timeout: 45
        )
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let thDict = HubJSON.dict(obj, "thread"),
              let detail = AssistantThreadDetail.fromJSON(thDict)
        else {
            throw HubAPIError.httpStatus(500, "发送成功但无法解析返回对话")
        }
        return detail
    }

    public func fetchAssistantReceipt(endpoint: HubEndpoint, clientRequestId: String) async throws -> AssistantMessageReceipt {
        let enc = try encodePathSegment(clientRequestId)
        let data = try await performGET(endpoint: endpoint, path: "/api/assistant/receipts/\(enc)")
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return AssistantMessageReceipt.fromJSON(obj)
    }

    public func confirmAssistantTurn(
        endpoint: HubEndpoint,
        threadId: String,
        turnId: String,
        overrides: AssistantTurnOverrides = AssistantTurnOverrides()
    ) async throws -> AssistantThreadDetail? {
        try await postAssistantTurnAction(
            endpoint: endpoint,
            threadId: threadId,
            turnId: turnId,
            action: "confirm",
            body: overrides.toJSON()
        )
    }

    public func escalateAssistantTurn(
        endpoint: HubEndpoint,
        threadId: String,
        turnId: String,
        overrides: AssistantTurnOverrides = AssistantTurnOverrides()
    ) async throws -> AssistantThreadDetail? {
        try await postAssistantTurnAction(
            endpoint: endpoint,
            threadId: threadId,
            turnId: turnId,
            action: "escalate",
            body: overrides.toJSON()
        )
    }

    public func reverifyAssistantTurn(
        endpoint: HubEndpoint,
        threadId: String,
        turnId: String,
        allowAutoEscalate: Bool = true,
        allowRepairContinuation: Bool = false
    ) async throws -> AssistantThreadDetail? {
        try await postAssistantTurnAction(
            endpoint: endpoint,
            threadId: threadId,
            turnId: turnId,
            action: "reverify",
            body: [
                "allowAutoEscalate": allowAutoEscalate,
                "allowRepairContinuation": allowRepairContinuation,
            ]
        )
    }

    public func stopAssistantTurn(
        endpoint: HubEndpoint,
        threadId: String,
        turnId: String
    ) async throws -> AssistantThreadDetail? {
        try await postAssistantTurnAction(
            endpoint: endpoint,
            threadId: threadId,
            turnId: turnId,
            action: "stop",
            body: [:]
        )
    }

    /// Backwards-compatible generic assistant turn action helper.
    public func performAssistantTurnAction(
        endpoint: HubEndpoint,
        threadId: String,
        turnId: String,
        action: String
    ) async throws {
        _ = try await postAssistantTurnAction(
            endpoint: endpoint,
            threadId: threadId,
            turnId: turnId,
            action: action,
            body: [:]
        )
    }

    private func postAssistantTurnAction(
        endpoint: HubEndpoint,
        threadId: String,
        turnId: String,
        action: String,
        body: [String: Any]
    ) async throws -> AssistantThreadDetail? {
        let encTh = try encodePathSegment(threadId)
        let encTu = try encodePathSegment(turnId)
        let encAct = try encodePathSegment(action)
        let data = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/assistant/threads/\(encTh)/turns/\(encTu)/\(encAct)",
            body: body,
            timeout: action == "reverify" ? 120 : 30
        )
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubJSON.dict(obj, "thread").flatMap(AssistantThreadDetail.fromJSON)
    }

    // MARK: Voice Transcription (Mac Whisper)

    public func transcribeVoiceAudio(
        endpoint: HubEndpoint,
        audioData: Data,
        mimeType: String = "audio/wav",
        locale: String = "auto",
        preferredLang: String = Locale.preferredLanguages.first ?? "zh-CN"
    ) async throws -> HubVoiceTranscribeResponse {
        let body: [String: Any] = [
            "audioBase64": audioData.base64EncodedString(),
            "mimeType": mimeType,
            "locale": locale,
            "preferredLang": preferredLang,
        ]
        let data = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/voice/transcribe",
            body: body,
            timeout: 65
        )
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubVoiceTranscribeResponse.fromJSON(obj)
    }

    // MARK: Cross-Harness

    public func fetchCrossHarnessLinks(
        endpoint: HubEndpoint,
        harness: String = "",
        sessionId: String = "",
        limit: Int = 30
    ) async throws -> HubSessionLinksBundle {
        var items = [URLQueryItem(name: "limit", value: String(limit))]
        if !harness.isEmpty { items.append(URLQueryItem(name: "harness", value: harness)) }
        if !sessionId.isEmpty { items.append(URLQueryItem(name: "sessionId", value: sessionId)) }
        let url = try buildURL(endpoint: endpoint, path: "/api/cross-harness/links", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return HubSessionLinksBundle()
        }
        return HubSessionLinksBundle.fromJSON(obj)
    }

    public func previewHandoff(
        endpoint: HubEndpoint,
        fromHarness: String,
        fromSessionId: String,
        toHarness: String,
        mode: String = "summary",
        recentTurns: Int = 8,
        includeDiff: Bool = false,
        note: String = ""
    ) async throws -> HubHandoffPreview {
        let body: [String: Any] = [
            "fromHarness": fromHarness,
            "fromSessionId": fromSessionId,
            "toHarness": toHarness,
            "mode": mode == "recent" ? "recent" : "summary",
            "recentTurns": recentTurns,
            "includeDiff": includeDiff,
            "note": note,
        ]
        let data = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/cross-harness/handoff/preview",
            body: body,
            timeout: 25
        )
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubHandoffPreview.fromJSON(obj)
    }

    public func executeHandoff(
        endpoint: HubEndpoint,
        fromHarness: String,
        fromSessionId: String,
        toHarness: String,
        mode: String = "summary",
        recentTurns: Int = 8,
        includeDiff: Bool = false,
        note: String = "",
        title: String? = nil,
        cwd: String? = nil,
        model: String? = nil,
        reasoningEffort: String? = nil,
        permission: String? = nil,
        promptOverride: String? = nil
    ) async throws -> HubHandoffResult {
        var body: [String: Any] = [
            "fromHarness": fromHarness,
            "fromSessionId": fromSessionId,
            "toHarness": toHarness,
            "mode": mode == "recent" ? "recent" : "summary",
            "recentTurns": recentTurns,
            "includeDiff": includeDiff,
            "note": note,
        ]
        if let v = title, !v.isEmpty { body["title"] = v }
        if let v = cwd, !v.isEmpty { body["cwd"] = v }
        if let v = model, !v.isEmpty { body["model"] = v }
        if let v = reasoningEffort, !v.isEmpty { body["reasoningEffort"] = v }
        if let v = permission, !v.isEmpty { body["permission"] = v }
        if let v = promptOverride, !v.isEmpty { body["promptOverride"] = v }
        let data = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/cross-harness/handoff",
            body: body,
            timeout: 35
        )
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubHandoffResult.fromJSON(obj)
    }

    public func executeRelay(
        endpoint: HubEndpoint,
        fromHarness: String = "",
        fromSessionId: String = "",
        toHarness: String,
        toSessionId: String = "",
        prompt: String,
        includeSourceContext: Bool = false,
        mode: String = "summary",
        recentTurns: Int = 6,
        wait: Bool = false,
        timeoutMs: Int = 90_000,
        title: String? = nil,
        cwd: String? = nil,
        model: String? = nil,
        reasoningEffort: String? = nil,
        permission: String? = nil
    ) async throws -> HubRelayResult {
        var body: [String: Any] = [
            "toHarness": toHarness,
            "prompt": prompt,
            "includeSourceContext": includeSourceContext,
            "mode": mode == "recent" ? "recent" : "summary",
            "recentTurns": recentTurns,
            "wait": wait,
            "timeoutMs": timeoutMs,
        ]
        if !fromHarness.isEmpty { body["fromHarness"] = fromHarness }
        if !fromSessionId.isEmpty { body["fromSessionId"] = fromSessionId }
        if !toSessionId.isEmpty { body["toSessionId"] = toSessionId }
        if let v = title, !v.isEmpty { body["title"] = v }
        if let v = cwd, !v.isEmpty { body["cwd"] = v }
        if let v = model, !v.isEmpty { body["model"] = v }
        if let v = reasoningEffort, !v.isEmpty { body["reasoningEffort"] = v }
        if let v = permission, !v.isEmpty { body["permission"] = v }
        let reqTimeout = wait ? max(30, TimeInterval(timeoutMs) / 1000.0 + 15.0) : 30.0
        let data = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/cross-harness/relay",
            body: body,
            timeout: reqTimeout
        )
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubRelayResult.fromJSON(obj)
    }

    public func pollRelay(
        endpoint: HubEndpoint,
        runId: String,
        wait: Bool = false,
        timeoutMs: Int = 60_000
    ) async throws -> HubRelayResult {
        let enc = try encodePathSegment(runId)
        var items: [URLQueryItem] = []
        if wait {
            items.append(URLQueryItem(name: "wait", value: "1"))
            items.append(URLQueryItem(name: "timeoutMs", value: String(timeoutMs)))
        }
        let url = try buildURL(endpoint: endpoint, path: "/api/cross-harness/relay/\(enc)", queryItems: items)
        let reqTimeout = wait ? max(20, TimeInterval(timeoutMs) / 1000.0 + 15.0) : 15.0
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: reqTimeout))
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubRelayResult.fromJSON(obj)
    }

    // MARK: Runtime, Subscriptions & Bridge Diagnostics

    public func fetchOverview(endpoint: HubEndpoint, fresh: Bool = false) async throws -> HubOverviewSnapshot {
        let items = fresh ? [URLQueryItem(name: "fresh", value: "1")] : []
        let url = try buildURL(endpoint: endpoint, path: "/api/overview", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return HubOverviewSnapshot()
        }
        return HubOverviewSnapshot.fromJSON(obj)
    }

    public func fetchSubscriptions(endpoint: HubEndpoint, fresh: Bool = false) async throws -> HubSubscriptionsSnapshot {
        let items = fresh ? [URLQueryItem(name: "fresh", value: "1")] : []
        let url = try buildURL(endpoint: endpoint, path: "/api/subscriptions", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return HubSubscriptionsSnapshot()
        }
        return HubSubscriptionsSnapshot.fromJSON(obj)
    }

    public func fetchBridgeDiagnostics(endpoint: HubEndpoint) async throws -> HubBridgeDiagnostics {
        async let healthData = performGET(endpoint: endpoint, path: "/api/health-metrics", timeout: 15)
        async let maintData = performGET(endpoint: endpoint, path: "/api/maintenance", timeout: 15)
        let (hData, mData) = try await (healthData, maintData)
        let hObj = (try? JSONSerialization.jsonObject(with: hData)) as? [String: Any] ?? [:]
        let mObj = (try? JSONSerialization.jsonObject(with: mData)) as? [String: Any] ?? [:]
        return HubBridgeDiagnostics.fromJSON(healthMetrics: hObj, maintenance: mObj)
    }

    // MARK: Skills Matrix

    public func fetchSkills(endpoint: HubEndpoint) async throws -> HubSkillsSnapshot {
        let data = try await performGET(endpoint: endpoint, path: "/api/skills", timeout: 20)
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return HubSkillsSnapshot()
        }
        return HubSkillsSnapshot.fromJSON(obj)
    }

    public func fetchSkillDetail(endpoint: HubEndpoint, folder: String) async throws -> HubSkillDetail {
        let enc = try encodePathSegment(folder)
        let data = try await performGET(endpoint: endpoint, path: "/api/skills/\(enc)", timeout: 20)
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let detail = HubSkillDetail.fromJSON(obj)
        else {
            throw HubAPIError.httpStatus(404, "未找到该技能")
        }
        return detail
    }

    public func linkSkill(endpoint: HubEndpoint, folder: String, targetRoot: String) async throws {
        let enc = try encodePathSegment(folder)
        _ = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/skills/\(enc)/link",
            body: ["targetRoot": targetRoot],
            timeout: 20
        )
    }

    // MARK: Knowledge Base / SIM v2

    public func fetchKB(
        endpoint: HubEndpoint,
        search: String = "",
        domain: String = "",
        kind: String = "all",
        harness: String = "",
        stateFilter: String = "all",
        unresolvedOnly: Bool = false,
        includeNative: Bool = true
    ) async throws -> HubKBSnapshot {
        var items = [
            URLQueryItem(name: "kind", value: kind),
            URLQueryItem(name: "stateFilter", value: stateFilter),
            URLQueryItem(name: "includeNative", value: includeNative ? "1" : "0"),
        ]
        if !search.isEmpty { items.append(URLQueryItem(name: "search", value: search)) }
        if !domain.isEmpty { items.append(URLQueryItem(name: "domain", value: domain)) }
        if !harness.isEmpty { items.append(URLQueryItem(name: "harness", value: harness)) }
        if unresolvedOnly { items.append(URLQueryItem(name: "unresolvedOnly", value: "1")) }
        let url = try buildURL(endpoint: endpoint, path: "/api/kb", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return HubKBSnapshot()
        }
        return HubKBSnapshot.fromJSON(obj)
    }

    public func fetchKBDoc(
        endpoint: HubEndpoint,
        name: String,
        offset: Int = 0,
        limit: Int = 0
    ) async throws -> HubKBDocPage {
        let enc = try encodePathSegment(name)
        var items: [URLQueryItem] = []
        if offset > 0 { items.append(URLQueryItem(name: "offset", value: String(offset))) }
        if limit > 0 { items.append(URLQueryItem(name: "limit", value: String(limit))) }
        let url = try buildURL(endpoint: endpoint, path: "/api/kb/doc/\(enc)", queryItems: items)
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubKBDocPage.fromJSON(obj)
    }

    public func appendKBAttempt(endpoint: HubEndpoint, payload: HubKBAttemptInput) async throws {
        _ = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/kb/attempts",
            body: payload.toJSON(),
            timeout: 25
        )
    }

    public func verifyKBAttempt(
        endpoint: HubEndpoint,
        attemptId: String,
        payload: HubKBAttemptVerifyInput
    ) async throws {
        let enc = try encodePathSegment(attemptId)
        _ = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/kb/attempts/\(enc)/verify",
            body: payload.toJSON(),
            timeout: 25
        )
    }

    public func refreshKB(endpoint: HubEndpoint) async throws {
        _ = try await performJSON(endpoint: endpoint, method: "POST", path: "/api/kb/refresh", body: [:], timeout: 35)
    }

    public func scanKBReflection(endpoint: HubEndpoint, hours: Int = 26) async throws -> HubKBReflectionReport {
        let data = try await performJSON(
            endpoint: endpoint,
            method: "POST",
            path: "/api/kb/scan",
            body: ["hours": hours, "dryRun": true],
            timeout: 55
        )
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubKBReflectionReport.fromJSON(obj)
    }

    // MARK: Internal HTTP Helpers

    private func encodePathSegment(_ raw: String) throws -> String {
        guard !raw.isEmpty,
              let encoded = raw.addingPercentEncoding(withAllowedCharacters: Self.pathAllowed)
        else {
            throw HubAPIError.invalidEndpoint
        }
        return encoded
    }

    private nonisolated func buildURL(
        endpoint: HubEndpoint,
        path: String,
        queryItems: [URLQueryItem] = []
    ) throws -> URL {
        guard endpoint.baseURL != nil else { throw HubAPIError.invalidEndpoint }
        let cleanPath = path.hasPrefix("/") ? path : "/" + path
        guard var comps = URLComponents(string: endpoint.baseURLString + cleanPath) else {
            throw HubAPIError.invalidEndpoint
        }
        if !queryItems.isEmpty {
            comps.queryItems = queryItems
        }
        guard let url = comps.url else { throw HubAPIError.invalidEndpoint }
        return url
    }

    private func performGET(
        endpoint: HubEndpoint,
        path: String,
        timeout: TimeInterval = 20,
        allow401: Bool = false
    ) async throws -> Data {
        let url = try buildURL(endpoint: endpoint, path: path)
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = "GET"
        return try await performRequest(req, allow401: allow401)
    }

    private func performJSON(
        endpoint: HubEndpoint,
        method: String,
        path: String,
        body: [String: Any]?,
        timeout: TimeInterval = 20
    ) async throws -> Data {
        let url = try buildURL(endpoint: endpoint, path: path)
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(endpoint.originString ?? endpoint.baseURLString, forHTTPHeaderField: "Origin")
        if let body {
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        return try await performRequest(req)
    }

    private func performRequest(_ request: URLRequest, allow401: Bool = false) async throws -> Data {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw HubAPIError.httpStatus(0, "非 HTTP 响应")
        }
        if http.statusCode == 401 && !allow401 {
            throw HubAPIError.unauthorized
        }
        if !(200..<300).contains(http.statusCode) && !(allow401 && http.statusCode == 401) {
            let errObj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
            let code = HubJSON.trimmedStr(errObj, "code")
            let msg = HubJSON.trimmedStr(errObj, "error")
            if code.hasSuffix("_SESSION_BUSY") {
                throw HubAPIError.busy(
                    activeTurnId: HubJSON.optStr(errObj, "activeTurnId"),
                    message: msg
                )
            }
            if code == "MAINTENANCE_DRAINING" || http.statusCode == 503 {
                let headerRetry = http.value(forHTTPHeaderField: "Retry-After").flatMap(Int.init)
                let bodyRetry = HubJSON.optInt(errObj, "retryAfterSec")
                if code == "MAINTENANCE_DRAINING" || headerRetry != nil || bodyRetry != nil {
                    throw HubAPIError.maintenanceDraining(
                        retryAfterSec: bodyRetry ?? headerRetry ?? 10,
                        message: msg
                    )
                }
            }
            throw HubAPIError.httpStatus(http.statusCode, msg)
        }
        return data
    }
}
