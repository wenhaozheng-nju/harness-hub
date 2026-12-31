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
        print("=== Native cross-harness relay options ===")
        let relayQuestion: [String: Any] = [
            "requestId": "request-1", "harness": "copilot", "sessionId": "native-1", "runId": "relay-1",
            "kind": "user_input", "questions": [["id": "route", "question": "Which route?", "allowFreeform": false,
                "options": [["label": "Route A", "value": "a"], ["label": "Route B", "value": "native-b"]]],
                ["id": "extras", "allowEmpty": true, "multiSelect": true, "options": ["Optional"]]],
        ]
        let waitingRelay: [String: Any] = [
            "runId": "relay-1", "harness": "copilot", "sessionId": "native-1", "status": "waiting_input",
            "pendingInteraction": relayQuestion,
        ]
        let relay = HubRelayResult.fromJSON(waitingRelay)
        t.check(relay.isResumable && relay.pendingInteraction?.requestId == "request-1", "Waiting relay retains the scoped interaction and original run")
        let relayChoices = relay.pendingInteraction?.questions.first?.options ?? []
        t.check(relayChoices.map(\.label) == ["Route A", "Route B"], "Native sheet receives both option labels")
        t.check(relay.pendingInteraction?.questions.first?.allowFreeform == false, "Choices-only prompts preserve the native free-form restriction")
        t.check(relay.pendingInteraction?.questions.last?.allowEmpty == true, "Optional multi-select questions may submit an empty selection")
        let chosenValue = relayChoices.first(where: { $0.label == "Route B" })?.value ?? ""
        let wire = HubInteractionResponsePayload.userInput(answers: ["route": [chosenValue], "extras": []]).toJSON()
        let sent = wire["answers"] as? [String: [String: [String]]]
        t.check(sent?["route"]?["answers"] == ["native-b"] && sent?["extras"]?["answers"] == [],
                "Selected native value and a permitted empty selection are sent in the adapter payload")
        for (key, wrong) in [("harness", "codex"), ("sessionId", "native-2"), ("runId", "relay-2")] {
            let mismatched = relayQuestion.merging([key: wrong], uniquingKeysWith: { _, new in new })
            let response = waitingRelay.merging(["pendingInteraction": mismatched], uniquingKeysWith: { _, new in new })
            t.check(HubRelayResult.fromJSON(response).pendingInteraction == nil, "Reject a pending option from a different \(key)")
        }
        let finished = HubRelayResult.fromJSON(waitingRelay.merging(["status": "completed", "reply": "Selected B"], uniquingKeysWith: { _, new in new }))
        t.check(finished.reply == "Selected B" && !finished.isResumable && finished.pendingInteraction == nil,
                "The completed run retains the reply and clears stale choices")

        print("=== 1. Partial-Message Quote-Reply Formatter ===")
        let q1 = QuoteReplyItem(
            sourceLabel: "Codex · 助手回复",
            messageId: "m-1",
            selectedText: "xcodebuild -exportArchive 在免费账号不可用\n需打包 Payload/HarnessHub.app"
        )
        let q2 = QuoteReplyItem.fromDiffLine(file: "server/index.mjs", line: 42, code: "listen 18788;", side: "add")
        let composed = QuotePromptFormatter.composePrompt(quotes: [q1, q2], userInput: "请帮我把这段改成自动脚本")
        t.check(composed.contains("> **[引用自 Codex · 助手回复]**"), "Quote header 1 formatted")
        t.check(composed.contains("> xcodebuild -exportArchive 在免费账号不可用\n> 需打包 Payload/HarnessHub.app"), "Multiline quote prefixed per line")
        t.check(composed.contains("Diff · server/index.mjs:L42 (+)"), "Diff line quote formatted")
        t.check(composed.hasSuffix("\n\n请帮我把这段改成自动脚本"), "User reply appended cleanly")

        let longText = String(repeating: "A", count: 3000)
        let qLong = QuoteReplyItem(sourceLabel: "Claude", selectedText: longText)
        t.check(qLong.selectedText.contains("已截断局部引用"), "Oversized partial selection truncated safely")

        print("=== Native Transcript Selection ===")
        let selectableText = "前段 👩🏽‍💻\n\n第二段"
        let selectableRange = (selectableText as NSString).range(of: "👩🏽‍💻\n\n第二段")
        t.check(HubQuoteSelection.snippet(in: selectableText, range: selectableRange) == "👩🏽‍💻\n\n第二段", "Selection spans paragraphs and retains a composed emoji")
        t.check(HubQuoteSelection.snippet(in: selectableText, range: NSRange(location: selectableRange.location + 1, length: 1)) == nil, "Selection cannot split a composed emoji")
        t.check(HubQuoteSelection.snippet(in: selectableText, range: NSRange(location: NSNotFound, length: 1)) == nil, "Unavailable UIKit range is safe")
        t.check(HubQuoteSelection.retainedRange(selectableRange, from: selectableText, to: selectableText + "继续输出") == selectableRange, "Streaming append preserves existing selection")
        t.check(HubQuoteSelection.retainedRange(selectableRange, from: selectableText, to: "换段 👩🏽‍💻\n\n第二段") == nil, "Replaced prefix clears stale selection offsets")
        let separateBlocks = MarkdownBlockParser.parse("第一段\n\n第二段\n\n```swift\nlet a = 1\n```\n\n第三段", messageId: "selection")
        let combinedBlocks = MarkdownBlock.groupingAdjacentParagraphs(separateBlocks)
        t.check(combinedBlocks.count == 3 && combinedBlocks.first?.kind == .paragraph(text: "第一段\n\n第二段"), "Adjacent prose shares a selection region alongside a separate code view")
        t.check(combinedBlocks.first?.id == separateBlocks.first?.id && combinedBlocks.last?.id == separateBlocks.last?.id, "Selection region retains stable block identities")

        print("=== Native Steering Transcript ===")
        let oldPrompt = HubMessageItem(id: "old-same-text", role: "user", text: "继续", createdAtMs: 2_000)
        let pendingSteer = HubMessageItem(id: "local-steer", role: "user", text: "继续", createdAtMs: 4_000)
        let progress = HubMessageItem(id: "live-progress", role: "assistant", text: "正在处理", createdAtMs: 4_100)
        var steeringTranscript = HubSteeringTranscript()
        steeringTranscript.insert(pendingSteer, existing: [oldPrompt])
        steeringTranscript.reconcile(with: [oldPrompt, progress])
        t.check(steeringTranscript.messages(merging: [oldPrompt, progress]).map(\.id) == ["old-same-text", "live-progress", "local-steer"], "A lagging transcript cannot hide steering or match an older identical prompt")
        let provisionalEcho = HubMessageItem(id: "bridge-steer", role: "user", text: "继续", createdAtMs: 4_040)
        steeringTranscript.reconcile(with: [oldPrompt, provisionalEcho, progress])
        t.check(steeringTranscript.messages(merging: [oldPrompt, provisionalEcho, progress]).map(\.id) == ["old-same-text", "local-steer", "live-progress"], "The bridge echo replaces the optimistic row using its stable display identity")
        let nativeEcho = HubMessageItem(id: "native-steer", role: "user", text: "继续", createdAtMs: 4_060)
        steeringTranscript.reconcile(with: [oldPrompt, nativeEcho, progress])
        t.check(steeringTranscript.messages(merging: [oldPrompt, nativeEcho, progress]).map(\.id) == ["old-same-text", "local-steer", "live-progress"], "The native echo can replace the temporary bridge identifier without duplicating steering")
        t.check(steeringTranscript.messages(merging: [progress]) == [progress], "An acknowledged prompt does not reappear below a newer transcript window")
        steeringTranscript.remove(id: pendingSteer.id)
        t.check(steeringTranscript.isEmpty && steeringTranscript.messages(merging: [oldPrompt]) == [oldPrompt], "A rejected send removes only its optimistic row")

        let nativePrompt = HubMessageItem(id: "prompt", role: "user", text: "Initial request", turnId: "turn-1")
        let nativeProgress = HubMessageItem(id: "progress", role: "assistant", text: "Checking", phase: "commentary", turnId: "turn-1")
        let sameTurnSteer = HubMessageItem.fromJSON(["id": "steer", "role": "user", "text": "Add a condition", "turnId": "turn-1"], fallbackIndex: 0)!
        let nativeFinal = HubMessageItem(id: "final", role: "assistant", text: "Done", phase: "final_answer", turnId: "turn-1")
        let separatePrompt = HubMessageItem(id: "next", role: "user", text: "New request", turnId: "turn-2")
        let onlyReply = HubMessageItem(id: "fallback", role: "assistant", text: "One response", phase: "commentary", turnId: "turn-2")
        let runningSteer = [nativePrompt, nativeProgress, sameTurnSteer]
        t.check(HubMessageItem.fallbackReplyIndices(in: runningSteer, isRunning: true).isEmpty,
                "A same-turn steer keeps progress folded before the final")
        t.check(HubMessageItem.fallbackReplyIndices(in: runningSteer, isRunning: false).isEmpty,
                "A turn ending after steering cannot promote progress that preceded the latest prompt")
        t.check(HubMessageItem.fallbackReplyIndices(in: runningSteer + [nativeFinal, separatePrompt, onlyReply], isRunning: false) == [5],
                "Only the separate completed turn without a final reply promotes its last progress message")

        print("=== Native Pending Questions ===")
        let questionSession = HubSessionSummary(harness: "codex", sessionId: "native-thread", title: "Question fixture", sessionKey: "native-alias", activeRunId: "active-run")
        let questionFixture = HubPendingInteraction.fromJSON([
            "requestId": "fixture-question", "harness": "codex", "sessionId": "native-alias",
            "kind": "user_input", "questions": [["id": "which", "question": "Which item?", "options": [["label": "First"]]]],
        ])
        t.check(questionFixture?.belongs(to: questionSession) == true && questionFixture?.questions.first?.question == "Which item?", "A harness question is scoped to the session alias and keeps its original prompt")
        let runOnlyQuestion = HubPendingInteraction(requestId: "fixture-run", harness: "codex", sessionId: "", title: "Fixture", prompt: "Choose", runId: "active-run")
        t.check(runOnlyQuestion.belongs(to: questionSession), "Run-scoped question matches when no session ID was sent")
        t.check(questionFixture?.belongs(to: HubSessionSummary(harness: "copilot", sessionId: "native-alias", title: "Other harness")) == false, "A question with the same ID cannot leak into another harness")

        print("=== Native Composer Triggers ===")
        func trigger(_ text: String, cursor: Int? = nil, length: Int = 0) -> HubComposerTrigger? {
            HubComposerTrigger.detect(in: text, selection: NSRange(location: cursor ?? text.utf16.count, length: length))
        }
        t.check(trigger("@")?.marker == "@", "Bare @ immediately opens context completion")
        t.check(trigger("/")?.marker == "/", "Bare / immediately opens command completion")
        t.check(trigger("请看（@README")?.query == "README", "Mention follows Chinese punctuation")
        t.check(trigger("查看＠README")?.marker == "@", "Full-width mention works after unspaced Chinese text")
        t.check(trigger("命令：／plan")?.marker == "/", "Full-width slash works after Chinese punctuation")
        t.check(trigger("＠")?.replacing(in: "＠", with: "@file:README")?.text == "@file:README ", "Full-width replacement uses the literal source range")
        t.check(trigger("上一行\n/effort hi")?.query == "effort hi", "Slash completion supports a two-word command on a new line")
        t.check(trigger("$rev")?.marker == "$", "Skill shorthand uses the same composer")
        t.check(trigger("person@example.net") == nil, "Email addresses do not trigger mentions")
        t.check(trigger("https://example.net/docs") == nil, "URLs do not trigger commands")
        t.check(trigger("打开 /var/log") == nil, "Absolute paths do not trigger commands")
        t.check(trigger("@read me") == nil, "Whitespace closes a mention")
        t.check(trigger("@src", cursor: 0, length: 4) == nil, "Selected text does not trigger suggestions")
        let draft = "🧪 请看 @re 继续原文"
        let caret = "🧪 请看 @re".utf16.count
        let completion = trigger(draft, cursor: caret)?.replacing(in: draft, with: "@file:README")
        t.check(completion?.text == "🧪 请看 @file:README 继续原文", "Completion replaces the trigger at the UTF-16 caret and preserves surrounding text")
        t.check(completion?.selection.location == "🧪 请看 @file:README".utf16.count, "Caret remains after the inserted reference")
        t.check(trigger("/pl")?.replacing(in: "/re", with: "/plan") == nil, "A stale choice cannot replace a different trigger")
        t.check(trigger("说明 /plan")?.replacing(in: "说明 /plan", with: "")?.text == "说明 ", "Applying a mode removes only the command")
        t.check(trigger("@")?.replacing(in: "@", with: "@file:README")?.text == "@file:README ", "Completion adds a separator when needed")
        let pastedPrefix = String(repeating: "往前的内容🙂 /old ", count: 4_000)
        let maxMention = "＠" + String(repeating: "a", count: 87)
        t.check(trigger(pastedPrefix + "𠀀" + maxMention)?.range.location == (pastedPrefix + "𠀀").utf16.count,
                "Long single-line draft preserves a supplementary CJK boundary and exact caret offset")
        t.check(trigger(pastedPrefix + "a" + maxMention) == nil && trigger(pastedPrefix + maxMention + "b") == nil,
                "A bounded completion window rejects joined words and overlength triggers")
        t.check(trigger(pastedPrefix + "\n/effort hi")?.query == "effort hi",
                "A pasted prefix still permits two-word slash completion on the current line")

        print("=== 2. Tailscale CGNAT (100.64.0.0/10) & Native Deep Links ===")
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

        t.check(HubDeepLinkParser.parse(hash: "#/session/codex/thread-42") == .session(harness: "codex", sessionId: "thread-42"), "Native session deep link parsed")
        t.check(HubDeepLinkParser.parse(hash: "#/assistant/th-9") == .assistant(threadId: "th-9"), "Native assistant deep link parsed")
        t.check(HubDeepLinkParser.parse(hash: "#/runtime") == .runtime, "Native runtime deep link parsed")
        t.check(HubDeepLinkParser.parse(hash: "#/skills") == .skills, "Native skills deep link parsed")
        t.check(HubDeepLinkParser.parse(hash: "#/kb") == .kb, "Native kb deep link parsed")
        t.check(HubEndpoint.validateBaseURL("http://nas.local:18788") != nil, "Valid HTTP baseURL accepted")
        t.check(HubEndpoint.validateBaseURL("ftp://nas.local") == nil, "Non-HTTP scheme rejected")

        print("=== 3. Free Apple ID 7-Day MobileProvision Parser ===")
        let now = Date(timeIntervalSince1970: 1_790_000_000)
        let exp = now.addingTimeInterval(5 * 86400)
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

        print("=== 4. Background Run Diff & Session-Scoped SSE Stream ===")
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
        liveStream.bind(harness: "copilot", sessionId: "c1")
        if let f1 = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.started","runId":"r-9","harness":"copilot","sessionId":"c1"}"#),
           let f2 = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.tool","harness":"copilot","sessionId":"c1","title":"bash: swift test"}"#),
           let f3 = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.delta","harness":"copilot","sessionId":"c1","delta":"Hello "}"#),
           let f4 = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.delta","harness":"copilot","sessionId":"c1","delta":"iOS!"}"#),
           let fOther = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.completed","harness":"codex","sessionId":"other","stillRunning":false}"#),
           let f5 = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.completed","harness":"copilot","sessionId":"c1","stillRunning":false}"#) {
            liveStream.apply(f1)
            liveStream.apply(f2)
            liveStream.apply(f3)
            liveStream.apply(f4)
            liveStream.apply(fOther)
            t.check(liveStream.isStreaming && liveStream.liveText == "Hello iOS!" && liveStream.activeToolTitle == "bash: swift test", "Session-scoped SSE ignored unrelated background run.completed")
            liveStream.apply(f5)
            t.check(!liveStream.isStreaming, "Live SSE stream marked completed for matching session")
            t.check(liveStream.canSteer == false, "Completed stream clears canSteer")
            let persistedAfter = [HubMessageItem(id: "m-done", role: "assistant", text: "Hello iOS!")]
            t.check(!liveStream.shouldDisplayCard(persistedMessages: persistedAfter), "Completed stream card hides once reply is persisted in messages")
            t.check(liveStream.shouldDisplayCard(persistedMessages: []), "Completed stream card stays visible briefly before transcript persists")
        }

        var replayGuardStream = LiveRunStreamState()
        replayGuardStream.bind(harness: "codex", sessionId: "s-replay")
        if let replayedStart = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.started","runId":"r-old","turnId":"t-old","harness":"codex","sessionId":"s-replay","replayed":true}"#),
           let replayedDone = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.completed","runId":"r-old","harness":"codex","sessionId":"s-replay","text":"Old reply","replayed":true}"#),
           let freshStart = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.started","runId":"r-live","turnId":"t-live","harness":"codex","sessionId":"s-replay"}"#) {
            t.check(replayedStart.replayed == true, "HubSSEFrameParser parsed replayed flag")
            replayGuardStream.apply(replayedStart)
            replayGuardStream.apply(replayedDone)
            t.check(!replayGuardStream.isStreaming && replayGuardStream.liveText.isEmpty, "Replayed historical run frames ignored on open/reconnect")
            replayGuardStream.apply(freshStart)
            t.check(replayGuardStream.isStreaming && replayGuardStream.canSteer == true && replayGuardStream.activeTurnId == "t-live", "Fresh Codex run.started enables live streaming and canSteer")
        }

        let steerReq = HubSendTurnRequest(sessionId: "s-1", expectedTurnId: "t-1", steer: true, prompt: "中途插话补充说明")
        let steerJson = steerReq.toJSON()
        t.check((steerJson["steer"] as? Bool) == true && (steerJson["expectedTurnId"] as? String) == "t-1", "HubSendTurnRequest serializes steer=true and expectedTurnId")
        let nativeAgySteer = HubSendTurnRequest(sessionId: "s-antigravity", steer: true, prompt: "Continue with this change").toJSON()
        t.check(nativeAgySteer["steer"] as? Bool == true && nativeAgySteer["expectedTurnId"] == nil &&
                nativeAgySteer["sessionId"] as? String == "s-antigravity", "Native Antigravity steering needs the session ID but no Hub turn ID")
        let desktop = HubSessionSummary.fromJSON([
            "harness": "claude-mac", "id": "s-desktop", "status": "waiting_input",
            "nativeDesktopConnected": true, "nativeDesktopDelivery": "held"
        ])
        t.check(desktop?.isWaitingInput == true && desktop?.nativeDesktopConnected == true &&
                desktop?.nativeDesktopDelivery == "held", "Claude Desktop held state survives an App session readback")
        t.check(!HubSendTurnResponse(sessionId: "s-desktop", steered: true, delivery: "held").steeringConfirmed &&
                !HubSendTurnResponse(sessionId: "s-desktop", steered: true, delivery: "pending").steeringConfirmed &&
                HubSendTurnResponse(sessionId: "s-desktop", steered: true, delivery: "steering").steeringConfirmed,
                "App distinguishes pending Desktop delivery from confirmed steering")

        print("=== 4b. Markdown AST, Plan Extractor, Unified Diff & Annotations ===")
        let sampleMd = """
        # 标题一

        这是第一段说明文字。

        - [x] 已完成步骤
        - [ ] 待验证步骤

        | 引擎 | 状态 |
        | --- | --- |
        | Codex | 在线 |

        ```swift
        let hub = HubEndpoint.defaultEndpoints
        print(hub.count)
        ```
        """
        let mdBlocks = MarkdownBlockParser.parse(sampleMd, messageId: "msg42")
        let mdBlocksCached = MarkdownBlockParser.parse(sampleMd, messageId: "msg42")
        t.check(mdBlocks == mdBlocksCached, "Markdown AST cache returns identical blocks")
        let noisyMd = "保留正文\n<oai-mem-citation>secret</oai-mem-citation>\n```swift\n<oai-mem-citation>keep</oai-mem-citation>\n```"
        let strippedNoisy = MarkdownBlockParser.stripProtocolNoise(noisyMd)
        t.check(strippedNoisy.contains("保留正文") && strippedNoisy.contains("<oai-mem-citation>keep</oai-mem-citation>") && !strippedNoisy.contains("secret"), "Precompiled protocol noise stripper preserves fenced blocks")
        let inlineCode = Array(repeating: "`<system-reminder>literal</system-reminder>`", count: 1_000).joined(separator: " ")
        let fence = "```text\n<system-reminder>literal fence</system-reminder>\n```"
        let malformed = String(repeating: "![", count: 25_000)
        let longTranscript = [inlineCode, fence, malformed, "[artifact](sidecar://result/file)",
                              "<system-reminder>invisible</system-reminder>"].joined(separator: "\n\n")
        let strippingStarted = ContinuousClock.now
        let strippedTranscript = MarkdownBlockParser.stripProtocolNoise(longTranscript, cacheable: false)
        t.check(strippedTranscript == [inlineCode, fence, malformed, "`artifact`"].joined(separator: "\n\n"),
                "Long streaming Markdown preserves inline code, fences and incomplete labels while cleaning sidecar links")
        t.check(strippingStarted.duration(to: .now) < .seconds(1), "Long streaming Markdown cleans without repeated full-text scans")
        let openTags = String(repeating: "<environment_context>", count: 4_000)
        let openAnnotations = String(repeating: "<response-annotations>", count: 4_000)
        let openOnlyStarted = ContinuousClock.now
        let annotationPrefix = "# Response annotations:\n<response-annotations>hidden</response-annotations>\n## My request:\n"
        let openWithClosedEarlier = "先保留\n<environment_context>hidden</environment_context \t>\n" + openTags
        t.check(MarkdownBlockParser.stripProtocolNoise(openWithClosedEarlier, cacheable: false) == "先保留",
                "A closed protocol pair and a long dangling suffix preserve preceding content")
        t.check(MarkdownBlockParser.stripProtocolNoise(annotationPrefix + "真实回复\n" + openAnnotations, cacheable: false) == "真实回复",
                "Closed annotation headings stay hidden and dangling annotations leave visible prose intact")
        t.check(MarkdownBlockParser.stripProtocolNoise(openAnnotations, cacheable: false).isEmpty,
                "A streaming message that contains only unclosed annotations remains hidden")
        t.check(openOnlyStarted.duration(to: .now) < .seconds(1), "Repeated unclosed protocol tags have bounded cleanup time")
        t.check(mdBlocks.contains(where: { if case .heading(1, _) = $0.kind { return true }; return false }), "Markdown H1 heading parsed")
        t.check(mdBlocks.contains(where: { if case .table(let h, let rows) = $0.kind { return h.count == 2 && rows.count == 1 }; return false }), "Markdown GFM table parsed")
        let brTableMd = "| 列A | 列B |\n| --- | --- |\n| 第一行<br>第二行 | 值1 | 扩展列 |\n| 短行 |"
        let brBlocks = MarkdownBlockParser.parse(brTableMd, messageId: "msg-br-tbl")
        t.check(brBlocks.contains(where: {
            if case .table(let h, let rows) = $0.kind {
                return h.count == 3 && rows.count == 2 && rows[0][0] == "第一行\n第二行" && rows[1].count == 3
            }
            return false
        }), "Markdown table normalizes <br> breaks and ragged column counts")
        t.check(mdBlocks.contains(where: { if case .codeBlock("swift", let c) = $0.kind { return c.contains("HubEndpoint.defaultEndpoints") }; return false }), "Markdown fenced Swift block parsed")

        let mathBlocks = MarkdownBlockParser.parse("""
        前文
        $$
        \\frac{1}{2}

        + x_1
        $$
        后文
        \\[x\\]

        \\begin{aligned}
        a &= b \\\\
        c &= d
        \\end{aligned}

        ~~~text
        $$literal$$
        ~~~
        """)
        let displayTex = mathBlocks.compactMap { block -> String? in
            if case .displayMath(let tex) = block.kind { return tex }
            return nil
        }
        t.check(displayTex == [#"\frac{1}{2}"# + "\n\n+ x_1", "x", #"\begin{aligned}a &= b \\"# + "\nc &= d" + #"\end{aligned}"#],
                "Native Markdown protects multiline display math, bracket math and environments before Markdown layout")
        let unfinishedMath = MarkdownBlockParser.parse("$$\nx+1\n# Subsequent heading")
        t.check(unfinishedMath.count == 2 && !unfinishedMath.contains(where: { if case .displayMath = $0.kind { return true }; return false }),
                "An unfinished streaming formula leaves later Markdown blocks intact")
        let inlineMath = MarkdownFormula.inlineMatches(in: #"单价 $100 and $200，计数$x_1$次，\(a*b\)；"$x$"；$shell；`$raw$`；[link](https://example.com/$path$)"#)
        t.check(inlineMath.map(\.tex) == ["x_1", "a*b", "x"], "Inline tokenizer distinguishes TeX, CJK, prices, code and link targets")
        let mathTable = MarkdownBlockParser.parse("|公式|值|\n|---|---|\n|$|x|$|2|")
        t.check(mathTable.contains(where: {
            if case let .table(headers, rows) = $0.kind { return headers.count == 2 && rows == [["$|x|$", "2"]] }
            return false
        }), "Formula pipes do not create extra native Markdown table columns")

        let plan = PlanChecklistExtractor.extract(fromTexts: [sampleMd])
        let planCached = PlanChecklistExtractor.extract(fromTexts: [sampleMd])
        t.check(plan?.totalCount == 2 && plan?.doneCount == 1, "Plan checklist extracted 1/2 done")
        t.check(plan == planCached, "Plan checklist cache returns identical summary")

        let sampleDiff = """
        diff --git a/My Dir/app file.mjs b/My Dir/app file.mjs
        index 1111111..2222222 100644
        --- a/My Dir/app file.mjs
        +++ b/My Dir/app file.mjs
        @@ -10,3 +10,4 @@ function boot() {
         const port = 18788;
        -const legacy = true;
        +const legacy = false;
        +const mobileReady = true;
        """
        let diffFiles = UnifiedDiffParser.parse(sampleDiff)
        t.check(diffFiles.count == 1 && diffFiles[0].path == "My Dir/app file.mjs", "Unified diff path with spaces parsed accurately")
        t.check(diffFiles[0].additions == 2 && diffFiles[0].deletions == 1, "Unified diff +2/-1 counts accurate")
        let addLines = diffFiles[0].lines.filter { $0.kind == .added }
        t.check(addLines.first?.newLineNumber == 11 && addLines.last?.newLineNumber == 12, "Unified diff hunk line numbers computed accurately")

        let annPrompt = DiffAnnotationFormatter.buildPrompt(
            cwd: "/workspace/demo",
            branch: "main",
            annotations: [DiffAnnotation(id: "a1", file: "My Dir/app file.mjs", line: 12, side: "add", code: "const mobileReady = true;", comment: "补充单元测试")]
        )
        t.check(annPrompt.contains("My Dir/app file.mjs") && annPrompt.contains("补充单元测试"), "Diff annotation prompt formatted cleanly")

        print("=== 4c. Unified Assistant Exact Backend Contract ===")
        let astTurn = AssistantTurnItem.fromJSON([
            "id": "turn-1",
            "userPrompt": "排查移动端构建",
            "assistantReply": "已完成交叉编译与签名校验",
            "status": "awaiting_confirm",
            "dispatchMode": "plan",
            "masterModelUsed": "gemini-app:gemini-app-neon",
            "dispatches": [
                [
                    "attempt": 1,
                    "harness": "codex",
                    "status": "completed",
                    "sessionTitle": "iOS 核心库",
                    "acceptance": [
                        "verdict": "passed",
                        "summary": "全部通过",
                        "repairEvidence": [
                            "change": "HubAPIClient.swift:100",
                            "test": "swift build OK",
                        ],
                    ],
                ],
            ],
        ])
        t.check(astTurn.isAwaitingConfirm && astTurn.dispatchMode == "plan", "Assistant awaiting_confirm & plan contract matched")
        t.check(astTurn.dispatches.first?.acceptance?.repairEvidence?.orderedRows.count == 2, "Assistant 4-row repairEvidence parsed")

        let workerTurn = AssistantTurnItem.fromJSON(["id": "t2", "status": "worker_running", "userPrompt": "run", "dispatches": [["attempt": 1, "harness": "codex", "sessionId": "s-9", "runId": "r-9", "status": "running"]]])
        t.check(workerTurn.isBusy && workerTurn.canStop && !workerTurn.canEscalate, "Assistant worker_running treated as busy/stoppable")
        var threadState = AssistantStateSnapshot(
            threads: [.init(id: "kept", title: "Kept"), .init(id: "deleted", title: "Deleted")],
            activeThread: .init(id: "kept", title: "Kept")
        )
        threadState.removeDeletedThreads(["deleted"])
        t.check(threadState.threads.map(\.id) == ["kept"] && threadState.activeThread?.id == "kept",
                "Deleting a background assistant thread leaves the current conversation intact")
        threadState.removeDeletedThreads(["kept"])
        threadState.removeDeletedThreads(["kept"])
        t.check(threadState.threads.isEmpty && threadState.activeThread == nil,
                "Deleting the last active assistant thread is safe when the reply and SSE both arrive")
        var staleState = AssistantStateSnapshot.fromJSON([
            "threads": [["id": "kept"], ["id": "deleted"]],
            "activeThread": ["id": "deleted"],
        ])
        staleState.removeDeletedThreads(["deleted"])
        t.check(staleState.threads.map(\.id) == ["kept"] && staleState.activeThread == nil,
                "A delayed assistant state snapshot cannot restore a deleted conversation")

        print("=== 5. Offline Snapshot Store v2 Persistence ===")
        let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("hh-ios-verify-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let store = OfflineSnapshotStore(fileURL: tmpDir.appendingPathComponent("offline.json"), maxSessions: 5, maxTranscripts: 3)
        let detail = HubSessionDetailPayload(
            session: sDone,
            messages: [HubMessageItem(id: "m1", role: "assistant", text: "全部回归通过")]
        )
        await store.saveTranscript(detail)
        let mainDbDataBeforeDraft = try? Data(contentsOf: store.fileURL)
        try? await Task.sleep(nanoseconds: 20_000_000)
        await store.saveDraft(sessionKey: sDone.id, quotes: [q1], text: "下一步继续")
        await store.saveAssistantDraft(threadKey: "th-1", quotes: [q2], text: "助手草稿")
        await store.flush()
        let mainDbDataAfterDraft = try? Data(contentsOf: store.fileURL)
        t.check(FileManager.default.fileExists(atPath: store.draftsFileURL.path), "Lightweight drafts sidecar file created")
        t.check(mainDbDataBeforeDraft == mainDbDataAfterDraft, "Draft saves do not rewrite full transcript database")
        let storeReloaded = OfflineSnapshotStore(fileURL: tmpDir.appendingPathComponent("offline.json"), maxSessions: 5, maxTranscripts: 3)
        let cachedTranscript = await storeReloaded.transcript(for: sDone.id)
        let cachedDraft = await storeReloaded.draft(for: sDone.id)
        let cachedAstDraft = await storeReloaded.assistantDraft(for: "th-1")
        t.check(cachedTranscript?.messages.first?.text == "全部回归通过", "Offline transcript persisted across reload")
        t.check(cachedDraft?.quotes.count == 1 && cachedDraft?.text == "下一步继续", "Offline quote+draft persisted across reload")
        t.check(cachedAstDraft?.text == "助手草稿", "Offline assistant draft persisted separately")

        let compactStore = OfflineSnapshotStore(
            fileURL: tmpDir.appendingPathComponent("offline-compact.json"),
            maxSessions: 5,
            maxTranscripts: 3,
            maxMessagesPerTranscript: 10,
            maxStepTextChars: 128
        )
        let hugeMsgs: [HubMessageItem] = (0..<25).map { idx in
            HubMessageItem(
                id: "hm-\(idx)",
                role: idx % 2 == 0 ? "tool" : "assistant",
                text: idx % 2 == 0 ? String(repeating: "X", count: 500) : "reply-\(idx)"
            )
        }
        let hugeDetail = HubSessionDetailPayload(session: sDone, messages: hugeMsgs)
        await compactStore.saveTranscriptDebounced(hugeDetail, delayMs: 20)
        await compactStore.flush()
        let reloadedCompact = OfflineSnapshotStore(
            fileURL: tmpDir.appendingPathComponent("offline-compact.json"),
            maxSessions: 5,
            maxTranscripts: 3,
            maxMessagesPerTranscript: 10,
            maxStepTextChars: 128
        )
        let compacted = await reloadedCompact.transcript(for: sDone.id)
        t.check(compacted?.messages.count == 10, "Oversized offline transcript compacted to tail window")
        t.check(compacted?.totalMessageCount == 25 && compacted?.hasMoreMessages == true, "Compacted transcript preserves totalMessageCount and hasMoreMessages")
        let firstToolMsg = compacted?.messages.first(where: { $0.role == "tool" })
        t.check((firstToolMsg?.text.count ?? 999) < 200, "Oversized tool output clamped in offline snapshot")

        print("=== 5b. Endpoint Selection Stability Policy ===")
        let epNas = HubEndpoint(id: "lan-nas", name: "NAS", baseURLString: "http://nas.local:18788", healthPath: "/api/bridge-health", kind: .lanNas)
        let epMac = HubEndpoint(id: "lan-mac", name: "Mac", baseURLString: "http://mac-node.local:18788", healthPath: "/healthz", kind: .lanMac)
        let epPublic = HubEndpoint(id: "public-https", name: "HTTPS", baseURLString: "https://hub.example.com", healthPath: "/api/bridge-health", kind: .publicHttps)
        let emptyTS = TailscaleStatusSnapshot(isTunnelActive: false, tunnelInterface: nil, tailscaleIPv4: nil, localLANIPv4: "10.0.0.50")

        let lanJitterReport = EndpointRaceReport(
            winner: EndpointProbeResult(endpoint: epMac, reachable: true, statusCode: 200, latencyMs: 3),
            results: [
                EndpointProbeResult(endpoint: epNas, reachable: true, statusCode: 200, latencyMs: 28),
                EndpointProbeResult(endpoint: epMac, reachable: true, statusCode: 200, latencyMs: 3),
                EndpointProbeResult(endpoint: epPublic, reachable: true, statusCode: 200, latencyMs: 90),
            ],
            tailscale: emptyTS
        )
        let stickyWinner = EndpointSelectionPolicy.selectWinner(
            from: lanJitterReport,
            currentEndpoint: epNas,
            pinnedEndpointId: nil,
            forceIgnorePin: false,
            hasActiveConnection: true
        )
        t.check(stickyWinner?.id == "lan-nas", "Active reachable private route stays sticky across 12ms+ LAN latency jitter")

        let coldWinner = EndpointSelectionPolicy.selectWinner(
            from: lanJitterReport,
            currentEndpoint: epNas,
            pinnedEndpointId: nil,
            forceIgnorePin: false,
            hasActiveConnection: false
        )
        t.check(coldWinner?.id == "lan-mac", "Cold connect picks lowest effective-score endpoint")

        let failoverReport = EndpointRaceReport(
            winner: EndpointProbeResult(endpoint: epPublic, reachable: true, statusCode: 200, latencyMs: 85),
            results: [
                EndpointProbeResult(endpoint: epNas, reachable: false, statusCode: 0, latencyMs: 2400, errorSummary: "超时"),
                EndpointProbeResult(endpoint: epMac, reachable: false, statusCode: 0, latencyMs: 2400, errorSummary: "超时"),
                EndpointProbeResult(endpoint: epPublic, reachable: true, statusCode: 200, latencyMs: 85),
            ],
            tailscale: emptyTS
        )
        let failoverWinner = EndpointSelectionPolicy.selectWinner(
            from: failoverReport,
            currentEndpoint: epNas,
            pinnedEndpointId: nil,
            forceIgnorePin: false,
            hasActiveConnection: true
        )
        t.check(failoverWinner?.id == "public-https", "Unreachable active LAN endpoint fails over to public HTTPS")

        let upgradeWinner = EndpointSelectionPolicy.selectWinner(
            from: lanJitterReport,
            currentEndpoint: epPublic,
            pinnedEndpointId: nil,
            forceIgnorePin: false,
            hasActiveConnection: true
        )
        t.check(upgradeWinner?.id == "lan-mac", "Public HTTPS fallback upgrades automatically when a private LAN route returns")

        let pinnedWinner = EndpointSelectionPolicy.selectWinner(
            from: lanJitterReport,
            currentEndpoint: epNas,
            pinnedEndpointId: "public-https",
            forceIgnorePin: false,
            hasActiveConnection: true
        )
        t.check(pinnedWinner?.id == "public-https", "Reachable pinned endpoint always wins unless forceIgnorePin is set")

        print("=== 5c. P0/P1 Regression Tests (SSE Byte Decoder, Quick Approve, HubJSON, Form Elicitation, LiveRunStream, NetworkPathWatcher) ===")
        // 1. HubSSEByteLineDecoder + HubSSEEventAccumulator with blank-line boundaries
        var byteDecoder = HubSSEByteLineDecoder()
        var sseAcc = HubSSEEventAccumulator()
        let rawSSEPayload = "id: 10\ndata: {\"type\":\"connected\",\"seq\":10,\"clientId\":\"c-1\"}\n\n"
            + "id: 11\r\ndata: {\"type\":\"run.delta\",\"seq\":11,\"harness\":\"codex\",\"sessionId\":\"s1\",\"delta\":\"你好\"}\r\n\r\n"
            + "data: {\"type\":\"ping\",\"seq\":12}"
        var decodedFrames: [HubSSEFrame] = []
        for byte in Data(rawSSEPayload.utf8) {
            if let line = byteDecoder.feedByte(byte), let frame = sseAcc.feedLine(line) {
                decodedFrames.append(frame)
            }
        }
        if let trailingLine = byteDecoder.finish(), let frame = sseAcc.feedLine(trailingLine) {
            decodedFrames.append(frame)
        }
        if let finalFrame = sseAcc.flush() {
            decodedFrames.append(finalFrame)
        }
        t.check(decodedFrames.count == 3, "HubSSEByteLineDecoder preserves blank lines across LF/CRLF and flushes EOF frame")
        t.check(decodedFrames.first?.type == "connected" && decodedFrames.first?.clientId == "c-1", "First SSE frame emitted immediately on LF blank line")
        t.check(decodedFrames.count >= 2 && decodedFrames[1].delta == "你好" && decodedFrames[1].seq == 11, "Second SSE frame preserves UTF-8 across CRLF blank line")
        t.check(decodedFrames.last?.type == "ping" && decodedFrames.last?.seq == 12, "Unterminated EOF SSE frame flushed cleanly")

        // 2. Quick Approve with Copilot decline-first actions
        let copilotApproval = HubPendingInteraction(
            requestId: "req-copilot",
            harness: "copilot",
            sessionId: "s-cop",
            title: "Run command",
            prompt: "Allow bash?",
            kind: "approval",
            actions: [
                HubInteractionAction(id: "decline", label: "拒绝", style: "danger"),
                HubInteractionAction(id: "accept", label: "允许", style: "primary"),
            ]
        )
        t.check(copilotApproval.preferredApproveActionId == "accept", "Quick Approve skips danger/decline action listed first and picks primary approve")
        let denyFirstNoPrimary = HubPendingInteraction(
            requestId: "req-deny-first",
            harness: "copilot",
            sessionId: "s-cop",
            title: "Confirm",
            prompt: "Proceed?",
            kind: "approval",
            actions: [
                HubInteractionAction(id: "deny", label: "Deny", style: "secondary"),
                HubInteractionAction(id: "allow_once", label: "Allow once", style: "secondary"),
            ]
        )
        t.check(denyFirstNoPrimary.preferredApproveActionId == "allow_once", "Quick Approve skips non-danger deny ID and selects first approving action")
        let emptyExitPlan = HubPendingInteraction(
            requestId: "req-plan",
            harness: "claude",
            sessionId: "s-plan",
            title: "Exit Plan",
            prompt: "Approve plan?",
            kind: "exit_plan_mode",
            actions: [HubInteractionAction(id: "reject", label: "Reject", style: "danger")]
        )
        t.check(emptyExitPlan.preferredApproveActionId == "approve", "Exit plan mode falls back to 'approve' when only reject action exists")

        // 3. HubJSON 0/1 vs Bool distinction on Darwin JSONSerialization objects
        let jsonSample = #"{"zero":0,"one":1,"flagTrue":true,"flagFalse":false,"arr":[0,1,true,false,"ok"],"ints":{"a":0,"b":1,"c":true},"doubles":{"a":0,"b":1.5,"c":false}}"#
        if let parsedObj = (try? JSONSerialization.jsonObject(with: Data(jsonSample.utf8))) as? [String: Any] {
            t.check(HubJSON.str(parsedObj, "zero") == "0" && HubJSON.str(parsedObj, "one") == "1", "HubJSON.str preserves JSON 0 and 1")
            t.check(HubJSON.optStr(parsedObj, "zero") == "0" && HubJSON.optStr(parsedObj, "flagTrue") == nil, "HubJSON.optStr preserves 0 and ignores JSON true")
            t.check(HubJSON.strArray(parsedObj, "arr") == ["0", "1", "ok"], "HubJSON.strArray keeps 0/1 and drops JSON booleans")
            t.check(HubJSON.optInt(parsedObj, "zero") == 0 && HubJSON.optInt(parsedObj, "one") == 1 && HubJSON.optInt(parsedObj, "flagTrue") == nil && HubJSON.optInt(parsedObj, "flagFalse") == nil, "HubJSON.optInt distinguishes 0/1 from true/false")
            t.check(HubJSON.optDouble(parsedObj, "zero") == 0.0 && HubJSON.optDouble(parsedObj, "flagTrue") == nil, "HubJSON.optDouble distinguishes 0 from true")
            t.check(HubJSON.optBool(parsedObj, "flagTrue") == true && HubJSON.optBool(parsedObj, "flagFalse") == false && HubJSON.optBool(parsedObj, "zero") == nil && HubJSON.optBool(parsedObj, "one") == nil, "HubJSON.optBool matches only real booleans, not numeric 0/1")
            t.check(HubJSON.intMap(parsedObj, "ints") == ["a": 0, "b": 1], "HubJSON.intMap preserves 0/1 and excludes JSON booleans")
            t.check(HubJSON.doubleMap(parsedObj, "doubles") == ["a": 0.0, "b": 1.5], "HubJSON.doubleMap preserves 0/1.5 and excludes JSON booleans")
        } else {
            t.check(false, "Failed to parse HubJSON test fixture")
        }

        // 4. HubJSONValue form_elicitation serialization & oneOf schema parsing
        let formSchemaJSON = #"{"properties":{"enabled":{"type":"boolean","default":true},"retries":{"type":"integer","default":0},"ratio":{"type":"number","default":0.5},"env":{"type":"string","oneOf":[{"const":"prod","title":"生产环境"},{"const":"staging","title":"预发环境"}]},"targets":{"type":"array","items":{"anyOf":[{"const":"web","title":"网页"},{"const":"ios","title":"iOS"}]},"default":["web"]}},"required":["env","targets"]}"#
        if let schemaObj = (try? JSONSerialization.jsonObject(with: Data(formSchemaJSON.utf8))) as? [String: Any] {
            let fields = HubInteractionFormField.listFromSchema(schemaObj)
            let envField = fields.first(where: { $0.name == "env" })
            let retriesField = fields.first(where: { $0.name == "retries" })
            let enabledField = fields.first(where: { $0.name == "enabled" })
            let ratioField = fields.first(where: { $0.name == "ratio" })
            let targetsField = fields.first(where: { $0.name == "targets" })
            t.check(envField?.enumValues == ["prod", "staging"] && envField?.displayTitle(for: "prod") == "生产环境", "listFromSchema parses oneOf const/title options")
            t.check(targetsField?.isMultiSelect == true && targetsField?.enumValues == ["web", "ios"] && targetsField?.defaultValues == ["web"], "listFromSchema parses array anyOf multi-select options")
            t.check(retriesField?.defaultValue == "0" && enabledField?.defaultValue == "true", "listFromSchema preserves numeric 0 default separately from boolean true")
            t.check(enabledField?.coerceFormValue("true") == .bool(true) && retriesField?.coerceFormValue("42") == .int(42) && ratioField?.coerceFormValue("3.25") == .double(3.25), "coerceFormValue converts boolean/integer/number into typed HubJSONValue")
            let formPayload = HubInteractionResponsePayload.formElicitation(
                action: "accept",
                content: ["enabled": .bool(true), "retries": .int(42), "ratio": .double(3.25), "env": .string("prod"), "targets": .stringArray(["web", "ios"])]
            )
            if let wireData = try? JSONSerialization.data(withJSONObject: formPayload.toJSON(), options: [.sortedKeys]),
               let wireText = String(data: wireData, encoding: .utf8) {
                t.check(wireText.contains(#""enabled":true"#) && wireText.contains(#""retries":42"#) && wireText.contains(#""ratio":3.25"#) && wireText.contains(#""env":"prod""#) && wireText.contains(#""targets":["web","ios"]"#),
                        "form_elicitation serializes boolean/integer/number/array as native JSON types")
            } else {
                t.check(false, "form_elicitation payload failed JSON serialization")
            }
        } else {
            t.check(false, "Failed to parse form schema test fixture")
        }

        let agyQuestion = HubInteractionQuestion.fromJSON([
            "title": "Pick modules",
            "isMultiSelect": true,
            "options": [["text": "Bridge", "id": "b1"], "Web"],
        ])
        t.check(agyQuestion.question == "Pick modules" && agyQuestion.multiSelect && agyQuestion.options.count == 2 && agyQuestion.options[0].label == "Bridge" && agyQuestion.options[0].value == "b1",
                "HubInteractionQuestion handles title, isMultiSelect, text, and string options")

        // 5. LiveRunStreamState post-completion r2 live frames
        var postCompleteStream = LiveRunStreamState()
        postCompleteStream.bind(harness: "codex", sessionId: "s-seq")
        if let r1Start = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.started","runId":"r1","turnId":"t1","harness":"codex","sessionId":"s-seq"}"#),
           let r1Delta = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.delta","runId":"r1","turnId":"t1","harness":"codex","sessionId":"s-seq","delta":"First reply"}"#),
           let r1Done = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.completed","runId":"r1","turnId":"t1","harness":"codex","sessionId":"s-seq","stillRunning":false}"#),
           let r1Late = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.delta","runId":"r1","turnId":"t1","harness":"codex","sessionId":"s-seq","delta":" STALE"}"#),
           let r2Delta = HubSSEFrameParser.parseDataLine(#"data: {"type":"run.delta","runId":"r2","turnId":"t2","harness":"codex","sessionId":"s-seq","delta":"Second reply"}"#) {
            postCompleteStream.apply(r1Start)
            postCompleteStream.apply(r1Delta)
            postCompleteStream.apply(r1Done)
            t.check(postCompleteStream.activeRunId == nil && postCompleteStream.activeTurnId == nil && !postCompleteStream.isStreaming,
                    "Terminal run.completed clears activeRunId and activeTurnId")
            postCompleteStream.apply(r1Late)
            t.check(!postCompleteStream.isStreaming && postCompleteStream.liveText == "First reply",
                    "Late frame from completed r1 is ignored")
            postCompleteStream.apply(r2Delta)
            t.check(postCompleteStream.isStreaming && postCompleteStream.activeRunId == "r2" && postCompleteStream.activeTurnId == "t2" && postCompleteStream.liveText == "Second reply",
                    "Post-completion live r2 frame is accepted even without run.started and clears r1 buffer")
        }

        // 6. NetworkPathWatcher signature distinguishes Wi-Fi <-> Cellular transitions while Tailscale stays active
        let tsWifi = TailscaleStatusSnapshot(isTunnelActive: true, tunnelInterface: "utun4", tailscaleIPv4: "198.51.100.9", localLANIPv4: "10.0.0.50")
        let tsCell = TailscaleStatusSnapshot(isTunnelActive: true, tunnelInterface: "utun4", tailscaleIPv4: "198.51.100.9", localLANIPv4: nil)
        let sigWifiTS = NetworkPathWatcher.pathSignature(isSatisfied: true, interfaces: .init(usesWifi: true), snapshot: tsWifi)
        let sigCellTS = NetworkPathWatcher.pathSignature(isSatisfied: true, interfaces: .init(usesCellular: true), snapshot: tsCell)
        let sigCellSameSnap = NetworkPathWatcher.pathSignature(isSatisfied: true, interfaces: .init(usesCellular: true), snapshot: tsWifi)
        let sigLanMoved = NetworkPathWatcher.pathSignature(
            isSatisfied: true,
            interfaces: .init(usesWifi: true),
            snapshot: TailscaleStatusSnapshot(isTunnelActive: true, tunnelInterface: "utun4", tailscaleIPv4: "198.51.100.9", localLANIPv4: "10.0.0.12")
        )
        t.check(sigWifiTS != sigCellTS && sigWifiTS != sigCellSameSnap && sigWifiTS != sigLanMoved,
                "NetworkPathWatcher pathSignature changes on Wi-Fi <-> Cellular and LAN IP transitions even while Tailscale is active")

        // 7. Unified Memory iOS filter & VerifyKBAttemptSheet missed_targets resolution
        let sharedEntry = HubKBEntry(id: "shared-rule", scope: "shared", verifiedHarnesses: ["codex"])
        let crossEntry = HubKBEntry(id: "cross-rule", scope: "cross-harness", verifiedHarnesses: [])
        let scopedEntry = HubKBEntry(id: "oc-only", scope: "openclaw", verifiedHarnesses: ["openclaw"])
        t.check(sharedEntry.matchesHarnessFilter("claude-code") && crossEntry.matchesHarnessFilter("antigravity"),
                "Shared and cross-harness KB entries remain visible when filtering by harness")
        t.check(scopedEntry.matchesHarnessFilter("openclaw") && !scopedEntry.matchesHarnessFilter("codex"),
                "Single-harness scoped KB entries match only their target harness")

        let untouchedPrefill = HubKBAttemptVerifyInput.resolveVerifyMissedTargets(
            clearMissed: false,
            missedTargetsText: "target-a, target-b",
            initialMissedTargetsText: "target-a, target-b"
        )
        t.check(untouchedPrefill.clearMissed == false && untouchedPrefill.missedTargets == nil,
                "Untouched prefilled missedTargets sends nil so backend auto-subtracts newly fixedTargets")

        let clearedByEmptying = HubKBAttemptVerifyInput.resolveVerifyMissedTargets(
            clearMissed: false,
            missedTargetsText: "   ",
            initialMissedTargetsText: "target-a"
        )
        t.check(clearedByEmptying.clearMissed == true && clearedByEmptying.missedTargets == nil,
                "Emptying non-empty prefilled missedTargets sets clearMissed=true")

        let editedMissed = HubKBAttemptVerifyInput.resolveVerifyMissedTargets(
            clearMissed: false,
            missedTargetsText: "target-b，target-c",
            initialMissedTargetsText: "target-a, target-b"
        )
        t.check(editedMissed.clearMissed == false && editedMissed.missedTargets == ["target-b", "target-c"],
                "Explicitly edited missedTargets sends updated target array")

        print("=== 6. Configured Info.plist / Live Endpoint Probe ===")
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
            let authStatus = try? await api.fetchAuthStatus(endpoint: winner.endpoint)
            t.check(authStatus != nil, "Live /api/auth/status responded from \(winner.endpoint.baseURLString) (defaultUsername=\(authStatus?.defaultUsername ?? "nil"))")
        } else {
            t.check(!configuredEndpoints.isEmpty, "Preset endpoint configuration valid")
        }

        print("=== 7. Freeze Hardening: Auto-Follow Gate & SSE Delta Coalescer ===")
        var followGate = HubAutoFollowGate(maxNonNearRetries: 3)
        t.check(followGate.consumePermission(fromNonNearProximity: true), "Non-near retry 1 allowed")
        t.check(followGate.consumePermission(fromNonNearProximity: true), "Non-near retry 2 allowed")
        t.check(followGate.consumePermission(fromNonNearProximity: true), "Non-near retry 3 allowed")
        t.check(!followGate.consumePermission(fromNonNearProximity: true) && !followGate.canFollowFromNonNear,
                "Auto-follow stops looping after 3 consecutive non-near failures")
        followGate.markNearBottom()
        t.check(followGate.canFollowFromNonNear && followGate.consumePermission(fromNonNearProximity: true),
                "Reaching near bottom resets auto-follow retry budget")

        var coalescer = HubSSEDeltaCoalescer(maxBufferedUTF16Count: 16, maxBufferedFrames: 3)
        let f1 = HubSSEFrame(type: "run.delta", seq: 10, harness: "codex", sessionId: "s1", runId: "r1", turnId: "t1", delta: "Hello ", itemId: "m1")
        let f2 = HubSSEFrame(type: "run.delta", seq: 11, harness: "codex", sessionId: "s1", runId: "r1", turnId: "t1", delta: "world!", itemId: "m1")
        let f3 = HubSSEFrame(type: "run.completed", seq: 12, harness: "codex", sessionId: "s1", runId: "r1", turnId: "t1")
        let r1 = coalescer.ingest(f1)
        let r2 = coalescer.ingest(f2)
        t.check(r1.flushed == nil && r1.immediate == nil && r2.flushed == nil && r2.immediate == nil,
                "Small consecutive deltas buffer inside coalescer")
        let r3 = coalescer.ingest(f3)
        t.check(r3.flushed?.delta == "Hello world!" && r3.flushed?.seq == 11 && r3.immediate?.type == "run.completed",
                "Non-delta event flushes coalesced delta before dispatching completion")

        let big1 = HubSSEFrame(type: "run.delta", seq: 20, harness: "codex", sessionId: "s1", runId: "r1", turnId: "t2", delta: String(repeating: "x", count: 16))
        let rBig = coalescer.ingest(big1)
        t.check(rBig.flushed?.delta?.count == 16 && rBig.immediate == nil && !coalescer.hasBufferedFrame,
                "Oversized delta flushes immediately at threshold")

        let poolClient = HubAPIClient()
        let restMaxConns = await poolClient.urlSession.configuration.httpMaximumConnectionsPerHost
        t.check(restMaxConns == 12, "HubAPIClient configures httpMaximumConnectionsPerHost=12 to avoid HTTP/1.1 pool starvation")

        let hotMd = "# 常驻热消息\n\n- 保持 O(1) LRU 命中\n- 不被流式草稿驱逐"
        let initialHotBlocks = MarkdownBlockParser.parse(hotMd, messageId: "lru-hot")
        for idx in 0..<600 {
            if idx % 100 == 0 {
                _ = MarkdownBlockParser.parse(hotMd, messageId: "lru-hot")
            }
            _ = MarkdownBlockParser.parse("临时消息 \(idx)", messageId: "lru-cold-\(idx)")
            _ = MarkdownBlockParser.stripProtocolNoise("流式增量 \(idx)", cacheable: false)
        }
        let retainedHotBlocks = MarkdownBlockParser.parse(hotMd, messageId: "lru-hot")
        t.check(initialHotBlocks == retainedHotBlocks && retainedHotBlocks.count == 2,
                "MarkdownBlockParser O(1) LRU cache retains hot entries across 600+ churns")

        print("=== 8. Foreground Watchdog Poll Storm Hardening (HubWatchdogPolicy) ===")
        // 1) assistantAttentionCount > 0 with no running sessions/turns triggers ZERO refreshes when sseConnected == true
        let idleBadgeDecision = HubWatchdogPolicy.evaluate(
            sseConnected: true,
            frameSilenceSec: 4.0,
            dataSilenceSec: 45.0,
            runningSessionCount: 0,
            activeSessionRunning: false,
            activeTurnRunning: false,
            assistantAttentionCount: 3,
            assistantTabSelected: true,
            hasAssistantThreads: true,
            hasActiveDetail: true,
            isComposingInput: false,
            sinceLastBootstrapSec: 120.0,
            sinceLastDetailSec: 120.0,
            sinceLastAssistantSec: 120.0
        )
        t.check(idleBadgeDecision == .none,
                "assistantAttentionCount > 0 with no running work triggers ZERO watchdog refreshes when sseConnected")

        // 2) Unrelated background runningSessionCount > 0 may refresh bootstrap (>=20s), NEVER idle activeDetail every 4s
        let bgRunningInitial = HubWatchdogPolicy.evaluate(
            sseConnected: true,
            frameSilenceSec: 4.0,
            dataSilenceSec: 16.0,
            runningSessionCount: 2,
            activeSessionRunning: false,
            activeTurnRunning: false,
            assistantAttentionCount: 1,
            assistantTabSelected: false,
            hasAssistantThreads: true,
            hasActiveDetail: true,
            isComposingInput: false,
            sinceLastBootstrapSec: 20.0,
            sinceLastDetailSec: 60.0,
            sinceLastAssistantSec: 60.0
        )
        t.check(bgRunningInitial == HubWatchdogPollDecision(refreshBootstrap: true, refreshActiveDetail: false, refreshAssistant: false),
                "Background runningSessionCount > 0 refreshes bootstrap at >=20s but NEVER polls idle activeDetail")
        let bgRunningNextTick = HubWatchdogPolicy.evaluate(
            sseConnected: true,
            frameSilenceSec: 4.0,
            dataSilenceSec: 20.0,
            runningSessionCount: 2,
            activeSessionRunning: false,
            activeTurnRunning: false,
            hasActiveDetail: true,
            isComposingInput: false,
            sinceLastBootstrapSec: 4.0,
            sinceLastDetailSec: 64.0,
            sinceLastAssistantSec: 64.0
        )
        t.check(bgRunningNextTick == .none,
                "Background runningSessionCount > 0 respects 20s bootstrap cooldown on 4s watchdog tick")

        // 3) activeSessionRunning == true with sseConnected == true waits for dataSilenceSec > 12s and respects 16s cooldown
        let activeUnderSilenceThreshold = HubWatchdogPolicy.evaluate(
            sseConnected: true,
            frameSilenceSec: 2.0,
            dataSilenceSec: 11.5,
            runningSessionCount: 1,
            activeSessionRunning: true,
            activeTurnRunning: false,
            hasActiveDetail: true,
            isComposingInput: false,
            sinceLastBootstrapSec: 30.0,
            sinceLastDetailSec: 30.0,
            sinceLastAssistantSec: 30.0
        )
        t.check(activeUnderSilenceThreshold == .none,
                "Active running session does not poll while SSE dataSilenceSec <= 12s")
        let activeFiresAfterSilence = HubWatchdogPolicy.evaluate(
            sseConnected: true,
            frameSilenceSec: 2.0,
            dataSilenceSec: 13.0,
            runningSessionCount: 1,
            activeSessionRunning: true,
            activeTurnRunning: false,
            hasActiveDetail: true,
            isComposingInput: false,
            sinceLastBootstrapSec: 10.0,
            sinceLastDetailSec: 16.0,
            sinceLastAssistantSec: 30.0
        )
        t.check(activeFiresAfterSilence == HubWatchdogPollDecision(refreshBootstrap: false, refreshActiveDetail: true, refreshAssistant: false),
                "Active running session refreshes activeDetail once dataSilenceSec > 12s and sinceLastDetailSec >= 16s")
        let activeCooldownBlocked = HubWatchdogPolicy.evaluate(
            sseConnected: true,
            frameSilenceSec: 6.0,
            dataSilenceSec: 17.0,
            runningSessionCount: 1,
            activeSessionRunning: true,
            activeTurnRunning: false,
            hasActiveDetail: true,
            isComposingInput: false,
            sinceLastBootstrapSec: 14.0,
            sinceLastDetailSec: 4.0,
            sinceLastAssistantSec: 34.0
        )
        t.check(activeCooldownBlocked == .none,
                "Active running session respects 16s detail cooldown on subsequent 4s ticks")

        // 4) Active user composition suppresses background SSE watchdog polls & degraded typing grace
        t.check(HubWatchdogPolicy.isComposingInput(sseConnected: true, sinceLastComposerEditSec: 0.8) &&
                !HubWatchdogPolicy.isComposingInput(sseConnected: true, sinceLastComposerEditSec: 1.3),
                "SSE composing grace window is 1.2s")
        t.check(HubWatchdogPolicy.isComposingInput(sseConnected: false, sinceLastComposerEditSec: 0.6) &&
                !HubWatchdogPolicy.isComposingInput(sseConnected: false, sinceLastComposerEditSec: 0.95),
                "Degraded HTTP fallback composing grace window is 0.9s")
        t.check(HubWatchdogPolicy.isComposingInput(sseConnected: true, hasMarkedText: true, sinceLastComposerEditSec: 5.0),
                "Active IME marked text keeps composing guard enabled")
        let composingSuppressed = HubWatchdogPolicy.evaluate(
            sseConnected: true,
            frameSilenceSec: 3.0,
            dataSilenceSec: 18.0,
            runningSessionCount: 1,
            activeSessionRunning: true,
            activeTurnRunning: true,
            hasActiveDetail: true,
            isComposingInput: true,
            sinceLastBootstrapSec: 30.0,
            sinceLastDetailSec: 30.0,
            sinceLastAssistantSec: 30.0
        )
        t.check(composingSuppressed == .none,
                "isComposingInput == true suppresses all background SSE watchdog polls")
        let degradedFallback = HubWatchdogPolicy.evaluate(
            sseConnected: false,
            frameSilenceSec: 8.0,
            dataSilenceSec: 5.0,
            runningSessionCount: 0,
            activeSessionRunning: false,
            activeTurnRunning: false,
            assistantTabSelected: true,
            hasActiveDetail: true,
            isComposingInput: false,
            sinceLastBootstrapSec: 4.0,
            sinceLastDetailSec: 4.0,
            sinceLastAssistantSec: 4.0
        )
        t.check(degradedFallback == HubWatchdogPollDecision(refreshBootstrap: true, refreshActiveDetail: true, refreshAssistant: true),
                "Degraded HTTP fallback (sseConnected == false, dataSilenceSec > 4s) stays responsive when not typing")

        print("=== 9. Native Artifact & Video Link Resolution (HubArtifactReference) ===")
        t.check(HubArtifactReference.supportedExtensions.count >= 64 &&
                HubArtifactReference.supportedExtensions.contains("mp4") &&
                HubArtifactReference.supportedExtensions.contains("pdf") &&
                HubArtifactReference.supportedExtensions.contains("xlsx") &&
                HubArtifactReference.supportedExtensions.contains("zip"),
                "HubArtifactReference covers full backend artifact extension allowlist")

        // 1) Spaces + Chinese characters in /Volumes/media/.../成片 1.mp4
        let nasVideo = HubArtifactReference.artifactReference(raw: "/Volumes/media/studio/output/成片 1 (定稿).mp4")
        t.check(nasVideo == "/Volumes/media/studio/output/成片 1 (定稿).mp4",
                "Resolves NAS video path containing spaces, Chinese characters, and parentheses")

        // 2) file:/// URL with percent-encoded Chinese + line anchor
        let fileURI = HubArtifactReference.artifactReference(
            raw: "file:///Users/demo/Documents/%E6%8A%A5%E5%91%8A%202026.pdf#L12"
        )
        t.check(fileURI == "/Users/demo/Documents/报告 2026.pdf",
                "Decodes file:/// percent-encoded Chinese path and strips #L line anchor")

        // 3) Relative path + cwd vs bareName: false
        let relWithCwd = HubArtifactReference.resolve(raw: "report.xlsx", cwd: "/Users/demo/project/app", bareName: true)
        t.check(relWithCwd?.path == "report.xlsx" && relWithCwd?.cwd == "/Users/demo/project/app",
                "Bare filename resolves when session cwd is present")
        t.check(HubArtifactReference.artifactReference(raw: "report.xlsx", cwd: "", bareName: true) == nil,
                "Bare filename without slash or cwd is not treated as an artifact outside link context")
        t.check(HubArtifactReference.artifactReference(raw: "report.xlsx", cwd: "/Users/demo/project/app", bareName: false) == nil,
                "Inline-code bareName=false rejects bare filenames without path separator")
        t.check(HubArtifactReference.artifactReference(raw: "output/final cut.mp4", cwd: "", bareName: false) == "output/final cut.mp4",
                "Relative subpath with slash resolves even when cwd will be bound at tap time")

        // 4) /api/media/artifact?path=... and full Hub HTTP URL extraction
        let apiRel = HubArtifactReference.resolve(
            raw: "/api/media/artifact?path=%2FVolumes%2Fmedia%2Fdemo.mp4&cwd=%2FUsers%2Fdemo%2Fproj"
        )
        t.check(apiRel?.path == "/Volumes/media/demo.mp4" && apiRel?.cwd == "/Users/demo/proj",
                "Extracts path and cwd from /api/media/artifact query URL")
        let apiFull = HubArtifactReference.extractFromOpenURL(
            URL(string: "http://127.0.0.1:8788/api/media/artifact?path=output%2Fclip.mov&cwd=%2FVolumes%2Fmedia")!,
            activeBaseURL: URL(string: "http://127.0.0.1:8788")
        )
        t.check(apiFull?.path == "output/clip.mov" && apiFull?.cwd == "/Volumes/media",
                "Extracts relative artifact and cwd from matching Hub HTTP /api/media/artifact URL")

        // 5) Security & route exclusions
        t.check(HubArtifactReference.artifactReference(raw: "../secret/config.json", cwd: "/Users/demo") == nil &&
                HubArtifactReference.artifactReference(raw: "/api/sessions/codex/123.json") == nil &&
                HubArtifactReference.artifactReference(raw: "https://example.com/video.mp4") == nil,
                "Rejects parent traversal .., internal /api/ routes, and external web URLs")

        // 6) Preview URL round-trip + HubAPIClient.buildArtifactURL
        if let builtPreview = HubArtifactReference.buildPreviewURL(
            path: "/Volumes/media/studio/output/成片 1.mp4",
            cwd: "/Users/demo/project/studio"
        ), let parsedPreview = HubArtifactReference.parsePreviewURL(builtPreview) {
            t.check(builtPreview.scheme == "harnesshub-artifact" &&
                    parsedPreview.path == "/Volumes/media/studio/output/成片 1.mp4" &&
                    parsedPreview.cwd == "/Users/demo/project/studio",
                    "harnesshub-artifact://preview URL round-trips spaces and Chinese characters losslessly")
        } else {
            t.check(false, "Failed to build or parse harnesshub-artifact://preview URL")
        }
        let artifactEndpoint = HubEndpoint.defaultEndpoints[0]
        if let builtAPI = try? poolClient.buildArtifactURL(
            endpoint: artifactEndpoint,
            path: "/Volumes/media/studio/output/成片 1.mp4",
            cwd: "/Users/demo/project/studio",
            download: true
        ), let comps = URLComponents(url: builtAPI, resolvingAgainstBaseURL: false) {
            let qPath = comps.queryItems?.first(where: { $0.name == "path" })?.value
            let qCwd = comps.queryItems?.first(where: { $0.name == "cwd" })?.value
            let qDl = comps.queryItems?.first(where: { $0.name == "download" })?.value
            t.check(comps.path == "/api/media/artifact" &&
                    qPath == "/Volumes/media/studio/output/成片 1.mp4" &&
                    qCwd == "/Users/demo/project/studio" &&
                    qDl == "1",
                    "HubAPIClient.buildArtifactURL encodes path, cwd, and download=1")
        } else {
            t.check(false, "HubAPIClient.buildArtifactURL failed")
        }

        // 7) Markdown preprocessor turns unencoded space/Chinese links, inline code paths, and angle paths into Foundation-parseable links
        let rawMd = """
        请查看 [成片 1](/Volumes/media/studio/output/成片 1 (v2).mp4) 与内联路径 `/Users/demo/Documents/净值报告.pdf` 以及 </Volumes/media/export/summary.xlsx>，普通代码 `npm test` 保持不变。
        """
        let preprocessedMd = HubArtifactReference.preprocessInlineMarkdown(rawMd, cwd: "/Users/demo/project")
        if let attr = try? AttributedString(
            markdown: preprocessedMd,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            let links = attr.runs.compactMap(\.link)
            let decodedPaths = links.compactMap { HubArtifactReference.parsePreviewURL($0)?.path }
            t.check(decodedPaths == [
                "/Volumes/media/studio/output/成片 1 (v2).mp4",
                "/Users/demo/Documents/净值报告.pdf",
                "/Volumes/media/export/summary.xlsx",
            ], "preprocessInlineMarkdown produces 3 clickable harnesshub-artifact:// links in AttributedString")
        } else {
            t.check(false, "AttributedString failed to parse preprocessed Markdown")
        }

        // MARK: Wave 3 — Clean Model Display Labels, Multi-Harness Catalog Merge & Flow Layout Width Clamping
        t.check(
            HubModelDisplayFormatter.cleanModelDisplayLabel("my-claude-gemini-4-carbon[1m]") == "Gemini 4 Carbon (1M)",
            "cleanModelDisplayLabel cleans my-claude-gemini-4-carbon[1m]"
        )
        t.check(
            HubModelDisplayFormatter.cleanModelDisplayLabel("gemini_app/my-claude-gemini-app-hydrogen[1m]") == "Gemini App 4 Hydrogen (1M)",
            "cleanModelDisplayLabel cleans gemini_app/my-claude-gemini-app-hydrogen[1m]"
        )
        t.check(
            HubModelDisplayFormatter.cleanModelDisplayLabel("github-copilot/gemini-4-carbon") == "Copilot · Gemini 4 Carbon",
            "cleanModelDisplayLabel cleans github-copilot/gemini-4-carbon"
        )
        t.check(
            HubModelDisplayFormatter.cleanModelDisplayLabel("ollama/orcarouter/Qwen3.8-27B-Uncensored:iq4_xs") == "Ollama · Qwen3.8-27B-Uncensored",
            "cleanModelDisplayLabel cleans ollama/orcarouter/Qwen3.8-27B-Uncensored:iq4_xs"
        )
        t.check(
            HubModelDisplayFormatter.cleanModelDisplayLabel("claude-opus-5-5") == "Claude Opus 5.5",
            "cleanModelDisplayLabel formats claude-opus-5-5 version digits"
        )
        let explicitOptions = [
            HubModelOption(id: "azure-openai/claude-opus-5-6", label: "Azure · Claude Opus 5.6 (1M)")
        ]
        t.check(
            HubModelDisplayFormatter.cleanModelDisplayLabel("azure-openai/claude-opus-5-6", options: explicitOptions) == "Azure · Claude Opus 5.6 (1M)",
            "cleanModelDisplayLabel prefers friendly label from options without mutating raw id"
        )
        t.check(explicitOptions[0].id == "azure-openai/claude-opus-5-6", "HubModelOption preserves raw model id")

        // Multi-harness catalog merge (ensures gateway overview never hides antigravity/openclaw/claude/codex/gemini/muse)
        let overviewOnlyCopilot = [
            HubModelOption(
                id: "gpt-6.2-sol",
                label: "GPT-6.2 Sol",
                family: "OpenAI",
                contextWindow: 400_000,
                efforts: ["low", "medium", "high", "xhigh"],
                supportsVision: true,
                supportsToolCalls: true
            ),
            HubModelOption(
                id: "gemini-4-carbon",
                label: "Gemini 4 Carbon",
                family: "Google",
                contextWindow: 1_000_000
            ),
        ]
        let modelOptsByHarness: [String: [HubModelOption]] = [
            "copilot": [
                HubModelOption(id: "gpt-6.2-sol", label: "GPT-6.2 Sol", quotaText: "剩 82%"),
            ],
            "antigravity": [
                HubModelOption(id: "claude-opus-5-5", label: "Claude Opus 5.5", group: "Anthropic", quotaText: "100%"),
                HubModelOption(id: "gemini-pro-orchestrator", label: "Gemini Pro Orchestrator", group: "Google"),
            ],
            "openclaw": [
                HubModelOption(id: "ollama/orcarouter/Qwen3.8-27B-Uncensored:iq4_xs", provider: "ollama"),
                HubModelOption(id: "minimax/MiniMax-M2.7", provider: "minimax"),
            ],
            "claude-mac": [
                HubModelOption(id: "my-claude-gemini-4-carbon[1m]"),
            ],
        ]
        let capsByHarness: [String: HubHarnessDescriptor] = [
            "codex": HubHarnessDescriptor(
                id: "codex",
                label: "Codex",
                shortLabel: "Codex",
                models: [HubModelOption(id: "gpt-6.2-sol", efforts: ["medium", "high", "max"])]
            ),
            "muse": HubHarnessDescriptor(
                id: "muse",
                label: "Muse",
                shortLabel: "Muse",
                models: [HubModelOption(id: "muse-research", label: "Muse Deep Research")]
            ),
        ]
        let unifiedCatalog = HubUnifiedModelCatalog.mergeAll(
            modelOptionsByHarness: modelOptsByHarness,
            capabilities: capsByHarness,
            modelsByHarness: ["gemini": ["gemini-thinking"]],
            scoredHarnesses: [
                "claude": [
                    AssistantScoredModel(
                        harness: "claude",
                        modelId: "claude-sonnet-5-5",
                        displayName: "Claude Sonnet 5.5",
                        contextWindow: 200_000,
                        efforts: ["medium", "high"]
                    ),
                ],
            ],
            overviewModels: overviewOnlyCopilot
        )
        let catalogIds = Set(unifiedCatalog.map { $0.id })
        t.check(catalogIds.contains("gpt-6.2-sol"), "Unified catalog includes gateway / copilot / codex model")
        t.check(catalogIds.contains("claude-opus-5-5"), "Unified catalog preserves antigravity claude-opus-5-5 even when gateway overview is non-empty")
        t.check(catalogIds.contains("gemini-pro-orchestrator"), "Unified catalog preserves antigravity orchestrator model")
        t.check(catalogIds.contains("ollama/orcarouter/Qwen3.8-27B-Uncensored:iq4_xs"), "Unified catalog preserves openclaw ollama model")
        t.check(catalogIds.contains("minimax/MiniMax-M2.7"), "Unified catalog preserves openclaw minimax model")
        t.check(catalogIds.contains("my-claude-gemini-4-carbon[1m]"), "Unified catalog preserves claude-mac model")
        t.check(catalogIds.contains("claude-sonnet-5-5"), "Unified catalog includes scored claude model fallback")
        t.check(catalogIds.contains("gemini-thinking"), "Unified catalog includes gemini raw string fallback")
        t.check(catalogIds.contains("muse-research"), "Unified catalog includes muse capability model")

        if let mergedSol = unifiedCatalog.first(where: { $0.id == "gpt-6.2-sol" }) {
            t.check(mergedSol.harnesses.contains("copilot") && mergedSol.harnesses.contains("codex"), "Merged shared model tracks both copilot and codex harnesses")
            t.check(mergedSol.contextWindow == 400_000, "Merged shared model enriches contextWindow from gateway overview")
            t.check(mergedSol.quotaText == "剩 82%", "Merged shared model keeps quotaText from harness option")
            t.check(mergedSol.efforts.contains("xhigh") && mergedSol.efforts.contains("max"), "Merged shared model unions efforts across sources")
        } else {
            t.check(false, "Expected gpt-6.2-sol in unifiedCatalog")
        }

        // Flow layout width clamping (ensures oversized pills never exceed card bounds on 338pt / 375pt iPhone)
        let flowMaxWidth: Double = 338.0
        let unconstrained = [
            (width: 42.0, height: 22.0),
            (width: 84.0, height: 22.0),
            (width: 460.0, height: 22.0), // Long raw model pill wider than card!
            (width: 96.0, height: 22.0),
        ]
        let clampedFlow = HubFlowLayoutMath.arrange(
            count: unconstrained.count,
            maxWidth: flowMaxWidth,
            horizontalSpacing: 6.0,
            verticalSpacing: 5.0,
            measureUnconstrained: { idx in unconstrained[idx] },
            measureClamped: { idx, maxW in
                (width: min(unconstrained[idx].width, maxW), height: 22.0)
            }
        )
        t.check(clampedFlow.totalSize.width <= flowMaxWidth + 0.001, "HubFlowLayoutMath clamps total width within 338pt card border")
        for (i, frame) in clampedFlow.placements.enumerated() {
            t.check(frame.x >= 0 && frame.x + frame.width <= flowMaxWidth + 0.001, "HubFlowLayoutMath item[\(i)] right edge (\(frame.x + frame.width)) stays inside \(flowMaxWidth)pt border")
        }

        print("=== 6. Native Voice Input Models (Locale, Permissions, Draft Composer, Audio Meter) ===")
        t.check(HubVoiceLocale.auto.resolvedLocaleIdentifier(preferredLanguages: ["zh-Hans-CN"]) == "zh-CN", "Auto voice locale maps zh-Hans-CN to zh-CN")
        t.check(HubVoiceLocale.auto.resolvedLocaleIdentifier(preferredLanguages: ["zh-Hant-HK"]) == "zh-TW" || HubVoiceLocale.auto.resolvedLocaleIdentifier(preferredLanguages: ["zh-HK"]) == "zh-HK", "Auto voice locale handles zh-HK")
        t.check(HubVoiceLocale.auto.resolvedLocaleIdentifier(preferredLanguages: ["en-GB"]) == "en-US", "Auto voice locale maps English to en-US")
        t.check(HubVoiceLocale.enUS.resolvedLocaleIdentifier(preferredLanguages: ["zh-Hans-CN"]) == "en-US", "Explicit English voice locale overrides system language")
        t.check(HubVoiceLocale.zhHK.resolvedLocaleIdentifier(preferredLanguages: ["en-US"]) == "zh-HK", "Explicit Cantonese voice locale overrides system language")

        t.check(HubVoicePermissionResolution.evaluate(speech: .authorized, microphone: .authorized) == .ready, "Authorized speech+mic evaluates to ready")
        t.check(HubVoicePermissionResolution.evaluate(speech: .notDetermined, microphone: .notDetermined) == .needsRequest(speech: true, microphone: true), "Undetermined speech+mic requests both permissions")
        if case .denied(_, _, let openSettings) = HubVoicePermissionResolution.evaluate(speech: .authorized, microphone: .denied) {
            t.check(openSettings == true, "Denied microphone offers Settings deep link")
        } else {
            t.check(false, "Expected denied resolution for microphone")
        }
        if case .denied(_, _, let openSettings) = HubVoicePermissionResolution.evaluate(speech: .restricted, microphone: .authorized) {
            t.check(openSettings == false, "Restricted speech does not claim Settings toggle")
        } else {
            t.check(false, "Expected restricted resolution for speech")
        }

        var voiceDraft = HubVoiceDraftComposer()
        voiceDraft.begin(baseText: "请帮我")
        t.check(voiceDraft.updateTranscript("检查一下日志", isFinal: false) == "请帮我检查一下日志", "CJK+CJK voice transcript merges without extra space")
        t.check(voiceDraft.updateTranscript("检查一下日志，", isFinal: true) == "请帮我检查一下日志，", "Finalized voice segment commits cleanly")
        t.check(voiceDraft.updateTranscript("README.md", isFinal: false) == "请帮我检查一下日志，README.md", "No space inserted after CJK punctuation")
        t.check(voiceDraft.finish() == "请帮我检查一下日志，README.md", "Finishing voice dictation commits partial transcript")

        var asciiDraft = HubVoiceDraftComposer()
        asciiDraft.begin(baseText: "Check")
        t.check(asciiDraft.updateTranscript("status", isFinal: false) == "Check status", "ASCII+ASCII voice dictation inserts single boundary space")
        t.check(asciiDraft.cancel() == "Check", "Cancelling voice dictation restores original baseText")

        t.check(HubVoiceDraftComposer.join(base: "查看", spoken: "PR 123") == "查看 PR 123", "CJK+ASCII inserts clean boundary space")
        t.check(HubVoiceDraftComposer.join(base: "Fix bug", spoken: "，马上验证") == "Fix bug，马上验证", "Leading punctuation never gets a preceding space")
        t.check(HubVoiceDraftComposer.join(base: "第一行\n", spoken: "第二行") == "第一行\n第二行", "Trailing newline preserved without extra space")

        t.check(HubVoiceAudioMeter.normalizedLevel(rms: 0) == 0 && HubVoiceAudioMeter.normalizedLevel(rms: .nan) == 0, "Audio meter safely clamps zero and NaN")
        let quietLevel = HubVoiceAudioMeter.normalizedLevel(rms: 0.005)
        let loudLevel = HubVoiceAudioMeter.normalizedLevel(rms: 0.4)
        t.check(loudLevel > quietLevel && loudLevel <= 1.0 && quietLevel >= 0.0, "Audio meter increases monotonically with RMS")
        let smoothedUp = HubVoiceAudioMeter.smoothed(current: 0.1, target: 0.9)
        let smoothedDown = HubVoiceAudioMeter.smoothed(current: 0.9, target: 0.1)
        t.check(smoothedUp > 0.4 && smoothedDown > 0.6, "Audio meter uses faster attack than decay")
        let bars = HubVoiceAudioMeter.barHeights(level: 0.8, barCount: 5)
        t.check(bars.count == 5 && bars.allSatisfy { $0 >= 0.18 && $0 <= 1.0 }, "Audio waveform bars stay within visual bounds")
        t.check(HubVoiceAudioMeter.normalizedDecibels(-60) == 0 && HubVoiceAudioMeter.normalizedDecibels(-6) == 1.0, "Decibel audio meter maps [-54, -6] dB cleanly")
        t.check(HubVoiceEngineMode.whisper.rawValue == "whisper" && HubVoiceEngineMode.system.rawValue == "system", "Voice engine mode supports Whisper and system dictation")
        t.check(HubVoicePermissionResolution.evaluateMicrophoneOnly(.authorized) == .ready, "Whisper mode requires microphone permission only")
        t.check(HubVoicePermissionResolution.evaluateMicrophoneOnly(.notDetermined) == .needsRequest(speech: false, microphone: true), "Whisper mode does not demand SFSpeechRecognizer permission")
        let transcribed = HubVoiceTranscribeResponse.fromJSON(["text": " 帮我排查 Codex 报错 ", "engine": "whisper-cli", "model": "ggml-large-v3-turbo-q5_0.bin", "language": "zh", "elapsedMs": 1240])
        t.check(transcribed.text == "帮我排查 Codex 报错" && transcribed.engine == "whisper-cli" && transcribed.elapsedMs == 1240, "HubVoiceTranscribeResponse decodes Whisper API payload accurately")

        print("\nSummary: \(t.passed) passed, \(t.failed) failed")
        if t.failed > 0 {
            Foundation.exit(1)
        }
    }
}

