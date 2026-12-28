import Foundation

// MARK: - Background Run Transition & Interaction Notification Differ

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

public typealias HubNotificationCandidate = NativeLocalNotificationAlert

public struct BackgroundRunDiffEngine: Sendable {
    private var previousStatuses: [String: String] = [:]
    private var notifiedInteractionIds: Set<String> = []
    private var hasSeeded = false

    public init() {}

    public mutating func reset() {
        previousStatuses.removeAll()
        notifiedInteractionIds.removeAll()
        hasSeeded = false
    }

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

        let liveSessionIds = Set(sessions.map(\.id))
        if previousStatuses.count > liveSessionIds.count + 200 {
            previousStatuses = previousStatuses.filter { liveSessionIds.contains($0.key) }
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
                        deepLinkHash: HubDeepLinkParser.formatHash(.session(harness: s.harness, sessionId: s.sessionId))
                    )
                )
            } else if prev == "running" && s.status == "error" {
                alerts.append(
                    NativeLocalNotificationAlert(
                        id: "err-\(s.id)-\(Int(s.updatedAtMs))",
                        title: "\(s.harnessDisplayName) 运行异常",
                        body: s.title,
                        deepLinkHash: HubDeepLinkParser.formatHash(.session(harness: s.harness, sessionId: s.sessionId))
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
                    deepLinkHash: HubDeepLinkParser.formatHash(.session(harness: item.harness, sessionId: item.sessionId))
                )
            )
        }

        return alerts
    }
}

// MARK: - Complete SSE Frame & Parser (/api/events)

public struct HubSSEFrame: Equatable, Sendable {
    public var type: String
    public var seq: Int?
    public var clientId: String?
    public var replayReset: Bool
    public var harness: String?
    public var sessionId: String?
    public var runId: String?
    public var turnId: String?
    public var requestId: String?
    public var delta: String?
    public var text: String?
    public var phase: String?
    public var title: String?
    public var status: String?
    public var error: String?
    public var reason: String?
    public var interrupted: Bool
    public var aborted: Bool
    public var canSteer: Bool?
    public var online: Bool?
    public var threadId: String?
    public var assistantAttempt: Int?
    public var rawJSONData: Data?

    // Additional real server fields used by LiveRunStreamState & AppCoordinator
    public var stillRunning: Bool
    public var retired: Bool
    public var steered: Bool
    public var replayed: Bool
    public var itemId: String?
    public var progressText: String?
    public var heartbeatState: String?

    public var toolTitle: String? { title }

    public var rawJSON: String {
        rawJSONData.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }

    public init(
        type: String,
        seq: Int? = nil,
        clientId: String? = nil,
        replayReset: Bool = false,
        harness: String? = nil,
        sessionId: String? = nil,
        runId: String? = nil,
        turnId: String? = nil,
        requestId: String? = nil,
        delta: String? = nil,
        text: String? = nil,
        phase: String? = nil,
        title: String? = nil,
        status: String? = nil,
        error: String? = nil,
        reason: String? = nil,
        interrupted: Bool = false,
        aborted: Bool = false,
        canSteer: Bool? = nil,
        online: Bool? = nil,
        threadId: String? = nil,
        assistantAttempt: Int? = nil,
        rawJSONData: Data? = nil,
        stillRunning: Bool = false,
        retired: Bool = false,
        steered: Bool = false,
        replayed: Bool = false,
        itemId: String? = nil,
        progressText: String? = nil,
        heartbeatState: String? = nil
    ) {
        self.type = type
        self.seq = seq
        self.clientId = clientId
        self.replayReset = replayReset
        self.harness = harness
        self.sessionId = sessionId
        self.runId = runId
        self.turnId = turnId
        self.requestId = requestId
        self.delta = delta
        self.text = text
        self.phase = phase
        self.title = title
        self.status = status
        self.error = error
        self.reason = reason
        self.interrupted = interrupted
        self.aborted = aborted
        self.canSteer = canSteer
        self.online = online
        self.threadId = threadId
        self.assistantAttempt = assistantAttempt
        self.rawJSONData = rawJSONData
        self.stillRunning = stillRunning
        self.retired = retired
        self.steered = steered
        self.replayed = replayed
        self.itemId = itemId
        self.progressText = progressText
        self.heartbeatState = heartbeatState
    }

    /// Decodes rawJSONData into a JSON dictionary so AppCoordinator can inspect full nested payloads
    /// (session, interaction, turn, thread, dispatch, acceptance, groups, masterHealth, link, activeRuns, etc.).
    public func decodedJSONObject() -> [String: Any]? {
        guard let data = rawJSONData else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}

/// Parses SSE id: + data: {...} frames emitted by NAS Harness Hub /api/events.
public enum HubSSEFrameParser {
    public typealias EventFrame = HubSSEFrame

    public static func parseDataLine(_ line: String) -> HubSSEFrame? {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("data:") else { return nil }
        return parseSSEEvent(idLine: nil, dataLine: trimmed)
    }

    public static func parseSSEEvent(idLine: String?, dataLine: String) -> HubSSEFrame? {
        let trimmedData = dataLine.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload: String
        if trimmedData.hasPrefix("data:") {
            payload = String(trimmedData.dropFirst(5)).trimmingCharacters(in: .whitespaces)
        } else if trimmedData.hasPrefix("{") {
            payload = trimmedData
        } else {
            return nil
        }

        guard
            !payload.isEmpty,
            let data = payload.data(using: .utf8),
            let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            let type = obj["type"] as? String,
            !type.isEmpty
        else {
            return nil
        }

        let idLineSeq = parseIdLineSeq(idLine)
        let jsonSeq = parseInt(obj["seq"])
        let seq = jsonSeq ?? idLineSeq

        let interactionObj = obj["interaction"] as? [String: Any]
        let turnObj = obj["turn"] as? [String: Any]
        let threadObj = obj["thread"] as? [String: Any]

        let clientId = nonEmptyString(obj["clientId"])
        let replayReset = (obj["replayReset"] as? Bool) ?? false

        let harness = nonEmptyString(obj["harness"]) ?? nonEmptyString(interactionObj?["harness"])
        let sessionId = stringifyID(obj["sessionId"]) ?? stringifyID(interactionObj?["sessionId"])
        let runId = nonEmptyString(obj["runId"])
        let turnId = stringifyID(obj["turnId"]) ?? stringifyID(turnObj?["id"])
        let requestId = stringifyID(obj["requestId"]) ?? stringifyID(interactionObj?["requestId"])

        let delta = obj["delta"] as? String
        let progressText = nonEmptyString(obj["progressText"])
        let rawText = obj["text"] as? String
        let text = rawText ?? ((type == "run.progress" || type == "assistant.dispatch.progress") ? progressText : nil)
        let phase = nonEmptyString(obj["phase"])
        let title = nonEmptyString(obj["title"])
            ?? nonEmptyString(obj["toolTitle"])
            ?? nonEmptyString(obj["name"])
            ?? nonEmptyString(obj["tool"])
        let heartbeatState = nonEmptyString(obj["state"])
        let status = nonEmptyString(obj["status"]) ?? heartbeatState
        let error = nonEmptyString(obj["error"]) ?? nonEmptyString(obj["errorText"])
        let reason = nonEmptyString(obj["reason"])

        let interrupted = (obj["interrupted"] as? Bool) ?? (status == "interrupted")
        let aborted = (obj["aborted"] as? Bool) ?? false
        let canSteer = obj["canSteer"] as? Bool
        let online = (obj["online"] as? Bool) ?? (obj["copilotDesktopOnline"] as? Bool)
        let threadId = stringifyID(obj["threadId"]) ?? stringifyID(threadObj?["id"])
        let assistantAttempt = parseInt(obj["attempt"]) ?? parseInt(obj["assistantAttempt"])

        let stillRunning = (obj["stillRunning"] as? Bool) ?? false
        let retired = (obj["retired"] as? Bool) ?? false
        let steered = (obj["steered"] as? Bool) ?? false
        let replayed = (obj["replayed"] as? Bool) ?? false
        let itemId = stringifyID(obj["itemId"]) ?? stringifyID(obj["messageId"])

        return HubSSEFrame(
            type: type,
            seq: seq,
            clientId: clientId,
            replayReset: replayReset,
            harness: harness,
            sessionId: sessionId,
            runId: runId,
            turnId: turnId,
            requestId: requestId,
            delta: delta,
            text: text,
            phase: phase,
            title: title,
            status: status,
            error: error,
            reason: reason,
            interrupted: interrupted,
            aborted: aborted,
            canSteer: canSteer,
            online: online,
            threadId: threadId,
            assistantAttempt: assistantAttempt,
            rawJSONData: data,
            stillRunning: stillRunning,
            retired: retired,
            steered: steered,
            replayed: replayed,
            itemId: itemId,
            progressText: progressText,
            heartbeatState: heartbeatState
        )
    }

    private static func parseIdLineSeq(_ idLine: String?) -> Int? {
        guard let raw = idLine?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let body: String
        if raw.hasPrefix("id:") {
            body = String(raw.dropFirst(3)).trimmingCharacters(in: .whitespaces)
        } else {
            body = raw
        }
        return Int(body)
    }

    private static func parseInt(_ raw: Any?) -> Int? {
        if let n = raw as? NSNumber {
            // Avoid treating JSON booleans as 0/1
            if CFGetTypeID(n) == CFBooleanGetTypeID() { return nil }
            return n.intValue
        }
        if let s = raw as? String {
            return Int(s.trimmingCharacters(in: .whitespaces))
        }
        return nil
    }

    private static func nonEmptyString(_ raw: Any?) -> String? {
        guard let s = raw as? String, !s.isEmpty else { return nil }
        return s
    }

    private static func stringifyID(_ raw: Any?) -> String? {
        guard let value = raw, !(value is NSNull) else { return nil }
        if let s = value as? String {
            return s.isEmpty ? nil : s
        }
        if let n = value as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() { return nil }
            return n.stringValue
        }
        let desc = String(describing: value)
        return desc.isEmpty ? nil : desc
    }
}

/// Byte-stream SSE line decoder that preserves empty lines (`""`) so blank-line event boundaries
/// (`\n\n` / `\r\n\r\n`) are never skipped (unlike Foundation's `AsyncBytes.lines`).
public struct HubSSEByteLineDecoder: Sendable {
    private var buffer: [UInt8] = []

    public init() {}

    public mutating func reset() {
        buffer.removeAll(keepingCapacity: true)
    }

    /// Feeds a single byte and returns a decoded UTF-8 line (with trailing `\r` stripped)
    /// whenever `\n` (0x0A) is encountered, including `""` for empty lines.
    public mutating func feedByte(_ byte: UInt8) -> String? {
        if byte == 0x0A {
            if buffer.last == 0x0D {
                buffer.removeLast()
            }
            let line = String(decoding: buffer, as: UTF8.self)
            buffer.removeAll(keepingCapacity: true)
            return line
        }
        buffer.append(byte)
        return nil
    }

    public mutating func feedBytes<S: Sequence>(_ bytes: S) -> [String] where S.Element == UInt8 {
        var lines: [String] = []
        for byte in bytes {
            if let line = feedByte(byte) {
                lines.append(line)
            }
        }
        return lines
    }

    public mutating func feedData(_ data: Data) -> [String] {
        feedBytes(data)
    }

    /// Flushes any trailing unterminated bytes at EOF.
    public mutating func finish() -> String? {
        guard !buffer.isEmpty else { return nil }
        if buffer.last == 0x0D {
            buffer.removeLast()
        }
        let line = String(decoding: buffer, as: UTF8.self)
        buffer.removeAll(keepingCapacity: true)
        return line
    }
}

/// Stateful line-by-line SSE event accumulator that tracks id: and multi-line data: blocks
/// and emits complete HubSSEFrame values on blank-line event boundaries.
public struct HubSSEEventAccumulator: Sendable {
    private var pendingIdLine: String?
    private var pendingDataLines: [String] = []

    public init() {}

    public mutating func reset() {
        pendingIdLine = nil
        pendingDataLines.removeAll(keepingCapacity: true)
    }

    /// Feeds a single raw SSE line (without trailing newline) and returns a parsed frame
    /// when a blank line finishes the current event.
    public mutating func feedLine(_ rawLine: String) -> HubSSEFrame? {
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
        if line.isEmpty {
            return flush()
        }
        if line.hasPrefix(":") {
            // SSE comment / keepalive
            return nil
        }
        if line.hasPrefix("id:") {
            pendingIdLine = line
            return nil
        }
        if line.hasPrefix("data:") {
            var payload = String(line.dropFirst(5))
            if payload.hasPrefix(" ") {
                payload.removeFirst()
            }
            pendingDataLines.append(payload)
            return nil
        }
        return nil
    }

    public mutating func flush() -> HubSSEFrame? {
        guard !pendingDataLines.isEmpty else {
            pendingIdLine = nil
            return nil
        }
        let joinedData = pendingDataLines.joined(separator: "\n")
        let idLine = pendingIdLine
        pendingIdLine = nil
        pendingDataLines.removeAll(keepingCapacity: true)
        return HubSSEFrameParser.parseSSEEvent(idLine: idLine, dataLine: joinedData)
    }
}

// MARK: - Session-Scoped Live Run Stream State

public struct LiveRunStreamState: Equatable, Sendable {
    public var targetHarness: String?
    public var targetSessionId: String?

    public var startedAt: Date?
    public var stepCount: Int = 0
    public var commentaries: [String] = []
    public var liveCommentary: String = ""
    public var reasoningText: String = ""
    public var reasoningDone: Bool = false
    public var recentTools: [String] = []
    public var activeToolTitle: String?
    public var progressText: String?
    public var liveText: String = ""
    public var errorText: String?
    public var isStreaming: Bool = false
    public var activeRunId: String?
    public var activeTurnId: String?
    public var canSteer: Bool? = nil

    public var heartbeatState: String?
    public var lastActivityAt: Date?
    public var isInterrupted: Bool = false

    private var lastDeltaSegmentId: String?
    private var lastCommentarySegmentId: String?
    private var lastCompletedRunId: String?

    private static let maxRecentTools = 12
    private static let maxCommentaries = 24

    public init(
        targetHarness: String? = nil,
        targetSessionId: String? = nil,
        activeRunId: String? = nil,
        activeTurnId: String? = nil,
        isStreaming: Bool = false,
        canSteer: Bool? = nil
    ) {
        self.targetHarness = targetHarness?.isEmpty == true ? nil : targetHarness
        self.targetSessionId = targetSessionId?.isEmpty == true ? nil : targetSessionId
        self.activeRunId = activeRunId
        self.activeTurnId = activeTurnId
        self.isStreaming = isStreaming
        self.canSteer = canSteer
    }

    // Backwards-compatible computed aliases
    public var harness: String { targetHarness ?? "" }
    public var sessionId: String { targetSessionId ?? "" }
    public var runId: String? { activeRunId }
    public var turnId: String? { activeTurnId }
    public var isRunning: Bool { isStreaming }
    public var streamingText: String { liveText }
    public var liveReasoning: String { reasoningText }

    /// Binds this stream accumulator to a specific focused session and clears prior run state.
    public mutating func bind(harness: String, sessionId: String) {
        let cleanHarness = harness.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanSession = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        targetHarness = cleanHarness.isEmpty ? nil : cleanHarness
        targetSessionId = cleanSession.isEmpty ? nil : cleanSession
        reset()
    }

    public mutating func unbind() {
        targetHarness = nil
        targetSessionId = nil
        reset()
    }

    public mutating func reset() {
        startedAt = nil
        stepCount = 0
        commentaries.removeAll()
        liveCommentary = ""
        reasoningText = ""
        reasoningDone = false
        recentTools.removeAll()
        activeToolTitle = nil
        progressText = nil
        liveText = ""
        errorText = nil
        isStreaming = false
        activeRunId = nil
        activeTurnId = nil
        canSteer = nil
        heartbeatState = nil
        lastActivityAt = nil
        isInterrupted = false
        lastDeltaSegmentId = nil
        lastCommentarySegmentId = nil
        lastCompletedRunId = nil
    }

    /// Returns whether the live stream card should remain visible given the persisted session messages.
    /// Prevents duplicate rendering once the completed assistant reply is already in `persistedMessages`.
    public func shouldDisplayCard(persistedMessages: [HubMessageItem]) -> Bool {
        if isStreaming { return true }
        if let err = errorText, !err.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        let trimmedLive = liveText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedLive.isEmpty {
            return false
        }
        if let lastAssistant = persistedMessages.last(where: { $0.role == "assistant" }) {
            let persistedClean = MarkdownBlockParser.stripProtocolNoise(lastAssistant.text)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let liveClean = MarkdownBlockParser.stripProtocolNoise(trimmedLive)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !persistedClean.isEmpty && (persistedClean == liveClean || persistedClean.hasSuffix(liveClean)) {
                return false
            }
        }
        return true
    }

    public mutating func apply(_ frame: HubSSEFrame) {
        guard frame.type.hasPrefix("run.") else { return }
        guard !frame.retired else { return }
        guard matchesTarget(frame) else { return }

        // Ignore historical replay frames for non-streaming runs so opening/reconnecting never replays finished turns.
        if frame.replayed {
            if frame.type == "run.started"
                || frame.type == "run.tool"
                || frame.type == "run.progress"
                || frame.type == "run.message"
                || frame.type == "run.delta"
                || frame.type == "run.commentary"
                || frame.type == "run.reasoning"
                || frame.type == "run.reasoning_done" {
                return
            }
            if !isStreaming && (frame.type == "run.completed" || frame.type == "run.error") {
                return
            }
        }

        // Ignore late events from an earlier run on the same session unless steering shares the active turnId.
        if frame.type != "run.started",
           let frRun = frame.runId, !frRun.isEmpty {
            if isStreaming,
               let curRun = activeRunId, !curRun.isEmpty,
               frRun != curRun {
                let sharesTurn = activeTurnId != nil && !activeTurnId!.isEmpty && frame.turnId == activeTurnId
                if !sharesTurn {
                    return
                }
            } else if !isStreaming,
                      let completed = lastCompletedRunId, !completed.isEmpty,
                      frRun == completed {
                return
            }
        }

        let now = Date()

        // If a new run's live frames arrive after a prior run completed (e.g. without a preceding run.started),
        // clear the previous run's stale turn buffers before applying the new run's frames.
        if !isStreaming,
           frame.type != "run.started",
           let completed = lastCompletedRunId, !completed.isEmpty,
           let frRun = frame.runId, !frRun.isEmpty,
           frRun != completed {
            clearTurnBuffersForNewRun(now: now)
        }

        switch frame.type {
        case "run.started":
            if frame.steered,
               let curTurn = activeTurnId, !curTurn.isEmpty,
               let frTurn = frame.turnId, !frTurn.isEmpty,
               frTurn != curTurn {
                return
            }
            if !frame.steered {
                startedAt = now
                stepCount = 0
                commentaries.removeAll()
                liveCommentary = ""
                reasoningText = ""
                reasoningDone = false
                recentTools.removeAll()
                activeToolTitle = nil
                progressText = nil
                liveText = ""
                errorText = nil
                isInterrupted = false
                lastDeltaSegmentId = nil
                lastCommentarySegmentId = nil
                lastCompletedRunId = nil
            } else if startedAt == nil {
                startedAt = now
            }
            isStreaming = true
            heartbeatState = "running"
            lastActivityAt = now
            if let r = frame.runId, !r.isEmpty {
                let keepExistingForSteer = frame.steered && activeRunId != nil && frame.turnId == activeTurnId
                if !keepExistingForSteer {
                    activeRunId = r
                }
            }
            if let t = frame.turnId, !t.isEmpty {
                activeTurnId = t
            }
            if let cs = frame.canSteer {
                canSteer = cs
            } else if targetHarness?.lowercased() == "codex" {
                canSteer = true
            }

        case "run.commentary":
            touchActive(frame, now: now)
            if let txt = frame.text?.trimmingCharacters(in: .whitespacesAndNewlines), !txt.isEmpty {
                appendCommentary(txt)
            }
            liveCommentary = ""

        case "run.delta":
            touchActive(frame, now: now)
            if frame.phase == "commentary" {
                if let full = frame.text {
                    liveCommentary = full
                } else if let d = frame.delta {
                    if let segId = frame.itemId, !segId.isEmpty,
                       let lastSeg = lastCommentarySegmentId, segId != lastSeg {
                        promoteLiveCommentary()
                        liveCommentary = d
                    } else {
                        liveCommentary += d
                    }
                }
                if let segId = frame.itemId, !segId.isEmpty {
                    lastCommentarySegmentId = segId
                }
            } else {
                promoteLiveCommentary()
                if let full = frame.text {
                    liveText = full
                } else if let d = frame.delta {
                    if let segId = frame.itemId, !segId.isEmpty,
                       let lastSeg = lastDeltaSegmentId, segId != lastSeg {
                        let prev = liveText.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !prev.isEmpty {
                            appendCommentary(prev)
                        }
                        liveText = d
                    } else {
                        liveText += d
                    }
                }
                if let segId = frame.itemId, !segId.isEmpty {
                    lastDeltaSegmentId = segId
                }
            }

        case "run.message":
            updateRunAndTurn(frame)
            lastActivityAt = now
            if startedAt == nil { startedAt = now }
            if frame.phase == "commentary" {
                if let txt = frame.text?.trimmingCharacters(in: .whitespacesAndNewlines), !txt.isEmpty {
                    appendCommentary(txt)
                }
                liveCommentary = ""
            } else if let txt = frame.text, !txt.isEmpty {
                promoteLiveCommentary()
                liveText = txt
            }

        case "run.reasoning":
            touchActive(frame, now: now)
            reasoningDone = false
            if let full = frame.text {
                reasoningText = full
            } else if let d = frame.delta {
                reasoningText += d
            }

        case "run.reasoning_done":
            updateRunAndTurn(frame)
            lastActivityAt = now
            if startedAt == nil { startedAt = now }
            reasoningDone = true
            if let full = frame.text, !full.isEmpty {
                reasoningText = full
            } else if let d = frame.delta, !d.isEmpty {
                reasoningText += d
            }
            stepCount += 1

        case "run.tool":
            touchActive(frame, now: now)
            if let tool = frame.title?.trimmingCharacters(in: .whitespacesAndNewlines), !tool.isEmpty {
                activeToolTitle = tool
                if recentTools.last != tool {
                    recentTools.append(tool)
                    if recentTools.count > Self.maxRecentTools {
                        recentTools.removeFirst(recentTools.count - Self.maxRecentTools)
                    }
                    stepCount += 1
                }
            }

        case "run.progress":
            touchActive(frame, now: now)
            let candidate = (frame.progressText ?? frame.text ?? frame.title)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if let prog = candidate, !prog.isEmpty {
                if progressText != prog {
                    stepCount += 1
                }
                progressText = prog
            }

        case "run.heartbeat":
            updateRunAndTurn(frame)
            lastActivityAt = now
            if startedAt == nil { startedAt = now }
            if let st = frame.heartbeatState ?? frame.status, !st.isEmpty {
                heartbeatState = st
                if st == "running" || st == "starting" || st == "checking_native" || st == "waiting_input" {
                    isStreaming = true
                }
            }

        case "run.completed":
            updateRunAndTurn(frame)
            lastActivityAt = now
            if frame.stillRunning {
                isStreaming = true
                return
            }
            promoteLiveCommentary()
            if let txt = frame.text, !txt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if liveText.isEmpty || txt.count >= liveText.count || liveText.contains("…[已截断") {
                    liveText = txt
                }
            }
            isInterrupted = frame.interrupted || frame.aborted || frame.status == "interrupted"
            isStreaming = false
            canSteer = false
            activeToolTitle = nil
            progressText = nil
            heartbeatState = nil
            errorText = nil
            if let completedRun = frame.runId ?? activeRunId {
                lastCompletedRunId = completedRun
            }
            activeRunId = nil
            activeTurnId = nil

        case "run.error":
            if !isStreaming,
               let completed = lastCompletedRunId,
               let frRun = frame.runId,
               completed == frRun {
                return
            }
            updateRunAndTurn(frame)
            lastActivityAt = now
            let err = (frame.error ?? frame.text ?? frame.reason)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            errorText = (err?.isEmpty == false) ? err! : "执行异常"
            if !frame.stillRunning {
                if let failedRun = frame.runId ?? activeRunId {
                    lastCompletedRunId = failedRun
                }
                isStreaming = false
                canSteer = false
                activeToolTitle = nil
                heartbeatState = nil
                activeRunId = nil
                activeTurnId = nil
            }

        default:
            break
        }
    }

    // MARK: Private Stream Helpers

    private func matchesTarget(_ frame: HubSSEFrame) -> Bool {
        let fh = frame.harness?.trimmingCharacters(in: .whitespacesAndNewlines)
        let fs = frame.sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasFrameHarness = fh?.isEmpty == false
        let hasFrameSession = fs?.isEmpty == false

        if hasFrameHarness || hasFrameSession {
            guard let th = targetHarness, !th.isEmpty,
                  let ts = targetSessionId, !ts.isEmpty else {
                return false
            }
            if hasFrameHarness && fh != th { return false }
            if hasFrameSession && fs != ts { return false }
            return true
        }
        return true
    }

    private mutating func clearTurnBuffersForNewRun(now: Date) {
        startedAt = now
        stepCount = 0
        commentaries.removeAll()
        liveCommentary = ""
        reasoningText = ""
        reasoningDone = false
        recentTools.removeAll()
        activeToolTitle = nil
        progressText = nil
        liveText = ""
        errorText = nil
        isInterrupted = false
        lastDeltaSegmentId = nil
        lastCommentarySegmentId = nil
        lastCompletedRunId = nil
    }

    private mutating func touchActive(_ frame: HubSSEFrame, now: Date) {
        updateRunAndTurn(frame)
        isStreaming = true
        lastActivityAt = now
        if startedAt == nil { startedAt = now }
    }

    private mutating func updateRunAndTurn(_ frame: HubSSEFrame) {
        if let r = frame.runId, !r.isEmpty { activeRunId = r }
        if let t = frame.turnId, !t.isEmpty { activeTurnId = t }
    }

    private mutating func promoteLiveCommentary() {
        let trimmed = liveCommentary.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            appendCommentary(trimmed)
        }
        liveCommentary = ""
    }

    private mutating func appendCommentary(_ text: String) {
        guard commentaries.last != text else { return }
        commentaries.append(text)
        if commentaries.count > Self.maxCommentaries {
            commentaries.removeFirst(commentaries.count - Self.maxCommentaries)
        }
        stepCount += 1
    }
}

/// Coalesces rapid `run.delta` / `run.reasoning` SSE chunks for the same target stream
/// so fast streaming outputs do not trigger per-token MainActor SwiftUI diff storms.
public struct HubSSEDeltaCoalescer: Sendable {
    public let maxBufferedUTF16Count: Int
    public let maxBufferedFrames: Int
    private var buffered: HubSSEFrame?
    private var bufferedCount: Int = 0

    public init(maxBufferedUTF16Count: Int = 512, maxBufferedFrames: Int = 12) {
        self.maxBufferedUTF16Count = max(16, maxBufferedUTF16Count)
        self.maxBufferedFrames = max(1, maxBufferedFrames)
    }

    public var hasBufferedFrame: Bool {
        buffered != nil
    }

    public static func isCoalescable(_ frame: HubSSEFrame) -> Bool {
        guard !frame.replayed else { return false }
        guard frame.type == "run.delta" || frame.type == "run.reasoning" else { return false }
        guard let delta = frame.delta, !delta.isEmpty else { return false }
        return true
    }

    private static func sharesStreamKey(_ lhs: HubSSEFrame, _ rhs: HubSSEFrame) -> Bool {
        lhs.type == rhs.type
            && lhs.harness == rhs.harness
            && lhs.sessionId == rhs.sessionId
            && lhs.runId == rhs.runId
            && lhs.turnId == rhs.turnId
            && lhs.itemId == rhs.itemId
    }

    public mutating func ingest(_ frame: HubSSEFrame) -> (flushed: HubSSEFrame?, immediate: HubSSEFrame?) {
        guard Self.isCoalescable(frame) else {
            let previous = flush()
            return (previous, frame)
        }

        if var current = buffered {
            if Self.sharesStreamKey(current, frame) {
                current.delta = (current.delta ?? "") + (frame.delta ?? "")
                if let seq = frame.seq { current.seq = seq }
                if let p = frame.progressText, !p.isEmpty { current.progressText = p }
                if let hb = frame.heartbeatState, !hb.isEmpty { current.heartbeatState = hb }
                bufferedCount += 1
                if (current.delta?.utf16.count ?? 0) >= maxBufferedUTF16Count || bufferedCount >= maxBufferedFrames {
                    buffered = nil
                    bufferedCount = 0
                    return (current, nil)
                }
                buffered = current
                return (nil, nil)
            } else {
                buffered = frame
                bufferedCount = 1
                return (current, nil)
            }
        }

        if (frame.delta?.utf16.count ?? 0) >= maxBufferedUTF16Count || maxBufferedFrames <= 1 {
            return (frame, nil)
        }
        buffered = frame
        bufferedCount = 1
        return (nil, nil)
    }

    public mutating func flush() -> HubSSEFrame? {
        defer {
            buffered = nil
            bufferedCount = 0
        }
        return buffered
    }
}

// MARK: - Foreground Watchdog Poll Policy

public struct HubWatchdogPollDecision: Equatable, Sendable {
    public var reconnectSSE: Bool
    public var refreshBootstrap: Bool
    public var refreshActiveDetail: Bool
    public var refreshAssistant: Bool

    public var hasAnyAction: Bool {
        reconnectSSE || refreshBootstrap || refreshActiveDetail || refreshAssistant
    }

    public init(
        reconnectSSE: Bool = false,
        refreshBootstrap: Bool = false,
        refreshActiveDetail: Bool = false,
        refreshAssistant: Bool = false
    ) {
        self.reconnectSSE = reconnectSSE
        self.refreshBootstrap = refreshBootstrap
        self.refreshActiveDetail = refreshActiveDetail
        self.refreshAssistant = refreshAssistant
    }

    public static let none = HubWatchdogPollDecision()
}

public enum HubWatchdogPolicy {
    public static let sseFrameReconnectThresholdSec: TimeInterval = 26.0
    public static let sseDataSilenceThresholdSec: TimeInterval = 12.0
    public static let degradedDataSilenceThresholdSec: TimeInterval = 4.0
    public static let sseBootstrapCooldownSec: TimeInterval = 20.0
    public static let sseDetailCooldownSec: TimeInterval = 16.0
    public static let sseAssistantCooldownSec: TimeInterval = 16.0
    public static let sseComposingGraceSec: TimeInterval = 1.2
    public static let degradedComposingGraceSec: TimeInterval = 0.9

    public static func isComposingInput(
        sseConnected: Bool,
        hasMarkedText: Bool = false,
        sinceLastComposerEditSec: TimeInterval
    ) -> Bool {
        if hasMarkedText { return true }
        guard sinceLastComposerEditSec >= 0 else { return false }
        let threshold = sseConnected ? sseComposingGraceSec : degradedComposingGraceSec
        return sinceLastComposerEditSec < threshold
    }

    public static func evaluate(
        sseConnected: Bool,
        frameSilenceSec: TimeInterval,
        dataSilenceSec: TimeInterval,
        runningSessionCount: Int,
        activeSessionRunning: Bool,
        activeTurnRunning: Bool,
        assistantAttentionCount: Int = 0,
        assistantTabSelected: Bool = false,
        hasAssistantThreads: Bool = false,
        hasActiveDetail: Bool,
        isComposingInput: Bool,
        sinceLastBootstrapSec: TimeInterval,
        sinceLastDetailSec: TimeInterval,
        sinceLastAssistantSec: TimeInterval
    ) -> HubWatchdogPollDecision {
        // Static unread/awaiting_confirm/needs_escalation badges must never count as running work.
        _ = assistantAttentionCount
        if sseConnected {
            if frameSilenceSec > sseFrameReconnectThresholdSec {
                return HubWatchdogPollDecision(
                    reconnectSSE: true,
                    refreshBootstrap: true,
                    refreshActiveDetail: hasActiveDetail,
                    refreshAssistant: assistantTabSelected || hasAssistantThreads || activeTurnRunning
                )
            }
            guard !isComposingInput, dataSilenceSec > sseDataSilenceThresholdSec else {
                return .none
            }
            let hasRunningWork = runningSessionCount > 0 || activeSessionRunning || activeTurnRunning
            guard hasRunningWork else {
                return .none
            }
            return HubWatchdogPollDecision(
                reconnectSSE: false,
                refreshBootstrap: sinceLastBootstrapSec >= sseBootstrapCooldownSec,
                refreshActiveDetail: hasActiveDetail && activeSessionRunning && sinceLastDetailSec >= sseDetailCooldownSec,
                refreshAssistant: activeTurnRunning && sinceLastAssistantSec >= sseAssistantCooldownSec
            )
        } else {
            guard !isComposingInput, dataSilenceSec > degradedDataSilenceThresholdSec else {
                return .none
            }
            return HubWatchdogPollDecision(
                reconnectSSE: false,
                refreshBootstrap: true,
                refreshActiveDetail: hasActiveDetail,
                refreshAssistant: assistantTabSelected || activeTurnRunning
            )
        }
    }
}
