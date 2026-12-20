import Foundation
import HarnessHubCore

struct TestRunner {
    var passed = 0
    var failed = 0

    mutating func check(_ condition: @autoclosure () -> Bool, _ message: String) {
        if condition() {
            passed += 1
            print("  [PASS] \(message)")
        } else {
            failed += 1
            print("  [FAIL] \(message)")
        }
    }
}

@main
struct HarnessHubVerifyMain {
    static func main() async {
        var t = TestRunner()
        print("=== 1. Partial-Message Quote-Reply Formatter ===")
        let q1 = QuoteReplyItem(
            sourceLabel: "Codex · 助手回复",
            messageId: "m-1",
            selectedText: "xcodebuild -exportArchive 在免费账号不可用\n需打包 Payload/HarnessHub.app"
        )
        let q2 = QuoteReplyItem(
            sourceLabel: "Diff 代码片段",
            messageId: "m-2",
            selectedText: "listen 18788;"
        )
        let composed = QuotePromptFormatter.composePrompt(quotes: [q1, q2], userInput: "请帮我把这段改成自动脚本")
        t.check(composed.contains("> **[引用自 Codex · 助手回复]**"), "Quote header 1 formatted")
        t.check(composed.contains("> xcodebuild -exportArchive 在免费账号不可用\n> 需打包 Payload/HarnessHub.app"), "Multiline quote prefixed per line")
        t.check(composed.contains("> **[引用自 Diff 代码片段]**\n> listen 18788;"), "Second stacked quote formatted")
        t.check(composed.hasSuffix("\n\n请帮我把这段改成自动脚本"), "User reply appended cleanly")

        let longText = String(repeating: "A", count: 3000)
        let qLong = QuoteReplyItem(sourceLabel: "Claude", selectedText: longText)
        t.check(qLong.selectedText.contains("已截断局部引用"), "Oversized partial selection truncated safely")

        print("=== 2. Tailscale CGNAT (100.64.0.0/10) & Route Preserver ===")
        t.check(TailscaleDetector.isTailscaleCGNATIPv4("100.64.0.10"), "100.64.0.10 recognized as Tailscale CGNAT")
        t.check(TailscaleDetector.isTailscaleCGNATIPv4("100.64.0.1"), "100.64.0.1 lower bound recognized")
        t.check(TailscaleDetector.isTailscaleCGNATIPv4("100.127.255.254"), "100.127.255.254 upper bound recognized")
        t.check(!TailscaleDetector.isTailscaleCGNATIPv4("100.63.255.255"), "100.63.255.255 outside CGNAT rejected")
        t.check(!TailscaleDetector.isTailscaleCGNATIPv4("100.128.0.1"), "100.128.0.1 outside CGNAT rejected")

        let evalSnap = TailscaleDetector.evaluateInterfaces([
            (name: "en0", ipv4: "192.168.0.28", isUp: true),
            (name: "utun4", ipv4: "100.64.88.9", isUp: true),
        ])
        t.check(evalSnap.isTunnelActive && evalSnap.tailscaleIPv4 == "100.64.88.9" && evalSnap.localLANIPv4 == "192.168.0.28", "utun4 + en0 evaluated accurately")

        let prevURL = URL(string: "http://192.168.0.10:18788/#/session/codex/thread-42")
        let switchedURL = HubRoutePreserver.buildTargetURL(baseURLString: "http://100.64.0.10:18788", preservingFrom: prevURL)
        t.check(switchedURL?.absoluteString == "http://100.64.0.10:18788/#/session/codex/thread-42", "Session hash preserved across LAN -> Tailscale switch")

        print("=== 3. Free Apple ID 7-Day MobileProvision Parser ===")
        let now = Date(timeIntervalSince1970: 1_790_000_000)
        let exp = now.addingTimeInterval(5 * 86400) // 5 days remaining
        let plistDict: [String: Any] = [
            "AppIDName": "HarnessHub",
            "TeamName": "Personal Team",
            "TeamIdentifier": ["ABCDE12345"],
            "UUID": "11111111-2222-3333-4444-555555555555",
            "CreationDate": now.addingTimeInterval(-2 * 86400),
            "ExpirationDate": exp,
        ]
        let xmlData = (try? PropertyListSerialization.data(fromPropertyList: plistDict, format: .xml, options: 0)) ?? Data()
        var cmsWrapped = Data([0x30, 0x82, 0x05, 0x10, 0x06, 0x09])
        cmsWrapped.append(xmlData)
        cmsWrapped.append(Data([0x00, 0x00, 0xFF]))
        let parsedProv = ProvisioningProfileInspector.parseMobileProvisionData(cmsWrapped, now: now)
        t.check(parsedProv.isFreePersonalCycle, "7-day Personal Team cycle identified")
        t.check(parsedProv.urgency == .healthy, "5 days remaining classified as healthy")
        t.check(parsedProv.reminderDates(now: now).count == 2, "Scheduled both 36h and 12h expiry alerts")

        print("=== 4. Background Run Diff & SSE Frame Parser ===")
        var diffEngine = BackgroundRunDiffEngine()
        let sRunning = HubSessionSummary(harness: "codex", sessionId: "s1", title: "修复量化脚本", status: "running", updatedAtMs: 100)
        _ = diffEngine.ingest(sessions: [sRunning], interactions: [])
        let sDone = HubSessionSummary(harness: "codex", sessionId: "s1", title: "修复量化脚本", status: "idle", updatedAtMs: 200)
        let iq = HubPendingInteraction(requestId: "req-9", harness: "copilot", sessionId: "c1", title: "Copilot 需要确认", prompt: "是否执行迁移？")
        let alerts = diffEngine.ingest(sessions: [sDone], interactions: [iq])
        t.check(alerts.count == 2, "Emitted completion alert + new interaction alert")
        t.check(alerts.first?.deepLinkHash == "#/session/codex/s1", "Completion deep link matches session hash")

        let sseFrame = HubSSEFrameParser.parseDataLine(#"data: {"type":"session.transcript","seq":88,"harness":"codex","sessionId":"s1"}"#)
        t.check(sseFrame?.type == "session.transcript" && sseFrame?.seq == 88, "SSE frame parsed accurately")

        var liveStream = LiveRunStreamState()
        if let f1 = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.started","runId":"r-9","harness":"copilot","sessionId":"c1"}"#),
           let f2 = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.tool","toolTitle":"bash: swift test"}"#),
           let f3 = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.delta","delta":"Hello "}"#),
           let f4 = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.delta","delta":"iOS!"}"#),
           let f5 = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.completed","stillRunning":false}"#) {
            liveStream.apply(f1)
            liveStream.apply(f2)
            liveStream.apply(f3)
            liveStream.apply(f4)
            t.check(liveStream.isStreaming && liveStream.liveText == "Hello iOS!" && liveStream.activeToolTitle == "bash: swift test", "Live SSE stream accumulated tokens + active tool")
            liveStream.apply(f5)
            t.check(!liveStream.isStreaming, "Live SSE stream marked completed when stillRunning=false")
        }

        print("=== 4b. Markdown Code Block & Unified Git Diff Parsers ===")
        let sampleMd = """
        这是第一段说明文字。

        ```swift
        let hub = HubEndpoint.defaultEndpoints
        print(hub.count)
        ```

        这是结论段落。
        """
        let mdBlocks = MarkdownBlockParser.parse(sampleMd, messageId: "msg42")
        t.check(mdBlocks.count == 3, "Markdown parsed into prose + fenced code + prose")
        if case let .codeBlock(_, lang, code) = mdBlocks[1] {
            t.check(lang == "swift" && code.contains("HubEndpoint.defaultEndpoints"), "Fenced Swift code block extracted cleanly")
        } else {
            t.check(false, "Expected middle segment to be codeBlock")
        }

        let sampleDiff = """
        diff --git a/server/index.mjs b/server/index.mjs
        index 1111111..2222222 100644
        --- a/server/index.mjs
        +++ b/server/index.mjs
        @@ -10,3 +10,4 @@ function boot() {
         const port = 18788;
        -const legacy = true;
        +const legacy = false;
        +const mobileReady = true;
        """
        let diffFiles = UnifiedDiffParser.parse(sampleDiff)
        t.check(diffFiles.count == 1 && diffFiles[0].path == "server/index.mjs", "Unified diff file path parsed")
        t.check(diffFiles[0].additions == 2 && diffFiles[0].deletions == 1, "Unified diff +2/-1 counts accurate")
        let addLines = diffFiles[0].lines.filter { $0.kind == .addition }
        t.check(addLines.first?.newLineNumber == 11 && addLines.last?.newLineNumber == 12, "Unified diff hunk line numbers computed accurately")

        let astTurn = AssistantTurnItem.fromJSON([
            "id": "turn-1",
            "userPrompt": "排查移动端构建",
            "assistantReply": "已完成交叉编译与签名校验",
            "status": "awaiting_confirmation",
            "dispatchMode": "swarm",
            "masterModelUsed": "gpt-5.4",
            "dispatches": [
                ["id": "d1", "harness": "codex", "status": "completed", "title": "iOS 核心库"],
                ["id": "d2", "harness": "copilot", "status": "completed", "title": "打包验证"],
            ],
        ], fallbackIndex: 0)
        t.check(astTurn.canConfirm && astTurn.dispatch.modeBadge == "蜂群协作" && astTurn.dispatch.workerCount == 2, "Unified Assistant swarm turn & confirmation state parsed")

        print("=== 5. Offline Snapshot Store Persistence ===")
        let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("hh-ios-verify-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let store = OfflineSnapshotStore(fileURL: tmpDir.appendingPathComponent("offline.json"), maxSessions: 5, maxTranscripts: 3)
        let detail = HubSessionDetailPayload(
            session: sDone,
            messages: [HubMessageItem(id: "m1", role: "assistant", text: "全部回归通过")]
        )
        await store.saveTranscript(detail)
        await store.saveDraft(sessionKey: sDone.id, quotes: [q1], text: "下一步继续")
        let storeReloaded = OfflineSnapshotStore(fileURL: tmpDir.appendingPathComponent("offline.json"), maxSessions: 5, maxTranscripts: 3)
        let cachedTranscript = await storeReloaded.transcript(for: sDone.id)
        let cachedDraft = await storeReloaded.draft(for: sDone.id)
        t.check(cachedTranscript?.messages.first?.text == "全部回归通过", "Offline transcript persisted across reload")
        t.check(cachedDraft?.quotes.count == 1 && cachedDraft?.text == "下一步继续", "Offline quote+draft persisted across reload")

        print("=== 6.Configured Info.plist / Live Endpoint Probe ===")
        let verifyDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let plistURL = verifyDir.appendingPathComponent("Resources/Info.plist")
        var configuredEndpoints: [HubEndpoint] = []
        if let plistData = try? Data(contentsOf: plistURL),
           let plistObj = try? PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any],
           let rawPresets = plistObj["HarnessHubPresetEndpoints"] as? [[String: Any]] {
            configuredEndpoints = HubEndpoint.parsePresetDictionaries(rawPresets)
        }
        if configuredEndpoints.isEmpty {
            configuredEndpoints = HubEndpoint.defaultEndpoints
        }

        let racer = EndpointRacer(timeoutInterval: 2.0)
        let report = await racer.raceAll(configuredEndpoints)
        for item in report.results {
            print("  -> \(item.endpoint.name) (\(item.endpoint.baseURLString)): reachable=\(item.reachable) status=\(item.statusCode) latency=\(item.latencyMs)ms")
        }
        if let winner = report.winner {
            t.check(true, "Live NAS endpoint race selected winner (\(winner.endpoint.baseURLString))")
            let api = HubAPIClient()
            let authStatus = try? await api.checkAuthStatus(endpoint: winner.endpoint)
            t.check(authStatus != nil, "Live /api/auth/status responded from \(winner.endpoint.baseURLString) (defaultUsername=\(authStatus?.defaultUsername ?? "nil"))")
        } else {
            print("  [INFO] No live LAN/Tailscale NAS reachable in current network environment; preset fallback count=\(configuredEndpoints.count)")
            t.check(!configuredEndpoints.isEmpty, "Preset endpoint configuration valid")
        }

        print("\nSummary: \(t.passed) passed, \(t.failed) failed")
        if t.failed > 0 {
            Foundation.exit(1)
        }
    }
}
