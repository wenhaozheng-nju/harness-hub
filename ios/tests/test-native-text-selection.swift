import SwiftUI
import UIKit

// The command-line SDK ships SwiftUI.State but omits the optional SwiftUIMacros plugin.
typealias SwiftUICatalystState<Value> = SwiftUI.State<Value>

// The test exercises text and formulas with no remote media.
struct HubRemoteImageView: View {
    init(url: String, alt: String, maxHeight: CGFloat, cornerRadius: CGFloat,
         contentMode: ContentMode, enableLightbox: Bool, loadImage: (@Sendable (String) async -> Data?)?) {}

    var body: some View { EmptyView() }
}

@main
final class SelectionTestApp: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        configurationForConnecting session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = SelectionTestScene.self
        configuration.sceneClass = UIWindowScene.self
        return configuration
    }
}

final class SelectionTestScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { exit(1) }
        let controller = UIHostingController(rootView: makeBody("alpha beta gamma", messageId: "first"))
        let window = UIWindow(windowScene: scene)
        self.window = window
        window.rootViewController = controller
        window.makeKeyAndVisible()
        Task { @MainActor in
            do {
                try await verify(in: controller)
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("\(error)\n".utf8))
                exit(1)
            }
        }
    }

    private struct Failure: Error, CustomStringConvertible {
        let description: String
    }

    private typealias TextView = SelectableQuoteTextView.IntrinsicTextView

    private func makeBody(_ text: String, messageId: String) -> AnyView {
        AnyView(SelectableQuoteTextView(text: text, sourceLabel: "Test", messageId: messageId, renderInlineMarkdown: false))
    }

    private func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
        guard condition() else { throw Failure(description: message) }
        print("PASS \(message)")
    }

    private func textView(in ancestor: UIView) -> TextView? {
        if let textView = ancestor as? TextView { return textView }
        return ancestor.subviews.lazy.compactMap { self.textView(in: $0) }.first
    }

    private func loadedTextView(in controller: UIViewController, text: String, messageId: String) async throws -> TextView {
        let deadline = ContinuousClock.now + .seconds(3)
        repeat {
            controller.view.layoutIfNeeded()
            if let view = textView(in: controller.view), view.text == text,
               (view.delegate as? SelectableQuoteTextView.Coordinator)?.parent.messageId == messageId {
                return view
            }
            try await Task.sleep(for: .milliseconds(16))
        } while ContinuousClock.now < deadline
        throw Failure(description: "SwiftUI did not lay out the expected production text view")
    }

    private func sendKey(_ input: String, modifiers: UIKeyModifierFlags, to view: TextView) throws {
        guard let command = view.keyCommands?.first(where: { $0.input == input && $0.modifierFlags == modifiers }),
              let action = command.action,
              UIApplication.shared.sendAction(action, to: view, from: command, for: nil) else {
            throw Failure(description: "Keyboard selection action unavailable for \(input), \(modifiers.rawValue)")
        }
    }

    private func verify(in controller: UIHostingController<AnyView>) async throws {
        let original = "alpha beta gamma"
        let view = try await loadedTextView(in: controller, text: original, messageId: "first")
        try expect(view.isSelectable && !view.isEditable, "production text view is selectable and read-only")
        try expect(!view.isScrollEnabled && view.window != nil, "parent retains transcript scrolling")
        let pointerType = NSNumber(value: UITouch.TouchType.indirectPointer.rawValue)
        let click = view.gestureRecognizers?.compactMap { $0 as? UITapGestureRecognizer }.first {
            $0.allowedTouchTypes == [pointerType] && $0.delegate === view
        }
        try expect(click.map { !$0.cancelsTouchesInView && !$0.delaysTouchesBegan && !$0.delaysTouchesEnded } == true,
                   "trackpad focus leaves native selection recognizers and direct touch events available")
        try expect(view.becomeFirstResponder() && view.isFirstResponder, "read-only body can receive hardware keyboard actions")

        let first = NSRange(location: 6, length: 0)
        view.selectedRange = first
        try sendKey(UIKeyCommand.inputRightArrow, modifiers: .shift, to: view)
        try expect(view.selectedRange == NSRange(location: 6, length: 1), "Shift-right extends from the caret")
        try sendKey(UIKeyCommand.inputLeftArrow, modifiers: .shift, to: view)
        try expect(view.selectedRange == first, "Shift-left contracts toward the original anchor")
        try sendKey(UIKeyCommand.inputRightArrow, modifiers: [.shift, .alternate], to: view)
        try expect(HubQuoteSelection.snippet(in: view.text, range: view.selectedRange) == "beta", "Option-Shift-right selects the current word")
        try sendKey(UIKeyCommand.inputRightArrow, modifiers: [.shift, .command], to: view)
        let selected = NSRange(location: 6, length: 10)
        try expect(view.selectedRange == selected, "Command-Shift-right extends to the end of the line")

        let suggested = UICommand(title: "Native Copy", action: #selector(UIResponderStandardEditActions.copy(_:)))
        let menu = view.delegate?.textView?(view, editMenuForTextIn: selected, suggestedActions: [suggested])
        try expect(menu?.children.map(\.title) == ["Native Copy", "引用回复"], "the native edit menu keeps Copy before the quote action")
        try expect(view.canPerformAction(#selector(UIResponderStandardEditActions.copy(_:)), withSender: nil),
                   "UIKit still handles the Copy responder action for the selected range")

        let streamed = original + " delta"
        controller.rootView = makeBody(streamed, messageId: "first")
        let updated = try await loadedTextView(in: controller, text: streamed, messageId: "first")
        try expect(updated === view && updated.selectedRange == selected && updated.isFirstResponder,
                   "SwiftUI streaming update preserves the selected text and first responder")

        controller.rootView = makeBody(streamed, messageId: "second")
        let other = try await loadedTextView(in: controller, text: streamed, messageId: "second")
        try expect(other.selectedRange.length == 0, "a different message clears the previous selection")
        let emoji = "A👩🏽‍💻B" as NSString
        try expect(HubQuoteSelection.snippet(in: emoji as String, range: emoji.range(of: "👩🏽‍💻")) == "👩🏽‍💻",
                   "the selected hardware range captures a complete Unicode grapheme")

        let source = #"前文 **\( \frac{1}{2} \)** 后文，$x_1$次，$8 and $9。"#
        controller.rootView = AnyView(SelectableQuoteTextView(text: source, messageId: "formula"))
        let math = try await loadedTextView(in: controller, text: "前文 \u{FFFC} 后文，\u{FFFC}次，$8 and $9。", messageId: "formula")
        let fractionRange = (math.text as NSString).range(of: "\u{FFFC}")
        guard let fraction = math.attributedText.attribute(.attachment, at: fractionRange.location, effectiveRange: nil)
                as? MarkdownMathAttachment, let image = fraction.image else {
            throw Failure(description: "the message's real UIKit text contains no formula attachment")
        }
        try expect(image.size.height > 14 && image.size.height > image.size.width,
                   "inline fraction has a stacked numerator and denominator (\(image.size.width) × \(image.size.height) pt)")
        math.selectedRange = fractionRange
        try expect(MarkdownMath.selectedSource(in: math.attributedText, range: fractionRange) == #"\( \frac{1}{2} \)"#,
                   "native selection reconstructs the original inline LaTeX")
        let clipboard = UIPasteboard.general
        let previousItems = clipboard.items
        defer { clipboard.items = previousItems }
        math.copy(nil)
        try expect(clipboard.string == #"\( \frac{1}{2} \)"#, "native Copy returns LaTeX instead of an empty image token")

        let display = #"\begin{aligned}\frac{a}{b}&=\sqrt{x}\\x_1&=\sum_{i=1}^n i\end{aligned}"#
        let layout = MarkdownMath.image(tex: display, size: 17, color: .black, display: true)?.0
        try expect(layout?.cgImage != nil && (layout?.size.height ?? 0) > 36,
                   "display math draws a two-row aligned formula (\(layout?.size.height ?? 0) pt)")
        let invalid = HubInlineMarkdown.nsAttributedString(#"保留 \(\notARealCommand{x}\) 文本"#)
        try expect(invalid.string == #"保留 \(\notARealCommand{x}\) 文本"#, "unrecognized LaTeX falls back to literal source")

        // A long superseded message must never replace the transcript for the session selected afterward.
        let longLine = String(repeating: "one two three four five ", count: 550)
        func rich(_ text: String, id: String) -> AnyView {
            AnyView(RichMarkdownView(text: text, messageId: id, allowPartialQuote: true, forceInteractiveSelection: true))
        }
        controller.rootView = rich(longLine + "obsolete", id: "old")
        controller.view.layoutIfNeeded()
        controller.rootView = rich(longLine + "latest", id: "new")
        let latest = try await loadedTextView(in: controller, text: longLine + "latest", messageId: "new-p-0")
        try expect(latest.text.hasSuffix("latest") && latest.isSelectable, "a superseded Markdown render never replaces the latest selectable message")

        // An inline formula keeps this streaming block inspectable through the real UIKit renderer.
        let streamedMarkdown = #"Value \(x\) "# + longLine + "before"
        let streamedPlain = "Value \u{FFFC} " + longLine + "before"
        func renderStream(_ text: String) -> AnyView {
            AnyView(RichMarkdownView(text: text, messageId: "stream", allowPartialQuote: true, isStreaming: true))
        }
        controller.rootView = renderStream(streamedMarkdown)
        _ = try await loadedTextView(in: controller, text: streamedPlain, messageId: "stream-p-0")
        controller.rootView = renderStream(streamedMarkdown + " after")
        controller.view.layoutIfNeeded()
        try expect(textView(in: controller.view)?.text.hasPrefix(streamedPlain) == true,
                   "a growing stream keeps its displayed Markdown in the viewport")
        _ = try await loadedTextView(in: controller, text: streamedPlain + " after", messageId: "stream-p-0")
        print("PASS a growing long stream eventually renders the newest text")

        let cachedText = String(repeating: "**bold** `code` [link](https://example.com) and ordinary words.\n", count: 500)
        let cold = HubInlineMarkdown.attributedString(cachedText, cacheable: false)
        let warm = HubInlineMarkdown.attributedString(cachedText)
        let started = ContinuousClock.now
        for _ in 0..<8 {
            _ = HubInlineMarkdown.attributedString(cachedText)
        }
        let elapsed = started.duration(to: .now)
        try expect(warm == cold && warm.runs.count > 1_000, "large cached Markdown retains inline styles and links")
        try expect(elapsed < .milliseconds(50), "eight redraws reuse styled long Markdown (\(elapsed))")

        // Artifact & video file links (spaces, Chinese, inline code paths, angle paths, /api/media/artifact) must carry live .link attributes in BOTH UIKit and SwiftUI!
        let artifactMarkdown = "已生成 [成片 1](/Volumes/media/studio/output/成片 1.mp4)、`/Users/demo/Documents/报表.pdf`、</Volumes/media/clip.mov> 与 [接口链接](/api/media/artifact?path=%2FVolumes%2Fmedia%2Fa.mp4)"
        let nsArtifact = HubInlineMarkdown.nsAttributedString(artifactMarkdown, cacheable: false)
        var nsFoundPaths: [String] = []
        nsArtifact.enumerateAttribute(.link, in: NSRange(location: 0, length: nsArtifact.length)) { value, _, _ in
            if let url = value as? URL, let parsed = HubArtifactReference.parsePreviewURL(url) {
                nsFoundPaths.append(parsed.path)
            }
        }
        try expect(nsFoundPaths == [
            "/Volumes/media/studio/output/成片 1.mp4",
            "/Users/demo/Documents/报表.pdf",
            "/Volumes/media/clip.mov",
            "/Volumes/media/a.mp4",
        ], "HubInlineMarkdown.nsAttributedString preserves clickable harnesshub-artifact:// .link attributes for all 4 file forms (got \(nsFoundPaths))")

        let swiftUIArtifact = HubInlineMarkdown.attributedString(artifactMarkdown, cacheable: false)
        let swiftUIFoundPaths = swiftUIArtifact.runs.compactMap { $0.link.flatMap(HubArtifactReference.parsePreviewURL)?.path }
        try expect(swiftUIFoundPaths == nsFoundPaths,
                   "HubInlineMarkdown.attributedString preserves identical clickable harnesshub-artifact:// links")

        // Unopenable scheme must NOT retain a dead blue underline or .link
        let unsafeLinkNS = HubInlineMarkdown.nsAttributedString("[危险链接](javascript:alert(1))", cacheable: false)
        var hasAnyNSLink = false
        var hasUnderline = false
        unsafeLinkNS.enumerateAttributes(in: NSRange(location: 0, length: unsafeLinkNS.length)) { attrs, _, _ in
            if attrs[.link] != nil { hasAnyNSLink = true }
            if attrs[.underlineStyle] != nil { hasUnderline = true }
        }
        try expect(!hasAnyNSLink && !hasUnderline, "unopenable schemes neither attach .link nor render dead blue underlines")
    }
}
