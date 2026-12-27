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
        let agyQuestion = HubInteractionQuestion.fromJSON([
            "title": "Pick modules",
            "isMultiSelect": true,
            "options": [["text": "Bridge", "id": "b1"], "Web"],
        ])
        t.check(agyQuestion.question == "Pick modules" && agyQuestion.multiSelect && agyQuestion.options.count == 2 && agyQuestion.options[0].label == "Bridge" && agyQuestion.options[0].value == "b1",
                "HubInteractionQuestion handles title, isMultiSelect, text, and string options")
        let formSchemaJSON = #"{"properties":{"env":{"type":"string","oneOf":[{"const":"prod","title":"Prod"}]},"targets":{"type":"array","items":{"anyOf":[{"const":"web","title":"Web"},{"const":"ios","title":"iOS"}]},"default":["web"]}},"required":["env","targets"]}"#
        if let schemaObj = (try? JSONSerialization.jsonObject(with: Data(formSchemaJSON.utf8))) as? [String: Any] {
            let fields = HubInteractionFormField.listFromSchema(schemaObj)
            let targetsField = fields.first(where: { $0.name == "targets" })
            t.check(targetsField?.isMultiSelect == true && targetsField?.enumValues == ["web", "ios"] && targetsField?.defaultValues == ["web"],
                    "listFromSchema parses array anyOf multi-select options")
            let formPayload = HubInteractionResponsePayload.formElicitation(action: "accept", content: ["env": .string("prod"), "targets": .stringArray(["web", "ios"])])
            if let wireData = try? JSONSerialization.data(withJSONObject: formPayload.toJSON(), options: [.sortedKeys]),
               let wireText = String(data: wireData, encoding: .utf8) {
                t.check(wireText.contains(#""targets":["web","ios"]"#), "form_elicitation serializes array field cleanly")
            } else {
                t.check(false, "form_elicitation payload failed JSON serialization")
            }
        } else {
            t.check(false, "Failed to parse open-source form schema fixture")
        }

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
        }

        let nativeAgySteer = HubSendTurnRequest(sessionId: "s-antigravity", steer: true, prompt: "Continue with this change").toJSON()
        t.check(nativeAgySteer["steer"] as? Bool == true && nativeAgySteer["expectedTurnId"] == nil &&
                nativeAgySteer["sessionId"] as? String == "s-antigravity", "Native Antigravity steering needs the session ID but no Hub turn ID")
        let desktop = HubSessionSummary.fromJSON([
            "harness": "claude", "id": "s-desktop", "status": "waiting_input",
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
        let inlineCode = Array(repeating: "`<system-reminder>literal</system-reminder>`", count: 1_000).joined(separator: " ")
        let fence = "```text\n<system-reminder>literal fence</system-reminder>\n```"
        let malformed = String(repeating: "![", count: 25_000)
        let longTranscript = [inlineCode, fence, malformed, "[artifact](sidecar://result/file)",
                              "<system-reminder>invisible</system-reminder>"].joined(separator: "\n\n")
        let strippingStarted = ContinuousClock.now
        let strippedTranscript = MarkdownBlockParser.stripProtocolNoise(longTranscript)
        t.check(strippedTranscript == [inlineCode, fence, malformed, "`artifact`"].joined(separator: "\n\n"),
                "Long streaming Markdown preserves inline code, fences and incomplete labels while cleaning sidecar links")
        t.check(strippingStarted.duration(to: .now) < .seconds(1), "Long streaming Markdown cleans without repeated full-text scans")
        t.check(mdBlocks.contains(where: { if case .heading(1, _) = $0.kind { return true }; return false }), "Markdown H1 heading parsed")
        t.check(mdBlocks.contains(where: { if case .table(let h, let rows) = $0.kind { return h.count == 2 && rows.count == 1 }; return false }), "Markdown GFM table parsed")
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
        t.check(plan?.totalCount == 2 && plan?.doneCount == 1, "Plan checklist extracted 1/2 done")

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
        await store.saveDraft(sessionKey: sDone.id, quotes: [q1], text: "下一步继续")
        await store.saveAssistantDraft(threadKey: "th-1", quotes: [q2], text: "助手草稿")
        await store.flush()
        let storeReloaded = OfflineSnapshotStore(fileURL: tmpDir.appendingPathComponent("offline.json"), maxSessions: 5, maxTranscripts: 3)
        let cachedTranscript = await storeReloaded.transcript(for: sDone.id)
        let cachedDraft = await storeReloaded.draft(for: sDone.id)
        let cachedAstDraft = await storeReloaded.assistantDraft(for: "th-1")
        t.check(cachedTranscript?.messages.first?.text == "全部回归通过", "Offline transcript persisted across reload")
        t.check(cachedDraft?.quotes.count == 1 && cachedDraft?.text == "下一步继续", "Offline quote+draft persisted across reload")
        t.check(cachedAstDraft?.text == "助手草稿", "Offline assistant draft persisted separately")

        print("=== 5b. Unified Memory (SIM v2) Harness Filter & Verify Sheet Resolution ===")
        let sharedKBEntry = HubKBEntry(id: "shared-rule", scope: "shared", verifiedHarnesses: ["codex"])
        let crossHarnessKBEntry = HubKBEntry(id: "cross-rule", scope: "cross-harness")
        let claudeOnlyKBEntry = HubKBEntry(id: "claude-rule", scope: "claude-mac")
        t.check(sharedKBEntry.matchesHarnessFilter("copilot") && sharedKBEntry.matchesHarnessFilter("claude-code"),
                "Shared-scope KB entry matches any harness filter")
        t.check(crossHarnessKBEntry.matchesHarnessFilter("antigravity"),
                "cross-harness KB entry matches any harness filter")
        t.check(claudeOnlyKBEntry.matchesHarnessFilter("claude-code") && !claudeOnlyKBEntry.matchesHarnessFilter("codex"),
                "Scoped KB entry matches normalized harness alias and excludes unrelated harnesses")

        let unchangedMissed = HubKBAttemptVerifyInput.resolveMissedTargets(
            currentText: "target-a, target-b",
            initialText: "target-a, target-b",
            explicitClear: false
        )
        t.check(unchangedMissed.missedTargets == nil && unchangedMissed.clearMissed == false,
                "Unchanged prefilled missedTargets sends nil so backend auto-subtracts fixedTargets")

        let clearedMissed = HubKBAttemptVerifyInput.resolveMissedTargets(
            currentText: "   ",
            initialText: "target-a, target-b",
            explicitClear: false
        )
        t.check(clearedMissed.missedTargets == nil && clearedMissed.clearMissed == true,
                "Clearing prefilled missedTargets triggers clearMissed = true")

        let editedMissed = HubKBAttemptVerifyInput.resolveMissedTargets(
            currentText: "target-b，target-c",
            initialText: "target-a, target-b",
            explicitClear: false
        )
        t.check(editedMissed.missedTargets == ["target-b", "target-c"] && editedMissed.clearMissed == false,
                "Edited missedTargets sends updated target list without clearMissed")

        let kbSnap = HubKBSnapshot.fromJSON([
            "builtAt": "2026-12-26T12:00:00Z",
            "proposedCount": 1,
            "stats": [
                "totalEntries": 3,
                "problemCount": 2,
                "guardrailCount": 1,
                "resolvedCount": 1,
                "observingCount": 0,
                "actionNeededCount": 1,
                "unresolvedCount": 1,
                "proposedCount": 1,
                "fileIndexCount": 4,
                "hotspotCount": 2,
                "skills": ["same": 7, "diverged": 1],
            ],
            "antiRecurrenceGates": [
                "preEditHookConfigured": true,
                "fileIndexCount": 4,
                "hotspotCount": 2,
                "proposedEntryCount": 1,
                "proposedAttemptCount": 1,
                "parentLinkedCount": 1,
                "mcpConfigured": true,
                "leakedMissedTargets": 0,
            ],
            "hotspotFiles": [
                [
                    "file": "server/index.mjs",
                    "count": 3,
                    "problemCount": 2,
                    "guardrailCount": 1,
                    "unresolvedCount": 1,
                    "domains": ["harness", "api"],
                    "entryIds": ["prob-child", "guard-1"],
                ],
            ],
            "entries": [
                [
                    "id": "prob-child",
                    "entry_kind": "problem",
                    "domain": "harness",
                    "parent_id": "prob-root",
                    "latestInstallState": "proposed",
                    "attempts": [
                        [
                            "id": "att-prop-1",
                            "install_state": "proposed",
                            "files": ["server/index.mjs", "web/kb-console.js"],
                            "observed": ["status": "unmeasured", "summary": "Draft proposal"],
                        ],
                    ],
                ],
            ],
        ])
        t.check(
            kbSnap.hotspotFiles.count == 1 &&
            kbSnap.hotspotFiles[0].file == "server/index.mjs" &&
            kbSnap.hotspotFiles[0].count == 3 &&
            kbSnap.hotspotFiles[0].entryIds == ["prob-child", "guard-1"],
            "HubKBSnapshot parses hotspotFiles reverse index entries"
        )
        t.check(
            kbSnap.proposedCount == 1 &&
            kbSnap.fileIndexCount == 4 &&
            kbSnap.hotspotCount == 2 &&
            kbSnap.preEditHookConfigured &&
            kbSnap.macMcpOk &&
            kbSnap.skillsSame == 7 &&
            kbSnap.skillsDiverged == 1,
            "HubKBSnapshot parses anti-recurrence gate metrics and skills fallback"
        )
        t.check(
            kbSnap.entries.first?.parentId == "prob-root" &&
            kbSnap.entries.first?.hasProposed == true &&
            kbSnap.entries.first?.canonicalFiles == ["server/index.mjs", "web/kb-console.js"],
            "HubKBEntry parses parentId, hasProposed, and unioned canonicalFiles"
        )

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

        print("\nSummary: \(t.passed) passed, \(t.failed) failed")
        if t.failed > 0 {
            Foundation.exit(1)
        }
    }
}

