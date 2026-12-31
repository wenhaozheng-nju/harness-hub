import Combine
import Foundation
import os

private final class RefreshURLProtocol: URLProtocol, @unchecked Sendable {
    private struct Arrivals {
        var requests: [String: [RefreshURLProtocol]] = [:]
        var waiters: [String: CheckedContinuation<RefreshURLProtocol, Never>] = [:]
    }

    private static let arrivals = OSAllocatedUnfairLock(initialState: Arrivals())

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url!.path
        let waiting = Self.arrivals.withLock { state -> CheckedContinuation<RefreshURLProtocol, Never>? in
            if let continuation = state.waiters.removeValue(forKey: path) { return continuation }
            state.requests[path, default: []].append(self)
            return nil
        }
        waiting?.resume(returning: self)
    }

    override func stopLoading() {}

    static func nextRequest(_ path: String) async -> RefreshURLProtocol {
        await withCheckedContinuation { continuation in
            let request = arrivals.withLock { state -> RefreshURLProtocol? in
                if state.requests[path]?.isEmpty == false { return state.requests[path]?.removeFirst() }
                precondition(state.waiters.updateValue(continuation, forKey: path) == nil)
                return nil
            }
            if let request { continuation.resume(returning: request) }
        }
    }

    func respond(_ json: String, status: Int = 200, contentType: String = "application/json") {
        begin(status: status, contentType: contentType)
        push(json)
        client?.urlProtocolDidFinishLoading(self)
    }

    func begin(status: Int = 200, contentType: String) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": contentType])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    }

    func push(_ json: String) {
        client?.urlProtocol(self, didLoad: Data(json.utf8))
    }

    static func queuedRequestCount(_ path: String) -> Int {
        arrivals.withLock { $0.requests[path]?.count ?? 0 }
    }

    func jsonRequestBody() -> [String: Any]? {
        let payload: Data
        if let body = request.httpBody {
            payload = body
        } else if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var body = Data()
            var buffer = [UInt8](repeating: 0, count: 4_096)
            while true {
                let count = stream.read(&buffer, maxLength: buffer.count)
                guard count >= 0 else { return nil }
                if count == 0 { break }
                body.append(contentsOf: buffer.prefix(count))
            }
            payload = body
        } else {
            return nil
        }
        return (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any]
    }

    func fail(_ error: Error) { client?.urlProtocol(self, didFailWithError: error) }
}

private final class AutoRouteURLProtocol: URLProtocol, @unchecked Sendable {
    struct RouteResponse: Sendable {
        var status: Int = 200
        var body: String = #"{"ok":true}"#
        var delayMs: UInt64 = 0
        var failError: URLError.Code? = nil
    }

    private static let routes = OSAllocatedUnfairLock(initialState: [String: RouteResponse]())

    static func setRoute(host: String, path: String, response: RouteResponse) {
        routes.withLock { $0["\(host)\(path)"] = response }
    }

    static func clearRoutes() {
        routes.withLock { $0.removeAll() }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let key = "\(url.host ?? "")\(url.path)"
        let matched = Self.routes.withLock { map -> RouteResponse in
            if let exact = map[key] { return exact }
            if let byPath = map["*\(url.path)"] { return byPath }
            return RouteResponse(status: 200, body: "{}")
        }
        let deliver = { [weak self] in
            guard let self else { return }
            if let err = matched.failError {
                self.client?.urlProtocol(self, didFailWithError: URLError(err))
                return
            }
            let response = HTTPURLResponse(url: url, statusCode: matched.status, httpVersion: "HTTP/1.1", headerFields: nil)!
            self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            self.client?.urlProtocol(self, didLoad: Data(matched.body.utf8))
            self.client?.urlProtocolDidFinishLoading(self)
        }
        if matched.delayMs > 0 {
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(Int(matched.delayMs)), execute: deliver)
        } else {
            deliver()
        }
    }

    override func stopLoading() {}
}

@main
private struct NativeRefreshQA {
    @MainActor
    static func main() async {
        let watchdog = Task.detached {
            try? await Task.sleep(for: .seconds(30))
            if !Task.isCancelled { fatalError("Timed out waiting for a native refresh request or update") }
        }
        defer { watchdog.cancel() }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RefreshURLProtocol.self]
        let client = HubAPIClient(session: URLSession(configuration: config))
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = OfflineSnapshotStore(fileURL: dir.appendingPathComponent("snapshots.json"))
        let coordinator = AppCoordinator(apiClient: client, snapshotStore: store)
        coordinator.activeEndpoint = HubEndpoint(id: "fixture", name: "Fixture", baseURLString: "https://fixture.test", healthPath: "/api/bridge-health", kind: .custom)
        coordinator.authenticated = true

        check(HubAPIClient.isCancellation(CancellationError()), "Swift cancellation classified silently")
        check(HubAPIClient.isCancellation(NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)), "NSError network cancellation classified silently")
        check(!HubAPIClient.isCancellation(URLError(.timedOut)), "A real timeout remains a failure")
        await verifySessions(coordinator, store: store)
        await verifyTranscript(coordinator)
        await verifyRunningClaudeTranscript(coordinator)
        await verifyReopeningSettledTranscript(coordinator)
        await verifyReopeningLiveTranscript(coordinator)
        await verifyReopeningAcrossCompletion(coordinator)
        await verifyDefaultHistoryWindow(coordinator)
        await verifySlowDetailSurvivesInvalidations(coordinator)
        await verifyQuestionResponse(coordinator)
        await verifyOtherRefreshes(coordinator)
        await verifyRuntime(coordinator)
        await verifyNavigationAndRouteStability()
        await verifyFocusIntentDuringColdOpen(apiClient: client, store: store)
        print("Native refresh regression passed")
    }

    @MainActor
    private static func verifyFocusIntentDuringColdOpen(apiClient: HubAPIClient, store: OfflineSnapshotStore) async {
        let coordinator = AppCoordinator(apiClient: apiClient, snapshotStore: store)
        coordinator.activeEndpoint = HubEndpoint(id: "fixture", name: "Fixture", baseURLString: "https://fixture.test", healthPath: "/api/bridge-health", kind: .custom)
        coordinator.authenticated = true
        let first = HubSessionSummary(harness: "codex", sessionId: "focus-first", title: "First")
        let current = HubSessionSummary(harness: "codex", sessionId: "focus-current", title: "Current")
        let focusPath = "/api/events/focus"
        let initialOpen = Task { await coordinator.openSession(first) }
        let firstDetail = await RefreshURLProtocol.nextRequest("/api/sessions/codex/focus-first")
        check(coordinator.activeDetail == nil, "Cold open has a live target while its detail response is missing")

        coordinator.startForegroundSSE()
        defer { coordinator.stopForegroundSSE() }
        let sse = await RefreshURLProtocol.nextRequest("/api/events")
        check(sse.request.url?.query == "format=console", "The iOS client requests the Hub's console SSE protocol")
        sse.begin(contentType: "text/event-stream")
        sse.push("data: " + #"{"type":"connected","clientId":"focus-stream","pendingInteractions":[]}"# + "\n\n")
        let firstFocus = await RefreshURLProtocol.nextRequest(focusPath)
        let firstBody = firstFocus.jsonRequestBody()
        check(firstBody?["clientId"] as? String == "focus-stream" &&
              firstBody?["sessionId"] as? String == "focus-first" &&
              firstBody?["revision"] as? Int == 1, "Connected stream binds the cold-opening session with a numbered focus")
        firstFocus.respond(#"{"ok":true}"#)
        firstDetail.respond(#"{"session":{"harness":"codex","id":"focus-first"},"messages":[]}"#)
        await initialOpen.value

        coordinator.closeActiveSession()
        let delayedBack = await RefreshURLProtocol.nextRequest(focusPath)
        let closedBody = delayedBack.jsonRequestBody()
        check(closedBody?["sessionId"] as? String == "" && closedBody?["revision"] as? Int == 2,
              "Back captures its own ordered intent before the request can be delayed")

        let currentOpen = Task { await coordinator.openSession(current) }
        let currentFocus = await RefreshURLProtocol.nextRequest(focusPath)
        let currentBody = currentFocus.jsonRequestBody()
        check(currentBody?["clientId"] as? String == "focus-stream" &&
              currentBody?["harness"] as? String == "codex" &&
              currentBody?["sessionId"] as? String == "focus-current" &&
              currentBody?["revision"] as? Int == 3, "The new selection advances focus even with Back still in flight")
        currentFocus.respond(#"{"ok":true,"updated":true,"focusKey":"codex:focus-current"}"#)
        delayedBack.respond(#"{"ok":true,"updated":false,"focusKey":"codex:focus-current"}"#)
        await RefreshURLProtocol.nextRequest("/api/sessions/codex/focus-current")
            .respond(#"{"session":{"harness":"codex","id":"focus-current","status":"running"},"messages":[],"liveRun":{"runId":"focus-run","turnId":"focus-turn","status":"running","assistantText":"Before reordered focus"}}"#)
        await currentOpen.value

        let receivesDelta = Task {
            for await state in coordinator.liveStream.$state.values where state.liveText == "Current reply still streaming" {
                return
            }
        }
        let delta = #"{"type":"run.delta","harness":"codex","sessionId":"focus-current","runId":"focus-run","turnId":"focus-turn","text":"Current reply still streaming"}"#
        sse.push("data: " + delta + "\n\n")
        await receivesDelta.value
        check(coordinator.liveStream.state.targetSessionId == "focus-current" &&
              coordinator.liveStream.state.liveText == "Current reply still streaming",
              "The native transcript receives a new delta after reversed focus responses")
        sse.client?.urlProtocolDidFinishLoading(sse)
    }

    @MainActor
    private static func verifyDefaultHistoryWindow(_ coordinator: AppCoordinator) async {
        let session = HubSessionSummary(harness: "codex", sessionId: "history-window", title: "History window")
        let path = "/api/sessions/codex/history-window"
        func limit(_ request: RefreshURLProtocol) -> String? {
            guard let url = request.request.url else { return nil }
            return URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "limit" })?.value
        }
        let summary = ["harness": session.harness, "id": session.sessionId]
        let messages = (1...161).map { ["id": "message-\($0)", "role": "assistant", "text": "Message \($0)"] }
        func detail(_ page: [[String: String]], total: Int) -> String {
            let payload: [String: Any] = [
                "session": summary, "messages": page,
                "totalMessageCount": total, "hasMoreMessages": page.count < total,
            ]
            return String(decoding: try! JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
        }

        let first = Task { await coordinator.openSession(session) }
        let firstRequest = await RefreshURLProtocol.nextRequest(path)
        check(limit(firstRequest) == "160", "The initial native open requests only the transcript window")
        firstRequest.respond(detail(Array(messages.prefix(1)), total: 1))
        await first.value
        coordinator.closeActiveSession()

        let reopened = Task { await coordinator.openSession(session) }
        let reopenRequest = await RefreshURLProtocol.nextRequest(path)
        check(limit(reopenRequest) == "160", "An earlier complete short transcript does not make ordinary opens unbounded")
        reopenRequest.respond(detail(Array(messages.suffix(160)), total: messages.count))
        await reopened.value
        check(coordinator.activeDetail?.messages.count == 160 && coordinator.activeDetail?.hasMoreMessages == true,
              "After the session grows, the window shows recent messages and older history remains available")

        let full = Task { await coordinator.loadFullActiveSessionHistory() }
        let fullRequest = await RefreshURLProtocol.nextRequest(path)
        check(limit(fullRequest) == "all", "The explicit history action requests the entire transcript")
        fullRequest.respond(detail(messages, total: messages.count))
        await full.value
        check(coordinator.activeDetail?.messages.first?.id == "message-1" && coordinator.activeDetail?.hasMoreMessages == false,
              "Explicit history loading still exposes the earliest message")

        coordinator.closeActiveSession()
        let cachedReopen = Task { await coordinator.openSession(session) }
        let cachedRequest = await RefreshURLProtocol.nextRequest(path)
        check(limit(cachedRequest) == "160", "A previously expanded history also reopens with a bounded request")
        let newest = ["id": "message-162", "role": "assistant", "text": "Message 162"]
        let updated = messages + [newest]
        cachedRequest.respond(detail(Array(updated.suffix(160)), total: updated.count))
        await cachedReopen.value
        check(coordinator.activeDetail?.messages.first?.id == "message-1" &&
              coordinator.activeDetail?.messages.last?.id == "message-162" &&
              coordinator.activeDetail?.hasMoreMessages == false,
              "Reopen retains the full cached prefix and shows the new reply after an overlapping tail")

        coordinator.closeActiveSession()
        let gapOpen = Task { await coordinator.openSession(session) }
        let gapRequest = await RefreshURLProtocol.nextRequest(path)
        let later = (340...499).map { ["id": "message-\($0)", "role": "assistant", "text": "Message \($0)"] }
        gapRequest.respond(detail(later, total: 499))
        await gapOpen.value
        check(coordinator.activeDetail?.messages.first?.id == "message-340" &&
              coordinator.activeDetail?.hasMoreMessages == true,
              "A gap leaves the fresh tail visible and earlier history available for explicit loading")
    }

    @MainActor
    private static func verifySlowDetailSurvivesInvalidations(_ coordinator: AppCoordinator) async {
        let session = HubSessionSummary(harness: "claude-mac", sessionId: "slow-detail", title: "Slow detail")
        let path = "/api/sessions/claude-mac/slow-detail"
        let opening = Task { await coordinator.openSession(session) }
        await RefreshURLProtocol.nextRequest(path)
            .respond(#"{"session":{"harness":"claude-mac","id":"slow-detail"},"messages":[{"id":"earlier","role":"assistant","text":"Earlier reply"}]}"#)
        await opening.value

        coordinator.startForegroundSSE()
        defer { coordinator.stopForegroundSSE() }
        let sse = await RefreshURLProtocol.nextRequest("/api/events")
        sse.begin(contentType: "text/event-stream")
        let invalidation = #"data: {"type":"session.transcript_unavailable","harness":"claude-mac","sessionId":"slow-detail"}"# + "\n\n"
        sse.push(invalidation)
        let slowFirst = await RefreshURLProtocol.nextRequest(path)
        for _ in 0..<3 {
            sse.push(invalidation)
            try? await Task.sleep(for: .milliseconds(350))
        }
        check(RefreshURLProtocol.queuedRequestCount(path) == 0,
              "Repeated transcript invalidations do not cancel and restart in-flight detail I/O")
        slowFirst.respond(#"{"session":{"harness":"claude-mac","id":"slow-detail"},"messages":[{"id":"earlier","role":"assistant","text":"Earlier reply"},{"id":"fetched","role":"assistant","text":"Slow first response"}]}"#)
        let trailing = await RefreshURLProtocol.nextRequest(path)
        check(coordinator.activeDetail?.messages.last?.id == "fetched",
              "A slow transcript response is published before fetching the coalesced latest state")
        let observed = Task {
            for await detail in coordinator.$activeDetail.values where detail?.messages.last?.id == "latest" {
                return true
            }
            return false
        }
        trailing.respond(#"{"session":{"harness":"claude-mac","id":"slow-detail"},"messages":[{"id":"earlier","role":"assistant","text":"Earlier reply"},{"id":"fetched","role":"assistant","text":"Slow first response"},{"id":"latest","role":"assistant","text":"Current reply"}]}"#)
        let displayed = await observed.value
        check(displayed && RefreshURLProtocol.queuedRequestCount(path) == 0,
              "The overlapping wakeups produce one trailing detail fetch and update the native transcript")

        let reopening = Task { await coordinator.openSession(session, fresh: true) }
        let reopenRequest = await RefreshURLProtocol.nextRequest(path)
        sse.push(invalidation)
        try? await Task.sleep(for: .milliseconds(350))
        check(RefreshURLProtocol.queuedRequestCount(path) == 0,
              "An explicit reopen and its background invalidation cannot publish detail out of order")
        reopenRequest.respond(#"{"session":{"harness":"claude-mac","id":"slow-detail"},"messages":[{"id":"latest","role":"assistant","text":"Current reply"}]}"#)
        await reopening.value
        let catchUp = await RefreshURLProtocol.nextRequest(path)
        catchUp.respond(#"{"session":{"harness":"claude-mac","id":"slow-detail"},"messages":[{"id":"latest","role":"assistant","text":"Current reply"},{"id":"after-reopen","role":"assistant","text":"Follow-up after reopen"}]}"#)
        for await detail in coordinator.$activeDetail.values where detail?.messages.last?.id == "after-reopen" { break }
        check(coordinator.activeDetail?.messages.last?.id == "after-reopen",
              "A detail invalidation during reopening is applied once the initial request settles")
    }

    @MainActor
    private static func verifyQuestionResponse(_ coordinator: AppCoordinator) async {
        coordinator.closeActiveSession()
        for harness in ["claude-mac", "claude", "codex", "copilot", "openclaw", "antigravity", "gemini", "muse", "ollama"] {
            await verifyQuestionResponse(coordinator, harness: harness)
        }
        coordinator.toastMessage = nil
    }

    @MainActor
    private static func verifyQuestionResponse(_ coordinator: AppCoordinator, harness: String) async {
        let interaction = HubPendingInteraction.fromJSON([
            "requestId": "question-qa",
            "harness": harness,
            "sessionId": "question-session",
            "kind": "user_input",
            "questions": [[
                "id": "delivery",
                "question": "Select two delivery options",
                "multiSelect": true,
                "options": [
                    ["label": "Fast", "value": "fast-wire"],
                    ["label": "Full", "value": "full-wire"]
                ]
            ]]
        ])!
        coordinator.pendingInteractions = [interaction]
        let payload = HubInteractionResponsePayload.userInput(answers: ["delivery": ["fast-wire", "full-wire"]])
        let route = "/api/sessions/\(harness)/question-session/interactions/question-qa/respond"
        let pending = Task { await coordinator.respondToInteraction(interaction, payload: payload) }
        let request = await RefreshURLProtocol.nextRequest(route)
        let answers = request.jsonRequestBody()?["answers"] as? [String: [String: [String]]]
        check(request.request.httpMethod == "POST" && answers?["delivery"]?["answers"] == ["fast-wire", "full-wire"],
              "The native coordinator posts both raw option values to the exact \(harness) session and question")
        check(coordinator.pendingInteractions.map(\.requestId) == ["question-qa"],
              "A pending question remains open while the server response is unresolved")
        request.respond(#"{"ok":true}"#)
        let acknowledged = await pending.value
        check(acknowledged && coordinator.pendingInteractions.isEmpty,
              "The server acknowledgment clears the answered question")
    }

    @MainActor
    private static func verifyRunningClaudeTranscript(_ coordinator: AppCoordinator) async {
        let session = HubSessionSummary(harness: "claude-mac", sessionId: "running", title: "Claude running", status: "running")
        let summary: [String: Any] = ["harness": session.harness, "id": session.sessionId, "title": session.title,
                                      "status": "running", "updatedAtMs": 100]
        let messages = (1...120).map { index in
            ["id": "tool-\(index)", "role": "tool", "text": String(repeating: "Tool output \(index)\n", count: 150)]
        }
        func encode(_ object: [String: Any]) -> String {
            String(decoding: try! JSONSerialization.data(withJSONObject: object), as: UTF8.self)
        }

        let opening = Task { await coordinator.openSession(session) }
        let request = await RefreshURLProtocol.nextRequest("/api/sessions/claude-mac/running")
        check(coordinator.sessionNavigationPath.last?.id == session.id && coordinator.isLoadingSessionDetail,
              "Running Claude navigation is published while transcript I/O is pending")
        request.respond(encode(["session": summary, "messages": messages, "canReply": true]))
        await opening.value
        check(coordinator.activeDetail?.messages.count == 120 && coordinator.activeDetail?.liveRunActive == true,
              "Opening a running Claude session retains all 120 native messages and running status")

        let update = Task {
            for await detail in coordinator.$activeDetail.values where detail?.messages.last?.id == "live" {
                return detail
            }
            return nil
        }
        coordinator.startForegroundSSE()
        let live = ["id": "live", "role": "assistant", "text": "Claude native progress"]
        var liveSummary = summary
        liveSummary["updatedAtMs"] = 110
        let event = encode(["type": "session.transcript", "harness": session.harness, "sessionId": session.sessionId,
                            "session": liveSummary, "messages": Array(messages.suffix(40)) + [live], "canReply": false])
        let otherEvent = encode(["type": "session.transcript", "harness": "codex", "sessionId": "neighbor",
                                 "messages": [["id": "unrelated", "role": "assistant", "text": "Different session"]]])
        await RefreshURLProtocol.nextRequest("/api/events").respond("data: \(otherEvent)\n\ndata: \(event)\n\n", contentType: "text/event-stream")
        let detail = await update.value
        coordinator.stopForegroundSSE()
        check(detail?.messages.count == 121 && detail?.messages.first?.id == "tool-1" &&
              detail?.canReply == false && detail?.liveRunActive == true,
              "Native SSE isolates the active session, merges its running Claude tail and applies live reply permission")

        let refreshing = Task { await coordinator.openSession(session, pushIfNeeded: false, fresh: true) }
        let staleClaudeRequest = await RefreshURLProtocol.nextRequest("/api/sessions/claude-mac/running")
        let neighbor = HubSessionSummary(harness: "codex", sessionId: "neighbor", title: "Neighbor")
        let switching = Task { await coordinator.openSession(neighbor) }
        await RefreshURLProtocol.nextRequest("/api/sessions/codex/neighbor")
            .respond(#"{"session":{"harness":"codex","id":"neighbor"},"messages":[{"id":"direct","role":"assistant","text":"Neighbor loaded"}]}"#)
        await switching.value
        staleClaudeRequest.respond(encode(["session": summary, "messages": messages]))
        await refreshing.value
        check(coordinator.sessionNavigationPath.last?.id == neighbor.id && coordinator.activeDetail?.messages.first?.id == "direct",
              "A late running Claude refresh cannot replace the session selected afterward")

        let reopening = Task { await coordinator.openSession(session) }
        await RefreshURLProtocol.nextRequest("/api/sessions/claude-mac/running")
            .respond(encode(["session": summary, "messages": messages]))
        await reopening.value
        check(coordinator.activeDetail?.messages.count == 121 && coordinator.activeDetail?.messages.last?.id == "live",
              "Reopening a Claude session after an older native read preserves the observed SSE tail once")
    }

    @MainActor
    private static func verifyReopeningSettledTranscript(_ coordinator: AppCoordinator) async {
        let session = HubSessionSummary(harness: "codex", sessionId: "settled-tail", title: "Settled transcript")
        let path = "/api/sessions/codex/settled-tail"
        let stale = #"{"session":{"harness":"codex","id":"settled-tail","status":"idle","updatedAtMs":230},"terminalTurnId":"turn-a","messages":[{"id":"anchor","role":"user","text":"Newest request","createdAtMs":100}]}"#
        let complete = #"{"session":{"harness":"codex","id":"settled-tail","status":"idle","updatedAtMs":200},"terminalTurnId":"turn-a","messages":[{"id":"anchor","role":"user","text":"Newest request","createdAtMs":100},{"id":"final","role":"assistant","text":"Newest saved reply","createdAtMs":180}]}"#

        let initial = Task { await coordinator.openSession(session) }
        await RefreshURLProtocol.nextRequest(path).respond(complete)
        await initial.value
        check(coordinator.activeDetail?.messages.last?.id == "final", "The original open reads back the settled reply")
        coordinator.closeActiveSession()
        let reopening = Task { await coordinator.openSession(session) }
        let reopeningRequest = await RefreshURLProtocol.nextRequest(path)
        check(coordinator.activeDetail?.messages.last?.id == "final", "The reopening preview displays the settled reply")
        reopeningRequest.respond(stale)
        await reopening.value
        check(coordinator.activeDetail?.messages.map(\.id) == ["anchor", "final"],
              "Reopening after a newer-summary, same-turn idle snapshot keeps the observed settled reply once")

        let fullHistory = Task { await coordinator.loadFullActiveSessionHistory() }
        await RefreshURLProtocol.nextRequest(path).respond(stale)
        await fullHistory.value
        check(coordinator.activeDetail?.messages.map(\.id) == ["anchor", "final"],
              "A lagging full history response cannot erase the observed settled reply")

        let staleSSE = #"{"type":"session.transcript","harness":"codex","sessionId":"settled-tail","session":{"harness":"codex","id":"settled-tail","status":"idle","updatedAtMs":200},"terminalTurnId":"turn-a","messages":[{"id":"anchor","role":"user","text":"Newest request","createdAtMs":100}],"canReply":false}"#
        let applied = Task {
            for await detail in coordinator.$activeDetail.values where detail?.canReply == false {
                return detail
            }
            return nil
        }
        coordinator.startForegroundSSE()
        await RefreshURLProtocol.nextRequest("/api/events").respond("data: \(staleSSE)\n\n", contentType: "text/event-stream")
        let updated = await applied.value
        coordinator.stopForegroundSSE()
        check(updated?.messages.map(\.id) == ["anchor", "final"],
              "A lagging focused SSE snapshot cannot erase the observed settled reply")

        let newNativeHistory = #"{"session":{"harness":"codex","id":"settled-tail","status":"idle","updatedAtMs":300},"terminalTurnId":"turn-b","messages":[{"id":"anchor","role":"user","text":"Edited native request","createdAtMs":250}]}"#
        let newer = Task { await coordinator.openSession(session, fresh: true) }
        await RefreshURLProtocol.nextRequest(path).respond(newNativeHistory)
        await newer.value
        check(coordinator.activeDetail?.messages.map(\.id) == ["anchor"] &&
              coordinator.activeDetail?.messages.first?.text == "Edited native request",
              "A newer native rewrite still replaces the earlier transcript")
    }

    @MainActor
    private static func verifyReopeningLiveTranscript(_ coordinator: AppCoordinator) async {
        let session = HubSessionSummary(harness: "copilot", sessionId: "reopen-live", title: "Live transcript")
        let path = "/api/sessions/copilot/reopen-live"
        let running = #"{"session":{"harness":"copilot","id":"reopen-live","status":"running"},"messages":[],"liveRun":{"runId":"run","turnId":"turn","status":"running","assistantText":"Already visible","reasoningText":"Thought so far"}}"#
        let initial = Task { await coordinator.openSession(session) }
        await RefreshURLProtocol.nextRequest(path).respond(running)
        await initial.value
        check(coordinator.liveStream.state.liveText == "Already visible" &&
              coordinator.liveStream.state.reasoningText == "Thought so far",
              "The native coordinator displays the current live content from the HTTP snapshot before a new SSE delta")

        let progressing = Task {
            for await state in coordinator.liveStream.$state.values where state.liveText == "Already visible with a new suffix" {
                return
            }
        }
        let event = #"{"type":"run.delta","harness":"copilot","sessionId":"reopen-live","runId":"run","turnId":"turn","text":"Already visible with a new suffix"}"#
        coordinator.startForegroundSSE()
        await RefreshURLProtocol.nextRequest("/api/events").respond("data: \(event)\n\n", contentType: "text/event-stream")
        _ = await progressing.value
        coordinator.stopForegroundSSE()
        coordinator.closeActiveSession()

        let reopening = Task { await coordinator.openSession(session) }
        let request = await RefreshURLProtocol.nextRequest(path)
        check(coordinator.liveStream.state.liveText == "Already visible with a new suffix",
              "Reopening immediately restores the same turn's stream before the network response")
        request.respond(running)
        await reopening.value
        check(coordinator.liveStream.state.liveText == "Already visible with a new suffix",
              "A lagging same-turn HTTP snapshot cannot shorten the live reply after reopening")

        let nextRun = #"{"session":{"harness":"copilot","id":"reopen-live","status":"running"},"messages":[],"liveRun":{"runId":"next","turnId":"new-turn","status":"running","assistantText":"New turn"}}"#
        let newer = Task { await coordinator.openSession(session, fresh: true) }
        await RefreshURLProtocol.nextRequest(path).respond(nextRun)
        await newer.value
        check(coordinator.liveStream.state.liveText == "New turn",
              "A different active turn does not inherit the preceding live reply")
        coordinator.closeActiveSession()
    }

    @MainActor
    private static func verifyReopeningAcrossCompletion(_ coordinator: AppCoordinator) async {
        // Case 1: run.completed sets isStreaming=false -> user exits within 250ms -> rememberFocusedLiveRun skips -> liveText wiped!
        let s1 = HubSessionSummary(harness: "claude", sessionId: "ios-case1", title: "Case 1")
        let p1 = "/api/sessions/claude/ios-case1"
        let baseDetail = #"{"session":{"harness":"claude","id":"ios-case1","status":"idle","updatedAtMs":100},"messages":[{"id":"u1","role":"user","text":"Hi","createdAtMs":90}]}"#
        let open1 = Task { await coordinator.openSession(s1) }
        await RefreshURLProtocol.nextRequest(p1).respond(baseDetail)
        await open1.value

        let completedWait = Task {
            for await st in coordinator.liveStream.$state.values where st.liveText == "Just completed reply" && !st.isStreaming {
                return
            }
        }
        coordinator.startForegroundSSE()
        let doneEvt = #"{"type":"run.completed","harness":"claude","sessionId":"ios-case1","runId":"r1","turnId":"t1","text":"Just completed reply"}"#
        await RefreshURLProtocol.nextRequest("/api/events").respond("data: \(doneEvt)\n\n", contentType: "text/event-stream")
        _ = await completedWait.value
        coordinator.stopForegroundSSE()

        coordinator.closeActiveSession()
        let reopen1 = Task { await coordinator.openSession(s1) }
        let req1 = await RefreshURLProtocol.nextRequest(p1)
        let previewLiveText = coordinator.liveStream.state.liveText
        req1.respond(baseDetail)
        await reopen1.value
        let afterLiveText1 = coordinator.liveStream.state.liveText
        check(previewLiveText == "Just completed reply" && afterLiveText1 == previewLiveText,
              "Back after completion preserves the displayed reply through a lagging history response")

        // Case 2: User exits while isStreaming == true (rememberFocusedLiveRun saves liveAssistantText), then turn completes before reopen!
        let s2 = HubSessionSummary(harness: "copilot", sessionId: "ios-case2", title: "Case 2")
        let p2 = "/api/sessions/copilot/ios-case2"
        let running = #"{"session":{"harness":"copilot","id":"ios-case2","status":"running","updatedAtMs":100},"messages":[{"id":"u1","role":"user","text":"Hi","createdAtMs":90}],"liveRun":{"runId":"r2","turnId":"t2","status":"running","assistantText":"Streaming reply before leave"}}"#
        let open2 = Task { await coordinator.openSession(s2) }
        await RefreshURLProtocol.nextRequest(p2).respond(running)
        await open2.value
        check(coordinator.liveStream.state.liveText == "Streaming reply before leave", "Live text visible before leaving")
        coordinator.closeActiveSession()

        let completedLagging = #"{"session":{"harness":"copilot","id":"ios-case2","status":"idle","updatedAtMs":200},"terminalTurnId":"t2","messages":[{"id":"u1","role":"user","text":"Hi","createdAtMs":90}]}"#
        let reopen2 = Task { await coordinator.openSession(s2) }
        let req2 = await RefreshURLProtocol.nextRequest(p2)
        let restoredPreview = coordinator.liveStream.state.liveText
        req2.respond(completedLagging)
        await reopen2.value
        let afterLiveText2 = coordinator.liveStream.state.liveText
        check(restoredPreview == "Streaming reply before leave" && afterLiveText2 == restoredPreview && !coordinator.liveStream.state.isStreaming,
              "A known turn settling before reopen keeps the displayed text while native history catches up")


        let persisted = #"{"session":{"harness":"copilot","id":"ios-case2","status":"idle","updatedAtMs":300},"terminalTurnId":"t2","messages":[{"id":"u1","role":"user","text":"Hi","createdAtMs":90},{"id":"r2-native","role":"assistant","text":"Streaming reply before leave with its final suffix","phase":"final_answer","createdAtMs":220}]}"#
        let finished = Task { await coordinator.openSession(s2, fresh: true) }
        await RefreshURLProtocol.nextRequest(p2).respond(persisted)
        await finished.value
        check(coordinator.liveStream.state.liveText.isEmpty && coordinator.activeDetail?.messages.map(\.id) == ["u1", "r2-native"],
              "Native catch-up replaces the temporary card with one authoritative final reply")
        coordinator.closeActiveSession()
    }

    @MainActor
    private static func verifySessions(_ coordinator: AppCoordinator, store: OfflineSnapshotStore) async {
        let cachedSession = HubSessionSummary(harness: "codex", sessionId: "cached", title: "Cached history")
        await store.saveSessions([cachedSession])
        coordinator.sessions = await store.snapshot().sessions

        let cancelled = Task { await coordinator.refreshSessions() }
        let pending = await RefreshURLProtocol.nextRequest("/api/sessions")
        check(coordinator.sessions == [cachedSession], "Pull-to-refresh leaves the cached list visible during the request")
        check(pending.request.url?.query?.contains("fresh=1") == true, "Pull-to-refresh requests only the fresh session section")
        pending.fail(URLError(.cancelled))
        await cancelled.value
        check(coordinator.toastMessage == nil && coordinator.sessions == [cachedSession], "Network cancellation neither raises a warning nor clears the session list")

        let failed = Task { await coordinator.refreshSessions() }
        await RefreshURLProtocol.nextRequest("/api/sessions").fail(URLError(.timedOut))
        await failed.value
        check(coordinator.toastIsError && coordinator.toastMessage != nil && coordinator.sessions == [cachedSession], "A time-out warns without losing the cached list")
        coordinator.toastMessage = nil

        let bootstrap = Task { await coordinator.refreshBootstrap() }
        let slowBootstrap = await RefreshURLProtocol.nextRequest("/api/bootstrap")
        let revisit = Task { await coordinator.refreshTabIfStale(.sessions) }
        let section = await RefreshURLProtocol.nextRequest("/api/sessions")
        check(section.request.url?.query?.contains("fresh=1") == false, "Returning to sessions revalidates the cached section")
        section.respond(#"{"sessions":[{"harness":"codex","id":"newer","title":"Updated"}]}"#)
        await revisit.value
        check(coordinator.sessions.map(\.sessionId) == ["newer"], "A section reply updates the list while bootstrap is still pending")
        slowBootstrap.respond(#"{"sessions":[{"harness":"codex","id":"older","title":"Older"}]}"#)
        await bootstrap.value
        let stored = await store.snapshot()
        check(coordinator.sessions.map(\.sessionId) == ["newer"] && stored.sessions.map(\.sessionId) == ["newer"], "A late bootstrap cannot replace the newer session list or cache")
    }

    @MainActor
    private static func verifyTranscript(_ coordinator: AppCoordinator) async {
        let session = HubSessionSummary(harness: "codex", sessionId: "detail", title: "Detail")
        let firstOpen = Task { await coordinator.openSession(session, pushIfNeeded: false) }
        await RefreshURLProtocol.nextRequest("/api/sessions/codex/detail").fail(URLError(.cancelled))
        await firstOpen.value
        check(coordinator.toastMessage == nil && !coordinator.isLoadingSessionDetail, "Cancelled initial transcript releases the loading state without a warning")

        let open = Task { await coordinator.openSession(session, pushIfNeeded: false) }
        await RefreshURLProtocol.nextRequest("/api/sessions/codex/detail").respond(#"{"session":{"harness":"codex","id":"detail"},"messages":[{"id":"a","role":"assistant","text":"Cached message"}]}"#)
        await open.value
        let cachedDetail = coordinator.activeDetail
        check(cachedDetail?.messages.count == 1, "Loaded one real transcript row through the native client")

        let refresh = Task { await coordinator.openSession(session, pushIfNeeded: false, fresh: true) }
        _ = await RefreshURLProtocol.nextRequest("/api/sessions/codex/detail")
        check(coordinator.activeDetail == cachedDetail, "Transcript and its rows remain visible while refreshing")
        refresh.cancel()
        await refresh.value
        check(coordinator.toastMessage == nil && coordinator.activeDetail == cachedDetail, "Cancelling the native refresh task preserves the transcript without a warning")
    }

    @MainActor
    private static func verifyOtherRefreshes(_ coordinator: AppCoordinator) async {
        let assistant = Task { await coordinator.refreshAssistantState(fresh: true, quiet: false) }
        await RefreshURLProtocol.nextRequest("/api/assistant/state").fail(URLError(.cancelled))
        let assistantSucceeded = await assistant.value
        check(!assistantSucceeded && coordinator.toastMessage == nil && !coordinator.isLoadingAssistant, "Cancelled Assistant refresh reports neither a warning nor success")

        let skills = Task { await coordinator.refreshSkills() }
        await RefreshURLProtocol.nextRequest("/api/skills").fail(URLError(.cancelled))
        await skills.value
        check(coordinator.toastMessage == nil && !coordinator.isLoadingSkills, "Cancelled skills refresh stays silent")

        let kb = Task { await coordinator.refreshKB() }
        await RefreshURLProtocol.nextRequest("/api/kb").fail(URLError(.cancelled))
        await kb.value
        check(coordinator.toastMessage == nil && !coordinator.isLoadingKB, "Cancelled knowledge-base refresh stays silent")

        let scores = Task { await coordinator.loadAssistantModelScores() }
        await RefreshURLProtocol.nextRequest("/api/assistant/model-scores").fail(URLError(.cancelled))
        await scores.value
        check(coordinator.toastMessage == nil, "Cancelled model-score refresh stays silent")

        // Concurrent non-fresh refreshAssistantState calls coalesce onto a single in-flight HTTP request
        let concurrentCalls = (0..<6).map { idx in
            Task { await coordinator.refreshAssistantState(threadId: "shared-thread", probe: false, fresh: false, quiet: idx > 0) }
        }
        let singleAssistantReq = await RefreshURLProtocol.nextRequest("/api/assistant/state")
        check(coordinator.isLoadingAssistant, "Non-quiet coalesced waiter keeps isLoadingAssistant=true")
        singleAssistantReq.respond(#"{"threads":[{"id":"shared-thread","title":"Coalesced","status":"awaiting_confirm"}],"activeThread":{"id":"shared-thread","title":"Coalesced","turns":[]}}"#)
        var coalescedOutcomes: [Bool] = []
        for task in concurrentCalls {
            coalescedOutcomes.append(await task.value)
        }
        check(coalescedOutcomes == Array(repeating: true, count: 6) && !coordinator.isLoadingAssistant && coordinator.assistantState.activeThread?.id == "shared-thread",
              "Six concurrent refreshAssistantState(!fresh) calls coalesce into a single /api/assistant/state request")
    }

    @MainActor
    private static func verifyRuntime(_ coordinator: AppCoordinator) async {
        coordinator.overviewSnapshot = HubOverviewSnapshot()
        let cachedOverview = coordinator.overviewSnapshot
        let runtime = Task { await coordinator.refreshRuntimeAndSubscriptions(fresh: true) }
        let overview = await RefreshURLProtocol.nextRequest("/api/overview")
        let subscriptions = await RefreshURLProtocol.nextRequest("/api/subscriptions")
        let health = await RefreshURLProtocol.nextRequest("/api/health-metrics")
        let maintenance = await RefreshURLProtocol.nextRequest("/api/maintenance")
        var updates = coordinator.$subscriptionsSnapshot.values.makeAsyncIterator()
        subscriptions.respond("{}")
        while let next = await updates.next(), next == nil {}
        check(coordinator.subscriptionsSnapshot != nil && coordinator.isLoadingRuntime && coordinator.bridgeDiagnostics == nil, "The subscriptions section renders before slow diagnostics")
        check(coordinator.overviewSnapshot == cachedOverview, "Existing runtime overview remains visible while its section is loading")
        overview.fail(URLError(.timedOut))
        health.respond("{}")
        maintenance.respond("{}")
        await runtime.value
        check(coordinator.overviewSnapshot == cachedOverview && coordinator.bridgeDiagnostics != nil && !coordinator.isLoadingRuntime, "A failed runtime section retains its cache while diagnostics finish independently")
    }

    @MainActor
    private static func verifyNavigationAndRouteStability() async {
        AutoRouteURLProtocol.clearRoutes()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [AutoRouteURLProtocol.self]
        let urlSession = URLSession(configuration: cfg)
        let client = HubAPIClient(session: urlSession, sseSession: urlSession)
        let racer = EndpointRacer(timeoutInterval: 1.5, session: urlSession)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = OfflineSnapshotStore(fileURL: dir.appendingPathComponent("nav-snapshots.json"))
        let coordinator = AppCoordinator(apiClient: client, snapshotStore: store, endpointRacer: racer)

        let epNas = HubEndpoint(id: "lan-nas", name: "NAS", baseURLString: "http://nas.fixture.test:18788", healthPath: "/api/bridge-health", kind: .lanNas)
        let epMac = HubEndpoint(id: "lan-mac", name: "Mac", baseURLString: "http://mac.fixture.test:18788", healthPath: "/healthz", kind: .lanMac)
        let epHttps = HubEndpoint(id: "ugreen-https", name: "HTTPS", baseURLString: "https://public.fixture.test", healthPath: "/api/bridge-health", kind: .publicHttps)
        coordinator.endpoints = [epNas, epMac, epHttps]
        coordinator.pinnedEndpointId = nil
        coordinator.activeEndpoint = epNas
        coordinator.authenticated = true
        coordinator.isOfflineFallback = false

        let session = HubSessionSummary(harness: "codex", sessionId: "reading-1", title: "Reading Session")
        let otherSession = HubSessionSummary(harness: "codex", sessionId: "other-2", title: "Other Session")
        AutoRouteURLProtocol.setRoute(host: "*", path: "/api/auth/status", response: .init(body: #"{"authenticated":true,"username":"codex"}"#))
        AutoRouteURLProtocol.setRoute(host: "*", path: "/api/auth/logout", response: .init(body: #"{"ok":true}"#))
        AutoRouteURLProtocol.setRoute(host: "*", path: "/api/events", response: .init(failError: .cancelled))
        AutoRouteURLProtocol.setRoute(host: "*", path: "/api/bootstrap", response: .init(body: #"{"sessions":[{"harness":"codex","id":"reading-1","title":"Reading Session"}]}"#))
        AutoRouteURLProtocol.setRoute(host: "*", path: "/api/sessions/codex/reading-1", response: .init(body: #"{"session":{"harness":"codex","id":"reading-1","title":"Reading Session"},"messages":[{"id":"m1","role":"assistant","text":"Stable transcript body"}]}"#))
        AutoRouteURLProtocol.setRoute(host: "*", path: "/api/sessions/codex/other-2", response: .init(body: #"{"session":{"harness":"codex","id":"other-2","title":"Other Session"},"messages":[{"id":"m2","role":"assistant","text":"Other body"}]}"#))
        AutoRouteURLProtocol.setRoute(host: "*", path: "/api/assistant/state", response: .init(body: #"{"threads":[{"id":"thread-1","title":"Assistant Thread","status":"idle","turnCount":1,"updatedAtMs":1000}],"activeThread":{"id":"thread-1","title":"Assistant Thread","turns":[{"id":"t1","status":"done","userPrompt":"hi","assistantReply":"hello"}]}}"#))

        // Open a session, keep an unsent draft, and populate an active assistant thread.
        await coordinator.openSession(session, pushIfNeeded: true)
        coordinator.sessionComposerText = "草稿不丢失"
        _ = await coordinator.refreshAssistantState(threadId: "thread-1", probe: false, quiet: true)
        check(coordinator.sessionNavigationPath.map(\.id) == [session.id], "Session pushed onto NavigationStack")
        check(coordinator.activeDetail?.session.id == session.id, "Active detail loaded before route events")

        // 1. LAN jitter: Mac responds faster than NAS by >25ms; active NAS route must stay sticky and NOT pop session.
        AutoRouteURLProtocol.setRoute(host: "nas.fixture.test", path: "/api/bridge-health", response: .init(body: #"{"ok":true}"#, delayMs: 40))
        AutoRouteURLProtocol.setRoute(host: "mac.fixture.test", path: "/healthz", response: .init(body: "ok", delayMs: 1))
        AutoRouteURLProtocol.setRoute(host: "public.fixture.test", path: "/api/bridge-health", response: .init(body: #"{"ok":true}"#, delayMs: 60))
        await coordinator.raceAndConnect()
        check(coordinator.activeEndpoint.id == "lan-nas", "LAN jitter keeps active NAS endpoint sticky without flapping")
        check(coordinator.sessionNavigationPath.map(\.id) == [session.id], "LAN jitter does not pop user back to main screen")
        check(coordinator.activeDetail?.session.id == session.id && coordinator.sessionComposerText == "草稿不丢失", "LAN jitter preserves active session detail and unsent draft")
        check(coordinator.assistantState.activeThread?.id == "thread-1", "LAN jitter preserves active assistant thread")

        // 2. Failover: NAS and Mac become unreachable (left home Wi-Fi); switch to public HTTPS WITHOUT popping session.
        AutoRouteURLProtocol.setRoute(host: "nas.fixture.test", path: "/api/bridge-health", response: .init(failError: .cannotConnectToHost))
        AutoRouteURLProtocol.setRoute(host: "mac.fixture.test", path: "/healthz", response: .init(failError: .cannotConnectToHost))
        AutoRouteURLProtocol.setRoute(host: "public.fixture.test", path: "/api/bridge-health", response: .init(body: #"{"ok":true}"#))
        await coordinator.raceAndConnect()
        check(coordinator.activeEndpoint.id == "ugreen-https", "Unreachable LAN fails over to public HTTPS")
        check(coordinator.sessionNavigationPath.map(\.id) == [session.id], "Route failover preserves open session navigation path")
        check(coordinator.activeDetail?.session.id == session.id && coordinator.sessionComposerText == "草稿不丢失", "Route failover preserves active detail and unsent draft")
        check(coordinator.assistantState.activeThread?.id == "thread-1", "Route failover preserves active assistant thread")

        // 3. Upgrade back to LAN while user is viewing Assistant tab: must keep .assistant tab AND open session intact.
        coordinator.selectedTab = .assistant
        AutoRouteURLProtocol.setRoute(host: "nas.fixture.test", path: "/api/bridge-health", response: .init(body: #"{"ok":true}"#))
        await coordinator.raceAndConnect()
        check(coordinator.activeEndpoint.id == "lan-nas", "Returning to LAN upgrades from public HTTPS back to NAS")
        check(coordinator.selectedTab == .assistant, "Route upgrade does not steal the user's active tab")
        check(coordinator.sessionNavigationPath.map(\.id) == [session.id] && coordinator.activeDetail?.session.id == session.id, "Route upgrade preserves open session")

        // 4. Background/inline openSession(pushIfNeeded: false) must NEVER yank selectedTab away from another tab.
        coordinator.selectedTab = .runtime
        await coordinator.openSession(session, pushIfNeeded: false, fresh: true)
        check(coordinator.selectedTab == .runtime, "openSession(pushIfNeeded: false) never hijacks selectedTab")

        // 5. Explicit openSession(pushIfNeeded: true) switches to .sessions and pushes target session.
        await coordinator.openSession(otherSession, pushIfNeeded: true)
        check(coordinator.selectedTab == .sessions && coordinator.sessionNavigationPath.map(\.id) == [otherSession.id], "Explicit openSession(pushIfNeeded: true) navigates to Sessions tab and pushes detail")

        // 6. Explicit logout DOES clear session navigation path and active detail.
        await coordinator.logoutAndReset(clearKeychain: false)
        check(coordinator.sessionNavigationPath.isEmpty && coordinator.activeDetail == nil && !coordinator.authenticated, "Explicit logout clears session navigation stack and active detail")
        coordinator.stopForegroundSSE()
    }

    private static func check(_ condition: @autoclosure () -> Bool, _ message: String) {
        guard condition() else { fatalError(message) }
        print("[PASS] \(message)")
    }
}
