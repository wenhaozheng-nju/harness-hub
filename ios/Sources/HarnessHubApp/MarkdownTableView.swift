import SwiftUI
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif

/// A scrolling Markdown table with shared column widths and multiline rows.
struct MarkdownTableView: View {
    let headers: [String]
    let rows: [[String]]

    var body: some View {
        let columnCount = max(headers.count, rows.map(\.count).max() ?? 0)
        if columnCount > 0 {
            ScrollView(.horizontal, showsIndicators: true) {
                MarkdownTableLayout(columnCount: columnCount) {
                    if !headers.isEmpty {
                        cells(for: headers, count: columnCount, isHeader: true, background: HubTheme.surfaceElevated)
                    }
                    ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                        cells(for: row, count: columnCount, isHeader: false,
                              background: index.isMultiple(of: 2) ? HubTheme.surface : HubTheme.surfaceSubtle)
                    }
                }
                .background(HubTheme.border)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                        .allowsHitTesting(false)
                }
            }
        }
    }

    private func cells(for row: [String], count: Int, isHeader: Bool, background: Color) -> some View {
        ForEach(0..<count, id: \.self) { column in
            cellText(row.indices.contains(column) ? row[column] : "", isHeader: isHeader)
                .padding(.horizontal, 10)
                .padding(.vertical, isHeader ? 8 : 7)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .background(background)
        }
    }

    @ViewBuilder
    private func cellText(_ text: String, isHeader: Bool) -> some View {
#if os(iOS)
        if !MarkdownFormula.inlineMatches(in: text).isEmpty {
            SelectableQuoteTextView(text: text, fontSize: 13, fontWeight: isHeader ? .semibold : .regular,
                                    lineSpacing: 2.5, enableQuoteAction: false)
        } else {
            plainCellText(text, isHeader: isHeader)
        }
#else
        plainCellText(text, isHeader: isHeader)
#endif
    }

    private func plainCellText(_ text: String, isHeader: Bool) -> some View {
        Text(HubInlineMarkdown.attributedString(text, fontSize: 13, weight: isHeader ? .semibold : .regular))
            .foregroundStyle(HubTheme.textPrimary)
            .lineSpacing(2.5)
            .fixedSize(horizontal: false, vertical: true)
    }
}

struct MarkdownTableLayout: Layout {
    let columnCount: Int
    private let separator: CGFloat = 0.5

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let (widths, heights) = measure(subviews)
        return CGSize(width: total(widths), height: total(heights))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let (widths, heights) = measure(subviews)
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

    // Measure wrapped heights only after every column has its final width.
    // A height measured at a cell's ideal width can be only one line tall.
    private func measure(_ subviews: Subviews) -> (widths: [CGFloat], heights: [CGFloat]) {
        guard columnCount > 0, !subviews.isEmpty else { return ([], []) }
        var widths = Array(repeating: CGFloat(92), count: columnCount)
        for (index, cell) in subviews.enumerated() {
            let column = index % columnCount
            widths[column] = max(widths[column], min(280, cell.sizeThatFits(.unspecified).width))
        }
        var heights = Array(repeating: CGFloat.zero, count: (subviews.count - 1) / columnCount + 1)
        for (index, cell) in subviews.enumerated() {
            let row = index / columnCount
            let proposal = ProposedViewSize(width: widths[index % columnCount], height: nil)
            heights[row] = max(heights[row], ceil(cell.sizeThatFits(proposal).height))
        }
        return (widths, heights)
    }

    private func total(_ sizes: [CGFloat]) -> CGFloat {
        sizes.reduce(0, +) + separator * CGFloat(max(0, sizes.count - 1))
    }
}
