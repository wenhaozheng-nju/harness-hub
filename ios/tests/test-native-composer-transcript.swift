import Observation
import SwiftUI
import UIKit

// The CLI SDK still ships SwiftUI.State but omits the optional SwiftUIMacros plugin.
typealias SwiftUICatalystState<Value> = SwiftUI.State<Value>

@main
final class ComposerTranscriptTestApp: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        configurationForConnecting session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = ComposerTranscriptTestScene.self
        configuration.sceneClass = UIWindowScene.self
        return configuration
    }
}

// Replaces the network service only. The composer, triggers, and viewport are production sources.
@MainActor
final class AppCoordinator {
    var mentionQueries: [String] = []
    var catalogLoads = 0
    private(set) var hasMarkedText = false

    func noteUserComposerEdit(hasMarkedText: Bool) { self.hasMarkedText = hasMarkedText }
    func clearMarkedTextComposition() { hasMarkedText = false }

    func fetchAssistMentions(harness: String, cwd: String, query: String) async -> [HubMentionItem] {
        mentionQueries.append(query)
        return [HubMentionItem(id: "docs", label: "README.md", insertText: "@file:README.md")]
    }

    func fetchAssistCatalog(harness: String, isChat: Bool, isRunning: Bool) async -> [HubSlashCommand] {
        catalogLoads += 1
        return [HubSlashCommand(id: "plan", cmd: "/plan", label: "Plan", actionKind: "insert_text",
                                actionInsertText: "展开计划")]
    }
}

@MainActor
private final class Metrics {
    var dockUpdates = 0
    var edits: [String] = []
    var submissions: [String] = []
    var nearBottom: Bool?
}

@MainActor
@Observable
private final class TranscriptFixture {
    var count = 80
    var jump: Int?
    var liveText = "Initial streaming text"
}

private struct FixtureRow: UIViewRepresentable {
    let label: String

    func makeUIView(context: Context) -> UILabel { UILabel() }

    func updateUIView(_ view: UILabel, context: Context) {
        view.text = label
        view.accessibilityIdentifier = label
    }
}

private struct FixtureTranscript: View {
    let fixture: TranscriptFixture
    let metrics: Metrics

    var body: some View {
        ScrollViewReader { proxy in
            NativeTranscriptViewport(
                transcriptID: "with-composer",
                hasRows: true,
                bottomID: "transcript-end",
                spacing: 12,
                bottomPadding: 18,
                onProximityChange: { metrics.nearBottom = $0 }
            ) {
                ForEach(1...fixture.count, id: \.self) { row in
                    FixtureRow(label: "message-\(row)")
                        .frame(height: row.isMultiple(of: 5) ? 150 : 46 + CGFloat(row % 11) * 7)
                        .id(row)
                }
                FixtureRow(label: fixture.liveText)
                    .frame(height: 80)
            }
            .onChange(of: fixture.jump) { _, row in
                guard let row else { return }
                proxy.scrollTo(row, anchor: .top)
            }
        }
    }
}

private struct FixtureSession: View {
    #if BUILD16_COMPOSER
    @ObservedObject var composer: HubComposerState
    #else
    let composer: HubComposerState
    #endif
    let service: AppCoordinator
    let transcript: TranscriptFixture
    let metrics: Metrics
    @SwiftUICatalystState var focused = true

    var body: some View {
        let _ = metrics.dockUpdates += 1
        VStack(spacing: 0) {
            FixtureTranscript(fixture: transcript, metrics: metrics)
            editor
            Text(composer.hasText ? "Ready" : "Empty")
                .hidden()
                .frame(height: 0)
        }
        .frame(width: 390, height: 510)
    }

    private var editor: some View {
        #if BUILD16_COMPOSER
        NativeAssistedComposer(
            coordinator: service, harness: "codex", cwd: "/fixture", isChat: true, isRunning: true,
            placeholder: "输入测试", text: $composer.text, isFocused: $focused, minHeight: 38, maxHeight: 110,
            canSubmit: { composer.hasText },
            onSubmit: { metrics.submissions.append(composer.text) },
            onTextChanged: { metrics.edits.append($0) },
            onSlashAction: { _ in false }
        )
        #elseif ASSISTED_COMPOSER_DRAFT
        NativeAssistedComposer(
            coordinator: service, harness: "codex", cwd: "/fixture", isChat: true, isRunning: true,
            placeholder: "输入测试", draft: .composer(composer), isFocused: $focused, minHeight: 38, maxHeight: 110,
            canSubmit: { composer.hasText },
            onSubmit: { metrics.submissions.append(composer.text) },
            onTextChanged: { metrics.edits.append($0) },
            onSlashAction: { _ in false }
        )
        #else
        NativeObservedAssistedComposer(
            coordinator: service, harness: "codex", cwd: "/fixture", isChat: true, isRunning: true,
            placeholder: "输入测试", composer: composer, isFocused: $focused, minHeight: 38, maxHeight: 110,
            canSubmit: { composer.hasText },
            onSubmit: { metrics.submissions.append(composer.text) },
            onTextChanged: { metrics.edits.append($0) },
            onSlashAction: { _ in false }
        )
        #endif
    }
}

final class ComposerTranscriptTestScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { exit(1) }
        let draft = HubComposerState()
        let transcript = TranscriptFixture()
        let service = AppCoordinator()
        let metrics = Metrics()
        let controller = UIHostingController(rootView: FixtureSession(
            composer: draft, service: service, transcript: transcript, metrics: metrics
        ))
        let window = UIWindow(windowScene: scene)
        self.window = window
        window.rootViewController = controller
        window.makeKeyAndVisible()
        Task { @MainActor in
            do {
                try await verify(draft, transcript: transcript, service: service, metrics: metrics, root: controller.view)
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("\(error)\n".utf8))
                exit(1)
            }
        }
    }

    private struct Failure: Error, CustomStringConvertible { let description: String }

    private func check(_ condition: @autoclosure () -> Bool, _ title: String) throws {
        guard condition() else { throw Failure(description: title) }
        print("PASS \(title)")
    }

    private func until(_ title: String, root: UIView, matches: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(4)
        repeat {
            root.layoutIfNeeded()
            if matches() {
                print("PASS \(title)")
                return
            }
            try await Task.sleep(for: .milliseconds(16))
        } while ContinuousClock.now < deadline
        throw Failure(description: title)
    }

    private func find<T: UIView>(_ type: T.Type, in root: UIView, matching: (T) -> Bool = { _ in true }) -> T? {
        if let view = root as? T, matching(view) { return view }
        for child in root.subviews {
            if let view = find(type, in: child, matching: matching) { return view }
        }
        return nil
    }

    private func visibleHeight(_ label: String, root: UIView) -> CGFloat {
        guard let row = find(UILabel.self, in: root, matching: { $0.accessibilityIdentifier == label }),
              let viewport = find(UIScrollView.self, in: root, matching: {
                  !($0 is UITextView) && row.isDescendant(of: $0)
              }) else { return 0 }
        let intersection = row.convert(row.bounds, to: viewport).intersection(viewport.bounds)
        return intersection.isNull ? 0 : intersection.height
    }

    private func verify(_ draft: HubComposerState, transcript: TranscriptFixture,
                        service: AppCoordinator, metrics: Metrics, root: UIView) async throws {
        try await until("390 pt transcript opens at the latest output with the composer focused", root: root) {
            self.find(HubComposerUITextView.self, in: root)?.isFirstResponder == true
                && self.visibleHeight("Initial streaming text", root: root) >= 40
                && metrics.nearBottom == true
        }
        guard let editor = find(HubComposerUITextView.self, in: root) else {
            throw Failure(description: "editor unavailable")
        }

        editor.insertText("前缀 ")
        try await until("first committed edit enables submission", root: root) {
            draft.text == "前缀 " && editor.canHardwareSubmit?() == true
        }
        editor.setMarkedText("ni", selectedRange: NSRange(location: 2, length: 0))
        transcript.jump = 45
        try await until("history is visible while Pinyin is composing", root: root) {
            self.visibleHeight("message-45", root: root) >= 110 && metrics.nearBottom == false
        }
        transcript.count += 1
        transcript.liveText = "Streaming update during marked text"
        try await Task.sleep(for: .milliseconds(32))
        try check(editor.text == "前缀 ni" && editor.markedTextRange != nil && draft.text == "前缀 "
                  && metrics.submissions.isEmpty, "transcript updates preserve marked text and do not submit preedit")
        editor.insertText("你好")
        try await until("Pinyin reaches the committed draft once", root: root) {
            draft.text == "前缀 你好" && metrics.edits == ["前缀 ", "前缀 你好"]
        }

        let dockBefore = metrics.dockUpdates
        let editsBefore = metrics.edits.count
        for index in 0..<64 {
            if index.isMultiple(of: 8) {
                transcript.count += 1
                transcript.liveText += " · \(index)"
            }
            editor.insertText(index.isMultiple(of: 2) ? "中" : "x")
            root.layoutIfNeeded()
            if index.isMultiple(of: 8) {
                try await Task.sleep(for: .milliseconds(18))
            }
        }
        try await Task.sleep(for: .milliseconds(32))
        try check(draft.text == "前缀 你好" + String(repeating: "中x", count: 32) && metrics.edits.count == editsBefore + 64,
                  "64 mixed edits preserve every character while live rows are appended")
        try check(editor.isFirstResponder && editor.selectedRange.location == draft.text.utf16.count,
                  "typing and live appends preserve the editor and caret")
        try check(metrics.nearBottom == false && visibleHeight("message-45", root: root) >= 100,
                  "typing and live appends preserve the reviewed history")
        try check(service.mentionQueries.isEmpty && service.catalogLoads == 0,
                  "ordinary typing and Pinyin make no completion requests")
        let extraDockUpdates = metrics.dockUpdates - dockBefore
        print("METRIC \(extraDockUpdates) surrounding dock evaluations during 64 edits and 8 live appends")
        try check(extraDockUpdates == 0, "nonempty keystrokes do not invalidate the surrounding dock")

        editor.insertText(" @REA")
        try await until("mention suggestions resolve with the current query", root: root) {
            service.mentionQueries.last == "REA" && editor.canHardwareSubmit?() == true
        }
        editor.onHardwareSubmit?()
        try await until("choosing a mention inserts it without submitting the draft", root: root) {
            draft.text.hasSuffix("@file:README.md ") && editor.text == draft.text && metrics.submissions.isEmpty
        }

        editor.insertText("/pla")
        try await until("slash completion can be selected after live appends", root: root) {
            service.catalogLoads == 1 && editor.canHardwareSubmit?() == true
        }
        editor.onHardwareSubmit?()
        try await until("choosing a slash completion keeps the editor focused", root: root) {
            draft.text.hasSuffix("展开计划 ") && editor.text == draft.text
                && editor.isFirstResponder && metrics.submissions.isEmpty
        }

        editor.onHardwareSubmit?()
        try check(metrics.submissions == [draft.text], "ordinary submit uses the full committed draft")
        draft.text = ""
        try await until("clearing the draft disables submission and keeps the transcript stable", root: root) {
            editor.text.isEmpty && editor.canHardwareSubmit?() == false
                && metrics.nearBottom == false && self.visibleHeight("message-45", root: root) >= 100
        }
    }
}
