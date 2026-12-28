import SwiftUI
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif

private struct MarkdownTableCellItem: Identifiable {
    let id: String
    let text: String
    let isHeader: Bool
    let background: Color
}

/// A scrolling Markdown table with shared column widths and multiline rows.
struct MarkdownTableView: View {
    let headers: [String]
    let rows: [[String]]
    var compactOverride: Bool? = nil
    var hasInlineFormula: Bool? = nil
    var isStreaming: Bool = false
#if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
#endif

    private var isCompactWidth: Bool {
        if let compactOverride { return compactOverride }
#if os(iOS)
        return horizontalSizeClass == .compact
#else
        return false
#endif
    }

    private var tableSignature: Int {
        var hasher = Hasher()
        hasher.combine(isCompactWidth)
        hasher.combine(headers)
        hasher.combine(rows)
        return hasher.finalize()
    }

    var body: some View {
        let columnCount = max(headers.count, rows.map(\.count).max() ?? 0)
        if columnCount > 0 {
            let flatCells = buildCells(columnCount: columnCount)
            let minColWidth: CGFloat = isCompactWidth ? 64 : 80
            let maxColWidth: CGFloat = isCompactWidth ? 200 : 280
            ScrollView(.horizontal, showsIndicators: true) {
                MarkdownTableLayout(
                    columnCount: columnCount,
                    minColumnWidth: minColWidth,
                    maxColumnWidth: maxColWidth,
                    tableSignature: isStreaming ? 0 : tableSignature
                ) {
                    ForEach(flatCells) { item in
                        cellText(item)
                        .padding(.horizontal, isCompactWidth ? 8 : 10)
                        .padding(.vertical, item.isHeader ? 8 : 7)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .background(item.background)
                        .clipped()
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .background(HubTheme.border)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                        .allowsHitTesting(false)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private func cellText(_ item: MarkdownTableCellItem) -> some View {
        let size: CGFloat = isCompactWidth ? 12.5 : 13
#if os(iOS)
        let shouldProbeFormula = hasInlineFormula ?? true
        if shouldProbeFormula && !MarkdownFormula.inlineMatches(in: item.text).isEmpty {
            SelectableQuoteTextView(text: Self.prepareCellDisplayText(item.text), fontSize: size, fontWeight: item.isHeader ? .semibold : .regular,
                                    lineSpacing: 2.5, enableQuoteAction: false, isStreaming: isStreaming)
        } else {
            plainCellText(item, size: size)
        }
#else
        plainCellText(item, size: size)
#endif
    }

    private func plainCellText(_ item: MarkdownTableCellItem, size: CGFloat) -> some View {
        Text(HubInlineMarkdown.attributedString(
            Self.prepareCellDisplayText(item.text), fontSize: size, weight: item.isHeader ? .semibold : .regular,
            cacheable: !isStreaming
        ))
        .foregroundStyle(HubTheme.textPrimary)
        .lineSpacing(2.5)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func buildCells(columnCount: Int) -> [MarkdownTableCellItem] {
        var items: [MarkdownTableCellItem] = []
        items.reserveCapacity((rows.count + (headers.isEmpty ? 0 : 1)) * columnCount)
        var rowCursor = 0
        if !headers.isEmpty {
            for col in 0..<columnCount {
                let text = headers.indices.contains(col) ? headers[col] : ""
                items.append(MarkdownTableCellItem(
                    id: "h-\(col)",
                    text: text,
                    isHeader: true,
                    background: HubTheme.surfaceElevated
                ))
            }
            rowCursor += 1
        }
        for (rowIdx, row) in rows.enumerated() {
            let bg = rowIdx.isMultiple(of: 2) ? HubTheme.surface : HubTheme.surfaceSubtle
            for col in 0..<columnCount {
                let text = row.indices.contains(col) ? row[col] : ""
                items.append(MarkdownTableCellItem(
                    id: "r-\(rowCursor)-\(col)",
                    text: text,
                    isHeader: false,
                    background: bg
                ))
            }
            rowCursor += 1
        }
        return items
    }

    /// Normalizes HTML line breaks and inserts soft-wrap points inside long unbroken
    /// tokens (such as file paths, URLs, or hashes) so mobile cells wrap cleanly without bleeding.
    static func prepareCellDisplayText(_ raw: String) -> String {
        var text = raw
        if text.contains("<") {
            text = text.replacingOccurrences(
                of: "<br\\s*/?>",
                with: "\n",
                options: [.regularExpression, .caseInsensitive]
            )
        }
#if os(iOS) || canImport(HarnessHubCore)
        let formulaRanges: [Range<String.Index>] = MarkdownFormula.inlineMatches(in: text).compactMap { Range($0.range, in: text) }
#else
        let formulaRanges: [Range<String.Index>] = []
#endif
        let breakChars: Set<Character> = ["/", "_", "-", ".", "?", "&", "=", ":"]
        var out = ""
        out.reserveCapacity(text.count + 8)
        var tokenRun = 0
        var inLinkTarget = false
        var prevChar: Character = " "
        var idx = text.startIndex
        while idx < text.endIndex {
            let ch = text[idx]
            let inFormula = formulaRanges.contains { $0.contains(idx) }
            if !inFormula {
                if prevChar == "]" && ch == "(" {
                    inLinkTarget = true
                } else if inLinkTarget && ch == ")" {
                    inLinkTarget = false
                }
            }
            out.append(ch)
            if ch.isWhitespace || inFormula {
                tokenRun = 0
            } else {
                tokenRun += 1
                if !inLinkTarget && tokenRun >= 16 && breakChars.contains(ch) {
                    out.append("\u{200B}")
                    tokenRun = 0
                }
            }
            prevChar = ch
            idx = text.index(after: idx)
        }
        return out
    }
}

struct MarkdownTableLayout: Layout {
    private final class MetricsBox: NSObject {
        let widths: [CGFloat]
        let heights: [CGFloat]
        init(widths: [CGFloat], heights: [CGFloat]) {
            self.widths = widths
            self.heights = heights
        }
    }

    nonisolated(unsafe) private static let metricsCache: NSCache<NSString, MetricsBox> = {
        let cache = NSCache<NSString, MetricsBox>()
        cache.countLimit = 256
        return cache
    }()

    let columnCount: Int
    var minColumnWidth: CGFloat = 72
    var maxColumnWidth: CGFloat = 240
    var tableSignature: Int = 0
    private let separator: CGFloat = 0.5

    struct CacheData {
        var widths: [CGFloat] = []
        var heights: [CGFloat] = []
        var proposalWidth: CGFloat? = nil
    }

    func makeCache(subviews: Subviews) -> CacheData {
        CacheData()
    }

    func updateCache(_ cache: inout CacheData, subviews: Subviews) {
        cache = CacheData()
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout CacheData) -> CGSize {
        let metrics = resolvedMetrics(subviews: subviews, proposalWidth: proposal.width, cache: &cache)
        return CGSize(width: total(metrics.widths), height: total(metrics.heights))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout CacheData) {
        let metrics = resolvedMetrics(subviews: subviews, proposalWidth: proposal.width, cache: &cache)
        let widths = metrics.widths
        let heights = metrics.heights
        var y = bounds.minY
        for (row, height) in heights.enumerated() {
            var x = bounds.minX
            for (column, width) in widths.enumerated() {
                let index = row * columnCount + column
                if index < subviews.count {
                    subviews[index].place(at: CGPoint(x: x, y: y), anchor: .topLeading,
                                          proposal: ProposedViewSize(width: width, height: height))
                }
                x += width + separator
            }
            y += height + separator
        }
    }

    private func resolvedMetrics(
        subviews: Subviews,
        proposalWidth: CGFloat?,
        cache: inout CacheData
    ) -> (widths: [CGFloat], heights: [CGFloat]) {
        if !cache.widths.isEmpty && cache.proposalWidth == proposalWidth {
            return (cache.widths, cache.heights)
        }
        let cacheKey: NSString? = {
            guard tableSignature != 0 else { return nil }
            let widthBucket: Int
            if let proposalWidth, proposalWidth.isFinite, proposalWidth > 0 {
                widthBucket = Int((proposalWidth * 2.0).rounded())
            } else {
                widthBucket = -1
            }
            return "\(tableSignature)|\(columnCount)|\(Int(minColumnWidth))|\(Int(maxColumnWidth))|\(widthBucket)" as NSString
        }()
        if let cacheKey, let hit = Self.metricsCache.object(forKey: cacheKey) {
            cache.widths = hit.widths
            cache.heights = hit.heights
            cache.proposalWidth = proposalWidth
            return (hit.widths, hit.heights)
        }
        let result = measure(subviews, proposalWidth: proposalWidth)
        if let cacheKey {
            Self.metricsCache.setObject(MetricsBox(widths: result.widths, heights: result.heights), forKey: cacheKey)
        }
        cache.widths = result.widths
        cache.heights = result.heights
        cache.proposalWidth = proposalWidth
        return result
    }

    // Measure wrapped heights only after every column has its final width.
    // A height measured at a cell's ideal width can be only one line tall.
    private func measure(_ subviews: Subviews, proposalWidth: CGFloat?) -> (widths: [CGFloat], heights: [CGFloat]) {
        guard columnCount > 0, !subviews.isEmpty else { return ([], []) }
        var widths = Array(repeating: minColumnWidth, count: columnCount)
        for (index, cell) in subviews.enumerated() {
            let column = index % columnCount
            let ideal = ceil(cell.sizeThatFits(.unspecified).width)
            widths[column] = max(widths[column], min(maxColumnWidth, ideal))
        }
        if let available = proposalWidth, available.isFinite, available > 0 {
            let currentTotal = total(widths)
            if currentTotal > 0 && currentTotal < available {
                var remaining = available - currentTotal
                let expandable = (0..<columnCount).filter { widths[$0] < maxColumnWidth }
                let capacity = expandable.reduce(CGFloat.zero) { $0 + (maxColumnWidth - widths[$1]) }
                if capacity > 0 {
                    let grant = min(remaining, capacity)
                    for col in expandable {
                        let room = maxColumnWidth - widths[col]
                        let delta = min(room, floor(grant * (room / capacity)))
                        widths[col] += delta
                        remaining -= delta
                    }
                }
            }
        }
        var heights = Array(repeating: CGFloat.zero, count: (subviews.count - 1) / columnCount + 1)
        for (index, cell) in subviews.enumerated() {
            let row = index / columnCount
            let proposal = ProposedViewSize(width: widths[index % columnCount], height: nil)
            heights[row] = max(heights[row], ceil(cell.sizeThatFits(proposal).height) + 2)
        }
        return (widths, heights)
    }

    private func total(_ sizes: [CGFloat]) -> CGFloat {
        sizes.reduce(0, +) + separator * CGFloat(max(0, sizes.count - 1))
    }
}
