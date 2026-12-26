import Foundation

// MARK: - Structured Native Markdown AST & Parser

public struct MarkdownListItem: Identifiable, Sendable, Equatable {
    public let id: String
    public let indent: Int
    public let text: String
    public let checked: Bool?

    public init(id: String, indent: Int = 0, text: String, checked: Bool? = nil) {
        self.id = id
        self.indent = indent
        self.text = text
        self.checked = checked
    }
}

public struct MarkdownOrderedItem: Identifiable, Sendable, Equatable {
    public let id: String
    public let number: Int
    public let text: String

    public init(id: String, number: Int, text: String) {
        self.id = id
        self.number = number
        self.text = text
    }
}

public enum MarkdownFormula {
    public struct Match {
        public let range: NSRange
        public let source: String
        public let tex: String
        public let display: Bool
    }

    // Skip code spans and link destinations before looking for TeX delimiters.
    private static let pattern = try! NSRegularExpression(pattern:
        #"(?<![\\\x60])(\x60+)(?!\x60)[^\n]*?\1(?!\x60)|(?<=\])\([^\n)]*\)|(?<!\\)\\\(([^\\\n]*(?:\\(?!\))[^\n][^\\\n]*)*)\\\)|(?<!\\)\\\[([^\n]+?)(?<!\\)\\\](?!\()|(?<![\\$])\$\$([^$\n]+?)(?<!\\)\$\$(?!\$)|(?<![\\$])\$(?![$\s])((?:[^\\$\n]|\\[^\n])+?)(?<!\s)\$(?![$A-Za-z0-9_])"#
    )
    private static let currencyPrefix = try! NSRegularExpression(pattern:
        #"^\d[\d.,]*(?:(?:[kKmMbBtT%]|USD|HKD|CNY|RMB)?\s+\p{L}|\s*/(?:mo|yr|year|month|day|hr|hour|user|seat)\b)"#
    )

    public static func inlineMatches(in raw: String) -> [Match] {
        guard raw.contains("$") || raw.contains(#"\("#) || raw.contains(#"\["#) else { return [] }
        let text = raw as NSString
        return pattern.matches(in: raw, range: NSRange(location: 0, length: text.length)).compactMap { match in
            guard let group = (2...5).first(where: { match.range(at: $0).location != NSNotFound }) else { return nil }
            let tex = text.substring(with: match.range(at: group)).trimmingCharacters(in: .whitespaces)
            guard !tex.isEmpty, group != 3 || !["x", "X"].contains(tex),
                  group != 5 || currencyPrefix.firstMatch(in: tex, range: NSRange(tex.startIndex..., in: tex)) == nil
            else { return nil }
            return Match(range: match.range, source: text.substring(with: match.range), tex: tex,
                         display: group == 3 || group == 4)
        }
    }
}

public enum MarkdownBlockKind: Sendable, Equatable {
    case displayMath(tex: String)
    case heading(level: Int, text: String)
    case paragraph(text: String)
    case codeBlock(language: String, code: String)
    case bulletList(items: [MarkdownListItem])
    case orderedList(items: [MarkdownOrderedItem])
    case blockquote(lines: [String])
    case table(headers: [String], rows: [[String]])
    case thematicBreak
    case image(alt: String, url: String)
}

public struct MarkdownBlock: Identifiable, Sendable, Equatable {
    public let id: String
    public let kind: MarkdownBlockKind
    public var rawText: String

    public init(id: String, kind: MarkdownBlockKind, rawText: String) {
        self.id = id
        self.kind = kind
        self.rawText = rawText
    }

    public static func groupingAdjacentParagraphs(_ blocks: [Self]) -> [Self] {
        var result: [Self] = []
        var paragraphs: [Self] = []
        func flushParagraphs() {
            guard let first = paragraphs.first else { return }
            if paragraphs.count == 1 {
                result.append(first)
            } else {
                let text = paragraphs.compactMap { block -> String? in
                    if case .paragraph(let value) = block.kind { return value }
                    return nil
                }.joined(separator: "\n\n")
                result.append(Self(id: first.id, kind: .paragraph(text: text), rawText: text))
            }
            paragraphs.removeAll(keepingCapacity: true)
        }
        for block in blocks {
            if case .paragraph = block.kind {
                paragraphs.append(block)
            } else {
                flushParagraphs()
                result.append(block)
            }
        }
        flushParagraphs()
        return result
    }
}

public struct ParsedUserQuote: Identifiable, Sendable, Equatable {
    public let id: String
    public let roleLabel: String
    public let text: String

    public init(id: String, roleLabel: String = "", text: String) {
        self.id = id
        self.roleLabel = roleLabel
        self.text = text
    }
}

public enum MarkdownBlockParser {
    private static let protectedCodeSlot = try! NSRegularExpression(pattern: #"\x00HH_(INLINE|FENCE)_([0-9]+)\x00"#)

    private static let pairedNoiseTags: [String] = [
        "oai-mem-citation",
        "citation_entries",
        "rollout_ids",
        "command_sessions",
        "INSTRUCTIONS",
        "skills_instructions",
        "available_skills",
        "skill-context",
        "skill",
        "environment_context",
        "subagent_model_preferences",
        "app-context",
        "codex_apps_client_time_context",
        "permissions instructions",
        "permissions_instructions",
        "collaboration_mode",
        "multi_agent_role",
        "multi_agent_mode",
        "turn_aborted",
        "user_action",
        "ADDITIONAL_METADATA",
        "USER_SETTINGS_CHANGE",
        "EPHEMERAL_MESSAGE",
        "system-reminder",
        "system_reminder",
        "system_notification",
        "relevant-memories",
        "antml:thinking",
        "antml:function_calls",
    ]

    private static let danglingNoiseTags: [String] = [
        "response-annotations",
        "oai-mem-citation",
        "command_sessions",
        "skills_instructions",
        "skill",
        "skill-context",
        "available_skills",
        "subagent_model_preferences",
        "INSTRUCTIONS",
        "environment_context",
        "app-context",
        "codex_apps_client_time_context",
        "permissions instructions",
        "collaboration_mode",
        "multi_agent_role",
        "multi_agent_mode",
        "turn_aborted",
        "ADDITIONAL_METADATA",
        "USER_SETTINGS_CHANGE",
        "EPHEMERAL_MESSAGE",
        "system-reminder",
        "system_reminder",
        "system_notification",
    ]

    /// Strips internal protocol/system XML noise tags while preserving fenced code blocks
    /// (including unclosed streaming fences) and inline code spans verbatim.
    public static func stripProtocolNoise(_ raw: String) -> String {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        if normalized.isEmpty { return "" }

        var fencedSlots: [String] = []
        var working = stashFencedCodeBlocks(normalized, slots: &fencedSlots)

        var inlineSlots: [String] = []
        working = stashInlineCodeSpans(working, slots: &inlineSlots)

        // Strip Codex response-annotations wrapper cleanly.
        working = regexReplace(
            working,
            pattern: #"(?:^[ \t]*#[ \t]*Response annotations:[ \t]*\n)?<response-annotations(?:\s[^>]*)?>[\s\S]*?<\/response-annotations\s*>(?:\s*##[ \t]*My request:[ \t]*\n?)?"#,
            template: "",
            options: [.caseInsensitive, .anchorsMatchLines]
        )

        for tag in pairedNoiseTags {
            let escaped = NSRegularExpression.escapedPattern(for: tag)
            working = regexReplace(
                working,
                pattern: "<\(escaped)(?:\\s[^>]*)?>[\\s\\S]*?<\\/\(escaped)\\s*>",
                template: "",
                options: [.caseInsensitive]
            )
        }

        // Strip line-start dangling/truncated system blocks outside code blocks.
        let danglingUnion = danglingNoiseTags
            .map { NSRegularExpression.escapedPattern(for: $0) }
            .joined(separator: "|")
        working = regexReplace(
            working,
            pattern: #"^[ \t]*<(?:\#(danglingUnion))(?:\s[^>]*)?>[\s\S]*$"#,
            template: "",
            options: [.caseInsensitive, .anchorsMatchLines]
        )

        working = regexReplace(working, pattern: #"<\/?prompt-data>"#, template: "", options: [.caseInsensitive])
        working = regexReplace(
            working,
            pattern: #"<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>"#,
            template: "$1",
            options: [.caseInsensitive]
        )
        working = regexReplace(working, pattern: #"<shellId:\s*\d+[^>]*>"#, template: "", options: [.caseInsensitive])
        working = replaceSidecarLinks(working)
        working = regexReplace(working, pattern: #"::code-comment\{[^\n]*\}"#, template: "")
        working = regexReplace(working, pattern: #":::writing\{[^\n]*\}\n([\s\S]*?)\n:::"#, template: "$1")
        working = regexReplace(
            working,
            pattern: #"^[ \t]*\[agent\.codex_apps_[^\n]*\n?"#,
            template: "",
            options: [.anchorsMatchLines]
        )
        working = regexReplace(working, pattern: #"\n{3,}"#, template: "\n\n")

        working = restoreProtectedCode(working, inlineSlots: inlineSlots, fencedSlots: fencedSlots)
        return working.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Extracts leading quoted blocks (> 引用（...）：, > 引用：, > **[引用自 ...]**, or plain leading > )
    /// from a user message while returning the remaining body text cleanly.
    public static func parseUserQuotedPrefixDetailed(_ text: String) -> (quotes: [ParsedUserQuote], body: String) {
        let cleaned = stripProtocolNoise(text)
        guard !cleaned.isEmpty else { return ([], "") }

        let lines = cleaned.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        guard let firstLine = lines.first, parseBlockquoteLine(firstLine) != nil else {
            return ([], cleaned)
        }

        var quotes: [ParsedUserQuote] = []
        var hasExplicitHeader = false
        var i = 0

        while i < lines.count {
            var j = i
            while j < lines.count && lines[j].trimmingCharacters(in: .whitespaces).isEmpty {
                j += 1
            }
            if j >= lines.count || parseBlockquoteLine(lines[j]) == nil {
                i = j
                break
            }

            var blockLines: [String] = []
            while j < lines.count, let inner = parseBlockquoteLine(lines[j]) {
                blockLines.append(inner)
                j += 1
            }

            var roleLabel = ""
            var contentLines = blockLines
            if let firstBlockLine = blockLines.first?.trimmingCharacters(in: .whitespaces) {
                if let extractedRole = matchQuoteHeaderRole(firstBlockLine) {
                    hasExplicitHeader = true
                    roleLabel = extractedRole
                    contentLines = Array(blockLines.dropFirst())
                } else if isPlainQuoteHeader(firstBlockLine) {
                    hasExplicitHeader = true
                    contentLines = Array(blockLines.dropFirst())
                }
            }

            let content = contentLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !content.isEmpty {
                quotes.append(
                    ParsedUserQuote(
                        id: "uq-\(quotes.count)",
                        roleLabel: roleLabel,
                        text: content
                    )
                )
            }
            i = j
        }

        let body = lines[i...].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if quotes.isEmpty || (!hasExplicitHeader && body.isEmpty) {
            return ([], cleaned)
        }
        return (quotes, body)
    }

    public static func parseUserQuotedPrefix(_ text: String) -> (quotes: [String], body: String) {
        let detailed = parseUserQuotedPrefixDetailed(text)
        let formatted = detailed.quotes.map { item -> String in
            if item.roleLabel.isEmpty {
                return item.text
            }
            return "\(item.roleLabel)：\n\(item.text)"
        }
        return (formatted, detailed.body)
    }

    /// Parses Markdown into structured native AST blocks for SwiftUI rendering.
    public static func parse(_ text: String, messageId: String = "m") -> [MarkdownBlock] {
        let cleaned = stripProtocolNoise(text)
        guard !cleaned.isEmpty else { return [] }

        let lines = cleaned.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var blocks: [MarkdownBlock] = []
        var blockIndex = 0
        var i = 0

        func nextId(_ tag: String) -> String {
            defer { blockIndex += 1 }
            return "\(messageId)-\(tag)-\(blockIndex)"
        }

        while i < lines.count {
            let line = lines[i]
            if line.trimmingCharacters(in: .whitespaces).isEmpty {
                i += 1
                continue
            }

            // 1. Fenced code block (backticks or tildes, including unclosed streaming fences)
            if let fence = parseFenceOpen(line) {
                var rawLines = [line]
                var codeLines: [String] = []
                i += 1
                while i < lines.count {
                    let cur = lines[i]
                    if isFenceClose(cur, marker: fence.marker, minCount: fence.count) {
                        rawLines.append(cur)
                        i += 1
                        break
                    }
                    rawLines.append(cur)
                    codeLines.append(cur)
                    i += 1
                }
                let code = codeLines.joined(separator: "\n")
                let rawBlock = rawLines.joined(separator: "\n")
                blocks.append(
                    MarkdownBlock(
                        id: nextId("code"),
                        kind: .codeBlock(language: fence.language, code: code),
                        rawText: rawBlock
                    )
                )
                continue
            }

            if let math = parseDisplayMath(lines, at: i) {
                blocks.append(MarkdownBlock(
                    id: nextId("math"),
                    kind: .displayMath(tex: math.tex),
                    rawText: lines[i...math.end].joined(separator: "\n")
                ))
                i = math.end + 1
                continue
            }

            // 2. ATX Heading (H1-H6)
            if let heading = parseHeading(line) {
                blocks.append(
                    MarkdownBlock(
                        id: nextId("h\(heading.level)"),
                        kind: .heading(level: heading.level, text: heading.text),
                        rawText: line
                    )
                )
                i += 1
                continue
            }

            // 3. Thematic break (---, ***, ___) — check before bullet lists!
            if isThematicBreak(line) {
                blocks.append(
                    MarkdownBlock(
                        id: nextId("hr"),
                        kind: .thematicBreak,
                        rawText: line
                    )
                )
                i += 1
                continue
            }

            // 4. Standalone image (![alt](url))
            if let img = parseStandaloneImage(line) {
                blocks.append(
                    MarkdownBlock(
                        id: nextId("img"),
                        kind: .image(alt: img.alt, url: img.url),
                        rawText: line
                    )
                )
                i += 1
                continue
            }

            // 5. GFM Pipe Table
            if i + 1 < lines.count, isTableHeaderAndSeparator(headerLine: line, sepLine: lines[i + 1]) {
                let headers = splitTableRow(line)
                var rawLines = [line, lines[i + 1]]
                var rows: [[String]] = []
                i += 2
                while i < lines.count {
                    let rowLine = lines[i]
                    let trimmedRow = rowLine.trimmingCharacters(in: .whitespaces)
                    if trimmedRow.isEmpty || !rowLine.contains("|") {
                        break
                    }
                    if parseFenceOpen(rowLine) != nil ||
                        parseHeading(rowLine) != nil ||
                        isThematicBreak(rowLine) ||
                        parseBlockquoteLine(rowLine) != nil {
                        break
                    }
                    rawLines.append(rowLine)
                    var cells = splitTableRow(rowLine)
                    if cells.count < headers.count {
                        cells.append(contentsOf: Array(repeating: "", count: headers.count - cells.count))
                    } else if cells.count > headers.count {
                        while cells.count > headers.count && cells.last?.isEmpty == true {
                            cells.removeLast()
                        }
                    }
                    rows.append(cells)
                    i += 1
                }
                blocks.append(
                    MarkdownBlock(
                        id: nextId("tbl"),
                        kind: .table(headers: headers, rows: rows),
                        rawText: rawLines.joined(separator: "\n")
                    )
                )
                continue
            }

            // 6. Blockquote
            if parseBlockquoteLine(line) != nil {
                var rawLines: [String] = []
                var quoteLines: [String] = []
                while i < lines.count, let inner = parseBlockquoteLine(lines[i]) {
                    rawLines.append(lines[i])
                    quoteLines.append(inner)
                    i += 1
                }
                blocks.append(
                    MarkdownBlock(
                        id: nextId("bq"),
                        kind: .blockquote(lines: quoteLines),
                        rawText: rawLines.joined(separator: "\n")
                    )
                )
                continue
            }

            // 7. Bullet list (including GFM task lists)
            if parseBulletListLine(line) != nil {
                let currentBlockId = nextId("ul")
                var items: [MarkdownListItem] = []
                var rawLines: [String] = []

                while i < lines.count {
                    let cur = lines[i]
                    if cur.trimmingCharacters(in: .whitespaces).isEmpty {
                        var k = i + 1
                        while k < lines.count && lines[k].trimmingCharacters(in: .whitespaces).isEmpty {
                            k += 1
                        }
                        if k < lines.count, !isThematicBreak(lines[k]), parseBulletListLine(lines[k]) != nil {
                            rawLines.append(cur)
                            i += 1
                            continue
                        }
                        break
                    }
                    if isThematicBreak(cur) { break }
                    if let parsed = parseBulletListLine(cur) {
                        rawLines.append(cur)
                        items.append(
                            MarkdownListItem(
                                id: "\(currentBlockId)-i\(items.count)",
                                indent: parsed.indent,
                                text: parsed.text,
                                checked: parsed.checked
                            )
                        )
                        i += 1
                    } else if !items.isEmpty && isIndentedContinuation(cur) && !startsNonContinuationBlock(lines, at: i) {
                        rawLines.append(cur)
                        let last = items.removeLast()
                        let cont = cur.trimmingCharacters(in: .whitespaces)
                        let merged = last.text.isEmpty ? cont : "\(last.text)\n\(cont)"
                        items.append(
                            MarkdownListItem(
                                id: last.id,
                                indent: last.indent,
                                text: merged,
                                checked: last.checked
                            )
                        )
                        i += 1
                    } else {
                        break
                    }
                }

                blocks.append(
                    MarkdownBlock(
                        id: currentBlockId,
                        kind: .bulletList(items: items),
                        rawText: rawLines.joined(separator: "\n")
                    )
                )
                continue
            }

            // 8. Ordered list
            if parseOrderedListLine(line) != nil {
                let currentBlockId = nextId("ol")
                var items: [MarkdownOrderedItem] = []
                var rawLines: [String] = []

                while i < lines.count {
                    let cur = lines[i]
                    if cur.trimmingCharacters(in: .whitespaces).isEmpty {
                        var k = i + 1
                        while k < lines.count && lines[k].trimmingCharacters(in: .whitespaces).isEmpty {
                            k += 1
                        }
                        if k < lines.count, parseOrderedListLine(lines[k]) != nil {
                            rawLines.append(cur)
                            i += 1
                            continue
                        }
                        break
                    }
                    if let parsed = parseOrderedListLine(cur) {
                        rawLines.append(cur)
                        items.append(
                            MarkdownOrderedItem(
                                id: "\(currentBlockId)-i\(items.count)",
                                number: parsed.number,
                                text: parsed.text
                            )
                        )
                        i += 1
                    } else if !items.isEmpty && isIndentedContinuation(cur) && !startsNonContinuationBlock(lines, at: i) {
                        rawLines.append(cur)
                        let last = items.removeLast()
                        let cont = cur.trimmingCharacters(in: .whitespaces)
                        let merged = last.text.isEmpty ? cont : "\(last.text)\n\(cont)"
                        items.append(
                            MarkdownOrderedItem(
                                id: last.id,
                                number: last.number,
                                text: merged
                            )
                        )
                        i += 1
                    } else {
                        break
                    }
                }

                blocks.append(
                    MarkdownBlock(
                        id: currentBlockId,
                        kind: .orderedList(items: items),
                        rawText: rawLines.joined(separator: "\n")
                    )
                )
                continue
            }

            // 9. Paragraph
            var paraLines: [String] = [line]
            i += 1
            while i < lines.count {
                let cur = lines[i]
                if cur.trimmingCharacters(in: .whitespaces).isEmpty {
                    break
                }
                if startsBlock(lines, at: i) {
                    break
                }
                paraLines.append(cur)
                i += 1
            }
            let paraText = paraLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !paraText.isEmpty {
                blocks.append(
                    MarkdownBlock(
                        id: nextId("p"),
                        kind: .paragraph(text: paraText),
                        rawText: paraText
                    )
                )
            }
        }

        return blocks
    }

    // MARK: Private Markdown Helpers

    private static func startsBlock(_ lines: [String], at index: Int) -> Bool {
        let line = lines[index]
        if parseFenceOpen(line) != nil { return true }
        if parseDisplayMath(lines, at: index) != nil { return true }
        if parseHeading(line) != nil { return true }
        if isThematicBreak(line) { return true }
        if parseStandaloneImage(line) != nil { return true }
        if index + 1 < lines.count && isTableHeaderAndSeparator(headerLine: line, sepLine: lines[index + 1]) { return true }
        if parseBlockquoteLine(line) != nil { return true }
        if parseBulletListLine(line) != nil { return true }
        if parseOrderedListLine(line) != nil { return true }
        return false
    }

    private static let displayEnvironments: Set<String> = [
        "equation", "equation*", "align", "align*", "aligned", "alignedat", "alignat", "alignat*",
        "gather", "gather*", "gathered", "multline", "multline*", "split", "cases", "dcases", "rcases",
        "matrix", "pmatrix", "bmatrix", "Bmatrix", "vmatrix", "Vmatrix", "array", "smallmatrix"
    ]

    private static func parseDisplayMath(_ lines: [String], at index: Int) -> (tex: String, end: Int)? {
        let first = lines[index].trimmingCharacters(in: .whitespaces)
        let opener: String
        let closer: String
        let environment: Bool
        if first.hasPrefix("$$") {
            (opener, closer, environment) = ("$$", "$$", false)
        } else if first.hasPrefix(#"\["#) {
            (opener, closer, environment) = (#"\["#, #"\]"#, false)
        } else if first.hasPrefix(#"\begin{"#), let brace = first.firstIndex(of: "}") {
            let name = String(first.dropFirst(7).prefix { $0 != "}" })
            guard displayEnvironments.contains(name) else { return nil }
            (opener, closer, environment) = (String(first[...brace]), #"\end{"# + name + "}", true)
        } else {
            return nil
        }

        var texLines: [String] = []
        for end in index..<lines.count {
            let line = end == index ? String(first.dropFirst(opener.count)) : lines[end]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            // A different block ends an unmatched delimiter during a streamed reply.
            if end > index && (parseFenceOpen(line) != nil || parseHeading(line) != nil) { return nil }
            if let closing = trimmed.range(of: closer),
               trimmed[..<closing.lowerBound].reversed().prefix(while: { $0 == "\\" }).count.isMultiple(of: 2) {
                guard closing.upperBound == trimmed.endIndex else { return nil }
                texLines.append(String(trimmed[..<closing.lowerBound]))
                let inner = texLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !inner.isEmpty else { return nil }
                return (environment ? opener + inner + closer : inner, end)
            }
            if end > index && (trimmed == "$$" || trimmed == #"\["# || trimmed == #"\]"#) { return nil }
            texLines.append(line)
        }
        return nil
    }

    private static func startsNonContinuationBlock(_ lines: [String], at index: Int) -> Bool {
        let line = lines[index]
        if parseFenceOpen(line) != nil { return true }
        if parseHeading(line) != nil { return true }
        if isThematicBreak(line) { return true }
        if parseBlockquoteLine(line) != nil { return true }
        if parseBulletListLine(line) != nil { return true }
        if parseOrderedListLine(line) != nil { return true }
        if index + 1 < lines.count && isTableHeaderAndSeparator(headerLine: line, sepLine: lines[index + 1]) { return true }
        return false
    }

    private static func isIndentedContinuation(_ line: String) -> Bool {
        line.hasPrefix("  ") || line.hasPrefix("\t")
    }

    private static func stashFencedCodeBlocks(_ input: String, slots: inout [String]) -> String {
        if !input.contains("```") && !input.contains("~~~") {
            return input
        }
        let lines = input.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var out: [String] = []
        var i = 0
        while i < lines.count {
            if let fence = parseFenceOpen(lines[i]) {
                var blockLines = [lines[i]]
                i += 1
                while i < lines.count {
                    blockLines.append(lines[i])
                    if isFenceClose(lines[i], marker: fence.marker, minCount: fence.count) {
                        i += 1
                        break
                    }
                    i += 1
                }
                let idx = slots.count
                slots.append(blockLines.joined(separator: "\n"))
                out.append("\u{0000}HH_FENCE_\(idx)\u{0000}")
            } else {
                out.append(lines[i])
                i += 1
            }
        }
        return out.joined(separator: "\n")
    }

    private static func stashInlineCodeSpans(_ input: String, slots: inout [String]) -> String {
        guard input.contains("`") else { return input }
        guard let regex = try? NSRegularExpression(pattern: #"`[^`\n]+`"#) else {
            return input
        }
        let ns = input as NSString
        let matches = regex.matches(in: input, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return input }

        var result = ""
        var cursor = 0
        for match in matches {
            if match.range.location > cursor {
                result += ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            }
            let rawSpan = ns.substring(with: match.range)
            let idx = slots.count
            slots.append(rawSpan)
            result += "\u{0000}HH_INLINE_\(idx)\u{0000}"
            cursor = match.range.location + match.range.length
        }
        if cursor < ns.length {
            result += ns.substring(with: NSRange(location: cursor, length: ns.length - cursor))
        }
        return result
    }

    private static func replaceSidecarLinks(_ input: String) -> String {
        guard input.localizedCaseInsensitiveContains("sidecar://") else { return input }
        guard let regex = try? NSRegularExpression(
            pattern: #"\[([^\[\]]*)\]\(\s*sidecar:\/\/[^)\s]+(?:\s+"[^"]*")?\s*\)"#,
            options: [.caseInsensitive]
        ) else {
            return input
        }
        let ns = input as NSString
        let matches = regex.matches(in: input, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return input }

        var result = ""
        var cursor = 0
        for match in matches {
            if match.range.location > cursor {
                result += ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            }
            let label = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            if !label.isEmpty {
                result += "`\(label)`"
            }
            cursor = match.range.location + match.range.length
        }
        if cursor < ns.length {
            result += ns.substring(with: NSRange(location: cursor, length: ns.length - cursor))
        }
        return result
    }

    private static func restoreProtectedCode(_ input: String, inlineSlots: [String], fencedSlots: [String]) -> String {
        guard !inlineSlots.isEmpty || !fencedSlots.isEmpty else { return input }
        let text = input as NSString
        let matches = protectedCodeSlot.matches(in: input, range: NSRange(location: 0, length: text.length))
        var result = ""
        var cursor = 0
        for match in matches {
            guard let index = Int(text.substring(with: match.range(at: 2))) else { continue }
            let slots = text.substring(with: match.range(at: 1)) == "INLINE" ? inlineSlots : fencedSlots
            guard slots.indices.contains(index) else { continue }
            result += text.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            result += slots[index]
            cursor = NSMaxRange(match.range)
        }
        result += text.substring(from: cursor)
        return result
    }

    private static func regexReplace(
        _ input: String,
        pattern: String,
        template: String,
        options: NSRegularExpression.Options = []
    ) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else {
            return input
        }
        let range = NSRange(location: 0, length: (input as NSString).length)
        return regex.stringByReplacingMatches(in: input, options: [], range: range, withTemplate: template)
    }

    private static func parseFenceOpen(_ line: String) -> (marker: Character, count: Int, language: String)? {
        var idx = line.startIndex
        var leadingSpaces = 0
        while idx < line.endIndex && line[idx] == " " && leadingSpaces < 3 {
            leadingSpaces += 1
            idx = line.index(after: idx)
        }
        guard idx < line.endIndex else { return nil }
        let marker = line[idx]
        guard marker == "`" || marker == "~" else { return nil }
        var count = 0
        while idx < line.endIndex && line[idx] == marker {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= 3 else { return nil }
        let info = String(line[idx...]).trimmingCharacters(in: .whitespaces)
        // CommonMark: backtick info string cannot contain backticks.
        if marker == "`" && info.contains("`") {
            return nil
        }
        let language = info.split(whereSeparator: { $0 == " " || $0 == "\t" }).first.map(String.init) ?? ""
        return (marker, count, language)
    }

    private static func isFenceClose(_ line: String, marker: Character, minCount: Int) -> Bool {
        var idx = line.startIndex
        var leadingSpaces = 0
        while idx < line.endIndex && line[idx] == " " && leadingSpaces < 3 {
            leadingSpaces += 1
            idx = line.index(after: idx)
        }
        var count = 0
        while idx < line.endIndex && line[idx] == marker {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= minCount else { return false }
        return line[idx...].trimmingCharacters(in: .whitespaces).isEmpty
    }

    private static func parseHeading(_ line: String) -> (level: Int, text: String)? {
        var idx = line.startIndex
        var leadingSpaces = 0
        while idx < line.endIndex && line[idx] == " " && leadingSpaces < 3 {
            leadingSpaces += 1
            idx = line.index(after: idx)
        }
        var level = 0
        while idx < line.endIndex && line[idx] == "#" {
            level += 1
            idx = line.index(after: idx)
        }
        guard (1...6).contains(level) else { return nil }
        if idx < line.endIndex && line[idx] != " " && line[idx] != "\t" {
            return nil
        }
        var content = String(line[idx...]).trimmingCharacters(in: .whitespaces)
        // Strip optional closing ATX hashes preceded by space/tab.
        if content.hasSuffix("#") {
            var trimEnd = content.endIndex
            while trimEnd > content.startIndex {
                let prev = content.index(before: trimEnd)
                if content[prev] == "#" {
                    trimEnd = prev
                } else {
                    break
                }
            }
            if trimEnd == content.startIndex {
                content = ""
            } else {
                let beforeHashes = content[content.index(before: trimEnd)]
                if beforeHashes == " " || beforeHashes == "\t" {
                    content = String(content[..<trimEnd]).trimmingCharacters(in: .whitespaces)
                }
            }
        }
        return (level, content)
    }

    private static func isThematicBreak(_ line: String) -> Bool {
        var idx = line.startIndex
        var leadingSpaces = 0
        while idx < line.endIndex && line[idx] == " " && leadingSpaces < 3 {
            leadingSpaces += 1
            idx = line.index(after: idx)
        }
        var marker: Character?
        var count = 0
        while idx < line.endIndex {
            let ch = line[idx]
            if ch == " " || ch == "\t" {
                idx = line.index(after: idx)
                continue
            }
            if ch == "-" || ch == "*" || ch == "_" {
                if let m = marker, m != ch { return false }
                marker = ch
                count += 1
                idx = line.index(after: idx)
            } else {
                return false
            }
        }
        return count >= 3
    }

    private static func parseStandaloneImage(_ line: String) -> (alt: String, url: String)? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("!["), trimmed.hasSuffix(")") else { return nil }
        let afterBang = trimmed.index(trimmed.startIndex, offsetBy: 2)
        guard let closeBracket = trimmed[afterBang...].firstIndex(of: "]") else { return nil }
        let openParen = trimmed.index(after: closeBracket)
        guard openParen < trimmed.endIndex, trimmed[openParen] == "(" else { return nil }
        let alt = String(trimmed[afterBang..<closeBracket])
        let destStart = trimmed.index(after: openParen)
        let destEnd = trimmed.index(before: trimmed.endIndex)
        guard destStart < destEnd else { return nil }
        let rawDest = String(trimmed[destStart..<destEnd]).trimmingCharacters(in: .whitespaces)
        guard !rawDest.isEmpty else { return nil }

        let url: String
        if rawDest.hasPrefix("<"), let gt = rawDest.firstIndex(of: ">") {
            url = String(rawDest[rawDest.index(after: rawDest.startIndex)..<gt]).trimmingCharacters(in: .whitespaces)
        } else {
            if let spaceIdx = rawDest.firstIndex(where: { $0 == " " || $0 == "\t" }) {
                let candidate = String(rawDest[..<spaceIdx])
                let rest = String(rawDest[spaceIdx...]).trimmingCharacters(in: .whitespaces)
                if (rest.hasPrefix("\"") && rest.hasSuffix("\"")) || (rest.hasPrefix("'") && rest.hasSuffix("'")) {
                    url = candidate
                } else {
                    return nil
                }
            } else {
                url = rawDest
            }
        }
        guard !url.isEmpty, !url.contains(")") else { return nil }
        return (alt, url)
    }

    private static func parseBlockquoteLine(_ line: String) -> String? {
        var idx = line.startIndex
        while idx < line.endIndex && (line[idx] == " " || line[idx] == "\t") {
            idx = line.index(after: idx)
        }
        guard idx < line.endIndex, line[idx] == ">" else { return nil }
        var next = line.index(after: idx)
        if next < line.endIndex && line[next] == " " {
            next = line.index(after: next)
        }
        return String(line[next...])
    }

    private static func matchQuoteHeaderRole(_ trimmed: String) -> String? {
        if trimmed.hasPrefix("引用（"), let closeParen = trimmed.firstIndex(of: "）") {
            let roleStart = trimmed.index(trimmed.startIndex, offsetBy: 3)
            let suffix = trimmed[trimmed.index(after: closeParen)...].trimmingCharacters(in: .whitespaces)
            if suffix.isEmpty || suffix == "：" || suffix == ":" {
                let role = String(trimmed[roleStart..<closeParen]).trimmingCharacters(in: .whitespaces)
                if !role.isEmpty { return role }
            }
        }
        var candidate = trimmed
        if candidate.hasPrefix("**") && candidate.hasSuffix("**") && candidate.count >= 4 {
            candidate = String(candidate.dropFirst(2).dropLast(2)).trimmingCharacters(in: .whitespaces)
        }
        if candidate.hasPrefix("[引用自") && candidate.hasSuffix("]") {
            let inner = String(candidate.dropFirst(4).dropLast(1)).trimmingCharacters(in: .whitespaces)
            if !inner.isEmpty { return inner }
        }
        return nil
    }

    private static func isPlainQuoteHeader(_ trimmed: String) -> Bool {
        if trimmed == "引用：" || trimmed == "引用:" { return true }
        let stripped = trimmed.replacingOccurrences(of: " ", with: "")
        return stripped == "引用：" || stripped == "引用:"
    }

    private static func parseBulletListLine(_ line: String) -> (indent: Int, text: String, checked: Bool?)? {
        var idx = line.startIndex
        var spaceWidth = 0
        while idx < line.endIndex {
            let ch = line[idx]
            if ch == " " {
                spaceWidth += 1
                idx = line.index(after: idx)
            } else if ch == "\t" {
                spaceWidth += 2
                idx = line.index(after: idx)
            } else {
                break
            }
        }
        guard idx < line.endIndex else { return nil }
        let marker = line[idx]
        guard marker == "-" || marker == "*" || marker == "+" else { return nil }
        let afterMarker = line.index(after: idx)
        guard afterMarker < line.endIndex, line[afterMarker] == " " || line[afterMarker] == "\t" else {
            return nil
        }
        var contentStart = afterMarker
        while contentStart < line.endIndex && (line[contentStart] == " " || line[contentStart] == "\t") {
            contentStart = line.index(after: contentStart)
        }
        var text = String(line[contentStart...])
        var checked: Bool? = nil

        if text.hasPrefix("["), text.count >= 3 {
            let markIdx = text.index(after: text.startIndex)
            let closeIdx = text.index(after: markIdx)
            let mark = text[markIdx]
            if text[closeIdx] == "]" && (mark == " " || mark == "x" || mark == "X" || mark == "✓" || mark == "✔" || mark == "~" || mark == "-") {
                let afterClose = text.index(after: closeIdx)
                if afterClose == text.endIndex || text[afterClose] == " " || text[afterClose] == "\t" {
                    checked = (mark == "x" || mark == "X" || mark == "✓" || mark == "✔")
                    text = String(text[afterClose...]).trimmingCharacters(in: .whitespaces)
                }
            }
        }
        return (spaceWidth / 2, text, checked)
    }

    private static func parseOrderedListLine(_ line: String) -> (number: Int, text: String)? {
        var idx = line.startIndex
        while idx < line.endIndex && (line[idx] == " " || line[idx] == "\t") {
            idx = line.index(after: idx)
        }
        let digitStart = idx
        while idx < line.endIndex && line[idx].isASCII && line[idx].isNumber {
            idx = line.index(after: idx)
        }
        guard idx > digitStart, idx < line.endIndex else { return nil }
        let sep = line[idx]
        guard sep == "." || sep == ")" else { return nil }
        let afterSep = line.index(after: idx)
        guard afterSep < line.endIndex, line[afterSep] == " " || line[afterSep] == "\t" else {
            return nil
        }
        guard let num = Int(line[digitStart..<idx]) else { return nil }
        let text = String(line[afterSep...]).trimmingCharacters(in: .whitespaces)
        return (num, text)
    }

    private static func isTableHeaderAndSeparator(headerLine: String, sepLine: String) -> Bool {
        guard headerLine.contains("|") else { return false }
        let trimmedSep = sepLine.trimmingCharacters(in: .whitespaces)
        guard !trimmedSep.isEmpty, trimmedSep.contains("-") else { return false }
        let sepCells = splitTableRow(trimmedSep)
        guard !sepCells.isEmpty else { return false }
        if sepCells.count == 1 && !(trimmedSep.hasPrefix("|") || trimmedSep.hasSuffix("|")) {
            return false
        }
        for cell in sepCells {
            var s = cell.trimmingCharacters(in: .whitespaces)
            guard !s.isEmpty else { return false }
            if s.hasPrefix(":") { s.removeFirst() }
            if s.hasSuffix(":") { s.removeLast() }
            guard !s.isEmpty, s.allSatisfy({ $0 == "-" }) else { return false }
        }
        let headerCells = splitTableRow(headerLine)
        return !headerCells.isEmpty
    }

    private static func splitTableRow(_ line: String) -> [String] {
        var trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") {
            trimmed.removeFirst()
        }
        if trimmed.hasSuffix("|") {
            var backslashCount = 0
            var idx = trimmed.index(before: trimmed.endIndex)
            while idx > trimmed.startIndex {
                let prev = trimmed.index(before: idx)
                if trimmed[prev] == "\\" {
                    backslashCount += 1
                    idx = prev
                } else {
                    break
                }
            }
            if backslashCount.isMultiple(of: 2) {
                trimmed.removeLast()
            }
        }
        var cells: [String] = []
        var current = ""
        var inCode = false
        var escaped = false

        let mathRanges = MarkdownFormula.inlineMatches(in: trimmed).compactMap { Range($0.range, in: trimmed) }
        var formulaIndex = 0
        for index in trimmed.indices {
            let ch = trimmed[index]
            if formulaIndex < mathRanges.count, index >= mathRanges[formulaIndex].upperBound {
                formulaIndex += 1
            }
            if formulaIndex < mathRanges.count, mathRanges[formulaIndex].contains(index) {
                current.append(ch)
                continue
            }
            if escaped {
                if ch == "|" {
                    current.append("|")
                } else {
                    current.append("\\")
                    current.append(ch)
                }
                escaped = false
                continue
            }
            if ch == "\\" && !inCode {
                escaped = true
                continue
            }
            if ch == "`" {
                inCode.toggle()
                current.append(ch)
                continue
            }
            if ch == "|" && !inCode {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
                continue
            }
            current.append(ch)
        }
        if escaped { current.append("\\") }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }
}

// MARK: - Plan Progress Extractor (Mirrors Web orca-ux.js extractActivePlanItems)

public struct HubPlanItem: Identifiable, Sendable, Equatable {
    public let id: String
    public let text: String
    /// "done" | "in_progress" | "pending"
    public let status: String

    public var isDone: Bool { status == "done" }
    public var isInProgress: Bool { status == "in_progress" }

    public init(id: String, text: String, status: String) {
        self.id = id
        self.text = text
        self.status = status
    }
}

public struct HubPlanSummary: Sendable, Equatable {
    public let items: [HubPlanItem]
    public var doneCount: Int
    public var totalCount: Int
    public var progressRatio: Double
    public var nextPendingText: String?

    public var percent: Int {
        totalCount > 0 ? Int((progressRatio * 100.0).rounded()) : 0
    }

    public init(
        items: [HubPlanItem],
        doneCount: Int,
        totalCount: Int,
        progressRatio: Double,
        nextPendingText: String?
    ) {
        self.items = items
        self.doneCount = doneCount
        self.totalCount = totalCount
        self.progressRatio = progressRatio
        self.nextPendingText = nextPendingText
    }

    public init(items: [HubPlanItem]) {
        self.items = items
        self.totalCount = items.count
        self.doneCount = items.filter { $0.status == "done" }.count
        self.progressRatio = items.isEmpty ? 0 : Double(self.doneCount) / Double(items.count)
        self.nextPendingText =
            items.first(where: { $0.status == "in_progress" })?.text
            ?? items.first(where: { $0.status == "pending" })?.text
    }
}

public enum PlanChecklistExtractor {
    public static let maxScanMessages = 25
    public static let maxPlanItems = 12
    private static let maxItemCharacters = 140
    private static let maxJSONCandidateChars = 24_000

    /// Scans the last 25 non-user message texts (most recent first) for JSON plan/todos/steps
    /// arrays or Markdown checklists (- [x], - [ ], - [~]), deduplicating up to 12 items.
    /// Returns nil if fewer than 2 items are found.
    public static func extract(fromTexts texts: [String]) -> HubPlanSummary? {
        guard !texts.isEmpty else { return nil }
        let startIdx = max(0, texts.count - maxScanMessages)

        for idx in stride(from: texts.count - 1, through: startIdx, by: -1) {
            guard !Task.isCancelled else { return nil }
            let raw = texts[idx]
            let rawItems = extractItemsFromText(raw)
            guard !rawItems.isEmpty else { continue }

            var seen = Set<String>()
            var deduped: [HubPlanItem] = []
            for item in rawItems {
                let key = item.text.lowercased()
                if seen.contains(key) { continue }
                seen.insert(key)
                deduped.append(
                    HubPlanItem(
                        id: "plan-\(deduped.count)",
                        text: item.text,
                        status: item.status
                    )
                )
                if deduped.count >= maxPlanItems { break }
            }

            if deduped.count >= 2 {
                return HubPlanSummary(items: deduped)
            }
        }
        return nil
    }

    private static func extractItemsFromText(_ rawText: String) -> [(text: String, status: String)] {
        let src = rawText
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let trimmed = src.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }

        // 1. JSON candidates (plan / todos / steps / items)
        var jsonCandidates: [String] = []
        if (trimmed.hasPrefix("{") && trimmed.hasSuffix("}")) || (trimmed.hasPrefix("[") && trimmed.hasSuffix("]")) {
            if trimmed.count < maxJSONCandidateChars {
                jsonCandidates.append(trimmed)
            }
        }
        if let fenceRegex = try? NSRegularExpression(
            pattern: #"```(?:json|plan)?[ \t]*\n([\s\S]*?)```"#,
            options: [.caseInsensitive]
        ) {
            let ns = src as NSString
            let matches = fenceRegex.matches(in: src, range: NSRange(location: 0, length: ns.length))
            for m in matches {
                let body = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !body.isEmpty && body.count < maxJSONCandidateChars {
                    jsonCandidates.append(body)
                }
            }
        }
        if jsonCandidates.isEmpty,
           let keyRegex = try? NSRegularExpression(pattern: #""(?:plan|todos|steps)"\s*:\s*\["#),
           keyRegex.firstMatch(in: src, range: NSRange(location: 0, length: (src as NSString).length)) != nil,
           let start = src.firstIndex(of: "{"),
           let end = src.lastIndex(of: "}"),
           end > start {
            let slice = String(src[start...end])
            if slice.count < maxJSONCandidateChars {
                jsonCandidates.append(slice)
            }
        }

        for candidate in jsonCandidates {
            guard let data = candidate.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) else {
                continue
            }
            let arrayCandidate: [Any]?
            let fromExplicitKey: Bool
            if let arr = obj as? [Any] {
                arrayCandidate = arr
                fromExplicitKey = false
            } else if let dict = obj as? [String: Any] {
                if let p = dict["plan"] as? [Any] {
                    arrayCandidate = p
                    fromExplicitKey = true
                } else if let t = dict["todos"] as? [Any] {
                    arrayCandidate = t
                    fromExplicitKey = true
                } else if let s = dict["steps"] as? [Any] {
                    arrayCandidate = s
                    fromExplicitKey = true
                } else if let it = dict["items"] as? [Any] {
                    arrayCandidate = it
                    fromExplicitKey = false
                } else {
                    arrayCandidate = nil
                    fromExplicitKey = false
                }
            } else {
                arrayCandidate = nil
                fromExplicitKey = false
            }

            if let arr = arrayCandidate {
                let parsed = parseJSONPlanArray(arr, allowPlainStrings: fromExplicitKey)
                if !parsed.isEmpty {
                    return parsed
                }
            }
        }

        // 2. Markdown checklists outside code fences (- [x], - [ ], - [~], 1. [x])
        let lines = src.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var inFence = false
        var out: [(text: String, status: String)] = []
        guard let checklistRegex = try? NSRegularExpression(
            pattern: #"^\s*(?:[-*+]|\d+[.)])\s+\[([ xX✓✔\-~])\]\s+(.+)$"#
        ) else {
            return []
        }

        for line in lines {
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("```") || t.hasPrefix("~~~") {
                inFence.toggle()
                continue
            }
            if inFence { continue }

            let ns = line as NSString
            guard let match = checklistRegex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) else {
                continue
            }
            let mark = ns.substring(with: match.range(at: 1))
            let rawItemText = ns.substring(with: match.range(at: 2))
            let status: String
            if mark == "x" || mark == "X" || mark == "✓" || mark == "✔" {
                status = "done"
            } else if mark == "~" || mark == "-" {
                status = "in_progress"
            } else {
                status = "pending"
            }
            let cleanedText = cleanChecklistItemText(rawItemText)
            if !cleanedText.isEmpty {
                out.append((cleanedText, status))
            }
        }
        return out
    }

    private static func parseJSONPlanArray(
        _ arr: [Any],
        allowPlainStrings: Bool
    ) -> [(text: String, status: String)] {
        guard !arr.isEmpty else { return [] }
        var out: [(text: String, status: String)] = []

        for entry in arr {
            if let str = entry as? String {
                guard allowPlainStrings else { continue }
                let cleaned = normalizeWhitespace(str, limit: maxItemCharacters)
                if !cleaned.isEmpty {
                    out.append((cleaned, "pending"))
                }
                continue
            }
            guard let dict = entry as? [String: Any] else { continue }
            let rawVal = dict["step"]
                ?? dict["content"]
                ?? dict["text"]
                ?? dict["title"]
                ?? dict["task"]
                ?? dict["label"]
            guard let rawStr = rawVal as? String else { continue }
            let text = normalizeWhitespace(rawStr, limit: maxItemCharacters)
            guard !text.isEmpty else { continue }

            let st = (dict["status"] as? String)?.lowercased() ?? ""
            let done = (dict["done"] as? Bool) == true
                || (dict["completed"] as? Bool) == true
                || (dict["checked"] as? Bool) == true
                || st == "completed" || st == "done" || st == "finished"
            let inProgress = !done && (
                (dict["inProgress"] as? Bool) == true
                || st == "in_progress" || st == "in-progress" || st == "running" || st == "active"
            )
            let status = done ? "done" : (inProgress ? "in_progress" : "pending")
            out.append((text, status))
        }
        return out
    }

    private static func cleanChecklistItemText(_ raw: String) -> String {
        var s = raw
        if let boldRe = try? NSRegularExpression(pattern: #"\*\*(.+?)\*\*"#) {
            s = boldRe.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: "$1")
        }
        if let codeRe = try? NSRegularExpression(pattern: #"`([^`]+)`"#) {
            s = codeRe.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: "$1")
        }
        return normalizeWhitespace(s, limit: maxItemCharacters)
    }

    private static func normalizeWhitespace(_ raw: String, limit: Int) -> String {
        let collapsed = raw
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if collapsed.count <= limit {
            return collapsed
        }
        return String(collapsed.prefix(limit))
    }
}

// MARK: - Unified Git Diff Parser & Inline Diff Annotations

public enum DiffLineKind: String, Sendable, Equatable {
    case meta
    case hunkHeader
    case added
    case removed
    case context
}

public struct DiffLineItem: Identifiable, Sendable, Equatable {
    public typealias Kind = DiffLineKind

    public let id: String
    public let kind: DiffLineKind
    public let text: String
    public let oldLineNumber: Int?
    public let newLineNumber: Int?
    public var isAnnotatable: Bool

    public var annotationLineNumber: Int? {
        newLineNumber ?? oldLineNumber
    }

    public var annotationSide: String {
        switch kind {
        case .added: return "add"
        case .removed: return "del"
        case .context: return "context"
        case .meta, .hunkHeader: return ""
        }
    }

    /// Code text without the leading diff sigil (+, -, or space) for clean inline annotation snippets.
    public var codeContent: String {
        switch kind {
        case .added, .removed, .context:
            if text.hasPrefix("+") || text.hasPrefix("-") || text.hasPrefix(" ") {
                return String(text.dropFirst())
            }
            return text
        case .meta, .hunkHeader:
            return text
        }
    }

    public init(
        id: String,
        kind: DiffLineKind,
        text: String,
        oldLineNumber: Int? = nil,
        newLineNumber: Int? = nil,
        isAnnotatable: Bool? = nil
    ) {
        self.id = id
        self.kind = kind
        self.text = text
        self.oldLineNumber = oldLineNumber
        self.newLineNumber = newLineNumber
        self.isAnnotatable = isAnnotatable ?? (kind != .meta && kind != .hunkHeader)
    }
}

public struct DiffFileEntry: Identifiable, Sendable, Equatable {
    public let id: String
    public let path: String
    public let oldPath: String?
    public let isBinary: Bool
    public let isDeleted: Bool
    public let isRenamed: Bool
    public let additions: Int
    public let deletions: Int
    public let lines: [DiffLineItem]

    public var filePath: String { path }

    public init(
        id: String? = nil,
        path: String,
        oldPath: String? = nil,
        isBinary: Bool = false,
        isDeleted: Bool = false,
        isRenamed: Bool = false,
        additions: Int = 0,
        deletions: Int = 0,
        lines: [DiffLineItem] = []
    ) {
        self.id = id ?? path
        self.path = path
        self.oldPath = oldPath
        self.isBinary = isBinary
        self.isDeleted = isDeleted
        self.isRenamed = isRenamed
        self.additions = additions
        self.deletions = deletions
        self.lines = lines
    }
}

public enum UnifiedDiffParser {
    private struct MutableFileBuilder {
        var path: String
        var oldPath: String?
        var isBinary: Bool = false
        var isDeleted: Bool = false
        var isRenamed: Bool = false
        var additions: Int = 0
        var deletions: Int = 0
        var inHunk: Bool = false
        var oldLineNum: Int? = nil
        var newLineNum: Int? = nil
        var rawLines: [(kind: DiffLineKind, text: String, oldLine: Int?, newLine: Int?)] = []
    }

    public static func parse(_ unifiedDiff: String) -> [DiffFileEntry] {
        let normalized = unifiedDiff
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        guard !normalized.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return []
        }

        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var builders: [MutableFileBuilder] = []
        var current: MutableFileBuilder?

        func ensureCurrent(fallbackPath: String = "workspace.diff") {
            if current == nil {
                current = MutableFileBuilder(path: fallbackPath)
            }
        }

        func flushCurrent() {
            if let builder = current {
                builders.append(builder)
                current = nil
            }
        }

        for (lineIdx, line) in lines.enumerated() {
            if line.hasPrefix("diff --git ") {
                flushCurrent()
                let pair = parseDiffGitHeader(line)
                let initialPath = (!pair.newPath.isEmpty && pair.newPath != "/dev/null")
                    ? pair.newPath
                    : (!pair.oldPath.isEmpty ? pair.oldPath : "unknown")
                var b = MutableFileBuilder(
                    path: initialPath,
                    oldPath: pair.oldPath.isEmpty ? nil : pair.oldPath
                )
                if !pair.oldPath.isEmpty && !pair.newPath.isEmpty && pair.oldPath != pair.newPath {
                    b.isRenamed = true
                }
                b.rawLines.append((.meta, line, nil, nil))
                current = b
                continue
            }

            if line.hasPrefix("deleted file mode ") {
                ensureCurrent()
                current?.isDeleted = true
                current?.rawLines.append((.meta, line, nil, nil))
                continue
            }

            if line.hasPrefix("rename from ") {
                ensureCurrent()
                let fromPath = unquoteGitPath(String(line.dropFirst("rename from ".count)), stripPrefix: false)
                current?.oldPath = fromPath
                current?.isRenamed = true
                current?.rawLines.append((.meta, line, nil, nil))
                continue
            }

            if line.hasPrefix("rename to ") {
                ensureCurrent()
                let toPath = unquoteGitPath(String(line.dropFirst("rename to ".count)), stripPrefix: false)
                if !toPath.isEmpty {
                    current?.path = toPath
                }
                current?.isRenamed = true
                current?.rawLines.append((.meta, line, nil, nil))
                continue
            }

            if line.hasPrefix("Binary files ") || line.hasPrefix("GIT binary patch") {
                ensureCurrent()
                current?.isBinary = true
                if let binPaths = parseBinaryFilesLine(line) {
                    if binPaths.newPath == "/dev/null" {
                        current?.isDeleted = true
                        if !binPaths.oldPath.isEmpty {
                            current?.path = binPaths.oldPath
                        }
                    } else if !binPaths.newPath.isEmpty {
                        current?.path = binPaths.newPath
                    }
                    if !binPaths.oldPath.isEmpty && binPaths.oldPath != "/dev/null" {
                        current?.oldPath = binPaths.oldPath
                    }
                }
                current?.rawLines.append((.meta, line, nil, nil))
                continue
            }

            if line.hasPrefix("--- ") && !(current?.inHunk ?? false) {
                ensureCurrent()
                let raw = stripTrailingTabTimestamp(String(line.dropFirst(4)))
                if raw != "/dev/null" {
                    let parsed = unquoteGitPath(raw, stripPrefix: true)
                    if !parsed.isEmpty {
                        current?.oldPath = parsed
                        if current?.path == "workspace.diff" || current?.path == "unknown" || current?.path.isEmpty == true {
                            current?.path = parsed
                        }
                    }
                }
                current?.rawLines.append((.meta, line, nil, nil))
                continue
            }

            if line.hasPrefix("+++ ") && !(current?.inHunk ?? false) {
                ensureCurrent()
                let raw = stripTrailingTabTimestamp(String(line.dropFirst(4)))
                if raw == "/dev/null" {
                    current?.isDeleted = true
                    if let oldP = current?.oldPath, !oldP.isEmpty {
                        current?.path = oldP
                    }
                } else {
                    let parsed = unquoteGitPath(raw, stripPrefix: true)
                    if !parsed.isEmpty {
                        current?.path = parsed
                    }
                }
                current?.rawLines.append((.meta, line, nil, nil))
                continue
            }

            if let hunk = parseHunkHeader(line) {
                ensureCurrent()
                current?.inHunk = true
                current?.oldLineNum = hunk.oldStart
                current?.newLineNum = hunk.newStart
                current?.rawLines.append((.hunkHeader, line, nil, nil))
                continue
            }

            if !(current?.inHunk ?? false) {
                if isMetaHeaderLine(line) {
                    ensureCurrent()
                    current?.rawLines.append((.meta, line, nil, nil))
                    continue
                }
                if line.isEmpty {
                    continue
                }
                ensureCurrent()
            }

            guard var active = current else { continue }

            if line.hasPrefix("\\ No newline") {
                active.rawLines.append((.meta, line, nil, nil))
            } else if line.hasPrefix("+") {
                let curNew = active.newLineNum
                if let n = curNew { active.newLineNum = n + 1 }
                active.additions += 1
                active.rawLines.append((.added, line, nil, curNew))
            } else if line.hasPrefix("-") {
                let curOld = active.oldLineNum
                if let o = curOld { active.oldLineNum = o + 1 }
                active.deletions += 1
                active.rawLines.append((.removed, line, curOld, nil))
            } else if line.hasPrefix(" ") || (line.isEmpty && lineIdx < lines.count - 1) {
                let curOld = active.oldLineNum
                let curNew = active.newLineNum
                if let o = curOld { active.oldLineNum = o + 1 }
                if let n = curNew { active.newLineNum = n + 1 }
                active.rawLines.append((.context, line, curOld, curNew))
            } else if !line.isEmpty {
                active.rawLines.append((.meta, line, nil, nil))
            }

            current = active
        }

        flushCurrent()

        var usedIds = Set<String>()
        return builders.enumerated().map { entryIdx, b in
            let finalPath = b.path.isEmpty ? "workspace.diff" : b.path
            let isRenamed = b.isRenamed || (!b.isDeleted && b.oldPath != nil && b.oldPath != finalPath)
            let finalOldPath: String? = isRenamed ? b.oldPath : nil
            let entryId: String
            if usedIds.contains(finalPath) {
                entryId = "\(finalPath)#\(entryIdx)"
            } else {
                entryId = finalPath
            }
            usedIds.insert(entryId)

            let lineItems = b.rawLines.enumerated().map { idx, item in
                DiffLineItem(
                    id: "\(entryId):\(idx)",
                    kind: item.kind,
                    text: item.text,
                    oldLineNumber: item.oldLine,
                    newLineNumber: item.newLine
                )
            }

            return DiffFileEntry(
                id: entryId,
                path: finalPath,
                oldPath: finalOldPath,
                isBinary: b.isBinary,
                isDeleted: b.isDeleted,
                isRenamed: isRenamed,
                additions: b.additions,
                deletions: b.deletions,
                lines: lineItems
            )
        }
    }

    // MARK: Private Diff Helpers

    private static func isMetaHeaderLine(_ line: String) -> Bool {
        line.hasPrefix("index ")
            || line.hasPrefix("new file mode ")
            || line.hasPrefix("old mode ")
            || line.hasPrefix("new mode ")
            || line.hasPrefix("similarity index ")
            || line.hasPrefix("dissimilarity index ")
            || line.hasPrefix("copy from ")
            || line.hasPrefix("copy to ")
            || line.hasPrefix("literal ")
            || line.hasPrefix("delta ")
    }

    private static func parseHunkHeader(_ line: String) -> (oldStart: Int, newStart: Int)? {
        guard line.hasPrefix("@@ ") else { return nil }
        guard let regex = try? NSRegularExpression(pattern: #"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@"#) else {
            return nil
        }
        let ns = line as NSString
        guard let match = regex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)),
              let oldStart = Int(ns.substring(with: match.range(at: 1))),
              let newStart = Int(ns.substring(with: match.range(at: 2))) else {
            return nil
        }
        return (oldStart, newStart)
    }

    private static func parseDiffGitHeader(_ line: String) -> (oldPath: String, newPath: String) {
        let rest = String(line.dropFirst("diff --git ".count)).trimmingCharacters(in: .whitespaces)
        guard !rest.isEmpty else { return ("", "") }

        if rest.hasPrefix("\"") {
            let (firstToken, afterFirst) = readQuotedToken(rest)
            let secondRaw = afterFirst.trimmingCharacters(in: .whitespaces)
            let secondToken = secondRaw.hasPrefix("\"") ? readQuotedToken(secondRaw).token : secondRaw
            return (unquoteGitPath(firstToken, stripPrefix: true), unquoteGitPath(secondToken, stripPrefix: true))
        }

        // Unquoted paths with spaces: split on " b/" delimiter (preferring a/<X> == b/<X>)
        var candidateRanges: [Range<String.Index>] = []
        var searchStart = rest.startIndex
        while let r = rest.range(of: " b/", range: searchStart..<rest.endIndex) {
            candidateRanges.append(r)
            searchStart = r.upperBound
        }

        if !candidateRanges.isEmpty {
            for r in candidateRanges {
                let leftRaw = String(rest[..<r.lowerBound])
                let rightRaw = String(rest[rest.index(after: r.lowerBound)...])
                let left = unquoteGitPath(leftRaw, stripPrefix: true)
                let right = unquoteGitPath(rightRaw, stripPrefix: true)
                if left == right {
                    return (left, right)
                }
            }
            let r = candidateRanges.last!
            let leftRaw = String(rest[..<r.lowerBound])
            let rightRaw = String(rest[rest.index(after: r.lowerBound)...])
            return (unquoteGitPath(leftRaw, stripPrefix: true), unquoteGitPath(rightRaw, stripPrefix: true))
        }

        if let quoteIdx = rest.range(of: " \"") {
            let leftRaw = String(rest[..<quoteIdx.lowerBound])
            let rightRaw = String(rest[rest.index(after: quoteIdx.lowerBound)...])
            return (
                unquoteGitPath(leftRaw, stripPrefix: true),
                unquoteGitPath(readQuotedToken(rightRaw).token, stripPrefix: true)
            )
        }

        let parts = rest.split(separator: " ", maxSplits: 1).map(String.init)
        if parts.count == 2 {
            return (unquoteGitPath(parts[0], stripPrefix: true), unquoteGitPath(parts[1], stripPrefix: true))
        }
        let single = unquoteGitPath(rest, stripPrefix: true)
        return (single, single)
    }

    private static func parseBinaryFilesLine(_ line: String) -> (oldPath: String, newPath: String)? {
        guard line.hasPrefix("Binary files "), line.hasSuffix(" differ") else { return nil }
        let body = String(line.dropFirst("Binary files ".count).dropLast(" differ".count))
        guard let sep = body.range(of: " and ") else { return nil }
        let leftRaw = String(body[..<sep.lowerBound]).trimmingCharacters(in: .whitespaces)
        let rightRaw = String(body[sep.upperBound...]).trimmingCharacters(in: .whitespaces)
        let left = leftRaw == "/dev/null" ? "/dev/null" : unquoteGitPath(leftRaw, stripPrefix: true)
        let right = rightRaw == "/dev/null" ? "/dev/null" : unquoteGitPath(rightRaw, stripPrefix: true)
        return (left, right)
    }

    private static func readQuotedToken(_ input: String) -> (token: String, remainder: String) {
        guard input.hasPrefix("\"") else { return (input, "") }
        var idx = input.index(after: input.startIndex)
        var escaped = false
        while idx < input.endIndex {
            let ch = input[idx]
            if escaped {
                escaped = false
            } else if ch == "\\" {
                escaped = true
            } else if ch == "\"" {
                let end = input.index(after: idx)
                return (String(input[..<end]), String(input[end...]))
            }
            idx = input.index(after: idx)
        }
        return (input, "")
    }

    private static func stripTrailingTabTimestamp(_ raw: String) -> String {
        if let tabIdx = raw.firstIndex(of: "\t") {
            return String(raw[..<tabIdx]).trimmingCharacters(in: .whitespaces)
        }
        return raw.trimmingCharacters(in: .whitespaces)
    }

    /// Unquotes Git C-style quoted paths (including UTF-8 octal escapes like \344\270\255)
    /// and optionally strips leading a/ or b/ prefixes.
    private static func unquoteGitPath(_ raw: String, stripPrefix: Bool) -> String {
        var s = raw.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("\"") && s.hasSuffix("\"") && s.count >= 2 {
            let inner = String(s.dropFirst().dropLast())
            s = decodeGitEscapes(inner)
        }
        if stripPrefix {
            if s.hasPrefix("a/") || s.hasPrefix("b/") {
                s = String(s.dropFirst(2))
            }
        }
        return s
    }

    private static func decodeGitEscapes(_ input: String) -> String {
        var bytes: [UInt8] = []
        let utf8 = Array(input.utf8)
        var i = 0
        while i < utf8.count {
            if utf8[i] == 0x5C, i + 1 < utf8.count {
                let next = utf8[i + 1]
                if i + 3 < utf8.count,
                   next >= 0x30 && next <= 0x37,
                   utf8[i + 2] >= 0x30 && utf8[i + 2] <= 0x37,
                   utf8[i + 3] >= 0x30 && utf8[i + 3] <= 0x37 {
                    let val = Int(next - 0x30) * 64 + Int(utf8[i + 2] - 0x30) * 8 + Int(utf8[i + 3] - 0x30)
                    bytes.append(UInt8(val & 0xFF))
                    i += 4
                    continue
                }
                switch next {
                case 0x22: bytes.append(0x22)
                case 0x5C: bytes.append(0x5C)
                case 0x74: bytes.append(0x09)
                case 0x6E: bytes.append(0x0A)
                case 0x72: bytes.append(0x0D)
                default:
                    bytes.append(0x5C)
                    bytes.append(next)
                }
                i += 2
            } else {
                bytes.append(utf8[i])
                i += 1
            }
        }
        return String(decoding: bytes, as: UTF8.self)
    }
}

public struct DiffAnnotation: Identifiable, Sendable, Equatable, Codable {
    public let id: String
    public let file: String
    public let line: Int?
    public let side: String
    public let code: String
    public let comment: String

    public init(
        id: String = UUID().uuidString,
        file: String,
        line: Int? = nil,
        side: String = "",
        code: String = "",
        comment: String
    ) {
        self.id = id
        self.file = file
        self.line = line
        self.side = side
        self.code = code
        self.comment = comment
    }
}

public enum DiffAnnotationFormatter {
    /// Formats inline diff annotations into a clean Chinese Markdown review prompt
    /// matching Web buildDiffAnnotationPrompt in orca-ux.js.
    public static func buildPrompt(cwd: String, branch: String, annotations: [DiffAnnotation]) -> String {
        let valid: [(file: String, line: Int?, side: String, code: String, comment: String)] = annotations.compactMap { a in
            let comment = a.comment.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !comment.isEmpty else { return nil }
            let cleanFile = a.file.trimmingCharacters(in: .whitespacesAndNewlines)
            return (
                file: cleanFile.isEmpty ? "(未指定文件)" : cleanFile,
                line: a.line,
                side: a.side.trimmingCharacters(in: .whitespacesAndNewlines),
                code: a.code,
                comment: comment
            )
        }
        guard !valid.isEmpty else { return "" }

        var fileOrder: [String] = []
        var byFile: [String: [(file: String, line: Int?, side: String, code: String, comment: String)]] = [:]
        for item in valid {
            if byFile[item.file] == nil {
                fileOrder.append(item.file)
                byFile[item.file] = []
            }
            byFile[item.file]?.append(item)
        }

        var lines: [String] = []
        var metaParts: [String] = []
        let cleanCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanBranch = branch.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanCwd.isEmpty {
            metaParts.append("工作区 `\(cleanCwd)`")
        }
        if !cleanBranch.isEmpty {
            metaParts.append("分支 `\(cleanBranch)`")
        }

        lines.append("请按以下 Diff 逐行批注修改代码（共 \(valid.count) 处，涉及 \(fileOrder.count) 个文件）：")
        if !metaParts.isEmpty {
            lines.append("> " + metaParts.joined(separator: " · "))
        }
        lines.append("")

        for file in fileOrder {
            guard let items = byFile[file] else { continue }
            let sorted = items.enumerated().sorted { lhs, rhs in
                let la = lhs.element.line ?? Int.max
                let lb = rhs.element.line ?? Int.max
                if la != lb { return la < lb }
                return lhs.offset < rhs.offset
            }.map(\.element)

            lines.append("### `\(file)`")
            for item in sorted {
                let sideLabel = normalizeDiffSideLabel(item.side)
                let sideSuffix = sideLabel.isEmpty ? "" : " (\(sideLabel))"
                let anchor = item.line.map { "**L\($0)**\(sideSuffix)" } ?? "**文件批注**\(sideSuffix)"
                let snippet = formatInlineSnippet(item.code)
                if !snippet.isEmpty {
                    lines.append("- \(anchor) \(snippet)")
                    let indentedComment = replaceNewlineRuns(item.comment, with: "\n    ")
                    lines.append("  - 修改要求：\(indentedComment)")
                } else {
                    let indentedComment = replaceNewlineRuns(item.comment, with: "\n  ")
                    lines.append("- \(anchor)：\(indentedComment)")
                }
            }
            lines.append("")
        }

        lines.append("请逐条定位上述文件与行号完成修改，并在完成后简要说明每处变更与验证结果。")
        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func normalizeDiffSideLabel(_ side: String) -> String {
        switch side.lowercased() {
        case "add", "+", "new", "right": return "+ 新增行"
        case "del", "-", "old", "left": return "- 删除行"
        case "context", "ctx", " ": return "上下文"
        default: return ""
        }
    }

    private static func formatInlineSnippet(_ code: String) -> String {
        let clean = code
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return "" }
        let single = clean
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
        let capped = single.count > 140 ? String(single.prefix(140)) : single
        if capped.contains("`") {
            return "`` \(capped) ``"
        }
        return "`\(capped)`"
    }

    private static func replaceNewlineRuns(_ text: String, with replacement: String) -> String {
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        return normalized
            .split(separator: "\n", omittingEmptySubsequences: true)
            .map(String.init)
            .joined(separator: replacement)
    }
}
