#if os(iOS)
import SwiftMath
import UIKit
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif

enum MarkdownMath {
    private static let fullDocument = try! NSRegularExpression(pattern:
        #"\\(?:documentclass|usepackage|begin\{document\})"#
    )
    @MainActor private static let imageCache: NSCache<NSString, MarkdownMathAttachment> = {
        let cache = NSCache<NSString, MarkdownMathAttachment>()
        cache.totalCostLimit = 12 * 1024 * 1024
        return cache
    }()
    @MainActor private static var failedKeys: Set<String> = []
    @MainActor private static let maxFailedKeys = 256

    static func fencedFormula(language: String, code: String) -> String? {
        let lang = language.lowercased()
        if lang == "math" { return code }
        guard lang == "latex" || lang == "tex",
              fullDocument.firstMatch(in: code, range: NSRange(code.startIndex..., in: code)) == nil
        else { return nil }
        return code
    }

    @MainActor
    private static func colorKey(_ color: UIColor) -> String {
        var r: CGFloat = 0
        var g: CGFloat = 0
        var b: CGFloat = 0
        var a: CGFloat = 0
        if color.getRed(&r, green: &g, blue: &b, alpha: &a) {
            return "\(Int((r * 255).rounded())),\(Int((g * 255).rounded())),\(Int((b * 255).rounded())),\(Int((a * 255).rounded()))"
        }
        var white: CGFloat = 0
        if color.getWhite(&white, alpha: &a) {
            return "w\(Int((white * 255).rounded())),\(Int((a * 255).rounded()))"
        }
        return String(ObjectIdentifier(color).hashValue)
    }

    @MainActor
    private static func recordFailure(_ key: String) {
        if failedKeys.count >= maxFailedKeys {
            failedKeys.removeAll(keepingCapacity: true)
        }
        failedKeys.insert(key)
    }

    @MainActor
    static func image(tex: String, size: CGFloat, color: UIColor, display: Bool) -> (UIImage, CGFloat)? {
        // SwiftMath recurses through brace groups. Keep untrusted transcript input within
        // a bounded length and nesting depth, and show the source if it cannot be drawn.
        guard !tex.isEmpty, tex.utf16.count <= 2_048 else { return nil }
        let rawKey = "\(display ? 1 : 0)|\(Int((size * 2).rounded()))|\(colorKey(color))|\(tex)"
        let key = rawKey as NSString
        if let cached = imageCache.object(forKey: key), let image = cached.image {
            return (image, -cached.bounds.minY)
        }
        if failedKeys.contains(rawKey) {
            return nil
        }
        var nesting = 0
        var escaped = false
        for char in tex {
            if escaped { escaped = false; continue }
            switch char {
            case "\\": escaped = true
            case "{": nesting += 1
            case "}": nesting -= 1
            default: break
            }
            guard (0...64).contains(nesting) else {
                recordFailure(rawKey)
                return nil
            }
        }
        guard nesting == 0 else {
            recordFailure(rawKey)
            return nil
        }
        if tex.utf16.count > 128 {
            let probe = MTMathUILabel(frame: .zero)
            probe.fontSize = size
            probe.labelMode = display ? .display : .text
            probe.latex = tex
            guard probe.error == nil else {
                recordFailure(rawKey)
                return nil
            }
            let bounds = probe.intrinsicContentSize
            guard bounds.width <= 3_000, bounds.height <= 1_500,
                  bounds.width * bounds.height <= 240_000 else {
                recordFailure(rawKey)
                return nil
            }
        }

        var renderer = MathImage(latex: tex, fontSize: size, textColor: color, labelMode: display ? .display : .text)
        let (error, image, layout) = renderer.asImage()
        guard error == nil, let image, let layout, image.size.width > 0, image.size.height > 0 else {
            recordFailure(rawKey)
            return nil
        }
        if let pixels = image.cgImage {
            imageCache.setObject(MarkdownMathAttachment(image: image, descent: layout.descent, source: tex),
                                 forKey: key, cost: pixels.bytesPerRow * pixels.height)
        }
        return (image, layout.descent)
    }

    @MainActor
    static func selectedSource(in attributed: NSAttributedString, range: NSRange) -> String? {
        guard let snippet = HubQuoteSelection.snippet(in: attributed.string, range: range) else { return nil }
        guard snippet.contains("\u{FFFC}") else { return snippet }
        let selected = attributed.attributedSubstring(from: range)
        let source = NSMutableString(string: selected.string)
        selected.enumerateAttribute(.attachment, in: NSRange(location: 0, length: selected.length), options: .reverse) {
            value, span, _ in
            guard let math = value as? MarkdownMathAttachment else { return }
            source.replaceCharacters(in: span, with: math.source)
        }
        return (source as String).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

final class MarkdownMathAttachment: NSTextAttachment {
    let source: String

    init(image: UIImage, descent: CGFloat, source: String) {
        self.source = source
        super.init(data: nil, ofType: nil)
        self.image = image
        self.bounds = CGRect(x: 0, y: -descent, width: image.size.width, height: image.size.height)
    }

    required init?(coder: NSCoder) { nil }

    override func attachmentBounds(for textContainer: NSTextContainer?, proposedLineFragment lineFrag: CGRect,
                                   glyphPosition position: CGPoint, characterIndex charIndex: Int) -> CGRect {
        guard lineFrag.width > 0, lineFrag.width < bounds.width else { return bounds }
        let scale = lineFrag.width / bounds.width
        return CGRect(x: 0, y: bounds.minY * scale, width: lineFrag.width, height: bounds.height * scale)
    }
}
#endif
