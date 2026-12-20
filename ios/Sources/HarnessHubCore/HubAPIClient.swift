import Foundation

public struct HubSessionSummary: Identifiable, Codable, Equatable, Sendable {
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

    public var id: String { "\(harness):\(sessionId)" }

    public var isRunning: Bool {
        status == "running"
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
        agentId: String? = nil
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
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSessionSummary? {
        guard
            let harness = dict["harness"] as? String, !harness.isEmpty,
            let rawId = dict["id"]
        else {
            return nil
        }
        let sid = String(describing: rawId)
        guard !sid.isEmpty else { return nil }
        let title = (dict["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let updated = (dict["updatedAtMs"] as? NSNumber)?.doubleValue ?? 0
        return HubSessionSummary(
            harness: harness,
            sessionId: sid,
            title: (title?.isEmpty == false) ? title! : sid,
            preview: (dict["preview"] as? String) ?? "",
            cwd: (dict["cwd"] as? String) ?? "",
            model: (dict["model"] as? String) ?? "",
            status: (dict["status"] as? String) ?? "idle",
            updatedAtMs: updated,
            pinned: (dict["pinned"] as? Bool) ?? false,
            sessionKey: dict["sessionKey"] as? String,
            agentId: dict["agentId"] as? String
        )
    }
}

public struct HubMessageItem: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var role: String
    public var text: String
    public var title: String?
    public var status: String
    public var createdAtMs: Double
    public var collapsible: Bool

    public init(
        id: String,
        role: String,
        text: String,
        title: String? = nil,
        status: String = "completed",
        createdAtMs: Double = 0,
        collapsible: Bool = false
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.title = title
        self.status = status
        self.createdAtMs = createdAtMs
        self.collapsible = collapsible
    }

    public var roleLabel: String {
        switch role {
        case "user": return "你"
        case "assistant": return "助手回复"
        case "reasoning": return "思考过程"
        case "tool": return title?.isEmpty == false ? "工具 · \(title!)" : "工具调用"
        default: return role
        }
    }

    public static func fromJSON(_ dict: [String: Any], fallbackIndex: Int) -> HubMessageItem? {
        let text = (dict["text"] as? String) ?? ""
        let role = (dict["role"] as? String) ?? "assistant"
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && role != "tool" {
            return nil
        }
        let rawId = dict["id"].map { String(describing: $0) } ?? "msg-\(fallbackIndex)"
        return HubMessageItem(
            id: rawId,
            role: role,
            text: text,
            title: dict["title"] as? String,
            status: (dict["status"] as? String) ?? "completed",
            createdAtMs: (dict["createdAtMs"] as? NSNumber)?.doubleValue ?? 0,
            collapsible: (dict["collapsible"] as? Bool) ?? (role == "reasoning" || role == "tool")
        )
    }
}

public struct HubInteractionOption: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var label: String
    public var value: String

    public init(id: String, label: String, value: String) {
        self.id = id
        self.label = label
        self.value = value
    }
}

public struct HubPendingInteraction: Identifiable, Codable, Equatable, Sendable {
    public var requestId: String
    public var harness: String
    public var sessionId: String
    public var title: String
    public var prompt: String
    public var kind: String
    public var options: [HubInteractionOption]

    public var id: String { requestId }

    public init(
        requestId: String,
        harness: String,
        sessionId: String,
        title: String,
        prompt: String,
        kind: String = "approval",
        options: [HubInteractionOption] = []
    ) {
        self.requestId = requestId
        self.harness = harness
        self.sessionId = sessionId
        self.title = title
        self.prompt = prompt
        self.kind = kind
        self.options = options
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubPendingInteraction? {
        guard
            let requestId = dict["requestId"] as? String, !requestId.isEmpty,
            let harness = dict["harness"] as? String, !harness.isEmpty
        else {
            return nil
        }
        let sessionId = dict["sessionId"].map { String(describing: $0) } ?? ""
        let title = (dict["title"] as? String) ?? "\(HubSessionSummary.displayName(for: harness)) 需要你的确认"
        var prompt = (dict["prompt"] as? String) ?? (dict["message"] as? String) ?? ""
        var parsedOptions: [HubInteractionOption] = []

        if let rawOpts = dict["options"] as? [[String: Any]] {
            for (idx, opt) in rawOpts.enumerated() {
                let val = (opt["value"] as? String) ?? (opt["id"] as? String) ?? "\(idx)"
                let label = (opt["label"] as? String) ?? (opt["title"] as? String) ?? val
                parsedOptions.append(HubInteractionOption(id: "\(idx)-\(val)", label: label, value: val))
            }
        }
        if prompt.isEmpty, let questions = dict["questions"] as? [[String: Any]], let first = questions.first {
            prompt = (first["question"] as? String) ?? (first["header"] as? String) ?? ""
            if parsedOptions.isEmpty, let qOpts = first["options"] as? [[String: Any]] {
                for (idx, opt) in qOpts.enumerated() {
                    let val = (opt["value"] as? String) ?? (opt["label"] as? String) ?? "\(idx)"
                    let label = (opt["label"] as? String) ?? val
                    parsedOptions.append(HubInteractionOption(id: "q-\(idx)-\(val)", label: label, value: val))
                }
            }
        }
        return HubPendingInteraction(
            requestId: requestId,
            harness: harness,
            sessionId: sessionId,
            title: title,
            prompt: prompt,
            kind: (dict["kind"] as? String) ?? "approval",
            options: parsedOptions
        )
    }
}

public struct HubWorkspaceOption: Identifiable, Codable, Equatable, Sendable {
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
            let path = ((dict["path"] as? String) ?? (dict["cwd"] as? String) ?? (dict["id"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !path.isEmpty else { return nil }
            let rawName = ((dict["name"] as? String) ?? (dict["label"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let fallback = (path as NSString).lastPathComponent
            return HubWorkspaceOption(name: rawName.isEmpty ? (fallback.isEmpty ? path : fallback) : rawName, path: path)
        }
        return nil
    }
}

public struct HubQuickCommand: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var label: String
    public var prompt: String

    public init(id: String, label: String, prompt: String) {
        self.id = id
        self.label = label
        self.prompt = prompt
    }

    public static func fromJSON(_ dict: [String: Any], index: Int) -> HubQuickCommand? {
        let prompt = ((dict["prompt"] as? String) ?? (dict["command"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { return nil }
        let label = ((dict["label"] as? String) ?? (dict["title"] as? String) ?? (dict["name"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let id = dict["id"].map { String(describing: $0) } ?? "qc-\(index)"
        return HubQuickCommand(id: id, label: label.isEmpty ? String(prompt.prefix(18)) : label, prompt: prompt)
    }
}

public struct HubBootstrapPayload: Sendable {
    public var sessions: [HubSessionSummary]
    public var workspaces: [HubWorkspaceOption]
    public var modelsByHarness: [String: [String]]
    public var pendingInteractions: [HubPendingInteraction]

    public init(
        sessions: [HubSessionSummary] = [],
        workspaces: [HubWorkspaceOption] = [],
        modelsByHarness: [String: [String]] = [:],
        pendingInteractions: [HubPendingInteraction] = []
    ) {
        self.sessions = sessions
        self.workspaces = workspaces
        self.modelsByHarness = modelsByHarness
        self.pendingInteractions = pendingInteractions
    }
}

public struct HubSessionDetailPayload: Codable, Equatable, Sendable {
    public var session: HubSessionSummary
    public var messages: [HubMessageItem]
    public var canReply: Bool
    public var canInterrupt: Bool
    public var canSteer: Bool
    public var activeTurnId: String?
    public var activeRunId: String?

    public init(
        session: HubSessionSummary,
        messages: [HubMessageItem],
        canReply: Bool = true,
        canInterrupt: Bool = false,
        canSteer: Bool = false,
        activeTurnId: String? = nil,
        activeRunId: String? = nil
    ) {
        self.session = session
        self.messages = messages
        self.canReply = canReply
        self.canInterrupt = canInterrupt
        self.canSteer = canSteer
        self.activeTurnId = activeTurnId
        self.activeRunId = activeRunId
    }
}

public enum HubAPIError: LocalizedError, Sendable {
    case invalidEndpoint
    case unauthorized
    case httpStatus(Int, String)

    public var errorDescription: String? {
        switch self {
        case .invalidEndpoint:
            return "无效的 NAS Harness Hub 服务器地址"
        case .unauthorized:
            return "登录态未生效或已过期，请在设置中配置 NAS 登录密码"
        case let .httpStatus(code, message):
            return message.isEmpty ? "请求失败 (HTTP \(code))" : message
        }
    }
}

/// Pure client connecting to the NAS-hosted Harness Hub server (`/api/*` + `/api/events` SSE).
public actor HubAPIClient {
    private let session: URLSession

    public init(session: URLSession? = nil) {
        if let session {
            self.session = session
        } else {
            let cfg = URLSessionConfiguration.default
            cfg.httpCookieAcceptPolicy = .always
            cfg.httpShouldSetCookies = true
            cfg.httpCookieStorage = .shared
            cfg.timeoutIntervalForRequest = 15
            cfg.timeoutIntervalForResource = 60
            self.session = URLSession(configuration: cfg)
        }
    }

    public func checkAuthStatus(endpoint: HubEndpoint) async throws -> (authenticated: Bool, username: String?, defaultUsername: String?) {
        let data = try await performGET(endpoint: endpoint, path: "/api/auth/status", allow401: true)
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let authed = (obj?["authenticated"] as? Bool) ?? false
        return (authed, obj?["username"] as? String, obj?["defaultUsername"] as? String)
    }

    public func fetchSessions(endpoint: HubEndpoint, harness: String = "all", search: String = "", limit: Int = 100) async throws -> [HubSessionSummary] {
        var comps = URLComponents(string: endpoint.baseURLString + "/api/sessions")
        comps?.queryItems = [
            URLQueryItem(name: "harness", value: harness),
            URLQueryItem(name: "limit", value: String(limit)),
        ] + (search.isEmpty ? [] : [URLQueryItem(name: "search", value: search)])
        guard let url = comps?.url else { throw HubAPIError.invalidEndpoint }
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
        guard
            let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let rawList = obj["sessions"] as? [[String: Any]]
        else {
            return []
        }
        return rawList.compactMap(HubSessionSummary.fromJSON)
    }

    public func fetchBootstrap(endpoint: HubEndpoint) async throws -> HubBootstrapPayload {
        let data = try await performGET(endpoint: endpoint, path: "/api/bootstrap")
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return HubBootstrapPayload()
        }
        let sessions = (obj["sessions"] as? [[String: Any]] ?? []).compactMap(HubSessionSummary.fromJSON)
        let overview = obj["overview"] as? [String: Any]
        let rawWorkspaces = (obj["workspaces"] as? [Any]) ?? (overview?["workspaces"] as? [Any]) ?? []
        var seenPaths = Set<String>()
        let workspaces = rawWorkspaces.compactMap(HubWorkspaceOption.fromAny).filter {
            seenPaths.insert($0.path).inserted
        }

        var modelsByHarness: [String: [String]] = [:]
        if let modelsDict = obj["models"] as? [String: Any] {
            for (harness, rawArr) in modelsDict {
                if let list = rawArr as? [Any] {
                    let ids: [String] = list.compactMap { item in
                        if let s = item as? String, !s.isEmpty { return s }
                        if let d = item as? [String: Any], let id = (d["id"] as? String) ?? (d["name"] as? String), !id.isEmpty {
                            return id
                        }
                        return nil
                    }
                    if !ids.isEmpty {
                        modelsByHarness[harness] = ids
                    }
                }
            }
        } else if let flatModels = (obj["models"] as? [Any]) ?? (overview?["models"] as? [Any]) {
            let ids: [String] = flatModels.compactMap { item in
                if let s = item as? String { return s }
                if let d = item as? [String: Any] { return d["id"] as? String }
                return nil
            }
            if !ids.isEmpty {
                modelsByHarness["all"] = ids
            }
        }

        let pending = (obj["pendingInteractions"] as? [[String: Any]] ?? []).compactMap(HubPendingInteraction.fromJSON)
        return HubBootstrapPayload(
            sessions: sessions,
            workspaces: workspaces,
            modelsByHarness: modelsByHarness,
            pendingInteractions: pending
        )
    }

    public func fetchSessionDetail(endpoint: HubEndpoint, harness: String, sessionId: String) async throws -> HubSessionDetailPayload {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        guard
            let h = harness.addingPercentEncoding(withAllowedCharacters: allowed),
            let s = sessionId.addingPercentEncoding(withAllowedCharacters: allowed)
        else {
            throw HubAPIError.invalidEndpoint
        }
        let data = try await performGET(endpoint: endpoint, path: "/api/sessions/\(h)/\(s)")
        guard
            let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let sessionDict = obj["session"] as? [String: Any],
            let summary = HubSessionSummary.fromJSON(sessionDict)
        else {
            throw HubAPIError.httpStatus(500, "无法解析会话详情")
        }
        let rawMessages = (obj["messages"] as? [[String: Any]]) ?? []
        let messages = rawMessages.enumerated().compactMap { idx, item in
            HubMessageItem.fromJSON(item, fallbackIndex: idx)
        }
        let liveRun = obj["liveRun"] as? [String: Any]
        let runId = (obj["activeRunId"] as? String) ?? (liveRun?["runId"] as? String)
        let canInterrupt = (obj["canInterrupt"] as? Bool) ?? (summary.isRunning && (runId != nil || obj["activeTurnId"] != nil))
        let canSteer = (obj["canSteer"] as? Bool) ?? false
        return HubSessionDetailPayload(
            session: summary,
            messages: messages,
            canReply: (obj["canReply"] as? Bool) ?? true,
            canInterrupt: canInterrupt,
            canSteer: canSteer,
            activeTurnId: obj["activeTurnId"] as? String,
            activeRunId: runId
        )
    }

    public func fetchPendingInteractions(endpoint: HubEndpoint) async throws -> [HubPendingInteraction] {
        let data = try await performGET(endpoint: endpoint, path: "/api/interactions")
        guard
            let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let rawList = obj["interactions"] as? [[String: Any]]
        else {
            return []
        }
        return rawList.compactMap(HubPendingInteraction.fromJSON)
    }

    public func respondToInteraction(
        endpoint: HubEndpoint,
        interaction: HubPendingInteraction,
        decisionValue: String
    ) async throws {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        let urlString: String
        if !interaction.sessionId.isEmpty,
           let encH = interaction.harness.addingPercentEncoding(withAllowedCharacters: allowed),
           let encS = interaction.sessionId.addingPercentEncoding(withAllowedCharacters: allowed),
           let encId = interaction.requestId.addingPercentEncoding(withAllowedCharacters: allowed) {
            urlString = "\(endpoint.baseURLString)/api/sessions/\(encH)/\(encS)/interactions/\(encId)/respond"
        } else if let encId = interaction.requestId.addingPercentEncoding(withAllowedCharacters: allowed) {
            urlString = "\(endpoint.baseURLString)/api/interactions/\(encId)/respond"
        } else {
            throw HubAPIError.invalidEndpoint
        }
        guard let url = URL(string: urlString) else { throw HubAPIError.invalidEndpoint }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload: [String: Any] = [
            "decision": decisionValue,
            "answer": decisionValue,
            "value": decisionValue,
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)
        _ = try await performRequest(req)
    }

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
        guard let url = URL(string: "\(endpoint.baseURLString)/api/sessions/\(harness)/send") else {
            throw HubAPIError.invalidEndpoint
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(endpoint.baseURLString, forHTTPHeaderField: "Origin")

        var body: [String: Any] = ["prompt": prompt]
        if let sessionId, !sessionId.isEmpty { body["sessionId"] = sessionId }
        if let sessionKey, !sessionKey.isEmpty { body["sessionKey"] = sessionKey }
        if let agentId, !agentId.isEmpty { body["agentId"] = agentId }
        if let cwd, !cwd.isEmpty { body["cwd"] = cwd }
        if let title, !title.isEmpty { body["title"] = title }
        if let model, !model.isEmpty { body["model"] = model }
        if let expectedTurnId, !expectedTurnId.isEmpty { body["expectedTurnId"] = expectedTurnId }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let data = try await performRequest(req)
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let returnedSid = obj?["sessionId"].map { String(describing: $0) } ?? sessionId ?? ""
        let runId = obj?["runId"] as? String
        return (returnedSid, runId)
    }

    public func interruptSession(
        endpoint: HubEndpoint,
        harness: String,
        sessionId: String,
        turnId: String? = nil,
        runId: String? = nil
    ) async throws {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        if let encH = harness.addingPercentEncoding(withAllowedCharacters: allowed),
           let encS = sessionId.addingPercentEncoding(withAllowedCharacters: allowed),
           let url = URL(string: "\(endpoint.baseURLString)/api/sessions/\(encH)/\(encS)/interrupt") {
            var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let body: [String: Any] = turnId.map { ["turnId": $0] } ?? [:]
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            if (try? await performRequest(req)) != nil {
                return
            }
        }
        if let runId, !runId.isEmpty {
            try await interruptRun(endpoint: endpoint, runId: runId)
        }
    }

    public func interruptRun(endpoint: HubEndpoint, runId: String) async throws {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        guard
            let enc = runId.addingPercentEncoding(withAllowedCharacters: allowed),
            let url = URL(string: "\(endpoint.baseURLString)/api/runs/\(enc)/interrupt")
        else {
            throw HubAPIError.invalidEndpoint
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{}".utf8)
        _ = try await performRequest(req)
    }

    public func updateSessionMeta(
        endpoint: HubEndpoint,
        harness: String,
        sessionId: String,
        title: String? = nil,
        pinned: Bool? = nil
    ) async throws {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        guard
            let encH = harness.addingPercentEncoding(withAllowedCharacters: allowed),
            let encS = sessionId.addingPercentEncoding(withAllowedCharacters: allowed),
            let url = URL(string: "\(endpoint.baseURLString)/api/sessions/\(encH)/\(encS)")
        else {
            throw HubAPIError.invalidEndpoint
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.httpMethod = "PATCH"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [:]
        if let title { body["title"] = title }
        if let pinned { body["pinned"] = pinned }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        _ = try await performRequest(req)
    }

    public func fetchQuickCommands(endpoint: HubEndpoint, cwd: String = "", harness: String = "") async throws -> [HubQuickCommand] {
        var comps = URLComponents(string: endpoint.baseURLString + "/api/quick-commands")
        var items: [URLQueryItem] = []
        if !cwd.isEmpty { items.append(URLQueryItem(name: "cwd", value: cwd)) }
        if !harness.isEmpty { items.append(URLQueryItem(name: "harness", value: harness)) }
        comps?.queryItems = items.isEmpty ? nil : items
        guard let url = comps?.url else { throw HubAPIError.invalidEndpoint }
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10))
        guard
            let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let raw = obj["commands"] as? [[String: Any]]
        else {
            return []
        }
        return raw.enumerated().compactMap { idx, d in HubQuickCommand.fromJSON(d, index: idx) }
    }

    public func fetchWorkspaceDiff(endpoint: HubEndpoint, cwd: String, file: String = "") async throws -> [DiffFileEntry] {
        var comps = URLComponents(string: endpoint.baseURLString + "/api/workspace/diff")
        var items = [URLQueryItem(name: "cwd", value: cwd)]
        if !file.isEmpty { items.append(URLQueryItem(name: "file", value: file)) }
        comps?.queryItems = items
        guard let url = comps?.url else { throw HubAPIError.invalidEndpoint }
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return []
        }
        let diffText = (obj["diff"] as? String) ?? ""
        return UnifiedDiffParser.parse(diffText)
    }

    // MARK: - Unified Assistant Native API

    public func fetchAssistantState(endpoint: HubEndpoint, threadId: String = "") async throws -> AssistantStateSnapshot {
        var comps = URLComponents(string: endpoint.baseURLString + "/api/assistant/state")
        var q = [URLQueryItem(name: "probe", value: "0")]
        if !threadId.isEmpty { q.append(URLQueryItem(name: "threadId", value: threadId)) }
        comps?.queryItems = q
        guard let url = comps?.url else { throw HubAPIError.invalidEndpoint }
        let data = try await performRequest(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 18))
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return AssistantStateSnapshot()
        }
        let threads = (obj["threads"] as? [[String: Any]] ?? []).compactMap(AssistantThreadSummary.fromJSON)
        let activeThread = (obj["activeThread"] as? [String: Any]).flatMap(AssistantThreadDetail.fromJSON)
        let rawModels = (obj["masterModels"] as? [[String: Any]]) ?? []
        let models = rawModels.compactMap { $0["id"] as? String }
        let prefs = obj["preferences"] as? [String: Any]
        let masterModel = (prefs?["masterModel"] as? String) ?? (obj["masterModel"] as? String) ?? models.first ?? ""
        let mode = (prefs?["dispatchMode"] as? String) ?? (obj["dispatchMode"] as? String) ?? "auto"
        return AssistantStateSnapshot(
            threads: threads,
            activeThread: activeThread,
            masterModels: models,
            selectedMasterModel: masterModel,
            dispatchMode: mode
        )
    }

    public func fetchAssistantThread(endpoint: HubEndpoint, threadId: String) async throws -> AssistantThreadDetail {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        guard let enc = threadId.addingPercentEncoding(withAllowedCharacters: allowed) else {
            throw HubAPIError.invalidEndpoint
        }
        let data = try await performGET(endpoint: endpoint, path: "/api/assistant/threads/\(enc)")
        guard
            let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let thDict = obj["thread"] as? [String: Any],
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
        dispatchMode: String = "auto",
        masterModel: String = ""
    ) async throws -> AssistantThreadDetail {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        let target = (threadId?.isEmpty == false) ? threadId! : "new"
        guard
            let enc = target.addingPercentEncoding(withAllowedCharacters: allowed),
            let url = URL(string: "\(endpoint.baseURLString)/api/assistant/threads/\(enc)/messages")
        else {
            throw HubAPIError.invalidEndpoint
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(endpoint.baseURLString, forHTTPHeaderField: "Origin")
        var body: [String: Any] = [
            "prompt": prompt,
            "dispatchMode": dispatchMode,
        ]
        if !masterModel.isEmpty {
            body["masterModel"] = masterModel
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let data = try await performRequest(req)
        guard
            let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let thDict = obj["thread"] as? [String: Any],
            let detail = AssistantThreadDetail.fromJSON(thDict)
        else {
            throw HubAPIError.httpStatus(500, "发送成功但无法解析返回对话")
        }
        return detail
    }

    public func performAssistantTurnAction(
        endpoint: HubEndpoint,
        threadId: String,
        turnId: String,
        action: String
    ) async throws {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        guard
            let encTh = threadId.addingPercentEncoding(withAllowedCharacters: allowed),
            let encTu = turnId.addingPercentEncoding(withAllowedCharacters: allowed),
            let url = URL(string: "\(endpoint.baseURLString)/api/assistant/threads/\(encTh)/turns/\(encTu)/\(action)")
        else {
            throw HubAPIError.invalidEndpoint
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(endpoint.baseURLString, forHTTPHeaderField: "Origin")
        req.httpBody = Data("{}".utf8)
        _ = try await performRequest(req)
    }

    private func performGET(endpoint: HubEndpoint, path: String, allow401: Bool = false) async throws -> Data {
        let cleanPath = path.hasPrefix("/") ? path : "/" + path
        guard let url = URL(string: endpoint.baseURLString + cleanPath) else {
            throw HubAPIError.invalidEndpoint
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "GET"
        return try await performRequest(req, allow401: allow401)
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
            let errObj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let msg = (errObj?["error"] as? String) ?? ""
            throw HubAPIError.httpStatus(http.statusCode, msg)
        }
        return data
    }
}
