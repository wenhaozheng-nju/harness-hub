import AppKit
import SwiftUI

// Render the real table component on macOS, where UIKit is unavailable.
private enum TestPalette {
    static let header = Color(red: 0.9, green: 0.1, blue: 0.1)
    static let even = Color(red: 0.1, green: 0.8, blue: 0.1)
    static let odd = Color(red: 0.1, green: 0.1, blue: 0.9)
}

enum HubTheme {
    static let surface = TestPalette.even
    static let surfaceElevated = TestPalette.header
    static let surfaceSubtle = TestPalette.odd
    static let textPrimary = Color.black
    static let border = Color.black
}

enum HubInlineMarkdown {
    static func attributedString(_ text: String, fontSize: CGFloat, weight: Font.Weight) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var result = (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
        for run in result.runs {
            let code = run.inlinePresentationIntent?.contains(.code) == true
            result[run.range].font = code
                ? .system(size: 11.5, weight: .medium, design: .monospaced)
                : .system(size: fontSize, weight: weight)
        }
        return result
    }
}

private struct Fixture: Decodable {
    let headers: [String]
    let rows: [[String]]

    static let regression = Fixture(
        headers: ["Verification", "Command / entry", "Result"],
        rows: [
            ["Tools", "`\(String(repeating: "tests/feature-output-validation.swift ", count: 15))`", "运行成功"],
            ["Readback", "`swift test`", "OK"],
            ["Refresh", "`scripts/check.sh`", String(repeating: "多行结果应完整可见。", count: 24)],
            ["Other"],
        ]
    )

    static let mobileStress = Fixture(
        headers: ["模块", "文件与长路径", "状态", "结果", "说明"],
        rows: [
            ["表格", "/workspace/harness-hub/ios/Sources/HarnessHubApp/MarkdownTableView.swift", "通过", "0 错位", "第一行<br>第二行<br/>第三行"],
            ["刷新", "[链接](https://example.com/long/path/with/segments)", "通过", "实时", "断线自动重连"],
            ["滚动", "短路径", "通过"],
        ]
    )

    static let narrowTwoCol = Fixture(
        headers: ["项", "值"],
        rows: [
            ["PID", "29434"],
            ["状态", "在线"],
        ]
    )
}

private enum Stripe: Equatable {
    case header, even, odd

    init?(_ color: NSColor?) {
        guard let rgb = color?.usingColorSpace(.deviceRGB) else { return nil }
        if rgb.redComponent > 0.6 && rgb.greenComponent < 0.35 && rgb.blueComponent < 0.35 {
            self = .header
        } else if rgb.greenComponent > 0.6 && rgb.redComponent < 0.35 && rgb.blueComponent < 0.35 {
            self = .even
        } else if rgb.blueComponent > 0.6 && rgb.redComponent < 0.35 && rgb.greenComponent < 0.35 {
            self = .odd
        } else {
            return nil
        }
    }
}

@main
struct MarkdownTableNativeLayoutCheck {
    @MainActor
    static func main() throws {
        let prepared = MarkdownTableView.prepareCellDisplayText("a<br>b<br/>/workspace/harness-hub/server/lib/unified-assistant.mjs [ok](https://example.com/a/b/c/d/e/f)")
        precondition(prepared.contains("a\nb\n"), "<br> tags must become newlines")
        precondition(prepared.contains("\u{200B}"), "long unbroken paths must receive soft-wrap points")
        precondition(prepared.contains("](https://example.com/a/b/c/d/e/f)"), "Markdown link target URLs must remain intact")

        let custom = try CommandLine.arguments.dropFirst().first.map { path in
            try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        }
        for width in [CGFloat(350), 390, 700, 830] {
            check(fixture: .regression, width: width, name: "portable fixture")
            check(fixture: .mobileStress, width: width, name: "mobile stress fixture")
            check(fixture: .narrowTwoCol, width: width, name: "narrow two-col fixture")
            if let custom { check(fixture: custom, width: width, name: "provided fixture") }
        }
    }

    @MainActor
    private static func check(fixture: Fixture, width: CGFloat, name: String) {
        let rows = (fixture.headers.isEmpty ? [] : [fixture.headers]) + fixture.rows
        let columns = rows.map(\.count).max() ?? 0
        let isCompact = width <= 430
        let maxColW: CGFloat = isCompact ? 200 : 280
        let minColW: CGFloat = isCompact ? 64 : 80
        let cellFontSize: CGFloat = isCompact ? 12.5 : 13
        let cellHPad: CGFloat = isCompact ? 8 : 10
        let renderer = ImageRenderer(content: MarkdownTableLayout(columnCount: columns, minColumnWidth: minColW, maxColumnWidth: maxColW) {
            ForEach(rows.indices, id: \.self) { row in
                let isHeader = !fixture.headers.isEmpty && row == 0
                let background = isHeader ? TestPalette.header
                    : (row - (fixture.headers.isEmpty ? 0 : 1)).isMultiple(of: 2) ? TestPalette.even : TestPalette.odd
                ForEach(0..<columns, id: \.self) { column in
                    let text = MarkdownTableView.prepareCellDisplayText(rows[row].indices.contains(column) ? rows[row][column] : "")
                    Text(HubInlineMarkdown.attributedString(text, fontSize: cellFontSize, weight: isHeader ? .semibold : .regular))
                        .lineSpacing(2.5)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, cellHPad)
                        .padding(.vertical, isHeader ? 8 : 7)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .background(background)
                        .clipped()
                }
            }
        }.frame(width: width, alignment: .leading).clipped())
        renderer.scale = 2
        guard let image = renderer.cgImage else { fatalError("Unable to render \(name)") }
        let pixels = NSBitmapImageRep(cgImage: image)

        // The probe runs down the padding, beyond the border and before text starts.
        var bands: [(Stripe, Int)] = []
        for y in 0..<pixels.pixelsHigh {
            guard let stripe = Stripe(pixels.colorAt(x: 8, y: y)) else { continue }
            if bands.last?.0 == stripe {
                bands[bands.count - 1].1 += 1
            } else {
                bands.append((stripe, 1))
            }
        }
        let expected = (fixture.headers.isEmpty ? [] : [Stripe.header]) + fixture.rows.indices.map {
            $0.isMultiple(of: 2) ? Stripe.even : Stripe.odd
        }
        precondition(bands.map(\.0) == expected, "\(name) at \(width)pt has missing or overlapping row backgrounds: \(bands)")

        let offset = fixture.headers.isEmpty ? 0 : 1
        let heights = bands.map { CGFloat($0.1) / renderer.scale }
        let fullTable = ImageRenderer(content: MarkdownTableView(headers: fixture.headers, rows: fixture.rows, compactOverride: isCompact).frame(width: width))
        precondition((fullTable.cgImage?.height ?? 0) >= Int(heights.reduce(0, +)),
                     "The production scroll view clipped the measured table height")
        for (index, row) in fixture.rows.enumerated() {
            let minimum = row.map { text in
                let cell = ImageRenderer(content: Text(HubInlineMarkdown.attributedString(MarkdownTableView.prepareCellDisplayText(text), fontSize: cellFontSize, weight: .regular))
                    .lineSpacing(2.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(width: maxColW - cellHPad * 2))
                return CGFloat(cell.cgImage?.height ?? 0) + 14
            }.max() ?? 0
            precondition(heights[index + offset] >= minimum - 3,
                         "\(name) row \(index) at \(width)pt is \(heights[index + offset])pt, needs at least \(minimum)pt")
        }
        print("\(name), width \(Int(width))pt: distinct row heights \(heights.map(Int.init))")
    }
}
