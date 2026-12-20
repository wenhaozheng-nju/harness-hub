import Foundation

public struct NativeLocalNotificationAlert: Identifiable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var body: String
    public var deepLinkHash: String

    public init(id: String, title: String, body: String, deepLinkHash: String) {
        self.id = id
        self.title = title
        self.body = body
        self.deepLinkHash = deepLinkHash
    }
}

public struct BackgroundRunDiffEngine: Sendable {
    private var previousStatuses: [String: String] = [:]
    private var notifiedInteractionIds: Set<String> = []
    private var hasSeeded = false

    public init() {}

    public mutating func ingest(
        sessions: [HubSessionSummary],
        interactions: [HubPendingInteraction]
    ) -> [NativeLocalNotificationAlert] {
        var alerts: [NativeLocalNotificationAlert] = []

        if !hasSeeded {
            for s in sessions {
                previousStatuses[s.id] = s.status
            }
            for item in interactions {
                notifiedInteractionIds.insert(item.requestId)
            }
            hasSeeded = true
            return []
        }

        for s in sessions {
            let prev = previousStatuses[s.id]
            previousStatuses[s.id] = s.status
            if prev == "running" && s.status == "idle" {
                alerts.append(
                    NativeLocalNotificationAlert(
                        id: "done-\(s.id)-\(Int(s.updatedAtMs))",
                        title: "\(s.harnessDisplayName) 已完成",
                        body: s.title,
                        deepLinkHash: "#/session/\(s.harness)/\(s.sessionId)"
                    )
                )
            } else if prev == "running" && s.status == "error" {
                alerts.append(
                    NativeLocalNotificationAlert(
                        id: "err-\(s.id)-\(Int(s.updatedAtMs))",
                        title: "\(s.harnessDisplayName) 运行异常",
                        body: s.title,
                        deepLinkHash: "#/session/\(s.harness)/\(s.sessionId)"
                    )
                )
            }
        }

        for item in interactions where !notifiedInteractionIds.contains(item.requestId) {
            notifiedInteractionIds.insert(item.requestId)
            alerts.append(
                NativeLocalNotificationAlert(
                    id: "iq-\(item.requestId)",
                    title: item.title,
                    body: item.prompt.isEmpty ? "点击打开会话处理待确认事项" : item.prompt,
                    deepLinkHash: "#/session/\(item.harness)/\(item.sessionId)"
                )
            )
        }

        return alerts
    }
}

/// Parses SSE `data: {...}` frames emitted by NAS Harness Hub `/api/events`.
public enum HubSSEFrameParser {
    public struct EventFrame: Equatable, Sendable {
        public var type: String
        public var seq: Int?
        public var harness: String?
        public var sessionId: String?
        public var runId: String?
        public var turnId: String?
        public var threadId: String?
        public var delta: String?
        public var text: String?
        public var phase: String?
        public var toolTitle: String?
        public var stillRunning: Bool
        public var rawJSON: String

        public init(
            type: String,
            seq: Int?,
            harness: String?,
            sessionId: String?,
            runId: String? = nil,
            turnId: String? = nil,
            threadId: String? = nil,
            delta: String? = nil,
            text: String? = nil,
            phase: String? = nil,
            toolTitle: String? = nil,
            stillRunning: Bool = false,
            rawJSON: String
        ) {
            self.type = type
            self.seq = seq
            self.harness = harness
            self.sessionId = sessionId
            self.runId = runId
            self.turnId = turnId
            self.threadId = threadId
            self.delta = delta
            self.text = text
            self.phase = phase
            self.toolTitle = toolTitle
            self.stillRunning = stillRunning
            self.rawJSON = rawJSON
        }
    }

    public static func parseDataLine(_ line: String) -> EventFrame? {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("data:") else { return nil }
        let payload = String(trimmed.dropFirst(5)).trimmingCharacters(in: .whitespaces)
        guard
            let data = payload.data(using: .utf8),
            let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            let type = obj["type"] as? String
        else {
            return nil
        }
        let seq = (obj["seq"] as? NSNumber)?.intValue
        let harness = obj["harness"] as? String
        let sessionId = obj["sessionId"].map { String(describing: $0) }
        let runId = obj["runId"] as? String
        let turnId = obj["turnId"] as? String
        let threadId = obj["threadId"] as? String
        let delta = obj["delta"] as? String
        let text = obj["text"] as? String
        let phase = obj["phase"] as? String
        let toolTitle = (obj["title"] as? String)
            ?? (obj["toolTitle"] as? String)
            ?? (obj["name"] as? String)
            ?? (obj["tool"] as? String)
        let stillRunning = (obj["stillRunning"] as? Bool) ?? false
        return EventFrame(
            type: type,
            seq: seq,
            harness: harness,
            sessionId: sessionId,
            runId: runId,
            turnId: turnId,
            threadId: threadId,
            delta: delta,
            text: text,
            phase: phase,
            toolTitle: toolTitle,
            stillRunning: stillRunning,
            rawJSON: payload
        )
    }
}

public struct LiveRunStreamState: Equatable, Sendable {
    public var harness: String
    public var sessionId: String
    public var runId: String?
    public var turnId: String?
    public var streamingText: String = ""
    public var commentaryText: String = ""
    public var reasoningText: String = ""
    public var recentTools: [String] = []
    public var isRunning: Bool = false

    public init(harness: String = "", sessionId: String = "", runId: String? = nil, turnId: String? = nil, isRunning: Bool = false) {
        self.harness = harness
        self.sessionId = sessionId
        self.runId = runId
        self.turnId = turnId
        self.isRunning = isRunning
    }

    public var isStreaming: Bool {
        get { isRunning }
        set { isRunning = newValue }
    }

    public var liveText: String { streamingText }
    public var liveCommentary: String { commentaryText }
    public var liveReasoning: String { reasoningText }
    public var activeToolTitle: String? { recentTools.last }

    public mutating func reset() {
        runId = nil
        turnId = nil
        streamingText = ""
        commentaryText = ""
        reasoningText = ""
        recentTools.removeAll()
        isRunning = false
    }

    public mutating func apply(_ frame: HubSSEFrameParser.EventFrame) {
        if let r = frame.runId, !r.isEmpty { runId = r }
        if let t = frame.turnId, !t.isEmpty { turnId = t }

        switch frame.type {
        case "run.started":
            isRunning = true
            streamingText = ""
            commentaryText = ""
            reasoningText = ""
            recentTools.removeAll()

        case "run.commentary":
            isRunning = true
            if let txt = frame.text?.trimmingCharacters(in: .whitespacesAndNewlines), !txt.isEmpty {
                commentaryText = txt
            }

        case "run.delta":
            isRunning = true
            if frame.phase == "commentary" {
                if let full = frame.text {
                    commentaryText = full
                } else if let d = frame.delta {
                    commentaryText += d
                }
            } else {
                if let full = frame.text {
                    streamingText = full
                } else if let d = frame.delta {
                    streamingText += d
                }
            }

        case "run.message":
            if frame.phase == "commentary" {
                if let txt = frame.text, !txt.isEmpty { commentaryText = txt }
            } else if let txt = frame.text, !txt.isEmpty {
                streamingText = txt
            }

        case "run.reasoning", "run.reasoning_done":
            if let full = frame.text {
                reasoningText = full
            } else if let d = frame.delta {
                reasoningText += d
            }

        case "run.tool":
            if let tool = frame.toolTitle, !tool.isEmpty {
                if recentTools.last != tool {
                    recentTools.append(tool)
                    if recentTools.count > 6 {
                        recentTools.removeFirst(recentTools.count - 6)
                    }
                }
            }

        case "run.completed", "run.error":
            if !frame.stillRunning {
                isRunning = false
            }

        default:
            break
        }
    }
}
