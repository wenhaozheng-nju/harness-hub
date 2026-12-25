import Foundation

public enum HubQuoteSelection {
    public static func snippet(in text: String, range: NSRange) -> String? {
        let value = text as NSString
        guard range.location >= 0, range.location <= value.length,
              range.length > 0, range.length <= value.length - range.location,
              value.rangeOfComposedCharacterSequences(for: range) == range else { return nil }
        let snippet = value.substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
        return snippet.isEmpty ? nil : snippet
    }

    public static func retainedRange(_ range: NSRange, from oldText: String, to newText: String) -> NSRange? {
        guard range.location >= 0, range.location <= min(oldText.utf16.count, newText.utf16.count),
              range.length >= 0, range.length <= min(oldText.utf16.count, newText.utf16.count) - range.location else { return nil }
        let end = range.location + range.length
        // If preceding text changes, the same offsets can identify a different passage.
        guard oldText.utf16.prefix(end).elementsEqual(newText.utf16.prefix(end)) else { return nil }
        if range.length > 0, (newText as NSString).rangeOfComposedCharacterSequences(for: range) != range { return nil }
        return range
    }
}

public struct QuoteReplyItem: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var sourceLabel: String
    public var messageId: String?
    public var selectedText: String
    public var createdAt: Date

    public init(
        id: String = UUID().uuidString,
        sourceLabel: String,
        messageId: String? = nil,
        selectedText: String,
        createdAt: Date = Date()
    ) {
        self.id = id
        let cleanSource = sourceLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        self.sourceLabel = cleanSource.isEmpty ? "消息片段" : cleanSource
        self.messageId = messageId
        self.selectedText = QuotePromptFormatter.normalizeSnippet(selectedText)
        self.createdAt = createdAt
    }

    public static func fromDiffLine(
        file: String,
        line: Int?,
        code: String,
        side: String = ""
    ) -> QuoteReplyItem {
        let cleanFile = file.trimmingCharacters(in: .whitespacesAndNewlines)
        let filePart = cleanFile.isEmpty ? "workspace.diff" : cleanFile
        let linePart = line.map { ":L\($0)" } ?? ""
        let sideSuffix: String
        switch side.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "add", "+", "new", "right": sideSuffix = " (+)"
        case "del", "-", "old", "left": sideSuffix = " (-)"
        default: sideSuffix = ""
        }
        let source = "Diff · \(filePart)\(linePart)\(sideSuffix)"
        let msgId = "diff:\(filePart):\(line.map(String.init) ?? "file")"
        return QuoteReplyItem(sourceLabel: source, messageId: msgId, selectedText: code)
    }

    public var collapsedPreview: String {
        let oneLine = selectedText
            .replacingOccurrences(of: "\r\n", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: true)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .joined(separator: " ↵ ")
        if oneLine.count <= 96 {
            return oneLine
        }
        let endIdx = oneLine.index(oneLine.startIndex, offsetBy: 96)
        return String(oneLine[..<endIdx]) + "…"
    }
}

public enum QuotePromptFormatter {
    public static let maxSnippetCharacters = 2400

    public static func normalizeSnippet(_ raw: String) -> String {
        let unified = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard unified.count > maxSnippetCharacters else {
            return unified
        }
        let idx = unified.index(unified.startIndex, offsetBy: maxSnippetCharacters)
        return String(unified[..<idx]).trimmingCharacters(in: .whitespacesAndNewlines) + "\n…（已截断局部引用）"
    }

    public static func formatSingleQuoteBlock(_ item: QuoteReplyItem) -> String {
        let snippet = normalizeSnippet(item.selectedText)
        guard !snippet.isEmpty else { return "" }
        let header = "> **[引用自 \(item.sourceLabel)]**"
        let bodyLines = snippet
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { line in
                line.isEmpty ? ">" : "> \(line)"
            }
            .joined(separator: "\n")
        return "\(header)\n\(bodyLines)"
    }

    /// Combines one or more partial message quotes with the user's reply into a clean
    /// Markdown prompt understood by all 7 Harnesses and Unified Assistant on the NAS server.
    public static func composePrompt(quotes: [QuoteReplyItem], userInput: String) -> String {
        let trimmedReply = userInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let blocks = quotes
            .map(formatSingleQuoteBlock)
            .filter { !$0.isEmpty }
        guard !blocks.isEmpty else {
            return trimmedReply
        }
        let quoteSection = blocks.joined(separator: "\n\n")
        if trimmedReply.isEmpty {
            return quoteSection
        }
        return "\(quoteSection)\n\n\(trimmedReply)"
    }
}
