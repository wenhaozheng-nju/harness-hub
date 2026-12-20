#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import ObjectiveC.runtime
import SwiftUI
import UIKit

/// Pure Objective-C selector bridge for UIAction & UIMenu so the binary links directly against
/// UIKitCore without requiring Xcode toolchain-specific Swift overlay stubs.
public enum NativeEditMenuBridge {
    private typealias ActionBlock = @convention(block) (UIAction) -> Void

    public static func makeAction(title: String, systemImage: String, handler: @escaping () -> Void) -> UIAction? {
        let sel = NSSelectorFromString("actionWithTitle:image:identifier:handler:")
        guard let method = class_getClassMethod(UIAction.self, sel) else { return nil }
        typealias ImpFn = @convention(c) (AnyClass, Selector, NSString, UIImage?, NSString?, ActionBlock) -> UIAction
        let imp = unsafeBitCast(method_getImplementation(method), to: ImpFn.self)
        let block: ActionBlock = { _ in handler() }
        return imp(UIAction.self, sel, title as NSString, UIImage(systemName: systemImage), nil, block)
    }

    public static func makeMenu(title: String = "", options: UIMenu.Options = [], children: [UIMenuElement]) -> UIMenu? {
        let sel = NSSelectorFromString("menuWithTitle:image:identifier:options:children:")
        guard let method = class_getClassMethod(UIMenu.self, sel) else { return nil }
        typealias ImpFn = @convention(c) (AnyClass, Selector, NSString, UIImage?, NSString?, UInt, NSArray) -> UIMenu
        let imp = unsafeBitCast(method_getImplementation(method), to: ImpFn.self)
        return imp(UIMenu.self, sel, title as NSString, nil, nil, options.rawValue, children as NSArray)
    }
}

/// Native UIKit text view enabling silky-smooth iOS partial text selection with a first-class
/// `💬 引用回复` (`Quote Reply`) item right inside the native iOS edit callout menu AND real-time
/// selection callbacks for the bottom floating Quote Pill.
public struct SelectableQuoteTextView: UIViewRepresentable {
    public let text: String
    public let sourceLabel: String
    public let messageId: String
    public let isMonospace: Bool
    public let textColor: UIColor
    public let onQuoteReply: (QuoteReplyItem) -> Void
    public let onSelectionDraftChange: (QuoteReplyItem?) -> Void

    public init(
        text: String,
        sourceLabel: String,
        messageId: String,
        isMonospace: Bool = false,
        textColor: UIColor = UIColor(white: 0.94, alpha: 1.0),
        onQuoteReply: @escaping (QuoteReplyItem) -> Void,
        onSelectionDraftChange: @escaping (QuoteReplyItem?) -> Void
    ) {
        self.text = text
        self.sourceLabel = sourceLabel
        self.messageId = messageId
        self.isMonospace = isMonospace
        self.textColor = textColor
        self.onQuoteReply = onQuoteReply
        self.onSelectionDraftChange = onSelectionDraftChange
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    public func makeUIView(context: Context) -> IntrinsicTextView {
        let tv = IntrinsicTextView()
        tv.isEditable = false
        tv.isSelectable = true
        tv.isScrollEnabled = false
        tv.backgroundColor = .clear
        tv.textContainerInset = .zero
        tv.textContainer.lineFragmentPadding = 0
        tv.dataDetectorTypes = [.link]
        tv.delegate = context.coordinator
        tv.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        tv.setContentHuggingPriority(.required, for: .vertical)
        applyContent(to: tv)
        return tv
    }

    public func updateUIView(_ uiView: IntrinsicTextView, context: Context) {
        context.coordinator.parent = self
        if uiView.text != text {
            applyContent(to: uiView)
            uiView.invalidateIntrinsicContentSize()
        }
    }

    private func applyContent(to tv: UITextView) {
        let font: UIFont = isMonospace
            ? .monospacedSystemFont(ofSize: 13.5, weight: .regular)
            : .systemFont(ofSize: 15.5, weight: .regular)
        let style = NSMutableParagraphStyle()
        style.lineSpacing = 4
        tv.attributedText = NSAttributedString(
            string: text,
            attributes: [
                .font: font,
                .foregroundColor: textColor,
                .paragraphStyle: style,
            ]
        )
    }

    public final class IntrinsicTextView: UITextView {
        private var lastLayoutWidth: CGFloat = -1

        override public var intrinsicContentSize: CGSize {
            let fixedWidth = bounds.width > 20 ? bounds.width : (UIScreen.main.bounds.width - 68)
            let fit = sizeThatFits(CGSize(width: fixedWidth, height: .greatestFiniteMagnitude))
            return CGSize(width: UIView.noIntrinsicMetric, height: ceil(fit.height))
        }

        override public func layoutSubviews() {
            super.layoutSubviews()
            if abs(bounds.width - lastLayoutWidth) > 0.5 {
                lastLayoutWidth = bounds.width
                invalidateIntrinsicContentSize()
            }
        }
    }

    public final class Coordinator: NSObject, UITextViewDelegate {
        var parent: SelectableQuoteTextView

        init(parent: SelectableQuoteTextView) {
            self.parent = parent
        }

        public func textViewDidChangeSelection(_ textView: UITextView) {
            let range = textView.selectedRange
            guard range.length > 0,
                  let nsText = textView.text as NSString?,
                  range.location + range.length <= nsText.length
            else {
                parent.onSelectionDraftChange(nil)
                return
            }
            let snippet = nsText.substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !snippet.isEmpty else {
                parent.onSelectionDraftChange(nil)
                return
            }
            parent.onSelectionDraftChange(
                QuoteReplyItem(
                    sourceLabel: parent.sourceLabel,
                    messageId: parent.messageId,
                    selectedText: snippet
                )
            )
        }

        public func textView(
            _ textView: UITextView,
            editMenuForTextIn range: NSRange,
            suggestedActions: [UIMenuElement]
        ) -> UIMenu? {
            guard range.length > 0,
                  let nsText = textView.text as NSString?,
                  range.location + range.length <= nsText.length
            else {
                return NativeEditMenuBridge.makeMenu(children: suggestedActions)
            }
            let snippet = nsText.substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !snippet.isEmpty else {
                return NativeEditMenuBridge.makeMenu(children: suggestedActions)
            }

            guard let quoteAction = NativeEditMenuBridge.makeAction(
                title: "引用回复",
                systemImage: "arrowshape.turn.up.left.fill",
                handler: { [weak self, weak textView] in
                    guard let self else { return }
                    let item = QuoteReplyItem(
                        sourceLabel: self.parent.sourceLabel,
                        messageId: self.parent.messageId,
                        selectedText: snippet
                    )
                    textView?.selectedRange = NSRange(location: 0, length: 0)
                    self.parent.onQuoteReply(item)
                }
            ) else {
                return NativeEditMenuBridge.makeMenu(children: suggestedActions)
            }

            return NativeEditMenuBridge.makeMenu(children: [quoteAction] + suggestedActions)
        }
    }
}

/// Renders structured Markdown prose and fenced code cards while keeping silky-smooth
/// partial-text selection + `引用回复` inside both prose paragraphs and code blocks.
public struct RichMessageBodyView: View {
    public let text: String
    public let sourceLabel: String
    public let messageId: String
    public let onQuoteReply: (QuoteReplyItem) -> Void
    public let onSelectionDraftChange: (QuoteReplyItem?) -> Void

    @State private var copiedBlockId: String?

    public init(
        text: String,
        sourceLabel: String,
        messageId: String,
        onQuoteReply: @escaping (QuoteReplyItem) -> Void,
        onSelectionDraftChange: @escaping (QuoteReplyItem?) -> Void
    ) {
        self.text = text
        self.sourceLabel = sourceLabel
        self.messageId = messageId
        self.onQuoteReply = onQuoteReply
        self.onSelectionDraftChange = onSelectionDraftChange
    }

    public var body: some View {
        let blocks = MarkdownBlockParser.parse(text, messageId: messageId)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(blocks) { block in
                switch block {
                case let .prose(id, content):
                    SelectableQuoteTextView(
                        text: content,
                        sourceLabel: sourceLabel,
                        messageId: id,
                        isMonospace: false,
                        textColor: UIColor(white: 0.95, alpha: 1.0),
                        onQuoteReply: onQuoteReply,
                        onSelectionDraftChange: onSelectionDraftChange
                    )

                case let .codeBlock(id, language, code):
                    codeBlockCard(id: id, language: language, code: code)
                }
            }
        }
    }

    @ViewBuilder
    private func codeBlockCard(id: String, language: String, code: String) -> some View {
        let langBadge = language.isEmpty ? "code" : language.lowercased()
        let codeSourceLabel = "\(sourceLabel) (\(langBadge))"
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Text(langBadge)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Color.cyan.opacity(0.9))
                Spacer()
                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    onQuoteReply(
                        QuoteReplyItem(
                            sourceLabel: codeSourceLabel,
                            messageId: "\(messageId):\(id)",
                            selectedText: "```\(language)\n\(code)\n```"
                        )
                    )
                } label: {
                    Label("引用代码", systemImage: "arrowshape.turn.up.left")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Color.cyan)
                }
                .buttonStyle(.plain)

                Button {
                    UIPasteboard.general.string = code
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    copiedBlockId = id
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        if copiedBlockId == id { copiedBlockId = nil }
                    }
                } label: {
                    Label(
                        copiedBlockId == id ? "已复制" : "复制",
                        systemImage: copiedBlockId == id ? "checkmark.circle.fill" : "doc.on.doc"
                    )
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(copiedBlockId == id ? Color.green : Color(white: 0.80))
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(Color(red: 0.11, green: 0.15, blue: 0.22))

            SelectableQuoteTextView(
                text: code,
                sourceLabel: codeSourceLabel,
                messageId: "\(messageId):\(id)",
                isMonospace: true,
                textColor: UIColor(red: 0.88, green: 0.93, blue: 0.99, alpha: 1.0),
                onQuoteReply: onQuoteReply,
                onSelectionDraftChange: onSelectionDraftChange
            )
            .padding(10)
            .background(Color(red: 0.05, green: 0.07, blue: 0.11))
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(Color.cyan.opacity(0.18), lineWidth: 1)
        )
    }
}
#endif
