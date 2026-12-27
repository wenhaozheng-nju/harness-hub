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
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": contentType])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    func fail(_ error: Error) { client?.urlProtocol(self, didFailWithError: error) }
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
        await verifyOtherRefreshes(coordinator)
        await verifyRuntime(coordinator)
        print("Native refresh regression passed")
    }

    @MainActor
    private static func verifyRunningClaudeTranscript(_ coordinator: AppCoordinator) async {
        let session = HubSessionSummary(harness: "claude", sessionId: "running", title: "Claude running", status: "running")
        let route = "/api/sessions/claude/running"
        let first = ["id": "first", "role": "user", "text": "Question"]
        let partial = ["id": "answer", "role": "assistant", "text": "Working"]
        let complete = ["id": "answer", "role": "assistant", "text": "Working result"]
        let latest = ["id": "latest", "role": "assistant", "text": "Fresh Claude output"]
        func encode(_ messages: [[String: String]], timestamp: Int, turn: String, canReply: Bool = true) -> String {
            let summary: [String: Any] = ["harness": session.harness, "id": session.sessionId, "title": session.title,
                                          "status": "running", "updatedAtMs": timestamp]
            let payload: [String: Any] = ["type": "session.transcript", "harness": session.harness,
                                          "sessionId": session.sessionId, "session": summary, "messages": messages,
                                          "activeTurnId": turn, "canReply": canReply, "hasMoreMessages": messages.first?["id"] != "first"]
            return String(decoding: try! JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
        }

        let opening = Task { await coordinator.openSession(session) }
        await RefreshURLProtocol.nextRequest(route).respond(encode([first, partial], timestamp: 100, turn: "turn-1"))
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await opening.value
        check(coordinator.activeDetail?.messages.last?.text == "Working", "Initial Claude request publishes its native partial reply")

        let update = Task {
            for await detail in coordinator.$activeDetail.values where detail?.messages.last?.id == "latest" {
                return detail
            }
            return nil
        }
        coordinator.startForegroundSSE()
        let live = encode([complete, latest], timestamp: 110, turn: "turn-1", canReply: false)
        await RefreshURLProtocol.nextRequest("/api/events").respond("data: \(live)\n\n", contentType: "text/event-stream")
        let observed = await update.value
        coordinator.stopForegroundSSE()
        check(observed?.messages.map(\.id) == ["first", "answer", "latest"], "A windowed Claude SSE update preserves earlier transcript history")

        coordinator.closeActiveSession()
        let reopening = Task { await coordinator.openSession(session) }
        let request = await RefreshURLProtocol.nextRequest(route)
        check(coordinator.activeDetail?.messages.last?.id == "latest", "Reopened Claude shows the observed live message before HTTP returns")
        request.respond(encode([first, partial], timestamp: 100, turn: "turn-1"))
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await reopening.value
        check(coordinator.activeDetail?.messages.map(\.text) == ["Question", "Working result", "Fresh Claude output"],
              "Older HTTP data cannot shorten an observed reply or drop its Claude tail")
        check(coordinator.activeDetail?.session.updatedAtMs == 110, "An older HTTP response preserves the observed transcript timestamp")
        check(coordinator.activeDetail?.canReply == false, "An older HTTP response cannot reset current Claude reply permissions")

        let nextTurn = Task { await coordinator.openSession(session, fresh: true) }
        let new = ["id": "new", "role": "assistant", "text": "A different turn has started"]
        await RefreshURLProtocol.nextRequest(route).respond(encode([first, new], timestamp: 120, turn: "turn-2"))
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await nextTurn.value
        check(coordinator.activeDetail?.messages.map(\.id) == ["first", "new"] && coordinator.activeDetail?.activeTurnId == "turn-2",
              "A different Claude turn replaces the old snapshot without carrying over its tail")
    }

    @MainActor
    private static func verifyReopeningSettledTranscript(_ coordinator: AppCoordinator) async {
        let session = HubSessionSummary(harness: "codex", sessionId: "settled-tail", title: "Settled transcript")
        let path = "/api/sessions/codex/settled-tail"
        let stale = #"{"session":{"harness":"codex","id":"settled-tail","status":"idle","updatedAtMs":200},"messages":[{"id":"anchor","role":"user","text":"Newest request","createdAtMs":100}]}"#
        let complete = #"{"session":{"harness":"codex","id":"settled-tail","status":"idle","updatedAtMs":200},"terminalTurnId":"finished","messages":[{"id":"anchor","role":"user","text":"Newest request","createdAtMs":100},{"id":"final","role":"assistant","text":"Newest saved reply","createdAtMs":180}]}"#

        let initial = Task { await coordinator.openSession(session) }
        await RefreshURLProtocol.nextRequest(path).respond(complete)
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await initial.value
        check(coordinator.activeDetail?.messages.last?.id == "final", "The original open reads back the settled reply")
        coordinator.closeActiveSession()
        let reopening = Task { await coordinator.openSession(session) }
        let reopeningRequest = await RefreshURLProtocol.nextRequest(path)
        check(coordinator.activeDetail?.messages.last?.id == "final", "The reopening preview displays the settled reply")
        reopeningRequest.respond(stale)
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await reopening.value
        check(coordinator.activeDetail?.messages.map(\.id) == ["anchor", "final"],
              "Reopening after a same-timestamp idle snapshot keeps the observed settled reply once")

        let staleSSE = #"{"type":"session.transcript","harness":"codex","sessionId":"settled-tail","session":{"harness":"codex","id":"settled-tail","status":"idle","updatedAtMs":200},"messages":[{"id":"anchor","role":"user","text":"Newest request","createdAtMs":100}],"canReply":false}"#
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

        let newerSummaryWithSameTerminal = #"{"session":{"harness":"codex","id":"settled-tail","status":"idle","updatedAtMs":250},"terminalTurnId":"finished","messages":[{"id":"anchor","role":"user","text":"Newest request","createdAtMs":100}]}"#
        let sameTerminal = Task { await coordinator.openSession(session, fresh: true) }
        await RefreshURLProtocol.nextRequest(path).respond(newerSummaryWithSameTerminal)
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await sameTerminal.value
        check(coordinator.activeDetail?.messages.map(\.id) == ["anchor", "final"],
              "A newer summary for the same terminal turn cannot erase its observed reply")

        let newNativeHistory = #"{"session":{"harness":"codex","id":"settled-tail","status":"idle","updatedAtMs":300},"terminalTurnId":"replaced","messages":[{"id":"anchor","role":"user","text":"Edited native request","createdAtMs":250}]}"#
        let newer = Task { await coordinator.openSession(session, fresh: true) }
        await RefreshURLProtocol.nextRequest(path).respond(newNativeHistory)
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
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
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await initial.value
        check(coordinator.liveStreamState.liveText == "Already visible" &&
              coordinator.liveStreamState.reasoningText == "Thought so far",
              "The native coordinator displays the current live content from the HTTP snapshot before a new SSE delta")

        let progressing = Task {
            for await state in coordinator.$liveStreamState.values where state.liveText == "Already visible with a new suffix" {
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
        check(coordinator.liveStreamState.liveText == "Already visible with a new suffix",
              "Reopening immediately restores the same turn's stream before the network response")
        request.respond(running)
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await reopening.value
        check(coordinator.liveStreamState.liveText == "Already visible with a new suffix",
              "A lagging same-turn HTTP snapshot cannot shorten the live reply after reopening")

        let nextRun = #"{"session":{"harness":"copilot","id":"reopen-live","status":"running"},"messages":[],"liveRun":{"runId":"next","turnId":"new-turn","status":"running","assistantText":"New turn"}}"#
        let newer = Task { await coordinator.openSession(session, fresh: true) }
        await RefreshURLProtocol.nextRequest(path).respond(nextRun)
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await newer.value
        check(coordinator.liveStreamState.liveText == "New turn",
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
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await open1.value

        let completedWait = Task {
            for await st in coordinator.$liveStreamState.values where st.liveText == "Just completed reply" && !st.isStreaming {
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
        let previewLiveText = coordinator.liveStreamState.liveText
        req1.respond(baseDetail)
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await reopen1.value
        let afterLiveText1 = coordinator.liveStreamState.liveText
        check(previewLiveText == "Just completed reply" && afterLiveText1 == previewLiveText,
              "Back after completion preserves the displayed reply through a lagging history response")

        // Case 2: User exits while isStreaming == true (rememberFocusedLiveRun saves liveAssistantText), then turn completes before reopen!
        let s2 = HubSessionSummary(harness: "copilot", sessionId: "ios-case2", title: "Case 2")
        let p2 = "/api/sessions/copilot/ios-case2"
        let running = #"{"session":{"harness":"copilot","id":"ios-case2","status":"running","updatedAtMs":100},"messages":[{"id":"u1","role":"user","text":"Hi","createdAtMs":90}],"liveRun":{"runId":"r2","turnId":"t2","status":"running","assistantText":"Streaming reply before leave"}}"#
        let open2 = Task { await coordinator.openSession(s2) }
        await RefreshURLProtocol.nextRequest(p2).respond(running)
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await open2.value
        check(coordinator.liveStreamState.liveText == "Streaming reply before leave", "Live text visible before leaving")
        coordinator.closeActiveSession()

        let completedLagging = #"{"session":{"harness":"copilot","id":"ios-case2","status":"idle","updatedAtMs":200},"terminalTurnId":"t2","messages":[{"id":"u1","role":"user","text":"Hi","createdAtMs":90}]}"#
        let reopen2 = Task { await coordinator.openSession(s2) }
        let req2 = await RefreshURLProtocol.nextRequest(p2)
        let restoredPreview = coordinator.liveStreamState.liveText
        req2.respond(completedLagging)
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await reopen2.value
        let afterLiveText2 = coordinator.liveStreamState.liveText
        check(restoredPreview == "Streaming reply before leave" && afterLiveText2 == restoredPreview && !coordinator.liveStreamState.isStreaming,
              "A known turn settling before reopen keeps the displayed text while native history catches up")


        let persisted = #"{"session":{"harness":"copilot","id":"ios-case2","status":"idle","updatedAtMs":300},"terminalTurnId":"t2","messages":[{"id":"u1","role":"user","text":"Hi","createdAtMs":90},{"id":"r2-native","role":"assistant","text":"Streaming reply before leave with its final suffix","phase":"final_answer","createdAtMs":220}]}"#
        let finished = Task { await coordinator.openSession(s2, fresh: true) }
        await RefreshURLProtocol.nextRequest(p2).respond(persisted)
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
        await finished.value
        check(coordinator.liveStreamState.liveText.isEmpty && coordinator.activeDetail?.messages.map(\.id) == ["u1", "r2-native"],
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
        _ = await cancelled.value
        check(coordinator.toastMessage == nil && coordinator.sessions == [cachedSession], "Network cancellation neither raises a warning nor clears the session list")

        let failed = Task { await coordinator.refreshSessions() }
        await RefreshURLProtocol.nextRequest("/api/sessions").fail(URLError(.timedOut))
        _ = await failed.value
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
        await RefreshURLProtocol.nextRequest("/api/quick-commands").respond("{}")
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
        _ = await skills.value
        check(coordinator.toastMessage == nil && !coordinator.isLoadingSkills, "Cancelled skills refresh stays silent")

        let kb = Task { await coordinator.refreshKB() }
        await RefreshURLProtocol.nextRequest("/api/kb").fail(URLError(.cancelled))
        _ = await kb.value
        check(coordinator.toastMessage == nil && !coordinator.isLoadingKB, "Cancelled knowledge-base refresh stays silent")

        let scores = Task { await coordinator.loadAssistantModelScores() }
        await RefreshURLProtocol.nextRequest("/api/assistant/model-scores").fail(URLError(.cancelled))
        await scores.value
        check(coordinator.toastMessage == nil, "Cancelled model-score refresh stays silent")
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
        _ = await runtime.value
        check(coordinator.overviewSnapshot == cachedOverview && coordinator.bridgeDiagnostics != nil && !coordinator.isLoadingRuntime, "A failed runtime section retains its cache while diagnostics finish independently")
    }

    private static func check(_ condition: @autoclosure () -> Bool, _ message: String) {
        guard condition() else { fatalError(message) }
        print("[PASS] \(message)")
    }
}
