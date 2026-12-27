#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import ObjectiveC.runtime
import SwiftUI
import UIKit

// MARK: - Objective-C Edit Menu Bridge

/// Pure Objective-C selector bridge for UIAction & UIMenu so the binary links directly against
/// UIKitCore without requiring Xcode toolchain-specific Swift overlay stubs.
@MainActor
public enum NativeEditMenuBridge {
    private typealias ActionBlock = @convention(block) (UIAction) -> Void

    public static func makeAction(
        title: String,
        systemImage: String,
        handler: @escaping @MainActor () -> Void
    ) -> UIAction? {
        let sel = NSSelectorFromString("actionWithTitle:image:identifier:handler:")
        guard let method = class_getClassMethod(UIAction.self, sel) else { return nil }
        typealias ImpFn = @convention(c) (AnyClass, Selector, NSString, UIImage?, NSString?, ActionBlock) -> UIAction
        let imp = unsafeBitCast(method_getImplementation(method), to: ImpFn.self)
        let block: ActionBlock = { _ in
            MainActor.assumeIsolated {
                handler()
            }
        }
        return imp(UIAction.self, sel, title as NSString, UIImage(systemName: systemImage), nil, block)
    }

    public static func makeMenu(
        title: String = "",
        options: UIMenu.Options = [],
        children: [UIMenuElement]
    ) -> UIMenu? {
        let sel = NSSelectorFromString("menuWithTitle:image:identifier:options:children:")
        guard let method = class_getClassMethod(UIMenu.self, sel) else { return nil }
        typealias ImpFn = @convention(c) (AnyClass, Selector, NSString, UIImage?, NSString?, UInt, NSArray) -> UIMenu
        let imp = unsafeBitCast(method_getImplementation(method), to: ImpFn.self)
        return imp(UIMenu.self, sel, title as NSString, nil, nil, options.rawValue, children as NSArray)
    }
}

// MARK: - Adaptive Inline Markdown Renderer

public enum HubInlineMarkdown {
    private final class BoxedAttributedString: NSObject {
        let value: AttributedString
        init(_ value: AttributedString) { self.value = value }
    }

    nonisolated(unsafe) private static let swiftUIAttrCache: NSCache<NSString, BoxedAttributedString> = {
        let cache = NSCache<NSString, BoxedAttributedString>()
        cache.countLimit = 512
        cache.totalCostLimit = 4 * 1024 * 1024
        return cache
    }()

    private final class UIKitCacheKey: NSObject {
        let signature: String
        let textColor: UIColor
        let linkColor: UIColor

        init(_ signature: String, textColor: UIColor, linkColor: UIColor) {
            self.signature = signature
            self.textColor = textColor
            self.linkColor = linkColor
        }

        override var hash: Int { signature.hashValue }

        override func isEqual(_ object: Any?) -> Bool {
            guard let other = object as? UIKitCacheKey else { return false }
            return signature == other.signature && textColor == other.textColor && linkColor == other.linkColor
        }
    }

    @MainActor private static let uiKitAttrCache: NSCache<UIKitCacheKey, NSAttributedString> = {
        let cache = NSCache<UIKitCacheKey, NSAttributedString>()
        cache.countLimit = 384
        cache.totalCostLimit = 4 * 1024 * 1024
        return cache
    }()

    public static let inlineCodeTextColor = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.62, green: 0.85, blue: 1.0, alpha: 1.0)
            : UIColor(red: 0.11, green: 0.37, blue: 0.68, alpha: 1.0)
    }

    public static let inlineCodeBackgroundColor = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(white: 1.0, alpha: 0.10)
            : UIColor(white: 0.0, alpha: 0.065)
    }

    public static let defaultLinkColor = UIColor(red: 0.22, green: 0.62, blue: 0.98, alpha: 1.0)

    private static let parsingOptions = AttributedString.MarkdownParsingOptions(
        allowsExtendedAttributes: false,
        interpretedSyntax: .inlineOnlyPreservingWhitespace,
        failurePolicy: .returnPartiallyParsedIfPossible
    )

    /// Builds a UIKit NSAttributedString with adaptive dark/light colors and inline Markdown styles
    /// (**bold**, *italic*, ~~strike~~, `code`, [link](url)) suitable for UITextView selection.
    @MainActor
    public static func nsAttributedString(
        _ raw: String,
        fontSize: CGFloat = 15,
        weight: UIFont.Weight = .regular,
        textColor: UIColor = .label,
        linkColor: UIColor = defaultLinkColor,
        lineSpacing: CGFloat = 4,
        preserveLineWrapping: Bool = true,
        appearance: UIUserInterfaceStyle = .unspecified,
        cacheable: Bool = true
    ) -> NSAttributedString {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = lineSpacing
        paragraph.lineBreakMode = preserveLineWrapping ? .byWordWrapping : .byClipping

        let baseFont = UIFont.systemFont(ofSize: fontSize, weight: weight)
        guard !raw.isEmpty else {
            return NSAttributedString(
                string: "",
                attributes: [
                    .font: baseFont,
                    .foregroundColor: textColor,
                    .paragraphStyle: paragraph,
                ]
            )
        }

        let length = raw.utf16.count
        let canCache = cacheable && length <= 65_536
        let cacheKey = canCache ? UIKitCacheKey(
            "\(fontSize)|\(weight.rawValue)|\(lineSpacing)|\(preserveLineWrapping)|\(appearance.rawValue)|\(raw)",
            textColor: textColor, linkColor: linkColor
        ) : nil
        if let cacheKey, let hit = uiKitAttrCache.object(forKey: cacheKey) {
            return hit
        }

        let formulas = MarkdownFormula.inlineMatches(in: raw)
        var parseSource = raw
        var markerPrefix = "HHFORMULA"
        while !formulas.isEmpty && raw.contains(markerPrefix) { markerPrefix += "X" }
        if !formulas.isEmpty {
            let protected = NSMutableString(string: raw)
            for (index, formula) in formulas.enumerated().reversed() {
                protected.replaceCharacters(in: formula.range, with: "\(markerPrefix)\(index)END")
            }
            parseSource = protected as String
        }
        guard let parsed = try? AttributedString(markdown: parseSource, options: parsingOptions) else {
            return NSAttributedString(
                string: raw,
                attributes: [
                    .font: baseFont,
                    .foregroundColor: textColor,
                    .paragraphStyle: paragraph,
                ]
            )
        }

        let result = NSMutableAttributedString()
        let codeFont = UIFont.monospacedSystemFont(ofSize: max(fontSize - 1.5, 11.5), weight: .medium)

        for run in parsed.runs {
            let segment = String(parsed[run.range].characters)
            guard !segment.isEmpty else { continue }

            let intent = run.inlinePresentationIntent ?? []
            var attrs: [NSAttributedString.Key: Any] = [
                .paragraphStyle: paragraph,
                .foregroundColor: textColor,
            ]

            if intent.contains(.code) {
                attrs[.font] = codeFont
                attrs[.foregroundColor] = inlineCodeTextColor
                attrs[.backgroundColor] = inlineCodeBackgroundColor
            } else {
                attrs[.font] = styledSystemFont(
                    baseSize: fontSize,
                    baseWeight: weight,
                    bold: intent.contains(.stronglyEmphasized),
                    italic: intent.contains(.emphasized)
                )
            }

            if intent.contains(.strikethrough) {
                attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                attrs[.strikethroughColor] = textColor.withAlphaComponent(0.65)
                if !intent.contains(.code) {
                    attrs[.foregroundColor] = textColor.withAlphaComponent(0.72)
                }
            }

            if let url = run.link {
                attrs[.foregroundColor] = linkColor
                attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
                if isOpenableURL(url) {
                    attrs[.link] = url
                }
            }

            result.append(NSAttributedString(string: segment, attributes: attrs))
        }

        let traits = UITraitCollection(userInterfaceStyle: appearance)
        for (index, formula) in formulas.enumerated() {
            let range = (result.string as NSString).range(of: "\(markerPrefix)\(index)END")
            guard range.location != NSNotFound else { continue }
            var attributes = result.attributes(at: range.location, effectiveRange: nil)
            let color = (attributes[.foregroundColor] as? UIColor ?? textColor).resolvedColor(with: traits)
            let replacement: String
            if let (image, descent) = MarkdownMath.image(tex: formula.tex, size: fontSize, color: color, display: formula.display) {
                attributes[.attachment] = MarkdownMathAttachment(image: image, descent: descent, source: formula.source)
                replacement = "\u{FFFC}"
            } else {
                replacement = formula.source
            }
            result.replaceCharacters(in: range, with: NSAttributedString(string: replacement, attributes: attributes))
        }

        let attributed = NSAttributedString(attributedString: result)
        if let cacheKey, attributed.length > 0, formulas.isEmpty {
            uiKitAttrCache.setObject(attributed, forKey: cacheKey, cost: length * 8)
        }
        return attributed
    }

    /// Builds a lightweight SwiftUI AttributedString for non-UITextView surfaces (headings, tables, previews, KB docs).
    public static func attributedString(
        _ raw: String,
        fontSize: CGFloat = 15,
        weight: Font.Weight = .regular,
        cacheable: Bool = true
    ) -> AttributedString {
        guard !raw.isEmpty else { return AttributedString("") }
        let length = raw.utf16.count
        let cacheKey: NSString? = cacheable && length <= 65_536 ? "\(fontSize)|\(weight)|\(raw)" as NSString : nil
        if let cacheKey, let hit = swiftUIAttrCache.object(forKey: cacheKey) { return hit.value }
        guard var parsed = try? AttributedString(markdown: raw, options: parsingOptions) else {
            return AttributedString(raw)
        }

        let codeFont = Font.system(size: max(fontSize - 1.5, 11.5), weight: .medium, design: .monospaced)
        let swiftUICodeColor = Color(uiColor: inlineCodeTextColor)
        let swiftUICodeBg = Color(uiColor: inlineCodeBackgroundColor)

        for run in parsed.runs {
            let range = run.range
            let intent = run.inlinePresentationIntent ?? []

            if intent.contains(.code) {
                parsed[range].font = codeFont
                parsed[range].foregroundColor = swiftUICodeColor
                parsed[range].backgroundColor = swiftUICodeBg
            } else {
                let isBold = intent.contains(.stronglyEmphasized)
                let isItalic = intent.contains(.emphasized)
                let resolvedWeight: Font.Weight = isBold ? .bold : weight
                var runFont = Font.system(size: fontSize, weight: resolvedWeight)
                if isItalic {
                    runFont = runFont.italic()
                }
                parsed[range].font = runFont
            }

            if intent.contains(.strikethrough) {
                parsed[range].strikethroughStyle = .single
            }

            if let url = run.link {
                parsed[range].foregroundColor = HubTheme.accent
                parsed[range].underlineStyle = .single
                if !isOpenableURL(url) {
                    parsed[range].link = nil
                }
            }
        }

        if let cacheKey {
            swiftUIAttrCache.setObject(BoxedAttributedString(parsed), forKey: cacheKey,
                                       cost: length * 4 + parsed.runs.count * 64)
        }
        return parsed
    }

    private static func styledSystemFont(
        baseSize: CGFloat,
        baseWeight: UIFont.Weight,
        bold: Bool,
        italic: Bool
    ) -> UIFont {
        let effectiveWeight: UIFont.Weight = bold ? (baseWeight == .heavy ? .heavy : .bold) : baseWeight
        let base = UIFont.systemFont(ofSize: baseSize, weight: effectiveWeight)
        guard bold || italic else { return base }

        var traits = base.fontDescriptor.symbolicTraits
        if bold { traits.insert(.traitBold) }
        if italic { traits.insert(.traitItalic) }
        if let descriptor = base.fontDescriptor.withSymbolicTraits(traits) {
            return UIFont(descriptor: descriptor, size: baseSize)
        }
        if italic {
            return UIFont.italicSystemFont(ofSize: baseSize)
        }
        return base
    }

    private static func isOpenableURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return scheme == "http" || scheme == "https" || scheme == "mailto" || scheme == "tel"
    }
}

// MARK: - Selectable Partial-Quote UITextView Wrapper

/// Read-only UIKit text with the system selection handles and an optional quote action.
public struct SelectableQuoteTextView: UIViewRepresentable {
    public let text: String
    public let sourceLabel: String
    public let messageId: String
    public let isMonospace: Bool
    public let renderInlineMarkdown: Bool
    public let fontSize: CGFloat?
    public let fontWeight: UIFont.Weight
    public let textColor: UIColor
    public let linkColor: UIColor
    public let lineSpacing: CGFloat
    public let preserveHorizontalScrollWidth: Bool
    public let enableQuoteAction: Bool
    public let onQuoteReply: (QuoteReplyItem) -> Void
    public let onSelectionDraftChange: (QuoteReplyItem?) -> Void

    @Environment(\.colorScheme) private var colorScheme

    public init(
        text: String,
        sourceLabel: String = "消息片段",
        messageId: String = "",
        isMonospace: Bool = false,
        renderInlineMarkdown: Bool = true,
        fontSize: CGFloat? = nil,
        fontWeight: UIFont.Weight = .regular,
        textColor: UIColor = .label,
        linkColor: UIColor = HubInlineMarkdown.defaultLinkColor,
        lineSpacing: CGFloat = 4,
        preserveHorizontalScrollWidth: Bool = false,
        enableQuoteAction: Bool = true,
        onQuoteReply: @escaping (QuoteReplyItem) -> Void = { _ in },
        onSelectionDraftChange: @escaping (QuoteReplyItem?) -> Void = { _ in }
    ) {
        self.text = text
        self.sourceLabel = sourceLabel
        self.messageId = messageId
        self.isMonospace = isMonospace
        self.renderInlineMarkdown = renderInlineMarkdown
        self.fontSize = fontSize
        self.fontWeight = fontWeight
        self.textColor = textColor
        self.linkColor = linkColor
        self.lineSpacing = lineSpacing
        self.preserveHorizontalScrollWidth = preserveHorizontalScrollWidth
        self.enableQuoteAction = enableQuoteAction
        self.onQuoteReply = onQuoteReply
        self.onSelectionDraftChange = onSelectionDraftChange
    }

    public init(
        text: String,
        sourceLabel: String = "消息片段",
        messageId: String = "",
        isMonospace: Bool = false,
        renderInlineMarkdown: Bool = true,
        fontSize: CGFloat? = nil,
        fontWeight: UIFont.Weight = .regular,
        textColor: UIColor = .label,
        linkColor: UIColor = HubInlineMarkdown.defaultLinkColor,
        lineSpacing: CGFloat = 4,
        preserveHorizontalScrollWidth: Bool = false,
        enableQuoteAction: Bool = true,
        onQuoteReply: @escaping (QuoteReplyItem) -> Void = { _ in },
        onSelectionChanged: @escaping (QuoteReplyItem?) -> Void
    ) {
        self.init(
            text: text,
            sourceLabel: sourceLabel,
            messageId: messageId,
            isMonospace: isMonospace,
            renderInlineMarkdown: renderInlineMarkdown,
            fontSize: fontSize,
            fontWeight: fontWeight,
            textColor: textColor,
            linkColor: linkColor,
            lineSpacing: lineSpacing,
            preserveHorizontalScrollWidth: preserveHorizontalScrollWidth,
            enableQuoteAction: enableQuoteAction,
            onQuoteReply: onQuoteReply,
            onSelectionDraftChange: onSelectionChanged
        )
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
        tv.dataDetectorTypes = isMonospace ? [] : [.link]
        tv.delegate = context.coordinator
        tv.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        tv.setContentHuggingPriority(.required, for: .vertical)
        tv.installPointerFocus()
        configureWrapping(on: tv)
        applyContent(to: tv)
        context.coordinator.lastSignature = currentSignature
        return tv
    }

    public func updateUIView(_ uiView: IntrinsicTextView, context: Context) {
        context.coordinator.parent = self
        let signature = currentSignature
        if signature != context.coordinator.lastSignature {
            let previous = context.coordinator.lastSignature
            let priorRange = uiView.selectedRange
            let priorText = uiView.text ?? ""
            context.coordinator.isApplyingContent = true
            configureWrapping(on: uiView)
            if previous?.messageId != signature.messageId {
                uiView.attributedText = attributedContent()
                uiView.selectedRange = NSRange(location: 0, length: 0)
                uiView.resetKeyboardSelection()
            } else {
                let content = attributedContent()
                let candidate = HubQuoteSelection.retainedRange(priorRange, from: priorText, to: content.string)
                let retained = candidate.flatMap { range in
                    MarkdownMath.selectedSource(in: uiView.attributedText, range: range)
                        == MarkdownMath.selectedSource(in: content, range: range) ? range : nil
                }
                uiView.updateContent(content, retaining: retained)
            }
            context.coordinator.isApplyingContent = false
            context.coordinator.lastSignature = signature
            uiView.invalidateIntrinsicContentSize()
            if priorRange.length > 0 {
                let coordinator = context.coordinator
                Task { @MainActor [weak uiView, weak coordinator] in
                    guard let uiView else { return }
                    coordinator?.textViewDidChangeSelection(uiView)
                }
            }        }
    }

    public func sizeThatFits(_ proposal: ProposedViewSize, uiView: IntrinsicTextView, context: Context) -> CGSize? {
        if preserveHorizontalScrollWidth {
            let natural = uiView.sizeThatFits(
                CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
            )
            return CGSize(width: max(ceil(natural.width), 1), height: max(ceil(natural.height), 1))
        }

        if let proposedWidth = proposal.width, proposedWidth.isFinite, proposedWidth > 0 {
            uiView.preferredMaxLayoutWidth = proposedWidth
            let fitted = uiView.sizeThatFits(CGSize(width: proposedWidth, height: CGFloat.greatestFiniteMagnitude))
            let compactWidth = min(proposedWidth, max(ceil(fitted.width) + 1, 1))
            if compactWidth < proposedWidth - 1 {
                let verify = uiView.sizeThatFits(CGSize(width: compactWidth, height: CGFloat.greatestFiniteMagnitude))
                if verify.height <= fitted.height + 0.5 {
                    return CGSize(width: compactWidth, height: max(ceil(verify.height), 1))
                }
            }
            return CGSize(width: proposedWidth, height: max(ceil(fitted.height), 1))
        }

        let natural = uiView.sizeThatFits(
            CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        )
        return CGSize(width: max(ceil(natural.width), 1), height: max(ceil(natural.height), 1))
    }

    private var resolvedFontSize: CGFloat {
        fontSize ?? (isMonospace ? 13.0 : 15.0)
    }

    private var currentSignature: ContentSignature {
        ContentSignature(
            messageId: messageId,
            text: text,
            isMonospace: isMonospace,
            renderInlineMarkdown: renderInlineMarkdown,
            fontSize: resolvedFontSize,
            fontWeightRaw: fontWeight.rawValue,
            lineSpacing: lineSpacing,
            preserveHorizontalScrollWidth: preserveHorizontalScrollWidth,
            colorScheme: colorScheme,
            textColor: textColor,
            linkColor: linkColor
        )
    }

    private func configureWrapping(on tv: IntrinsicTextView) {
        tv.disablesWrapping = preserveHorizontalScrollWidth
        tv.dataDetectorTypes = isMonospace ? [] : [.link]
        tv.linkTextAttributes = [
            .foregroundColor: linkColor,
            .underlineStyle: NSUnderlineStyle.single.rawValue,
        ]
        if preserveHorizontalScrollWidth {
            tv.textContainer.widthTracksTextView = false
            tv.textContainer.size = CGSize(
                width: CGFloat.greatestFiniteMagnitude,
                height: CGFloat.greatestFiniteMagnitude
            )
            tv.textContainer.lineBreakMode = .byClipping
        } else {
            tv.textContainer.widthTracksTextView = true
            tv.textContainer.lineBreakMode = .byWordWrapping
        }
    }

    private func applyContent(to tv: UITextView) {
        tv.attributedText = attributedContent()
    }

    private func attributedContent() -> NSAttributedString {
        if isMonospace || !renderInlineMarkdown {
            let font: UIFont = isMonospace
                ? .monospacedSystemFont(ofSize: resolvedFontSize, weight: fontWeight)
                : .systemFont(ofSize: resolvedFontSize, weight: fontWeight)
            let style = NSMutableParagraphStyle()
            style.lineSpacing = lineSpacing
            style.lineBreakMode = preserveHorizontalScrollWidth ? .byClipping : .byWordWrapping
            let displayText = text.isEmpty ? " " : text
            return NSAttributedString(
                string: displayText,
                attributes: [
                    .font: font,
                    .foregroundColor: textColor,
                    .paragraphStyle: style,
                ]
            )
        } else {
            return HubInlineMarkdown.nsAttributedString(
                text,
                fontSize: resolvedFontSize,
                weight: fontWeight,
                textColor: textColor,
                linkColor: linkColor,
                lineSpacing: lineSpacing,
                preserveLineWrapping: !preserveHorizontalScrollWidth,
                appearance: colorScheme == .dark ? .dark : .light
            )
        }
    }

    public struct ContentSignature: Equatable {
        let messageId: String
        let text: String
        let isMonospace: Bool
        let renderInlineMarkdown: Bool
        let fontSize: CGFloat
        let fontWeightRaw: CGFloat
        let lineSpacing: CGFloat
        let preserveHorizontalScrollWidth: Bool
        let colorScheme: ColorScheme
        let textColor: UIColor
        let linkColor: UIColor
    }

    public final class IntrinsicTextView: UITextView, UIGestureRecognizerDelegate {
        public override func copy(_ sender: Any?) {
            if let text = attributedText,
               HubQuoteSelection.snippet(in: text.string, range: selectedRange)?.contains("\u{FFFC}") == true,
               let source = MarkdownMath.selectedSource(in: text, range: selectedRange) {
                UIPasteboard.general.string = source
            } else {
                super.copy(sender)
            }
        }
        public var preferredMaxLayoutWidth: CGFloat = 0
        public var disablesWrapping: Bool = false
        private var lastLayoutWidth: CGFloat = -1
        private var keyboardAnchor: Int?
        private var keyboardHead: Int?
        private var lastKeyboardRange: NSRange?
        private var pointerCaret: Int?

        override public var canBecomeFirstResponder: Bool { isSelectable }

        func resetKeyboardSelection() {
            keyboardAnchor = nil
            keyboardHead = nil
            lastKeyboardRange = nil
            pointerCaret = nil
        }

        func installPointerFocus() {
            let click = UITapGestureRecognizer(target: self, action: #selector(focusFromPointer(_:)))
            click.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirectPointer.rawValue)]
            click.cancelsTouchesInView = false
            click.delaysTouchesBegan = false
            click.delaysTouchesEnded = false
            click.delegate = self
            addGestureRecognizer(click)
        }

        public func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                                      shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            true
        }

        @objc private func focusFromPointer(_ click: UITapGestureRecognizer) {
            guard let caret = closestPosition(to: click.location(in: self)) else { return }
            resetKeyboardSelection()
            pointerCaret = offset(from: beginningOfDocument, to: caret)
            becomeFirstResponder()
        }

        override public func resignFirstResponder() -> Bool {
            let resigned = super.resignFirstResponder()
            if resigned { resetKeyboardSelection() }
            return resigned
        }

        func updateContent(_ content: NSAttributedString, retaining range: NSRange?) {
            let length = textStorage.length
            if length > 0, length < content.length,
               textStorage.isEqual(to: content.attributedSubstring(from: NSRange(location: 0, length: length))) {
                textStorage.append(content.attributedSubstring(from: NSRange(location: length, length: content.length - length)))
            } else if !textStorage.isEqual(to: content) {
                attributedText = content
            }
            let next = range ?? NSRange(location: 0, length: 0)
            if selectedRange != next { selectedRange = next }
            if range == nil { resetKeyboardSelection() }
        }

        override public var keyCommands: [UIKeyCommand]? {
            guard isFirstResponder else { return super.keyCommands }
            let selectionCommands = [UIKeyCommand.inputLeftArrow, UIKeyCommand.inputRightArrow,
                                     UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow].flatMap { input in
                let modifiers: [UIKeyModifierFlags] = [.shift, [.shift, .alternate], [.shift, .command]]
                return modifiers.map { flags in
                    let command = UIKeyCommand(input: input, modifierFlags: flags, action: #selector(extendKeyboardSelection(_:)))
                    command.wantsPriorityOverSystemBehavior = true
                    command.allowsAutomaticMirroring = false
                    return command
                }
            }
            return selectionCommands + (super.keyCommands ?? [])
        }

        @objc private func extendKeyboardSelection(_ command: UIKeyCommand) {
            guard isFirstResponder, let range = selectedTextRange else { return }
            let direction: UITextLayoutDirection
            switch command.input {
            case UIKeyCommand.inputLeftArrow: direction = .left
            case UIKeyCommand.inputRightArrow: direction = .right
            case UIKeyCommand.inputUpArrow: direction = .up
            case UIKeyCommand.inputDownArrow: direction = .down
            default: return
            }
            let forward = direction == .right || direction == .down
            let existing = selectedRange
            let clickedOffset = existing.length == 0 ? pointerCaret : nil
            pointerCaret = nil
            let anchor = (lastKeyboardRange == existing ? keyboardAnchor : nil)
                ?? clickedOffset
                ?? offset(from: beginningOfDocument, to: forward ? range.start : range.end)
            let headOffset = (lastKeyboardRange == existing ? keyboardHead : nil)
                ?? clickedOffset
                ?? offset(from: beginningOfDocument, to: forward ? range.end : range.start)
            guard let head = position(from: beginningOfDocument, offset: headOffset) else { return }

            let granularity: UITextGranularity? = if command.modifierFlags.contains(.command) {
                direction == .up || direction == .down ? .document : .line
            } else if command.modifierFlags.contains(.alternate) {
                direction == .up || direction == .down ? .paragraph : .word
            } else {
                nil
            }
            let next = granularity.flatMap { tokenizer.position(from: head, toBoundary: $0, inDirection: UITextDirection(rawValue: direction.rawValue)) }
                ?? position(from: head, in: direction, offset: 1)
            guard let next else { return }
            let offset = offset(from: beginningOfDocument, to: next)
            let selection = NSRange(location: min(anchor, offset), length: abs(offset - anchor))
            keyboardAnchor = anchor
            keyboardHead = offset
            lastKeyboardRange = selection
            selectedRange = selection
        }

        override public var intrinsicContentSize: CGSize {
            if disablesWrapping {
                let fit = sizeThatFits(
                    CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
                )
                return CGSize(width: max(ceil(fit.width), 1), height: max(ceil(fit.height), 1))
            }

            let targetWidth: CGFloat
            if bounds.width > 20 {
                targetWidth = bounds.width
            } else if preferredMaxLayoutWidth > 20 {
                targetWidth = preferredMaxLayoutWidth
            } else if let superWidth = superview?.bounds.width, superWidth > 20 {
                targetWidth = superWidth
            } else if let windowWidth = window?.bounds.width, windowWidth > 40 {
                targetWidth = windowWidth - 48
            } else {
                targetWidth = 320
            }

            let fit = sizeThatFits(CGSize(width: targetWidth, height: CGFloat.greatestFiniteMagnitude))
            return CGSize(width: UIView.noIntrinsicMetric, height: max(ceil(fit.height), 1))
        }

        override public func layoutSubviews() {
            super.layoutSubviews()
            guard !disablesWrapping else { return }
            let width = bounds.width
            guard width > 20 else { return }
            if preferredMaxLayoutWidth > 20 && abs(width - preferredMaxLayoutWidth) <= 1.0 {
                lastLayoutWidth = width
                return
            }
            if abs(width - lastLayoutWidth) > 0.5 {
                lastLayoutWidth = width
                preferredMaxLayoutWidth = width
                DispatchQueue.main.async { [weak self] in
                    self?.invalidateIntrinsicContentSize()
                }
            }
        }
    }

    @MainActor
    public final class Coordinator: NSObject, UITextViewDelegate {
        var parent: SelectableQuoteTextView
        var lastSignature: ContentSignature?
        var isApplyingContent = false
        private var lastSnippet: String?

        init(parent: SelectableQuoteTextView) {
            self.parent = parent
        }

        public func textViewDidChangeSelection(_ textView: UITextView) {
            guard !isApplyingContent else { return }
            let snippet = MarkdownMath.selectedSource(in: textView.attributedText, range: textView.selectedRange)
            guard snippet != lastSnippet else { return }
            lastSnippet = snippet
            parent.onSelectionDraftChange(snippet.map {
                QuoteReplyItem(sourceLabel: parent.sourceLabel, messageId: parent.messageId, selectedText: $0)
            })
        }

        public func textView(
            _ textView: UITextView,
            editMenuForTextIn range: NSRange,
            suggestedActions: [UIMenuElement]
        ) -> UIMenu? {
            guard parent.enableQuoteAction,
                  let snippet = MarkdownMath.selectedSource(in: textView.attributedText, range: range) else { return nil }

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
                    if let view = textView {
                        view.selectedRange = NSRange(location: NSMaxRange(view.selectedRange), length: 0)
                        view.resignFirstResponder()
                    }
                    self.parent.onQuoteReply(item)
                }
            ) else {
                return nil
            }

            return NativeEditMenuBridge.makeMenu(children: suggestedActions + [quoteAction])
        }
    }
}

// MARK: - Rich Native Markdown View

public typealias RichMessageBodyView = RichMarkdownView

/// Flagship native Markdown renderer supporting headings, inline-styled paragraphs with partial
/// quote selection, non-wrapping horizontal code blocks, nested/task bullet lists, ordered lists,
/// blockquotes, horizontally scrollable GFM tables, thematic breaks, and authenticated remote images.
public struct RichMarkdownView: View {
    private struct BlockRequest: Equatable, Sendable {
        let text: String
        let messageId: String
        let groupParagraphs: Bool
        let isStreaming: Bool

        var needsBackgroundParsing: Bool { text.utf16.count > 4_096 }
        var styleKey: String { groupParagraphs ? "q" : "p" }
        var cacheKey: NSString { "\(styleKey)\0\(messageId)\0\(text)" as NSString }

        func extends(_ previous: BlockRequest) -> Bool {
            isStreaming && previous.isStreaming && previous.messageId == messageId &&
                previous.groupParagraphs == groupParagraphs && text.hasPrefix(previous.text)
        }
    }

    private struct PreparedMessage: Sendable {
        let request: BlockRequest
        let blocks: [MarkdownBlock]
    }

    private final class BoxedBlocks: NSObject {
        let blocks: [MarkdownBlock]
        init(_ blocks: [MarkdownBlock]) {
            self.blocks = blocks
        }
    }

    nonisolated(unsafe) private static let parsedBlocksCache: NSCache<NSString, BoxedBlocks> = {
        let cache = NSCache<NSString, BoxedBlocks>()
        cache.countLimit = 384
        cache.totalCostLimit = 8 * 1024 * 1024
        return cache
    }()

    private nonisolated static func parseBlocks(for request: BlockRequest) -> [MarkdownBlock] {
        guard !Task.isCancelled, !request.text.isEmpty else { return [] }
        if !request.isStreaming, let hit = parsedBlocksCache.object(forKey: request.cacheKey) {
            return hit.blocks
        }
        let blocks = MarkdownBlockParser.parse(request.text, messageId: request.messageId)
        let result = request.groupParagraphs ? MarkdownBlock.groupingAdjacentParagraphs(blocks) : blocks
        let length = request.text.utf16.count
        if !request.isStreaming, length <= 65_536, !Task.isCancelled {
            parsedBlocksCache.setObject(BoxedBlocks(result), forKey: request.cacheKey,
                                        cost: length * 6 + result.count * 64)
        }
        return result
    }

    public let text: String
    public let sourceLabel: String
    public let messageId: String
    public let allowPartialQuote: Bool
    public let isStreaming: Bool
    public let textColor: UIColor
    public let loadImage: (@Sendable (String) async -> Data?)?
    public let onQuoteReply: ((QuoteReplyItem) -> Void)?
    public let onSelectionDraftChange: ((QuoteReplyItem?) -> Void)?

    @State private var copiedBlockId: String?
    @State private var preparedMessage: PreparedMessage?
    @Environment(\.colorScheme) private var colorScheme

    public init(
        text: String,
        sourceLabel: String = "消息片段",
        messageId: String = "m",
        allowPartialQuote: Bool = true,
        isStreaming: Bool = false,
        textColor: UIColor = .label,
        loadImage: (@Sendable (String) async -> Data?)? = nil,
        onQuoteReply: ((QuoteReplyItem) -> Void)? = nil,
        onSelectionDraftChange: ((QuoteReplyItem?) -> Void)? = nil
    ) {
        self.text = text
        self.sourceLabel = sourceLabel
        self.messageId = messageId
        self.allowPartialQuote = allowPartialQuote
        self.isStreaming = isStreaming
        self.textColor = textColor
        self.loadImage = loadImage
        self.onQuoteReply = onQuoteReply
        self.onSelectionDraftChange = onSelectionDraftChange
    }

    public init(
        text: String,
        sourceLabel: String = "消息片段",
        messageId: String = "m",
        allowPartialQuote: Bool = true,
        textColor: UIColor = .label,
        loadImage: (@Sendable (String) async -> Data?)? = nil,
        onQuoteReply: ((QuoteReplyItem) -> Void)? = nil,
        onSelectionChanged: @escaping (QuoteReplyItem?) -> Void
    ) {
        self.init(
            text: text,
            sourceLabel: sourceLabel,
            messageId: messageId,
            allowPartialQuote: allowPartialQuote,
            textColor: textColor,
            loadImage: loadImage,
            onQuoteReply: onQuoteReply,
            onSelectionDraftChange: onSelectionChanged
        )
    }

    public var body: some View {
        let request = BlockRequest(text: text, messageId: messageId,
                                   groupParagraphs: allowPartialQuote, isStreaming: isStreaming)
        let blocks = renderedBlocks(for: request)
        Group {
            if blocks.isEmpty, request.needsBackgroundParsing, preparedMessage?.request != request {
                ProgressView()
                    .controlSize(.mini)
                    .accessibilityLabel("正在排版消息")
                    .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
            } else if !blocks.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(blocks.enumerated()), id: \.element.id) { index, block in
                        blockView(block, isFirst: index == 0)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .task(id: request) {
            guard request.needsBackgroundParsing, preparedMessage?.request != request else { return }
            let worker = Task.detached(priority: .userInitiated) { Self.parseBlocks(for: request) }
            let blocks = await withTaskCancellationHandler {
                await worker.value
            } onCancel: {
                worker.cancel()
            }
            guard !Task.isCancelled else { return }
            preparedMessage = PreparedMessage(request: request, blocks: blocks)
        }
    }

    private func renderedBlocks(for request: BlockRequest) -> [MarkdownBlock] {
        if let preparedMessage, preparedMessage.request == request { return preparedMessage.blocks }
        if request.needsBackgroundParsing {
            if !request.isStreaming, let hit = Self.parsedBlocksCache.object(forKey: request.cacheKey) {
                return hit.blocks
            }
            if let preparedMessage, request.extends(preparedMessage.request) { return preparedMessage.blocks }
            return []
        }
        return Self.parseBlocks(for: request)
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock, isFirst: Bool) -> some View {
        switch block.kind {
        case let .heading(level, content):
            headingView(level: level, content: content, blockId: block.id, isFirst: isFirst)

        case let .paragraph(content):
            inlineTextBlock(content, blockId: block.id, fontSize: 15, textColor: textColor)

        case let .displayMath(tex):
            displayMath(tex, original: block.rawText, blockId: block.id)

        case let .codeBlock(language, code):
            if let tex = MarkdownMath.fencedFormula(language: language, code: code) {
                displayMath(tex, original: block.rawText, blockId: block.id)
            } else {
                codeBlockCard(id: block.id, language: language, code: code)
            }

        case let .bulletList(items):
            bulletListView(items: items, blockId: block.id)

        case let .orderedList(items):
            orderedListView(items: items, blockId: block.id)

        case let .blockquote(lines):
            blockquoteView(lines: lines, blockId: block.id)

        case let .table(headers, rows):
            MarkdownTableView(headers: headers, rows: rows)

        case .thematicBreak:
            Divider()
                .overlay(HubTheme.border)
                .padding(.vertical, 4)

        case let .image(alt, url):
            VStack(alignment: .leading, spacing: 5) {
                HubRemoteImageView(
                    url: url,
                    alt: alt,
                    maxHeight: 260,
                    cornerRadius: 10,
                    contentMode: .fit,
                    enableLightbox: true,
                    loadImage: loadImage
                )
                if !alt.isEmpty {
                    Text(alt)
                        .font(.system(size: 12))
                        .foregroundStyle(HubTheme.textSecondary)
                }
            }
        }
    }

    @ViewBuilder
    private func headingView(level: Int, content: String, blockId: String, isFirst: Bool) -> some View {
        let clampedLevel = max(1, min(level, 6))
        let size: CGFloat = switch clampedLevel {
        case 1: 20
        case 2: 18
        case 3: 16
        default: 15
        }
        let topPad: CGFloat = isFirst ? 0 : (clampedLevel <= 2 ? 6 : 3)
        let headingColor: UIColor = clampedLevel <= 4 ? textColor : .secondaryLabel

        inlineTextBlock(content, blockId: blockId, fontSize: size, textColor: headingColor,
                        emphasized: clampedLevel <= 2 ? .bold : .semibold)
        .padding(.top, topPad)
    }

    @ViewBuilder
    private func displayMath(_ tex: String, original: String, blockId: String) -> some View {
        let color = textColor.resolvedColor(with: UITraitCollection(userInterfaceStyle: colorScheme == .dark ? .dark : .light))
        if let (image, _) = MarkdownMath.image(tex: tex, size: 17, color: color, display: true) {
            ScrollView(.horizontal) {
                Image(uiImage: image)
                    .accessibilityLabel(Text(verbatim: tex))
                    .padding(.vertical, 5)
                    .padding(.horizontal, 2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contextMenu {
                Button("复制 LaTeX", systemImage: "doc.on.doc") { UIPasteboard.general.string = original }
                if let onQuoteReply {
                    Button("引用公式", systemImage: "quote.bubble") {
                        onQuoteReply(QuoteReplyItem(sourceLabel: sourceLabel, messageId: blockId, selectedText: original))
                    }
                }
            }
        } else {
            Text(verbatim: original)
                .foregroundStyle(Color(uiColor: textColor))
                .textSelection(.enabled)
        }
    }

    @ViewBuilder
    private func inlineTextBlock(
        _ content: String,
        blockId: String,
        fontSize: CGFloat,
        textColor: UIColor,
        lineSpacing: CGFloat = 4,
        emphasized: UIFont.Weight = .regular
    ) -> some View {
        if allowPartialQuote || !MarkdownFormula.inlineMatches(in: content).isEmpty {
            SelectableQuoteTextView(
                text: content,
                sourceLabel: sourceLabel,
                messageId: blockId,
                isMonospace: false,
                renderInlineMarkdown: true,
                fontSize: fontSize,
                fontWeight: emphasized,
                textColor: textColor,
                lineSpacing: lineSpacing,
                enableQuoteAction: onQuoteReply != nil,
                onQuoteReply: onQuoteReply ?? { _ in },
                onSelectionDraftChange: onSelectionDraftChange ?? { _ in }
            )
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            Text(HubInlineMarkdown.attributedString(content, fontSize: fontSize,
                                                    weight: emphasized == .regular ? .regular : emphasized == .bold ? .bold : .semibold))
                .foregroundStyle(Color(uiColor: textColor))
                .lineSpacing(lineSpacing)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private func codeBlockCard(id: String, language: String, code: String) -> some View {
        let langBadge = language.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "code"
            : language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let codeSourceLabel = "\(sourceLabel) (\(langBadge))"
        let isCopied = copiedBlockId == id

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Text(langBadge)
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Color(red: 0.62, green: 0.84, blue: 1.0))
                    .lineLimit(1)

                Spacer(minLength: 8)

                if let onQuoteReply {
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
                        Label("引用", systemImage: "arrowshape.turn.up.left")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(HubTheme.accent)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Capsule().fill(HubTheme.accent.opacity(0.14)))
                    }
                    .buttonStyle(.plain)
                }

                Button {
                    UIPasteboard.general.string = code
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    copiedBlockId = id
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        if copiedBlockId == id {
                            copiedBlockId = nil
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isCopied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 10.5, weight: .semibold))
                        Text(isCopied ? "已复制 ✓" : "复制")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .foregroundStyle(isCopied ? HubTheme.ok : Color(white: 0.84))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                        Capsule().fill(isCopied ? HubTheme.ok.opacity(0.16) : Color.white.opacity(0.08))
                    )
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 7)
            .background(Color(red: 0.098, green: 0.118, blue: 0.168))

            ScrollView(.horizontal, showsIndicators: true) {
                Group {
                    if allowPartialQuote {
                        SelectableQuoteTextView(
                            text: code,
                            sourceLabel: codeSourceLabel,
                            messageId: "\(messageId):\(id)",
                            isMonospace: true,
                            renderInlineMarkdown: false,
                            fontSize: 13,
                            textColor: UIColor(red: 0.89, green: 0.93, blue: 0.98, alpha: 1.0),
                            lineSpacing: 3.5,
                            preserveHorizontalScrollWidth: true,
                            enableQuoteAction: onQuoteReply != nil,
                            onQuoteReply: onQuoteReply ?? { _ in },
                            onSelectionDraftChange: onSelectionDraftChange ?? { _ in }
                        )
                    } else {
                        Text(code.isEmpty ? " " : code)
                            .font(.system(size: 13, weight: .regular, design: .monospaced))
                            .foregroundStyle(Color(red: 0.89, green: 0.93, blue: 0.98))
                            .lineSpacing(3.5)
                            .fixedSize(horizontal: true, vertical: true)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
            .background(HubTheme.codeBackground)
        }
        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .stroke(HubTheme.border, lineWidth: 1)
        )
    }

    @ViewBuilder
    private func bulletListView(items: [MarkdownListItem], blockId: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(items) { item in
                let indentWidth = CGFloat(min(max(item.indent, 0), 6)) * 14
                HStack(alignment: .top, spacing: 8) {
                    if let checked = item.checked {
                        Image(systemName: checked ? "checkmark.square.fill" : "square")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(checked ? HubTheme.ok : HubTheme.textTertiary)
                            .frame(width: 16, alignment: .center)
                            .padding(.top, 2)
                    } else {
                        bulletMarker(indent: item.indent)
                            .frame(width: 14, alignment: .center)
                            .padding(.top, 7)
                    }

                    inlineTextBlock(
                        item.text,
                        blockId: "\(blockId):\(item.id)",
                        fontSize: 14.5,
                        textColor: item.checked == true ? .secondaryLabel : textColor,
                        lineSpacing: 3.5
                    )
                }
                .padding(.leading, indentWidth)
            }
        }
    }

    @ViewBuilder
    private func bulletMarker(indent: Int) -> some View {
        if indent <= 0 {
            Circle()
                .fill(HubTheme.accent)
                .frame(width: 5.5, height: 5.5)
        } else if indent == 1 {
            Circle()
                .stroke(HubTheme.textSecondary, lineWidth: 1.3)
                .frame(width: 5.5, height: 5.5)
        } else {
            RoundedRectangle(cornerRadius: 1)
                .fill(HubTheme.textTertiary)
                .frame(width: 5, height: 5)
        }
    }

    @ViewBuilder
    private func orderedListView(items: [MarkdownOrderedItem], blockId: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(items) { item in
                HStack(alignment: .top, spacing: 8) {
                    Text("\(item.number).")
                        .font(.system(size: 14, weight: .semibold).monospacedDigit())
                        .foregroundStyle(HubTheme.accent)
                        .frame(minWidth: 22, alignment: .trailing)
                        .padding(.top, 1)

                    inlineTextBlock(
                        item.text,
                        blockId: "\(blockId):\(item.id)",
                        fontSize: 14.5,
                        textColor: textColor,
                        lineSpacing: 3.5
                    )
                }
            }
        }
    }

    @ViewBuilder
    private func blockquoteView(lines: [String], blockId: String) -> some View {
        let joined = lines.joined(separator: "\n")
        HStack(alignment: .top, spacing: 10) {
            RoundedRectangle(cornerRadius: 2, style: .continuous)
                .fill(HubTheme.accent.opacity(0.8))
                .frame(width: 3)

            inlineTextBlock(
                joined,
                blockId: blockId,
                fontSize: 14.5,
                textColor: .secondaryLabel,
                lineSpacing: 3.5
            )
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(HubTheme.accent.opacity(0.07))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .stroke(HubTheme.accent.opacity(0.16), lineWidth: 0.75)
        )
    }

}

// MARK: - User Quote Card View

/// Renders parsed [ParsedUserQuote] blocks cleanly inside user message bubbles.
public struct UserQuoteCardView: View {
    public let quotes: [ParsedUserQuote]
    public let maxPreviewLines: Int

    @State private var expandedQuoteIds: Set<String> = []

    public init(quotes: [ParsedUserQuote], maxPreviewLines: Int = 4) {
        self.quotes = quotes
        self.maxPreviewLines = max(1, maxPreviewLines)
    }

    public init(quote: ParsedUserQuote, maxPreviewLines: Int = 4) {
        self.init(quotes: [quote], maxPreviewLines: maxPreviewLines)
    }

    public var body: some View {
        if quotes.isEmpty {
            EmptyView()
        } else {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(quotes) { quote in
                    quoteCard(quote)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private func quoteCard(_ quote: ParsedUserQuote) -> some View {
        let isExpanded = expandedQuoteIds.contains(quote.id)
        let lineCount = quote.text.split(separator: "\n", omittingEmptySubsequences: false).count
        let isLong = quote.text.count > 160 || lineCount > maxPreviewLines

        HStack(alignment: .top, spacing: 8) {
            RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                .fill(HubTheme.accent)
                .frame(width: 3)

            VStack(alignment: .leading, spacing: 4) {
                if !quote.roleLabel.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "quote.opening")
                            .font(.system(size: 9.5, weight: .semibold))
                        Text(quote.roleLabel)
                            .font(.system(size: 11, weight: .semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(HubTheme.accent)
                }

                Text(HubInlineMarkdown.attributedString(quote.text, fontSize: 13, weight: .regular))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineSpacing(2.5)
                    .lineLimit(isExpanded ? nil : maxPreviewLines)
                    .fixedSize(horizontal: false, vertical: true)

                if isLong {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            if isExpanded {
                                expandedQuoteIds.remove(quote.id)
                            } else {
                                expandedQuoteIds.insert(quote.id)
                            }
                        }
                    } label: {
                        Text(isExpanded ? "收起引用" : "展开全文")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(HubTheme.accent)
                    }
                    .buttonStyle(.plain)
                    .padding(.top, 1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(HubTheme.surfaceSubtle)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .stroke(HubTheme.border, lineWidth: 0.75)
        )
    }
}

// MARK: - Authenticated Image Cache & Loader

public final class HubDecodedImageCache: @unchecked Sendable {
    public static let shared = HubDecodedImageCache()

    private let cache = NSCache<NSString, UIImage>()

    private init() {
        cache.countLimit = 120
        cache.totalCostLimit = 64 * 1024 * 1024
    }

    public func image(forKey key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    public func store(_ image: UIImage, forKey key: String) {
        let pixels = image.size.width * image.scale * image.size.height * image.scale
        let cost = max(1, Int(pixels * 4))
        cache.setObject(image, forKey: key as NSString, cost: cost)
    }

    public func removeAll() {
        cache.removeAllObjects()
    }
}

private enum HubImageLoader {
    static func fetchImage(
        for key: String,
        loadImage: (@Sendable (String) async -> Data?)?
    ) async -> UIImage? {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if let cached = HubDecodedImageCache.shared.image(forKey: trimmed) {
            return cached
        }

        if let inlineData = decodeDataURL(trimmed), let decoded = UIImage(data: inlineData) {
            HubDecodedImageCache.shared.store(decoded, forKey: trimmed)
            return decoded
        }

        var rawData: Data?
        if let loadImage {
            rawData = await loadImage(trimmed)
        }

        if rawData == nil, isPublicHTTPURL(trimmed), let remoteURL = URL(string: trimmed) {
            var request = URLRequest(url: remoteURL, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 25)
            request.httpMethod = "GET"
            if let (data, response) = try? await URLSession.shared.data(for: request),
               let http = response as? HTTPURLResponse,
               (200..<300).contains(http.statusCode),
               !data.isEmpty {
                rawData = data
            }
        }

        guard let data = rawData, !data.isEmpty, let decoded = UIImage(data: data) else {
            return nil
        }

        HubDecodedImageCache.shared.store(decoded, forKey: trimmed)
        return decoded
    }

    private static func isPublicHTTPURL(_ raw: String) -> Bool {
        let lower = raw.lowercased()
        return lower.hasPrefix("http://") || lower.hasPrefix("https://")
    }

    private static func decodeDataURL(_ raw: String) -> Data? {
        guard raw.lowercased().hasPrefix("data:image/"),
              let commaIndex = raw.firstIndex(of: ",")
        else {
            return nil
        }
        let meta = raw[..<commaIndex].lowercased()
        guard meta.contains(";base64") else { return nil }
        let payload = String(raw[raw.index(after: commaIndex)...])
        return Data(base64Encoded: payload, options: .ignoreUnknownCharacters)
    }
}

private struct HubShimmerPlaceholder: View {
    @State private var animate = false

    var body: some View {
        ZStack {
            HubTheme.surfaceElevated
            LinearGradient(
                colors: [
                    Color.white.opacity(0.0),
                    Color.white.opacity(0.11),
                    Color.white.opacity(0.0),
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            .offset(x: animate ? 220 : -220)
            .animation(.linear(duration: 1.35).repeatForever(autoreverses: false), value: animate)

            ProgressView()
                .controlSize(.small)
                .tint(HubTheme.textSecondary)
        }
        .clipped()
        .onAppear {
            animate = true
        }
    }
}

// MARK: - Remote Image View

public struct HubRemoteImageView: View {
    public let imageItem: HubMessageImage
    public let maxHeight: CGFloat
    public let cornerRadius: CGFloat
    public let contentMode: ContentMode
    public let enableLightbox: Bool
    public let loadImage: (@Sendable (String) async -> Data?)?
    public let onTap: (() -> Void)?

    @State private var uiImage: UIImage?
    @State private var isLoading: Bool = true
    @State private var failed: Bool = false
    @State private var reloadToken: Int = 0
    @State private var showingLightbox: Bool = false

    public init(
        image: HubMessageImage,
        maxHeight: CGFloat = 240,
        cornerRadius: CGFloat = 10,
        contentMode: ContentMode = .fit,
        enableLightbox: Bool = true,
        loadImage: (@Sendable (String) async -> Data?)? = nil,
        onTap: (() -> Void)? = nil
    ) {
        self.imageItem = image
        self.maxHeight = maxHeight
        self.cornerRadius = cornerRadius
        self.contentMode = contentMode
        self.enableLightbox = enableLightbox
        self.loadImage = loadImage
        self.onTap = onTap
    }

    public init(
        url: String,
        alt: String = "",
        localPath: String = "",
        maxHeight: CGFloat = 240,
        cornerRadius: CGFloat = 10,
        contentMode: ContentMode = .fit,
        enableLightbox: Bool = true,
        loadImage: (@Sendable (String) async -> Data?)? = nil,
        onTap: (() -> Void)? = nil
    ) {
        self.init(
            image: HubMessageImage(url: url, alt: alt, localPath: localPath),
            maxHeight: maxHeight,
            cornerRadius: cornerRadius,
            contentMode: contentMode,
            enableLightbox: enableLightbox,
            loadImage: loadImage,
            onTap: onTap
        )
    }

    private var effectiveKey: String {
        imageItem.url.isEmpty ? imageItem.localPath : imageItem.url
    }

    public var body: some View {
        Group {
            if let uiImage {
                Group {
                    if contentMode == .fill {
                        Color.clear
                            .frame(maxWidth: .infinity)
                            .frame(height: maxHeight)
                            .overlay {
                                Image(uiImage: uiImage)
                                    .resizable()
                                    .scaledToFill()
                            }
                            .clipped()
                    } else {
                        Image(uiImage: uiImage)
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .frame(maxWidth: .infinity, maxHeight: maxHeight)
                    }
                }
                    .background(HubTheme.surfaceElevated)
                    .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                            .stroke(HubTheme.border, lineWidth: 1)
                    )
                    .contentShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                    .onTapGesture {
                        if let onTap {
                            onTap()
                        } else if enableLightbox {
                            showingLightbox = true
                        }
                    }
            } else if isLoading {
                HubShimmerPlaceholder()
                    .frame(maxWidth: .infinity)
                    .frame(height: min(maxHeight, 150))
                    .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                            .stroke(HubTheme.border, lineWidth: 1)
                    )
            } else {
                errorFallbackView
            }
        }
        .task(id: "\(effectiveKey)#\(reloadToken)") {
            await performLoad()
        }
        .fullScreenCover(isPresented: $showingLightbox) {
            HubImageLightboxSheet(
                images: [imageItem],
                initialIndex: 0,
                loadImage: loadImage
            )
        }
    }

    private var errorFallbackView: some View {
        HStack(spacing: 10) {
            Image(systemName: "photo.badge.exclamationmark")
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(HubTheme.textSecondary)

            VStack(alignment: .leading, spacing: 2) {
                Text(imageItem.alt.isEmpty ? "图片加载失败" : imageItem.alt)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
                if !imageItem.localPath.isEmpty {
                    Text(imageItem.localPath)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(HubTheme.textTertiary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            Spacer(minLength: 6)

            Button {
                reloadToken += 1
            } label: {
                Text("重试")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(HubTheme.accent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(HubTheme.accent.opacity(0.14)))
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .fill(HubTheme.surfaceElevated)
        )
        .overlay(
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .stroke(HubTheme.border, lineWidth: 1)
        )
    }

    @MainActor
    private func performLoad() async {
        let key = effectiveKey
        if let cached = HubDecodedImageCache.shared.image(forKey: key) {
            uiImage = cached
            isLoading = false
            failed = false
            return
        }

        isLoading = true
        failed = false
        let loaded = await HubImageLoader.fetchImage(for: key, loadImage: loadImage)
        guard !Task.isCancelled else { return }
        if let loaded {
            uiImage = loaded
            failed = false
        } else {
            uiImage = nil
            failed = true
        }
        isLoading = false
    }
}

// MARK: - Message Image Thumbnail Grid

public struct HubMessageImageGrid: View {
    public let images: [HubMessageImage]
    public let loadImage: (@Sendable (String) async -> Data?)?

    private struct LightboxTarget: Identifiable {
        let id = UUID()
        let index: Int
    }

    @State private var lightboxTarget: LightboxTarget?

    public init(
        images: [HubMessageImage],
        loadImage: (@Sendable (String) async -> Data?)? = nil
    ) {
        self.images = images
        self.loadImage = loadImage
    }

    public var body: some View {
        if images.isEmpty {
            EmptyView()
        } else {
            Group {
                if images.count == 1, let single = images.first {
                    HubRemoteImageView(
                        image: single,
                        maxHeight: 240,
                        cornerRadius: 11,
                        contentMode: .fit,
                        enableLightbox: false,
                        loadImage: loadImage,
                        onTap: {
                            lightboxTarget = LightboxTarget(index: 0)
                        }
                    )
                } else {
                    let columns = [
                        GridItem(.flexible(), spacing: 8),
                        GridItem(.flexible(), spacing: 8),
                    ]
                    LazyVGrid(columns: columns, spacing: 8) {
                        ForEach(Array(images.enumerated()), id: \.element.id) { index, item in
                            HubRemoteImageView(
                                image: item,
                                maxHeight: 136,
                                cornerRadius: 10,
                                contentMode: .fill,
                                enableLightbox: false,
                                loadImage: loadImage,
                                onTap: {
                                    lightboxTarget = LightboxTarget(index: index)
                                }
                            )
                            .frame(height: 136)
                            .clipped()
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                    }
                }
            }
            .fullScreenCover(item: $lightboxTarget) { target in
                HubImageLightboxSheet(
                    images: images,
                    initialIndex: target.index,
                    loadImage: loadImage
                )
            }
        }
    }
}

// MARK: - Fullscreen Native Image Lightbox

public struct HubImageLightboxSheet: View {
    public let images: [HubMessageImage]
    public let initialIndex: Int
    public let loadImage: (@Sendable (String) async -> Data?)?

    @Environment(\.dismiss) private var dismiss

    @State private var currentIndex: Int
    @State private var loadedImages: [Int: UIImage] = [:]
    @State private var failedIndices: Set<Int> = []
    @State private var reloadToken: Int = 0

    @State private var baseScale: CGFloat = 1.0
    @State private var gestureScale: CGFloat = 1.0
    @State private var baseOffset: CGSize = .zero
    @State private var gestureOffset: CGSize = .zero

    @State private var toastMessage: String?
    @State private var toastIsError: Bool = false
    @State private var sharePayload: SharePayload?

    private struct SharePayload: Identifiable {
        let id = UUID()
        let image: UIImage
    }

    public init(
        images: [HubMessageImage],
        initialIndex: Int = 0,
        loadImage: (@Sendable (String) async -> Data?)? = nil
    ) {
        self.images = images
        self.initialIndex = initialIndex
        self.loadImage = loadImage
        let clamped = images.isEmpty ? 0 : min(max(initialIndex, 0), images.count - 1)
        _currentIndex = State(initialValue: clamped)
    }

    private var activeImageItem: HubMessageImage? {
        guard images.indices.contains(currentIndex) else { return nil }
        return images[currentIndex]
    }

    private var activeUIImage: UIImage? {
        loadedImages[currentIndex]
    }

    private var effectiveScale: CGFloat {
        min(max(baseScale * gestureScale, 0.85), 5.0)
    }

    private var effectiveOffset: CGSize {
        CGSize(
            width: baseOffset.width + gestureOffset.width,
            height: baseOffset.height + gestureOffset.height
        )
    }

    public var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            imageStage

            VStack(spacing: 0) {
                topBar
                Spacer()
                if let toastMessage {
                    HubToastBanner(message: toastMessage, isError: toastIsError)
                        .padding(.bottom, 12)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
                bottomBar
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            if images.count > 1 {
                HStack {
                    if currentIndex > 0 {
                        navArrowButton(systemImage: "chevron.left") {
                            stepImage(by: -1)
                        }
                    }
                    Spacer()
                    if currentIndex < images.count - 1 {
                        navArrowButton(systemImage: "chevron.right") {
                            stepImage(by: 1)
                        }
                    }
                }
                .padding(.horizontal, 12)
            }
        }
        .preferredColorScheme(.dark)
        .task(id: "\(currentIndex)#\(reloadToken)") {
            await loadImageAt(index: currentIndex)
        }
        .sheet(item: $sharePayload) { payload in
            LightboxActivitySheet(activityItems: [payload.image])
                .ignoresSafeArea()
        }
    }

    @ViewBuilder
    private var imageStage: some View {
        if let uiImage = activeUIImage {
            Image(uiImage: uiImage)
                .resizable()
                .aspectRatio(contentMode: .fit)
                .scaleEffect(effectiveScale)
                .offset(effectiveOffset)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Rectangle())
                .gesture(
                    MagnifyGesture()
                        .onChanged { value in
                            gestureScale = value.magnification
                        }
                        .onEnded { value in
                            let next = min(max(baseScale * value.magnification, 1.0), 5.0)
                            withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                                if next < 1.05 {
                                    resetZoom()
                                } else {
                                    baseScale = next
                                    gestureScale = 1.0
                                }
                            }
                        }
                )
                .simultaneousGesture(
                    DragGesture(minimumDistance: 12)
                        .onChanged { value in
                            if baseScale > 1.01 {
                                gestureOffset = value.translation
                            }
                        }
                        .onEnded { value in
                            if baseScale > 1.01 {
                                baseOffset = CGSize(
                                    width: baseOffset.width + value.translation.width,
                                    height: baseOffset.height + value.translation.height
                                )
                                gestureOffset = .zero
                            } else if images.count > 1 {
                                if value.translation.width <= -60 && currentIndex < images.count - 1 {
                                    stepImage(by: 1)
                                } else if value.translation.width >= 60 && currentIndex > 0 {
                                    stepImage(by: -1)
                                }
                            }
                        }
                )
                .onTapGesture(count: 2) {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                        if baseScale > 1.1 {
                            resetZoom()
                        } else {
                            baseScale = 2.5
                            gestureScale = 1.0
                            baseOffset = .zero
                            gestureOffset = .zero
                        }
                    }
                }
        } else if failedIndices.contains(currentIndex) {
            VStack(spacing: 12) {
                Image(systemName: "photo.badge.exclamationmark")
                    .font(.system(size: 32))
                    .foregroundStyle(.white.opacity(0.75))
                Text("图片加载失败")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(.white.opacity(0.85))
                Button {
                    failedIndices.remove(currentIndex)
                    reloadToken += 1
                } label: {
                    Text("重新加载")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .background(Capsule().fill(HubTheme.accent))
                }
                .buttonStyle(.plain)
            }
        } else {
            ProgressView()
                .controlSize(.large)
                .tint(.white)
        }
    }

    private var topBar: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                if images.count > 1 {
                    Text("\(currentIndex + 1) / \(images.count)")
                        .font(.system(size: 13, weight: .semibold).monospacedDigit())
                        .foregroundStyle(.white)
                }
                if let item = activeImageItem {
                    let title = !item.alt.isEmpty
                        ? item.alt
                        : (!item.localPath.isEmpty ? URL(fileURLWithPath: item.localPath).lastPathComponent : "")
                    if !title.isEmpty {
                        Text(title)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(.white.opacity(0.78))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
            }

            Spacer(minLength: 12)

            Button {
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 36, height: 36)
                    .background(Circle().fill(Color.white.opacity(0.16)))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("关闭预览")
        }
    }

    private var bottomBar: some View {
        HStack(spacing: 10) {
            if let item = activeImageItem, !item.localPath.isEmpty {
                lightboxActionButton(title: "复制路径", systemImage: "doc.on.doc") {
                    UIPasteboard.general.string = item.localPath
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    showToast("已复制路径")
                }
            }

            Spacer(minLength: 4)

            if let uiImage = activeUIImage {
                lightboxActionButton(title: "保存图片", systemImage: "square.and.arrow.down") {
                    saveToPhotosOrShare(uiImage)
                }

                lightboxActionButton(title: "分享", systemImage: "square.and.arrow.up") {
                    sharePayload = SharePayload(image: uiImage)
                }
            }
        }
    }

    private func navArrowButton(systemImage: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 40, height: 40)
                .background(Circle().fill(Color.black.opacity(0.52)))
                .overlay(Circle().stroke(Color.white.opacity(0.22), lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private func lightboxActionButton(
        title: String,
        systemImage: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: systemImage)
                    .font(.system(size: 13, weight: .semibold))
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 13)
            .padding(.vertical, 9)
            .background(Capsule().fill(Color.white.opacity(0.16)))
            .overlay(Capsule().stroke(Color.white.opacity(0.14), lineWidth: 0.75))
        }
        .buttonStyle(.plain)
    }

    private func stepImage(by delta: Int) {
        let next = currentIndex + delta
        guard images.indices.contains(next) else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        withAnimation(.easeInOut(duration: 0.18)) {
            resetZoom()
            currentIndex = next
        }
    }

    private func resetZoom() {
        baseScale = 1.0
        gestureScale = 1.0
        baseOffset = .zero
        gestureOffset = .zero
    }

    @MainActor
    private func loadImageAt(index: Int) async {
        guard images.indices.contains(index) else { return }
        if loadedImages[index] != nil { return }
        let item = images[index]
        let key = item.url.isEmpty ? item.localPath : item.url
        let loaded = await HubImageLoader.fetchImage(for: key, loadImage: loadImage)
        guard !Task.isCancelled else { return }
        if let loaded {
            loadedImages[index] = loaded
            failedIndices.remove(index)
        } else {
            failedIndices.insert(index)
        }
    }

    private func saveToPhotosOrShare(_ image: UIImage) {
        let hasPhotoAddUsage = (Bundle.main.object(forInfoDictionaryKey: "NSPhotoLibraryAddUsageDescription") as? String)
            .map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
        guard hasPhotoAddUsage else {
            sharePayload = SharePayload(image: image)
            return
        }
        PhotoAlbumSaver.shared.save(image) { error in
            if let error {
                UINotificationFeedbackGenerator().notificationOccurred(.error)
                showToast("保存失败：\(error.localizedDescription)", isError: true)
            } else {
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                showToast("已保存到相册")
            }
        }
    }

    private func showToast(_ message: String, isError: Bool = false) {
        withAnimation(.easeInOut(duration: 0.18)) {
            toastMessage = message
            toastIsError = isError
        }
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            if toastMessage == message {
                withAnimation(.easeInOut(duration: 0.18)) {
                    toastMessage = nil
                }
            }
        }
    }
}

@MainActor
private final class PhotoAlbumSaver {
    static let shared = PhotoAlbumSaver()

    private var activeOps: Set<SaveOperation> = []

    func save(_ image: UIImage, completion: @escaping @MainActor (Error?) -> Void) {
        let op = SaveOperation(completion: { [weak self] opRef, error in
            self?.activeOps.remove(opRef)
            completion(error)
        })
        activeOps.insert(op)
        UIImageWriteToSavedPhotosAlbum(
            image,
            op,
            #selector(SaveOperation.didFinishSaving(_:didFinishSavingWithError:contextInfo:)),
            nil
        )
    }

    @MainActor
    private final class SaveOperation: NSObject {
        private let completion: @MainActor (SaveOperation, Error?) -> Void

        init(completion: @escaping @MainActor (SaveOperation, Error?) -> Void) {
            self.completion = completion
        }

        @objc func didFinishSaving(
            _ image: UIImage,
            didFinishSavingWithError error: NSError?,
            contextInfo: UnsafeMutableRawPointer?
        ) {
            completion(self, error)
        }
    }
}

private struct LightboxActivitySheet: UIViewControllerRepresentable {
    let activityItems: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: activityItems, applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

// MARK: - IME-Safe Native Multiline Composer (UIKit UITextView)

final class HubComposerUITextView: UITextView {
    var onHardwareSubmit: (() -> Void)?
    var canHardwareSubmit: (() -> Bool)?
    private var measuredHeights: [CGFloat: CGFloat] = [:]

    let placeholderLabel: UILabel = {
        let label = UILabel()
        label.numberOfLines = 2
        label.lineBreakMode = .byTruncatingTail
        label.isUserInteractionEnabled = false
        label.translatesAutoresizingMaskIntoConstraints = false
        return label
    }()

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        backgroundColor = .clear
        isScrollEnabled = false
        showsVerticalScrollIndicator = true
        textContainerInset = UIEdgeInsets(top: 8, left: 8, bottom: 8, right: 8)
        self.textContainer.lineFragmentPadding = 4
        font = UIFont.systemFont(ofSize: 15)
        adjustsFontForContentSizeCategory = false
        addSubview(placeholderLabel)
        NSLayoutConstraint.activate([
            placeholderLabel.topAnchor.constraint(equalTo: topAnchor, constant: 8),
            placeholderLabel.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            placeholderLabel.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -12),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func syncPlaceholderVisibility() {
        let hasTextContent = !(text ?? "").isEmpty || markedTextRange != nil
        if placeholderLabel.isHidden != hasTextContent {
            placeholderLabel.isHidden = hasTextContent
        }
    }

    func naturalHeight(for width: CGFloat) -> CGFloat {
        if let existing = measuredHeights[width] { return existing }
        let height = sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        if measuredHeights.count >= 4 { measuredHeights.removeAll(keepingCapacity: true) }
        measuredHeights[width] = height
        return height
    }

    override func invalidateIntrinsicContentSize() {
        measuredHeights.removeAll(keepingCapacity: true)
        super.invalidateIntrinsicContentSize()
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        // Never steal Return/Enter while an IME (such as Chinese Pinyin) has active marked text.
        if markedTextRange != nil {
            super.pressesBegan(presses, with: event)
            return
        }
        for press in presses {
            guard let key = press.key, key.keyCode == .keyboardReturnOrEnter else { continue }
            let mods = key.modifierFlags
            if mods.contains(.shift) || mods.contains(.alternate) || mods.contains(.control) {
                super.pressesBegan(presses, with: event)
                return
            }
            if canHardwareSubmit?() == true, let submit = onHardwareSubmit {
                submit()
                return
            }
            if mods.contains(.command) {
                return
            }
        }
        super.pressesBegan(presses, with: event)
    }
}

struct NativeComposerTextView: UIViewRepresentable {
    let placeholder: String
    @Binding var text: String
    @Binding var isFocused: Bool
    var minHeight: CGFloat = 38
    var maxHeight: CGFloat = 148
    var fontSize: CGFloat = 15
    var focusRequestToken: Int = 0
    var canSubmit: () -> Bool = { false }
    var onSubmit: (() -> Void)? = nil
    var onTextChanged: ((String) -> Void)? = nil
    var selection: Binding<NSRange?>? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> HubComposerUITextView {
        let tv = HubComposerUITextView()
        tv.delegate = context.coordinator
        tv.font = UIFont.systemFont(ofSize: fontSize)
        tv.textColor = UIColor(HubTheme.textPrimary)
        tv.tintColor = UIColor(HubTheme.accent)
        tv.placeholderLabel.font = UIFont.systemFont(ofSize: fontSize)
        tv.placeholderLabel.textColor = UIColor(HubTheme.textTertiary)
        tv.placeholderLabel.text = placeholder
        tv.text = text
        tv.canHardwareSubmit = canSubmit
        tv.onHardwareSubmit = onSubmit
        tv.syncPlaceholderVisibility()
        tv.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        context.coordinator.lastFocusToken = focusRequestToken
        context.coordinator.lastCommittedText = text
        return tv
    }

    func updateUIView(_ uiView: HubComposerUITextView, context: Context) {
        context.coordinator.parent = self
        uiView.canHardwareSubmit = canSubmit
        uiView.onHardwareSubmit = onSubmit
        if uiView.font?.pointSize != fontSize {
            let font = UIFont.systemFont(ofSize: fontSize)
            uiView.font = font
            uiView.placeholderLabel.font = font
            uiView.invalidateIntrinsicContentSize()
        }
        if uiView.placeholderLabel.text != placeholder {
            uiView.placeholderLabel.text = placeholder
        }

        // Never clobber active IME preedit/marked text during Pinyin composition.
        if uiView.markedTextRange == nil {
            context.coordinator.applyModelText(to: uiView)
        }
        uiView.syncPlaceholderVisibility()

        let coord = context.coordinator
        if focusRequestToken != coord.lastFocusToken {
            coord.lastFocusToken = focusRequestToken
            coord.pendingFocusTransition = nil
            if !uiView.isFirstResponder {
                DispatchQueue.main.async {
                    if !uiView.isFirstResponder {
                        uiView.becomeFirstResponder()
                    }
                }
            }
        } else if coord.pendingFocusTransition != nil {
            // Wait for SwiftUI state to reflect the synchronous UIKit begin/end editing transition.
        } else if isFocused && !uiView.isFirstResponder {
            DispatchQueue.main.async {
                if coord.parent.isFocused && coord.pendingFocusTransition == nil && !uiView.isFirstResponder {
                    uiView.becomeFirstResponder()
                }
            }
        } else if !isFocused && uiView.isFirstResponder {
            DispatchQueue.main.async {
                if !coord.parent.isFocused && coord.pendingFocusTransition == nil && uiView.isFirstResponder {
                    uiView.resignFirstResponder()
                }
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: HubComposerUITextView, context: Context) -> CGSize? {
        let proposedWidth = proposal.width ?? uiView.bounds.width
        let width = max(120, proposedWidth.isFinite ? proposedWidth : uiView.bounds.width)
        let height = uiView.naturalHeight(for: width)
        let clamped = min(max(height, minHeight), maxHeight)
        let needsScroll = height > maxHeight + 1
        if uiView.isScrollEnabled != needsScroll {
            uiView.isScrollEnabled = needsScroll
        }
        return CGSize(width: width, height: clamped)
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: NativeComposerTextView
        var lastFocusToken: Int = 0
        var lastCommittedText: String = ""
        var pendingFocusTransition: Bool? = nil
        private var isApplyingModelText = false

        init(parent: NativeComposerTextView) {
            self.parent = parent
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            if !parent.isFocused {
                pendingFocusTransition = true
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.parent.isFocused = true
                    if self.pendingFocusTransition == true {
                        self.pendingFocusTransition = nil
                    }
                }
            } else {
                pendingFocusTransition = nil
            }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            if textView.markedTextRange == nil {
                let liveText = textView.text ?? ""
                if parent.text == lastCommittedText && liveText != lastCommittedText {
                    lastCommittedText = liveText
                    parent.text = liveText
                    parent.onTextChanged?(liveText)
                } else {
                    applyModelText(to: textView)
                }
            }
            if parent.isFocused {
                pendingFocusTransition = false
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.parent.isFocused = false
                    if self.pendingFocusTransition == false {
                        self.pendingFocusTransition = nil
                    }
                }
            } else {
                pendingFocusTransition = nil
            }
        }

        func textViewDidChange(_ textView: UITextView) {
            if let composerView = textView as? HubComposerUITextView {
                composerView.syncPlaceholderVisibility()
            }
            textView.invalidateIntrinsicContentSize()
            guard !isApplyingModelText, textView.markedTextRange == nil else {
                publishSelection(from: textView)
                return
            }
            if parent.text != lastCommittedText {
                applyModelText(to: textView)
            } else {
                let nextText = textView.text ?? ""
                if parent.text != nextText {
                    lastCommittedText = nextText
                    parent.text = nextText
                    parent.onTextChanged?(nextText)
                }
            }
            publishSelection(from: textView)
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            publishSelection(from: textView)
        }

        func applyModelText(to textView: UITextView) {
            let modelText = parent.text
            if modelText == lastCommittedText {
                return
            }
            lastCommittedText = modelText
            guard textView.text != modelText else { return }
            isApplyingModelText = true
            defer { isApplyingModelText = false }
            textView.text = modelText
            if let range = parent.selection?.wrappedValue, NSMaxRange(range) <= modelText.utf16.count {
                textView.selectedRange = range
            }
            textView.invalidateIntrinsicContentSize()
            (textView as? HubComposerUITextView)?.syncPlaceholderVisibility()
        }

        private func publishSelection(from textView: UITextView) {
            guard !isApplyingModelText, let selection = parent.selection else { return }
            let value = textView.markedTextRange == nil ? textView.selectedRange : nil
            if selection.wrappedValue != value {
                selection.wrappedValue = value
            }
        }
    }
}

struct NativeAssistedComposer: View {
    enum Draft {
        case composer(HubComposerState)
        case binding(Binding<String>)

        @MainActor var text: Binding<String> {
            switch self {
            case .composer(let model):
                Bindable(model).text
            case .binding(let text):
                text
            }
        }
    }

    let coordinator: AppCoordinator
    let harness: String
    let cwd: String
    let isChat: Bool
    let isRunning: Bool
    var insertOnly = false
    let placeholder: String
    let draft: Draft
    @Binding var isFocused: Bool
    var minHeight: CGFloat = 38
    var maxHeight: CGFloat = 148
    var focusRequestToken = 0
    let canSubmit: () -> Bool
    let onSubmit: () -> Void
    var onTextChanged: ((String) -> Void)? = nil
    let onSlashAction: (HubSlashCommand) -> Bool

    @State private var selection: NSRange?
    @State private var loadedRequest: Request?
    @State private var options: [Option] = []

    private struct Request: Equatable {
        let harness: String
        let cwd: String
        let isChat: Bool
        let isRunning: Bool
        let mentionQuery: String?
    }

    private enum Option: Identifiable {
        case command(HubSlashCommand)
        case mention(HubMentionItem)

        var id: String {
            switch self {
            case .command(let command): command.id
            case .mention(let item): item.id
            }
        }

        var label: String {
            switch self {
            case .command(let command): "\(command.cmd)  \(command.label)"
            case .mention(let item): item.label
            }
        }
    }

    private func trigger(in text: String) -> HubComposerTrigger? {
        guard isFocused, let selection else { return nil }
        return HubComposerTrigger.detect(in: text, selection: selection)
    }

    private func request(for trigger: HubComposerTrigger?) -> Request? {
        guard let trigger else { return nil }
        return Request(harness: harness, cwd: cwd, isChat: isChat, isRunning: isRunning,
                       mentionQuery: trigger.marker == "@" ? trigger.query : nil)
    }

    private func visibleOptions(for trigger: HubComposerTrigger?, request: Request?) -> [Option] {
        guard let trigger, request != nil, loadedRequest == request else { return [] }
        let query = trigger.query.trimmingCharacters(in: .whitespaces)
        return Array(options.lazy.filter { option in
            guard case .command(let command) = option else { return true }
            if insertOnly, command.actionKind != "insert_text" { return false }
            if trigger.marker == "$", command.category != "skill" { return false }
            return query.isEmpty || command.cmd.localizedCaseInsensitiveContains(query)
                || command.label.localizedCaseInsensitiveContains(query)
        }.prefix(5))
    }

    var body: some View {
        let text = draft.text
        let currentTrigger = trigger(in: text.wrappedValue)
        let currentRequest = request(for: currentTrigger)
        let choices = visibleOptions(for: currentTrigger, request: currentRequest)
        VStack(alignment: .leading, spacing: 0) {
            if currentRequest != nil {
                if loadedRequest != currentRequest {
                    ProgressView().controlSize(.small).padding(8)
                } else if choices.isEmpty {
                    Text("无匹配补全")
                        .font(.footnote)
                        .foregroundStyle(HubTheme.textSecondary)
                        .padding(8)
                } else {
                    ForEach(choices) { option in
                        Button { choose(option) } label: {
                            Text(option.label)
                                .font(.system(size: 13))
                                .foregroundStyle(HubTheme.textPrimary)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                Divider()
            }

            NativeComposerTextView(
                placeholder: placeholder,
                text: text,
                isFocused: $isFocused,
                minHeight: minHeight,
                maxHeight: maxHeight,
                focusRequestToken: focusRequestToken,
                canSubmit: { !choices.isEmpty || (currentRequest == nil && canSubmit()) },
                onSubmit: {
                    if let first = choices.first {
                        choose(first)
                    } else {
                        onSubmit()
                    }
                },
                onTextChanged: onTextChanged,
                selection: $selection
            )
        }
        .task(id: currentRequest) {
            guard let currentRequest else { return }
            let loaded: [Option]
            if let query = currentRequest.mentionQuery {
                if !query.isEmpty {
                    try? await Task.sleep(for: .milliseconds(140))
                }
                guard !Task.isCancelled else { return }
                loaded = await coordinator.fetchAssistMentions(harness: currentRequest.harness, cwd: currentRequest.cwd, query: query).map(Option.mention)
            } else {
                loaded = await coordinator.fetchAssistCatalog(harness: currentRequest.harness, isChat: currentRequest.isChat, isRunning: currentRequest.isRunning).map(Option.command)
            }
            guard !Task.isCancelled else { return }
            options = loaded
            loadedRequest = currentRequest
        }
    }

    private func choose(_ option: Option) {
        let text = draft.text
        guard let trigger = trigger(in: text.wrappedValue) else { return }
        let insertion: String
        switch option {
        case .command(let command):
            insertion = onSlashAction(command) ? "" : (command.actionInsertText.isEmpty ? command.cmd : command.actionInsertText)
        case .mention(let item):
            insertion = item.insertText
        }
        guard let result = trigger.replacing(in: text.wrappedValue, with: insertion) else { return }
        selection = result.selection
        text.wrappedValue = result.text
        onTextChanged?(result.text)
    }
}
#endif
