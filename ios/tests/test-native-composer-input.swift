import SwiftUI
import UIKit

@main
final class ComposerQAApp: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        configurationForConnecting session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = ComposerQAScene.self
        configuration.sceneClass = UIWindowScene.self
        return configuration
    }
}

@MainActor
private final class Draft: ObservableObject {
    @Published var text = ""
    @Published var focused = true
    @Published var selection: NSRange?
    var edits: [String] = []
    var submitted: [String] = []
}

private struct ComposerFixture: View {
    @ObservedObject var draft: Draft

    var body: some View {
        VStack {
            NativeComposerTextView(
                placeholder: "输入测试",
                text: $draft.text,
                isFocused: $draft.focused,
                minHeight: 38,
                maxHeight: 140,
                canSubmit: { !draft.text.isEmpty },
                onSubmit: { draft.submitted.append(draft.text) },
                onTextChanged: { draft.edits.append($0) },
                selection: $draft.selection
            )
            Spacer()
        }
        .frame(width: 620, height: 360)
    }
}

final class ComposerQAScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { exit(1) }
        let draft = Draft()
        let controller = UIHostingController(rootView: ComposerFixture(draft: draft))
        let window = UIWindow(windowScene: scene)
        self.window = window
        window.rootViewController = controller
        window.makeKeyAndVisible()
        Task { @MainActor in
            do {
                try await verify(draft, in: controller.view)
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("\(error)\n".utf8))
                exit(1)
            }
        }
    }

    private struct Failure: Error, CustomStringConvertible { let description: String }

    private func expect(_ condition: @autoclosure () -> Bool, _ text: String) throws {
        guard condition() else { throw Failure(description: text) }
        print("PASS \(text)")
    }

    private func waitFor(_ predicate: () -> Bool, in root: UIView) async throws {
        let deadline = ContinuousClock.now + .seconds(3)
        repeat {
            root.layoutIfNeeded()
            if predicate() { return }
            try await Task.sleep(for: .milliseconds(16))
        } while ContinuousClock.now < deadline
        throw Failure(description: "The composer did not settle into the expected state")
    }

    private func findComposer(in root: UIView) -> HubComposerUITextView? {
        if let composer = root as? HubComposerUITextView { return composer }
        for child in root.subviews {
            if let composer = findComposer(in: child) { return composer }
        }
        return nil
    }

    private func verify(_ draft: Draft, in root: UIView) async throws {
        try await waitFor({ self.findComposer(in: root)?.isFirstResponder == true }, in: root)
        guard let view = findComposer(in: root) else { throw Failure(description: "No native editor") }
        try expect(view.placeholderLabel.isHidden == false, "empty editor shows its placeholder")
        try expect(view.bounds.height == 38 && !view.isScrollEnabled, "single-line editor stays at minimum height")

        view.insertText("前缀 ")
        try expect(draft.text == "前缀 " && draft.edits == ["前缀 "], "committed edit updates the draft exactly once")
        view.setMarkedText("ni", selectedRange: NSRange(location: 2, length: 0))
        try expect(view.markedTextRange != nil && draft.text == "前缀 " && draft.edits.count == 1,
                   "Pinyin preedit stays inside UIKit")
        view.setMarkedText("nihao", selectedRange: NSRange(location: 5, length: 0))
        try await Task.sleep(for: .milliseconds(24))
        try expect(view.text == "前缀 nihao" && view.markedTextRange != nil && draft.submitted.isEmpty,
                   "SwiftUI refresh preserves the active marked text")
        view.insertText("你好")
        try await waitFor({ draft.text == "前缀 你好" && view.markedTextRange == nil }, in: root)
        try expect(draft.edits == ["前缀 ", "前缀 你好"], "committed Pinyin reaches the draft exactly once")

        view.selectedRange = NSRange(location: 3, length: 2)
        view.insertText("世界")
        try expect(draft.text == "前缀 世界" && view.selectedRange == NSRange(location: 5, length: 0),
                   "replacing a selected phrase preserves the UIKit caret")
        try expect(view.placeholderLabel.isHidden, "filled editor hides its placeholder")
        try expect(
            draft.selection.map { NSEqualRanges($0, view.selectedRange) } ?? false,
            "committed edit reports the UIKit caret for command and mention completion"
        )

        let prefix = "中文、English 和 emoji 🧪。"
        let longDraft = String(repeating: prefix + "\n", count: 160)
        draft.text = longDraft
        draft.selection = NSRange(location: longDraft.utf16.count, length: 0)
        try await waitFor({ view.text == longDraft && view.isScrollEnabled && view.bounds.height == 140 }, in: root)
        try expect(view.selectedRange.location == longDraft.utf16.count, "restored long draft is scrollable at the height cap")
        try expect(view.isFirstResponder && findComposer(in: root) === view, "draft and layout changes keep the same first responder")

        let before = draft.edits.count
        var durations: [Double] = []
        for index in 0..<64 {
            let started = DispatchTime.now().uptimeNanoseconds
            view.insertText(index.isMultiple(of: 2) ? "中" : "x")
            root.layoutIfNeeded()
            durations.append(Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)
            if index.isMultiple(of: 8) {
                await Task.yield()
            }
        }
        try expect(draft.text == longDraft + String(repeating: "中x", count: 32) && draft.edits.count == before + 64,
                   "64 rapid mixed-language edits preserve every character and callback")
        try expect(view.selectedRange.location == draft.text.utf16.count && view.isFirstResponder,
                   "rapid typing keeps the caret at the last inserted character")
        let sorted = durations.sorted()
        print(String(format: "TIMING UIKit insertion and layout, %d UTF-16 units, %d edits, p50 %.2f ms, p95 %.2f ms, max %.2f ms",
                     longDraft.utf16.count, sorted.count, sorted[sorted.count / 2], sorted[(sorted.count - 1) * 95 / 100], sorted[sorted.count - 1]))

        draft.text = "缩回单行"
        try await waitFor({ view.text == "缩回单行" && !view.isScrollEnabled && view.bounds.height == 38 }, in: root)
        try expect(findComposer(in: root) === view, "replacing a long draft with one line restores the compact editor")
    }
}
