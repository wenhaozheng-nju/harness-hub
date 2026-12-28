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

    @available(iOS 17.0, *)
    public static func textItemLink(_ textItem: UITextItem) -> URL? {
        let sel = NSSelectorFromString("link")
        guard textItem.responds(to: sel),
              let unmanaged = textItem.perform(sel) else {
            return nil
        }
        return (unmanaged.takeUnretainedValue() as? NSURL) as URL?
    }

    @available(iOS 17.0, *)
    public static func makeTextItemMenuConfiguration(menu: UIMenu) -> UITextItem.MenuConfiguration? {
        guard let cls: AnyClass = NSClassFromString("UITextItemMenuConfiguration") else { return nil }
        let sel = NSSelectorFromString("configurationWithMenu:")
        guard let method = class_getClassMethod(cls, sel) else { return nil }
        typealias ImpFn = @convention(c) (AnyClass, Selector, UIMenu) -> UITextItem.MenuConfiguration
        let imp = unsafeBitCast(method_getImplementation(method), to: ImpFn.self)
        return imp(cls, sel, menu)
    }
}

// MARK: - Adaptive Inline Markdown Renderer

public enum HubInlineMarkdown {
    private final class BoxedAttributedString: NSObject {
        let value: AttributedString
        init(_ value: AttributedString) {
            self.value = value
        }
    }

    nonisolated(unsafe) private static let nsAttrCache: NSCache<NSString, NSAttributedString> = {
        let cache = NSCache<NSString, NSAttributedString>()
        cache.countLimit = 512
        return cache
    }()

    nonisolated(unsafe) private static let swiftUIAttrCache: NSCache<NSString, BoxedAttributedString> = {
        let cache = NSCache<NSString, BoxedAttributedString>()
        cache.countLimit = 512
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
    private static func resolvedColorKey(_ color: UIColor, appearance: UIUserInterfaceStyle) -> String {
        let traits = appearance == .unspecified ? UITraitCollection.current : UITraitCollection(userInterfaceStyle: appearance)
        let resolved = color.resolvedColor(with: traits)
        var r: CGFloat = 0
        var g: CGFloat = 0
        var b: CGFloat = 0
        var a: CGFloat = 0
        if resolved.getRed(&r, green: &g, blue: &b, alpha: &a) {
            return String(format: "%.3f,%.3f,%.3f,%.3f", r, g, b, a)
        }
        var white: CGFloat = 0
        if resolved.getWhite(&white, alpha: &a) {
            return String(format: "w%.3f,%.3f", white, a)
        }
        return String(describing: resolved.cgColor)
    }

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
        let shouldCache = cacheable && raw.utf16.count <= 8_192
        let cacheKey: NSString? = shouldCache
            ? "\(fontSize)|\(weight.rawValue)|\(lineSpacing)|\(preserveLineWrapping ? 1 : 0)|\(resolvedColorKey(textColor, appearance: appearance))|\(resolvedColorKey(linkColor, appearance: appearance))|\(appearance.rawValue)|\(raw)" as NSString
            : nil
        if let cacheKey, let cached = nsAttrCache.object(forKey: cacheKey) {
            return cached
        }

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
        parseSource = HubArtifactReference.preprocessInlineMarkdown(parseSource)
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

            if let rawURL = run.link, let openableURL = resolveOpenableLink(rawURL) {
                attrs[.foregroundColor] = linkColor
                attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
                attrs[.link] = openableURL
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

        let immutable = NSAttributedString(attributedString: result)
        if let cacheKey {
            nsAttrCache.setObject(immutable, forKey: cacheKey)
        }
        return immutable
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
        let shouldCache = cacheable && length <= 65_536
        let cacheKey: NSString? = shouldCache
            ? "\(fontSize)|\(String(describing: weight))|\(raw)" as NSString
            : nil
        if let cacheKey, let cached = swiftUIAttrCache.object(forKey: cacheKey) {
            return cached.value
        }

        let parseSource = HubArtifactReference.preprocessInlineMarkdown(raw)
        guard var parsed = try? AttributedString(markdown: parseSource, options: parsingOptions) else {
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

            if let rawURL = run.link {
                if let openableURL = resolveOpenableLink(rawURL) {
                    parsed[range].link = openableURL
                    parsed[range].foregroundColor = HubTheme.accent
                    parsed[range].underlineStyle = .single
                } else {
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

    public static func resolveOpenableLink(_ url: URL) -> URL? {
        if url.scheme?.lowercased() == HubArtifactReference.scheme {
            return url
        }
        if let artifactReq = HubArtifactReference.extractFromOpenURL(url),
           let previewURL = HubArtifactReference.buildPreviewURL(artifactReq) {
            return previewURL
        }
        if isOpenableURL(url) {
            return url
        }
        return nil
    }

    public static func isOpenableURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return scheme == "http"
            || scheme == "https"
            || scheme == "mailto"
            || scheme == "tel"
            || scheme == HubArtifactReference.scheme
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
    public let isStreaming: Bool
    public let onQuoteReply: (QuoteReplyItem) -> Void
    public let onSelectionDraftChange: (QuoteReplyItem?) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL
    @Environment(\.hubOpenArtifact) private var hubOpenArtifact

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
        isStreaming: Bool = false,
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
        self.isStreaming = isStreaming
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
        tv.dataDetectorTypes = (!isMonospace && !renderInlineMarkdown && text.contains("://")) ? [.link] : []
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
            context.coordinator.invalidateSizeCache()
            uiView.invalidateIntrinsicContentSize()
            if priorRange.length > 0 {
                let coordinator = context.coordinator
                Task { @MainActor [weak uiView, weak coordinator] in
                    guard let uiView else { return }
                    coordinator?.textViewDidChangeSelection(uiView)
                }
            }
        }
    }

    public func sizeThatFits(_ proposal: ProposedViewSize, uiView: IntrinsicTextView, context: Context) -> CGSize? {
        let signature = currentSignature
        if preserveHorizontalScrollWidth {
            if let cached = context.coordinator.cachedSize(for: signature, widthBucket: -1) {
                return cached
            }
            let natural = uiView.sizeThatFits(
                CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
            )
            let resolved = CGSize(width: max(ceil(natural.width), 1), height: max(ceil(natural.height), 1))
            context.coordinator.storeSize(resolved, for: signature, widthBucket: -1)
            return resolved
        }

        if let proposedWidth = proposal.width, proposedWidth.isFinite, proposedWidth > 0 {
            let widthBucket = Int((proposedWidth * 2.0).rounded())
            if let cached = context.coordinator.cachedSize(for: signature, widthBucket: widthBucket) {
                return cached
            }
            uiView.preferredMaxLayoutWidth = proposedWidth
            let fitted = uiView.sizeThatFits(CGSize(width: proposedWidth, height: CGFloat.greatestFiniteMagnitude))
            let resolved = CGSize(width: proposedWidth, height: max(ceil(fitted.height), 1))
            context.coordinator.storeSize(resolved, for: signature, widthBucket: widthBucket)
            return resolved
        }

        if let cached = context.coordinator.cachedSize(for: signature, widthBucket: -2) {
            return cached
        }
        let natural = uiView.sizeThatFits(
            CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        )
        let resolved = CGSize(width: max(ceil(natural.width), 1), height: max(ceil(natural.height), 1))
        context.coordinator.storeSize(resolved, for: signature, widthBucket: -2)
        return resolved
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
        tv.dataDetectorTypes = (!isMonospace && !renderInlineMarkdown && text.contains("://")) ? [.link] : []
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
                appearance: colorScheme == .dark ? .dark : .light,
                cacheable: !isStreaming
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
            let existingString = textStorage.string
            let incomingString = content.string
            if existingString != incomingString {
                if length > 0, length < content.length, incomingString.hasPrefix(existingString),
                   textStorage.isEqual(to: content.attributedSubstring(from: NSRange(location: 0, length: length))) {
                    textStorage.append(content.attributedSubstring(from: NSRange(location: length, length: content.length - length)))
                } else {
                    attributedText = content
                }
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
        private var measuredSignature: ContentSignature?
        private var measuredSizesByBucket: [Int: CGSize] = [:]

        init(parent: SelectableQuoteTextView) {
            self.parent = parent
        }

        func invalidateSizeCache() {
            measuredSignature = nil
            measuredSizesByBucket.removeAll(keepingCapacity: true)
        }

        func cachedSize(for signature: ContentSignature, widthBucket: Int) -> CGSize? {
            guard measuredSignature == signature else { return nil }
            return measuredSizesByBucket[widthBucket]
        }

        func storeSize(_ size: CGSize, for signature: ContentSignature, widthBucket: Int) {
            if measuredSignature != signature {
                measuredSignature = signature
                measuredSizesByBucket.removeAll(keepingCapacity: true)
            } else if measuredSizesByBucket.count >= 8 {
                measuredSizesByBucket.removeAll(keepingCapacity: true)
            }
            measuredSizesByBucket[widthBucket] = size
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

        private func openArtifactRequest(_ request: HubArtifactPreviewRequest, fallbackURL: URL) {
            if let localOpener = parent.hubOpenArtifact {
                localOpener(request)
                return
            }
            if let globalOpener = HubArtifactLinkDispatcher.openHandler, globalOpener(request) {
                return
            }
            parent.openURL(fallbackURL)
        }

        @available(iOS 17.0, *)
        public func textView(
            _ textView: UITextView,
            primaryActionFor textItem: UITextItem,
            defaultAction: UIAction
        ) -> UIAction? {
            if let url = NativeEditMenuBridge.textItemLink(textItem),
               let artifactReq = HubArtifactReference.extractFromOpenURL(url) {
                return NativeEditMenuBridge.makeAction(
                    title: "站内预览",
                    systemImage: "eye",
                    handler: { [weak self] in
                        self?.openArtifactRequest(artifactReq, fallbackURL: url)
                    }
                ) ?? defaultAction
            }
            return defaultAction
        }

        @available(iOS 17.0, *)
        public func textView(
            _ textView: UITextView,
            menuConfigurationFor textItem: UITextItem,
            defaultMenu: UIMenu
        ) -> UITextItem.MenuConfiguration? {
            if let url = NativeEditMenuBridge.textItemLink(textItem),
               let artifactReq = HubArtifactReference.extractFromOpenURL(url),
               let openAct = NativeEditMenuBridge.makeAction(
                   title: "站内预览",
                   systemImage: "eye",
                   handler: { [weak self] in
                       self?.openArtifactRequest(artifactReq, fallbackURL: url)
                   }
               ),
               let copyAct = NativeEditMenuBridge.makeAction(
                   title: "复制文件路径",
                   systemImage: "doc.on.doc",
                   handler: {
                       UIPasteboard.general.string = artifactReq.path
                   }
               ),
               let menu = NativeEditMenuBridge.makeMenu(children: [openAct, copyAct]) {
                return NativeEditMenuBridge.makeTextItemMenuConfiguration(menu: menu)
            }
            return NativeEditMenuBridge.makeTextItemMenuConfiguration(menu: defaultMenu)
        }

        @available(iOS, introduced: 10.0, deprecated: 17.0)
        public func textView(
            _ textView: UITextView,
            shouldInteractWith URL: URL,
            in characterRange: NSRange,
            interaction: UITextItemInteraction
        ) -> Bool {
            if let artifactReq = HubArtifactReference.extractFromOpenURL(URL) {
                if interaction == .invokeDefaultAction {
                    openArtifactRequest(artifactReq, fallbackURL: URL)
                }
                return false
            }
            return true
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
        var streamSlotKey: String { "\(styleKey)\0\(messageId)" }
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

    @MainActor
    private final class StreamingMessageCache {
        private let capacity: Int
        private var entries: [String: PreparedMessage] = [:]
        private var order: [String] = []

        init(capacity: Int = 32) {
            self.capacity = max(4, capacity)
        }

        func get(_ slotKey: String) -> PreparedMessage? {
            guard let hit = entries[slotKey] else { return nil }
            if order.last != slotKey {
                order.removeAll { $0 == slotKey }
                order.append(slotKey)
            }
            return hit
        }

        func set(_ slotKey: String, value: PreparedMessage) {
            if entries[slotKey] != nil {
                order.removeAll { $0 == slotKey }
            } else if order.count >= capacity, let oldest = order.first {
                order.removeFirst()
                entries.removeValue(forKey: oldest)
            }
            entries[slotKey] = value
            order.append(slotKey)
        }
    }

    nonisolated(unsafe) private static let parsedBlocksCache: NSCache<NSString, BoxedBlocks> = {
        let cache = NSCache<NSString, BoxedBlocks>()
        cache.countLimit = 384
        cache.totalCostLimit = 8 * 1024 * 1024
        return cache
    }()
    @MainActor private static let streamingMessageCache = StreamingMessageCache(capacity: 32)

    private nonisolated static func splitStreamingPrefixAndTail(_ text: String) -> (prefix: String, tail: String)? {
        guard text.utf16.count > 480 else { return nil }
        var inFence = false
        var lastSafeBoundary: String.Index? = nil
        var idx = text.startIndex
        var prevWasBlank = false
        while idx < text.endIndex {
            let lineEnd = text[idx...].firstIndex(of: "\n") ?? text.endIndex
            let line = text[idx..<lineEnd]
            let trimmed = line.drop(while: { $0 == " " || $0 == "\t" })
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                inFence.toggle()
                prevWasBlank = false
            } else if !inFence && trimmed.isEmpty {
                if !prevWasBlank, lineEnd < text.endIndex {
                    let afterBlank = text.index(after: lineEnd)
                    if afterBlank < text.endIndex {
                        lastSafeBoundary = afterBlank
                    }
                }
                prevWasBlank = true
            } else {
                prevWasBlank = false
            }
            if lineEnd == text.endIndex { break }
            idx = text.index(after: lineEnd)
        }
        guard let split = lastSafeBoundary, split > text.startIndex, split < text.endIndex else {
            return nil
        }
        let prefix = String(text[..<split])
        let tail = String(text[split...])
        guard !prefix.isEmpty, !tail.isEmpty else { return nil }
        return (prefix, tail)
    }

    private nonisolated static func parseBlocks(for request: BlockRequest) -> [MarkdownBlock] {
        let text = request.text
        let messageId = request.messageId
        guard !text.isEmpty, !Task.isCancelled else { return [] }
        func parseText(_ raw: String, idPrefix: String, cacheable: Bool) -> [MarkdownBlock] {
            let blocks = MarkdownBlockParser.parse(raw, messageId: idPrefix, cacheable: cacheable)
            return request.groupParagraphs ? MarkdownBlock.groupingAdjacentParagraphs(blocks) : blocks
        }
        if request.isStreaming {
            if let parts = splitStreamingPrefixAndTail(text) {
                let prefixKey = "\(request.styleKey)\0\(messageId)-pre\0\(parts.prefix)" as NSString
                let prefixBlocks: [MarkdownBlock]
                if let hit = parsedBlocksCache.object(forKey: prefixKey) {
                    prefixBlocks = hit.blocks
                } else {
                    let freshPrefix = parseText(parts.prefix, idPrefix: "\(messageId)-p", cacheable: true)
                    cacheBlocks(freshPrefix, forKey: prefixKey, textLength: parts.prefix.utf16.count)
                    prefixBlocks = freshPrefix
                }
                guard !Task.isCancelled else { return [] }
                let tailBlocks = parseText(parts.tail, idPrefix: "\(messageId)-t", cacheable: false)
                return prefixBlocks + tailBlocks
            }
            return parseText(text, idPrefix: messageId, cacheable: false)
        }
        let key = request.cacheKey
        if let hit = parsedBlocksCache.object(forKey: key) {
            return hit.blocks
        }
        let length = text.utf16.count
        let parsed = parseText(text, idPrefix: messageId, cacheable: length <= 65_536)
        if !request.needsBackgroundParsing { cacheBlocks(parsed, forKey: key, textLength: length) }
        return parsed
    }

    private nonisolated static func cacheBlocks(_ blocks: [MarkdownBlock], forKey key: NSString, textLength: Int) {
        guard textLength <= 65_536 else { return }
        parsedBlocksCache.setObject(BoxedBlocks(blocks), forKey: key,
                                    cost: textLength * 6 + blocks.count * 64)
    }

    private nonisolated static func inlineHeadingStyle(_ level: Int) -> (size: CGFloat, weight: Font.Weight) {
        let size: CGFloat = switch level {
        case 1: 20
        case 2: 18
        case 3: 16
        default: 15
        }
        return (size, level <= 2 ? .bold : .semibold)
    }

    private nonisolated static func prepareInlineMarkdown(_ blocks: [MarkdownBlock], isStreaming: Bool) {
        for block in blocks {
            guard !Task.isCancelled else { return }
            let isVolatileTail = isStreaming && block.id == blocks.last?.id
            if isVolatileTail && block.rawText.utf16.count <= 4_096 { continue }
            switch block.kind {
            case let .heading(level, content) where !block.hasInlineFormula:
                let style = inlineHeadingStyle(max(1, min(level, 6)))
                _ = HubInlineMarkdown.attributedString(content, fontSize: style.size, weight: style.weight)
            case let .paragraph(content) where !block.hasInlineFormula:
                _ = HubInlineMarkdown.attributedString(content)
            case let .blockquote(lines) where !block.hasInlineFormula:
                _ = HubInlineMarkdown.attributedString(lines.joined(separator: "\n"), fontSize: 14.5)
            case let .bulletList(items):
                for item in items where !item.hasInlineFormula {
                    _ = HubInlineMarkdown.attributedString(item.text, fontSize: 14.5)
                }
            case let .orderedList(items):
                for item in items where !item.hasInlineFormula {
                    _ = HubInlineMarkdown.attributedString(item.text, fontSize: 14.5)
                }
            default:
                break
            }
        }
    }

    public let text: String
    public let sourceLabel: String
    public let messageId: String
    public let allowPartialQuote: Bool
    public let forceInteractiveSelection: Bool
    public let isStreaming: Bool
    public let textColor: UIColor
    public let loadImage: (@Sendable (String) async -> Data?)?
    public let onQuoteReply: ((QuoteReplyItem) -> Void)?
    public let onSelectionDraftChange: ((QuoteReplyItem?) -> Void)?

    @State private var copiedBlockId: String?
    @State private var interactiveBlockId: String?
    @State private var preparedMessage: PreparedMessage?
    @Environment(\.colorScheme) private var colorScheme

    public init(
        text: String,
        sourceLabel: String = "消息片段",
        messageId: String = "m",
        allowPartialQuote: Bool = false,
        forceInteractiveSelection: Bool = false,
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
        self.forceInteractiveSelection = forceInteractiveSelection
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
        allowPartialQuote: Bool = false,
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
        let request = BlockRequest(
            text: text,
            messageId: messageId,
            groupParagraphs: allowPartialQuote,
            isStreaming: isStreaming
        )
        let blocks = renderedBlocks(for: request)
        Group {
            if blocks.isEmpty, request.needsBackgroundParsing, preparedMessage?.request != request {
                ProgressView()
                    .controlSize(.mini)
                    .accessibilityLabel("正在排版消息")
                    .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
            } else if !blocks.isEmpty {
                let lastIdx = blocks.count - 1
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(blocks.enumerated()), id: \.element.id) { index, block in
                        blockView(block, isFirst: index == 0, isVolatileTail: isStreaming && index == lastIdx)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .task(id: request) {
            guard request.needsBackgroundParsing, preparedMessage?.request != request else { return }
            let worker = Task.detached(priority: .userInitiated) {
                let result = Self.parseBlocks(for: request)
                Self.prepareInlineMarkdown(result, isStreaming: request.isStreaming)
                if !request.isStreaming, !Task.isCancelled {
                    Self.cacheBlocks(result, forKey: request.cacheKey, textLength: request.text.utf16.count)
                }
                return result
            }
            let result = await withTaskCancellationHandler {
                await worker.value
            } onCancel: {
                worker.cancel()
            }
            guard !Task.isCancelled else { return }
            let prepared = PreparedMessage(request: request, blocks: result)
            preparedMessage = prepared
            if request.isStreaming {
                Self.streamingMessageCache.set(request.streamSlotKey, value: prepared)
            }
        }
    }

    private func renderedBlocks(for request: BlockRequest) -> [MarkdownBlock] {
        if let preparedMessage, preparedMessage.request == request { return preparedMessage.blocks }
        if request.needsBackgroundParsing {
            if !request.isStreaming, let hit = Self.parsedBlocksCache.object(forKey: request.cacheKey) {
                return hit.blocks
            }
            // Keep the last rendered slice visible while an append to the same stream is parsed.
            let slotHit = Self.streamingMessageCache.get(request.streamSlotKey)
            if let slotHit, slotHit.request == request {
                return slotHit.blocks
            }
            if let previous = preparedMessage ?? slotHit, request.extends(previous.request) {
                return previous.blocks
            }
            return []
        }
        if request.isStreaming {
            if let cached = Self.streamingMessageCache.get(request.streamSlotKey), cached.request == request {
                return cached.blocks
            }
            let parsed = Self.parseBlocks(for: request)
            Self.streamingMessageCache.set(request.streamSlotKey, value: PreparedMessage(request: request, blocks: parsed))
            return parsed
        }
        return Self.parseBlocks(for: request)
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock, isFirst: Bool, isVolatileTail: Bool) -> some View {
        switch block.kind {
        case let .heading(level, content):
            headingView(level: level, content: content, blockId: block.id, hasInlineFormula: block.hasInlineFormula, isFirst: isFirst, isVolatileTail: isVolatileTail)

        case let .paragraph(content):
            inlineTextBlock(content, blockId: block.id, fontSize: 15, textColor: textColor, hasInlineFormula: block.hasInlineFormula, isVolatileTail: isVolatileTail)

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
            blockquoteView(lines: lines, blockId: block.id, hasInlineFormula: block.hasInlineFormula, isVolatileTail: isVolatileTail)

        case let .table(headers, rows):
            MarkdownTableView(headers: headers, rows: rows, hasInlineFormula: block.hasInlineFormula, isStreaming: isVolatileTail)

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
    private func headingView(level: Int, content: String, blockId: String, hasInlineFormula: Bool, isFirst: Bool, isVolatileTail: Bool = false) -> some View {
        let clampedLevel = max(1, min(level, 6))
        let size = Self.inlineHeadingStyle(clampedLevel).size
        let topPad: CGFloat = isFirst ? 0 : (clampedLevel <= 2 ? 6 : 3)
        let headingColor: UIColor = clampedLevel <= 4 ? textColor : .secondaryLabel

        inlineTextBlock(content, blockId: blockId, fontSize: size, textColor: headingColor,
                        emphasized: clampedLevel <= 2 ? .bold : .semibold, hasInlineFormula: hasInlineFormula, isVolatileTail: isVolatileTail)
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
        emphasized: UIFont.Weight = .regular,
        hasInlineFormula: Bool = false,
        isVolatileTail: Bool = false
    ) -> some View {
        let useTextView = hasInlineFormula
            || (!isStreaming && allowPartialQuote && (forceInteractiveSelection || interactiveBlockId == blockId))
        if useTextView {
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
                isStreaming: isVolatileTail,
                onQuoteReply: onQuoteReply ?? { _ in },
                onSelectionDraftChange: onSelectionDraftChange ?? { _ in }
            )
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            let swiftUIWeight: Font.Weight = emphasized == .regular ? .regular : (emphasized == .bold ? .bold : .semibold)
            let plainText = Text(HubInlineMarkdown.attributedString(content, fontSize: fontSize, weight: swiftUIWeight,
                                                                  cacheable: !isVolatileTail || content.utf16.count > 4_096))
                .foregroundStyle(Color(uiColor: textColor))
                .lineSpacing(lineSpacing)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if allowPartialQuote && !isStreaming {
                plainText.contextMenu {
                    Button("复制此段", systemImage: "doc.on.doc") {
                        UIPasteboard.general.string = content
                    }
                    if let onQuoteReply {
                        Button("引用此段", systemImage: "quote.bubble") {
                            onQuoteReply(QuoteReplyItem(sourceLabel: sourceLabel, messageId: blockId, selectedText: content))
                        }
                    }
                    Button("自由选词引用", systemImage: "selection.pin.in.out") {
                        interactiveBlockId = blockId
                    }
                }
            } else {
                plainText
            }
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
                    if allowPartialQuote && !isStreaming && (forceInteractiveSelection || interactiveBlockId == id) {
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
                            isStreaming: isStreaming,
                            onQuoteReply: onQuoteReply ?? { _ in },
                            onSelectionDraftChange: onSelectionDraftChange ?? { _ in }
                        )
                    } else {
                        Text(code.isEmpty ? " " : code)
                            .font(.system(size: 13, weight: .regular, design: .monospaced))
                            .foregroundStyle(Color(red: 0.89, green: 0.93, blue: 0.98))
                            .lineSpacing(3.5)
                            .fixedSize(horizontal: true, vertical: true)
                            .contextMenu {
                                Button("复制代码", systemImage: "doc.on.doc") {
                                    UIPasteboard.general.string = code
                                }
                                if allowPartialQuote && !isStreaming {
                                    Button("自由选词引用", systemImage: "selection.pin.in.out") {
                                        interactiveBlockId = id
                                    }
                                }
                            }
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
                        lineSpacing: 3.5,
                        hasInlineFormula: item.hasInlineFormula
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
                        lineSpacing: 3.5,
                        hasInlineFormula: item.hasInlineFormula
                    )
                }
            }
        }
    }

    @ViewBuilder
    private func blockquoteView(lines: [String], blockId: String, hasInlineFormula: Bool, isVolatileTail: Bool = false) -> some View {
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
                lineSpacing: 3.5,
                hasInlineFormula: hasInlineFormula,
                isVolatileTail: isVolatileTail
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

    private static func exceedsLineLimit(_ text: String, limit: Int) -> Bool {
        var newlines = 0
        for byte in text.utf8 {
            if byte == 0x0A {
                newlines += 1
                if newlines >= limit { return true }
            }
        }
        return false
    }

    @ViewBuilder
    private func quoteCard(_ quote: ParsedUserQuote) -> some View {
        let isExpanded = expandedQuoteIds.contains(quote.id)
        let isLong = quote.text.count > 160 || Self.exceedsLineLimit(quote.text, limit: maxPreviewLines)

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
    private let lock = NSLock()
    private var generation: UInt64 = 0

    private init() {
        cache.countLimit = 120
        cache.totalCostLimit = 64 * 1024 * 1024
        NotificationCenter.default.addObserver(
            forName: Notification.Name("io.harnesshub.ios.sessionCachesDidReset"),
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.removeAll()
        }
    }

    public var currentGeneration: UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return generation
    }

    public func image(forKey key: String) -> UIImage? {
        lock.lock()
        defer { lock.unlock() }
        return cache.object(forKey: key as NSString)
    }

    public func store(_ image: UIImage, forKey key: String, expectedGeneration: UInt64? = nil) {
        lock.lock()
        defer { lock.unlock() }
        if let expectedGeneration, expectedGeneration != generation {
            return
        }
        let pixels = image.size.width * image.scale * image.size.height * image.scale
        let cost = max(1, Int(pixels * 4))
        cache.setObject(image, forKey: key as NSString, cost: cost)
    }

    public func removeAll() {
        lock.lock()
        generation &+= 1
        cache.removeAllObjects()
        lock.unlock()
        Task { await HubImageInFlightCoordinator.shared.reset() }
    }
}

private actor HubImageInFlightCoordinator {
    static let shared = HubImageInFlightCoordinator()

    private struct RequestKey: Hashable {
        let generation: UInt64
        let key: String
    }

    private let failureCooldownSeconds: TimeInterval = 6.0
    private var inFlight: [RequestKey: Task<UIImage?, Never>] = [:]
    private var recentFailures: [RequestKey: Date] = [:]

    func fetch(
        generation: UInt64,
        key: String,
        forceReload: Bool,
        work: @escaping @Sendable () async -> UIImage?
    ) async -> UIImage? {
        let reqKey = RequestKey(generation: generation, key: key)
        if let existing = inFlight[reqKey] {
            return await existing.value
        }
        let now = Date()
        if !forceReload, let failedAt = recentFailures[reqKey] {
            if now.timeIntervalSince(failedAt) < failureCooldownSeconds {
                return nil
            }
            recentFailures.removeValue(forKey: reqKey)
        } else if forceReload {
            recentFailures.removeValue(forKey: reqKey)
        }

        let task = Task<UIImage?, Never> {
            await work()
        }
        inFlight[reqKey] = task
        let result = await task.value
        inFlight.removeValue(forKey: reqKey)
        if result == nil {
            if recentFailures.count >= 256 {
                recentFailures.removeAll(keepingCapacity: true)
            }
            recentFailures[reqKey] = Date()
        } else {
            recentFailures.removeValue(forKey: reqKey)
        }
        return result
    }

    func reset() {
        for task in inFlight.values {
            task.cancel()
        }
        inFlight.removeAll()
        recentFailures.removeAll()
    }
}

private enum HubImageLoader {
    private nonisolated static func decodeAndPrepare(_ data: Data) async -> UIImage? {
        guard !data.isEmpty, let decoded = UIImage(data: data) else { return nil }
        return await decoded.byPreparingForDisplay() ?? decoded
    }

    static func fetchImage(
        for key: String,
        loadImage: (@Sendable (String) async -> Data?)?,
        forceReload: Bool = false
    ) async -> UIImage? {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let startGeneration = HubDecodedImageCache.shared.currentGeneration

        if let cached = HubDecodedImageCache.shared.image(forKey: trimmed) {
            return cached
        }

        return await HubImageInFlightCoordinator.shared.fetch(
            generation: startGeneration,
            key: trimmed,
            forceReload: forceReload
        ) {
            if let cached = HubDecodedImageCache.shared.image(forKey: trimmed) {
                return cached
            }

            if let inlineData = decodeDataURL(trimmed),
               let prepared = await Task.detached(priority: .utility, operation: {
                   await decodeAndPrepare(inlineData)
               }).value {
                HubDecodedImageCache.shared.store(prepared, forKey: trimmed, expectedGeneration: startGeneration)
                return prepared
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

            guard !Task.isCancelled,
                  let data = rawData, !data.isEmpty,
                  let prepared = await Task.detached(priority: .utility, operation: {
                      await decodeAndPrepare(data)
                  }).value else {
                return nil
            }

            HubDecodedImageCache.shared.store(prepared, forKey: trimmed, expectedGeneration: startGeneration)
            return prepared
        }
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
    var body: some View {
        ZStack {
            HubTheme.surfaceElevated
            Image(systemName: "photo")
                .font(.system(size: 18, weight: .regular))
                .foregroundStyle(HubTheme.textTertiary.opacity(0.6))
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
        let startGeneration = HubDecodedImageCache.shared.currentGeneration
        let loaded = await HubImageLoader.fetchImage(
            for: key,
            loadImage: loadImage,
            forceReload: reloadToken > 0
        )
        guard !Task.isCancelled, HubDecodedImageCache.shared.currentGeneration == startGeneration else { return }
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
        let startGeneration = HubDecodedImageCache.shared.currentGeneration
        let loaded = await HubImageLoader.fetchImage(
            for: key,
            loadImage: loadImage,
            forceReload: reloadToken > 0
        )
        guard !Task.isCancelled, HubDecodedImageCache.shared.currentGeneration == startGeneration else { return }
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
    var canAcceptImagePaste: (() -> Bool)?
    var onImagePasteRejected: (() -> Void)?
    private var measuredHeights: [Int: CGFloat] = [:]
    private var lastReportedHeight: CGFloat = -1
    private var lastMeasuredWidth: CGFloat = 0
    private var lastMeasuredRawHeight: CGFloat = -1
    private var lastMeasuredTextLength: Int = 0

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

    private static func widthBucket(for width: CGFloat) -> Int {
        Int((width * 2.0).rounded())
    }

    func naturalHeight(for width: CGFloat) -> CGFloat {
        let bucket = Self.widthBucket(for: width)
        if let existing = measuredHeights[bucket] { return existing }
        let height = sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        if measuredHeights.count >= 4 { measuredHeights.removeAll(keepingCapacity: true) }
        measuredHeights[bucket] = height
        lastMeasuredWidth = width
        lastMeasuredRawHeight = height
        lastMeasuredTextLength = (text ?? "").utf16.count
        return height
    }

    func updateMeasuredHeightIfNeeded(minHeight: CGFloat, maxHeight: CGFloat) {
        let width = bounds.width > 20 ? bounds.width : lastMeasuredWidth
        guard width > 20 else {
            invalidateIntrinsicContentSize()
            return
        }
        let currentLen = (text ?? "").utf16.count
        let bucket = Self.widthBucket(for: width)
        if isScrollEnabled && lastReportedHeight >= maxHeight - 0.5 &&
            lastMeasuredRawHeight > maxHeight + 24 &&
            currentLen >= lastMeasuredTextLength &&
            abs(width - lastMeasuredWidth) < 0.5 {
            measuredHeights.removeAll(keepingCapacity: true)
            measuredHeights[bucket] = lastMeasuredRawHeight
            lastMeasuredTextLength = currentLen
            return
        }
        let rawHeight = sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        measuredHeights.removeAll(keepingCapacity: true)
        measuredHeights[bucket] = rawHeight
        lastMeasuredWidth = width
        lastMeasuredRawHeight = rawHeight
        lastMeasuredTextLength = currentLen
        let clamped = min(max(rawHeight, minHeight), maxHeight)
        let needsScroll = rawHeight > maxHeight + 1
        let enabledScrollNow = !isScrollEnabled && needsScroll
        if isScrollEnabled != needsScroll {
            isScrollEnabled = needsScroll
            if enabledScrollNow {
                scrollRangeToVisible(selectedRange)
            }
        }
        if lastReportedHeight < 0 || abs(clamped - lastReportedHeight) > 0.5 {
            lastReportedHeight = clamped
            super.invalidateIntrinsicContentSize()
        }
    }

    func recordReportedHeight(_ height: CGFloat, width: CGFloat) {
        lastReportedHeight = height
        lastMeasuredWidth = width
    }

    override func invalidateIntrinsicContentSize() {
        measuredHeights.removeAll(keepingCapacity: true)
        lastReportedHeight = -1
        lastMeasuredRawHeight = -1
        super.invalidateIntrinsicContentSize()
    }

    override func paste(_ sender: Any?) {
        if UIPasteboard.general.hasImages && canAcceptImagePaste?() == false {
            onImagePasteRejected?()
            guard UIPasteboard.general.hasStrings else { return }
        }
        super.paste(sender)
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
    var programmaticSelection: NSRange? = nil
    var programmaticSelectionRevision: Int = 0
    var onSelectionOrTextUpdated: ((String, NSRange?) -> Void)? = nil
    var onUserEditActivity: ((Bool) -> Void)? = nil
    var onMarkedTextEnded: (() -> Void)? = nil
    var canAcceptImagePaste: (() -> Bool)? = nil
    var onImagePasteRejected: (() -> Void)? = nil

    @MainActor
    static func flushActiveMarkedText() {
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows where window.isKeyWindow {
                if let composer = findFirstResponderComposer(in: window) {
                    composer.unmarkText()
                    if let delegate = composer.delegate {
                        delegate.textViewDidChange?(composer)
                    }
                    return
                }
            }
        }
    }

    @MainActor
    private static func findFirstResponderComposer(in view: UIView) -> HubComposerUITextView? {
        if view.isFirstResponder, let composer = view as? HubComposerUITextView {
            return composer
        }
        for sub in view.subviews {
            if let found = findFirstResponderComposer(in: sub) {
                return found
            }
        }
        return nil
    }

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
        tv.canAcceptImagePaste = canAcceptImagePaste
        tv.onImagePasteRejected = onImagePasteRejected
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
        uiView.canAcceptImagePaste = canAcceptImagePaste
        uiView.onImagePasteRejected = onImagePasteRejected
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
        if let pending = coord.pendingFocusTransition, isFocused == pending {
            coord.pendingFocusTransition = nil
        }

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
        uiView.recordReportedHeight(clamped, width: width)
        return CGSize(width: width, height: clamped)
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: NativeComposerTextView
        var lastFocusToken: Int = 0
        var lastCommittedText: String = ""
        var lastProgrammaticSelectionRevision: Int = 0
        var pendingFocusTransition: Bool? = nil
        var lastUserEditAt: CFAbsoluteTime = 0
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
            parent.onMarkedTextEnded?()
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
            if !isApplyingModelText {
                lastUserEditAt = CFAbsoluteTimeGetCurrent()
                parent.onUserEditActivity?(textView.markedTextRange != nil)
            }
            if let composerView = textView as? HubComposerUITextView {
                composerView.syncPlaceholderVisibility()
                composerView.updateMeasuredHeightIfNeeded(minHeight: parent.minHeight, maxHeight: parent.maxHeight)
            } else {
                textView.invalidateIntrinsicContentSize()
            }
            guard !isApplyingModelText, textView.markedTextRange == nil else {
                publishSelection(from: textView)
                return
            }
            if parent.text != lastCommittedText {
                let liveText = textView.text ?? ""
                if liveText != lastCommittedText && liveText.hasPrefix(lastCommittedText) {
                    let committedSuffix = String(liveText.dropFirst(lastCommittedText.count))
                    let merged = parent.text + committedSuffix
                    lastCommittedText = merged
                    parent.text = merged
                    parent.onTextChanged?(merged)
                    applyModelText(to: textView)
                } else {
                    applyModelText(to: textView)
                }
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
            let hasPendingSelection = parent.programmaticSelectionRevision != lastProgrammaticSelectionRevision
            let liveText = textView.text ?? ""
            if modelText == lastCommittedText && liveText == modelText && !hasPendingSelection {
                return
            }
            if textView.isFirstResponder,
               !hasPendingSelection,
               !modelText.isEmpty,
               liveText != modelText,
               (CFAbsoluteTimeGetCurrent() - lastUserEditAt) < 0.35,
               liveText.hasPrefix(modelText) {
                lastCommittedText = liveText
                if parent.text != liveText {
                    parent.text = liveText
                }
                return
            }
            lastCommittedText = modelText
            if liveText != modelText {
                isApplyingModelText = true
                defer { isApplyingModelText = false }
                textView.text = modelText
                textView.invalidateIntrinsicContentSize()
                (textView as? HubComposerUITextView)?.syncPlaceholderVisibility()
            }
            if hasPendingSelection {
                lastProgrammaticSelectionRevision = parent.programmaticSelectionRevision
                if let range = parent.programmaticSelection, NSMaxRange(range) <= modelText.utf16.count {
                    isApplyingModelText = true
                    defer { isApplyingModelText = false }
                    textView.selectedRange = range
                }
            } else if !textView.isFirstResponder || (CFAbsoluteTimeGetCurrent() - lastUserEditAt) >= 0.35 {
                if let range = parent.selection?.wrappedValue, NSMaxRange(range) <= modelText.utf16.count, textView.selectedRange != range {
                    isApplyingModelText = true
                    defer { isApplyingModelText = false }
                    textView.selectedRange = range
                }
            }
        }

        private func publishSelection(from textView: UITextView) {
            guard !isApplyingModelText else { return }
            let value = textView.markedTextRange == nil ? textView.selectedRange : nil
            if let selection = parent.selection, selection.wrappedValue != value {
                selection.wrappedValue = value
            }
            if let onUpdate = parent.onSelectionOrTextUpdated {
                onUpdate(textView.text ?? "", value)
            }
        }
    }
}

struct NativeAssistedComposer: View {
    private final class LiveSelectionBox {
        var current: NSRange?
    }

    let coordinator: AppCoordinator
    let harness: String
    let cwd: String
    let isChat: Bool
    let isRunning: Bool
    var insertOnly = false
    let placeholder: String
    @Binding var text: String
    @Binding var isFocused: Bool
    var minHeight: CGFloat = 38
    var maxHeight: CGFloat = 148
    var focusRequestToken = 0
    var canAcceptImagePaste: (() -> Bool)? = nil
    var onImagePasteRejected: (() -> Void)? = nil
    let canSubmit: () -> Bool
    let onSubmit: () -> Void
    var onTextChanged: ((String) -> Void)? = nil
    let onSlashAction: (HubSlashCommand) -> Bool

    @State private var liveSelectionBox = LiveSelectionBox()
    @State private var programmaticSelection: NSRange?
    @State private var programmaticSelectionRevision: Int = 0
    @State private var activeTrigger: HubComposerTrigger?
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

    private func updateTrigger(text: String, selection: NSRange?) {
        guard isFocused, let selection else {
            if activeTrigger != nil { activeTrigger = nil }
            return
        }
        let next = HubComposerTrigger.detect(in: text, selection: selection)
        if next != activeTrigger {
            activeTrigger = next
        }
    }

    var body: some View {
        let currentTrigger = isFocused ? activeTrigger : nil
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
                text: $text,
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
                programmaticSelection: programmaticSelection,
                programmaticSelectionRevision: programmaticSelectionRevision,
                onSelectionOrTextUpdated: { updatedText, updatedSelection in
                    liveSelectionBox.current = updatedSelection
                    updateTrigger(text: updatedText, selection: updatedSelection)
                },
                onUserEditActivity: { hasMarkedText in
                    coordinator.noteUserComposerEdit(hasMarkedText: hasMarkedText)
                },
                onMarkedTextEnded: {
                    coordinator.clearMarkedTextComposition()
                },
                canAcceptImagePaste: canAcceptImagePaste,
                onImagePasteRejected: onImagePasteRejected
            )
        }
        .onChange(of: isFocused) { _, focused in
            if focused {
                updateTrigger(text: text, selection: liveSelectionBox.current)
            } else if activeTrigger != nil {
                activeTrigger = nil
            }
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
        guard let trigger = activeTrigger else { return }
        let insertion: String
        switch option {
        case .command(let command):
            insertion = onSlashAction(command) ? "" : (command.actionInsertText.isEmpty ? command.cmd : command.actionInsertText)
        case .mention(let item):
            insertion = item.insertText
        }
        guard let result = trigger.replacing(in: text, with: insertion) else { return }
        liveSelectionBox.current = result.selection
        programmaticSelection = result.selection
        programmaticSelectionRevision &+= 1
        activeTrigger = nil
        coordinator.noteUserComposerEdit(hasMarkedText: false)
        text = result.text
        onTextChanged?(text)
    }
}

/// Observe draft characters inside the editor. The surrounding dock only observes whether
/// there is anything to send, so committed keystrokes do not rebuild its controls.
struct NativeObservedAssistedComposer: View {
    let coordinator: AppCoordinator
    let harness: String
    let cwd: String
    let isChat: Bool
    let isRunning: Bool
    var insertOnly = false
    let placeholder: String
    let composer: HubComposerState
    @Binding var isFocused: Bool
    var minHeight: CGFloat = 38
    var maxHeight: CGFloat = 148
    var focusRequestToken = 0
    var canAcceptImagePaste: (() -> Bool)? = nil
    var onImagePasteRejected: (() -> Void)? = nil
    let canSubmit: () -> Bool
    let onSubmit: () -> Void
    var onTextChanged: ((String) -> Void)? = nil
    let onSlashAction: (HubSlashCommand) -> Bool

    var body: some View {
        @Bindable var composer = composer
        NativeAssistedComposer(
            coordinator: coordinator, harness: harness, cwd: cwd, isChat: isChat, isRunning: isRunning,
            insertOnly: insertOnly, placeholder: placeholder, text: $composer.text, isFocused: $isFocused,
            minHeight: minHeight, maxHeight: maxHeight, focusRequestToken: focusRequestToken,
            canAcceptImagePaste: canAcceptImagePaste, onImagePasteRejected: onImagePasteRejected,
            canSubmit: canSubmit, onSubmit: onSubmit, onTextChanged: onTextChanged, onSlashAction: onSlashAction
        )
    }
}
#endif
