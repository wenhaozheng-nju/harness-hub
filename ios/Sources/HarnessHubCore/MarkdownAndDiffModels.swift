import Foundation

// MARK: - Thread-Safe Bounded Cache & Precompiled Regex Helpers

private final class BoundedLockedCache<Key: Hashable & Sendable, Value: Sendable>: @unchecked Sendable {
    private final class Entry {
        let key: Key
        var value: Value
        var prev: Entry?
        var next: Entry?

        init(key: Key, value: Value) {
            self.key = key
            self.value = value
        }
    }

    private let lock = NSLock()
    private let capacity: Int
    private var storage: [Key: Entry] = [:]
    private var head: Entry?
    private var tail: Entry?

    init(capacity: Int) {
        self.capacity = max(16, capacity)
        self.storage.reserveCapacity(self.capacity)
    }

    deinit {
        var cur = head
        while let node = cur {
            let next = node.next
            node.prev = nil
            node.next = nil
            cur = next
        }
    }

    func get(_ key: Key) -> Value? {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = storage[key] else { return nil }
        moveToFront(entry)
        return entry.value
    }

    func set(_ key: Key, value: Value) {
        lock.lock()
        defer { lock.unlock() }
        if let existing = storage[key] {
            existing.value = value
            moveToFront(existing)
            return
        }
        if storage.count >= capacity, let evicted = tail {
            removeNode(evicted)
            storage.removeValue(forKey: evicted.key)
        }
        let entry = Entry(key: key, value: value)
        insertAtFront(entry)
        storage[key] = entry
    }

    private func moveToFront(_ entry: Entry) {
        guard head !== entry else { return }
        removeNode(entry)
        insertAtFront(entry)
    }

    private func insertAtFront(_ entry: Entry) {
        entry.prev = nil
        entry.next = head
        head?.prev = entry
        head = entry
        if tail == nil {
            tail = entry
        }
    }

    private func removeNode(_ entry: Entry) {
        let prev = entry.prev
        let next = entry.next
        if let prev {
            prev.next = next
        } else {
            head = next
        }
        if let next {
            next.prev = prev
        } else {
            tail = prev
        }
        entry.prev = nil
        entry.next = nil
    }
}

private struct UserQuoteParseResult: Sendable {
    let quotes: [ParsedUserQuote]
    let body: String
}

private struct OptionalPlanCacheBox: Sendable {
    let summary: HubPlanSummary?
}

private final class PrecompiledMarkdownRegexes: @unchecked Sendable {
    static let shared = PrecompiledMarkdownRegexes()

    let inlineCode: NSRegularExpression?
    let protectedCodeSlot: NSRegularExpression?
    let sidecarLink: NSRegularExpression?
    let responseAnnotations: NSRegularExpression?
    let responseAnnotationsClose: NSRegularExpression?
    let pairedTags: [(regex: NSRegularExpression, close: NSRegularExpression, tagCheck: String)]
    let danglingTags: NSRegularExpression?
    let promptData: NSRegularExpression?
    let userRequest: NSRegularExpression?
    let userRequestClose: NSRegularExpression?
    let shellId: NSRegularExpression?
    let codeComment: NSRegularExpression?
    let writingBlock: NSRegularExpression?
    let codexAppsAgent: NSRegularExpression?
    let excessNewlines: NSRegularExpression?

    let planFence: NSRegularExpression?
    let planJsonKey: NSRegularExpression?
    let planChecklist: NSRegularExpression?
    let planBold: NSRegularExpression?
    let planInlineCode: NSRegularExpression?

    private init() {
        inlineCode = try? NSRegularExpression(pattern: #"`[^`\n]+`"#)
        protectedCodeSlot = try? NSRegularExpression(pattern: #"\x00HH_(INLINE|FENCE)_([0-9]+)\x00"#)
        sidecarLink = try? NSRegularExpression(
            pattern: #"\[([^\[\]]*)\]\(\s*sidecar:\/\/[^)\s]+(?:\s+"[^"]*")?\s*\)"#,
            options: [.caseInsensitive]
        )
        responseAnnotations = try? NSRegularExpression(
            pattern: #"(?:^[ \t]*#[ \t]*Response annotations:[ \t]*\n)?<response-annotations(?:\s[^>]*)?>[\s\S]*?<\/response-annotations\s*>(?:\s*##[ \t]*My request:[ \t]*\n?)?"#,
            options: [.caseInsensitive, .anchorsMatchLines]
        )
        responseAnnotationsClose = try? NSRegularExpression(
            pattern: #"</response-annotations\s*>(?:\s*##[ \t]*My request:[ \t]*\n?)?"#,
            options: [.caseInsensitive]
        )
        pairedTags = MarkdownBlockParser.pairedNoiseTagList.compactMap { tag in
            let escaped = NSRegularExpression.escapedPattern(for: tag)
            guard let re = try? NSRegularExpression(
                pattern: "<\(escaped)(?:\\s[^>]*)?>[\\s\\S]*?<\\/\(escaped)\\s*>",
                options: [.caseInsensitive]
            ), let close = try? NSRegularExpression(pattern: "</\(escaped)\\s*>", options: [.caseInsensitive]) else {
                return nil
            }
            return (re, close, "<" + tag.lowercased())
        }
        let danglingUnion = MarkdownBlockParser.danglingNoiseTagList
            .map { NSRegularExpression.escapedPattern(for: $0) }
            .joined(separator: "|")
        danglingTags = try? NSRegularExpression(
            pattern: #"^[ \t]*<(?:\#(danglingUnion))(?:\s[^>]*)?>[\s\S]*$"#,
            options: [.caseInsensitive, .anchorsMatchLines]
        )
        promptData = try? NSRegularExpression(pattern: #"<\/?prompt-data>"#, options: [.caseInsensitive])
        userRequest = try? NSRegularExpression(
            pattern: #"<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>"#,
            options: [.caseInsensitive]
        )
        userRequestClose = try? NSRegularExpression(pattern: #"</USER_REQUEST>"#, options: [.caseInsensitive])
        shellId = try? NSRegularExpression(pattern: #"<shellId:\s*\d+[^>]*>"#, options: [.caseInsensitive])
        codeComment = try? NSRegularExpression(pattern: #"::code-comment\{[^\n]*\}"#)
        writingBlock = try? NSRegularExpression(pattern: #":::writing\{[^\n]*\}\n([\s\S]*?)\n:::"#)
        codexAppsAgent = try? NSRegularExpression(
            pattern: #"^[ \t]*\[agent\.codex_apps_[^\n]*\n?"#,
            options: [.anchorsMatchLines]
        )
        excessNewlines = try? NSRegularExpression(pattern: #"\n{3,}"#)

        planFence = try? NSRegularExpression(
            pattern: #"```(?:json|plan)?[ \t]*\n([\s\S]*?)```"#,
            options: [.caseInsensitive]
        )
        planJsonKey = try? NSRegularExpression(pattern: #""(?:plan|todos|steps)"\s*:\s*\["#)
        planChecklist = try? NSRegularExpression(pattern: #"^\s*(?:[-*+]|\d+[.)])\s+\[([ xX✓✔\-~])\]\s+(.+)$"#)
        planBold = try? NSRegularExpression(pattern: #"\*\*(.+?)\*\*"#)
        planInlineCode = try? NSRegularExpression(pattern: #"`([^`]+)`"#)
    }
}

// MARK: - Structured Native Markdown AST & Parser

public struct MarkdownListItem: Identifiable, Sendable, Equatable {
    public let id: String
    public let indent: Int
    public let text: String
    public let checked: Bool?
    public let hasInlineFormula: Bool

    public init(id: String, indent: Int = 0, text: String, checked: Bool? = nil, hasInlineFormula: Bool = false) {
        self.id = id
        self.indent = indent
        self.text = text
        self.checked = checked
        self.hasInlineFormula = hasInlineFormula
    }
}

public struct MarkdownOrderedItem: Identifiable, Sendable, Equatable {
    public let id: String
    public let number: Int
    public let text: String
    public let hasInlineFormula: Bool

    public init(id: String, number: Int, text: String, hasInlineFormula: Bool = false) {
        self.id = id
        self.number = number
        self.text = text
        self.hasInlineFormula = hasInlineFormula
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
    public let hasInlineFormula: Bool

    public init(id: String, kind: MarkdownBlockKind, rawText: String, hasInlineFormula: Bool = false) {
        self.id = id
        self.kind = kind
        self.rawText = rawText
        self.hasInlineFormula = hasInlineFormula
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
                let anyFormula = paragraphs.contains(where: \.hasInlineFormula)
                result.append(Self(id: first.id, kind: .paragraph(text: text), rawText: text, hasInlineFormula: anyFormula))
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
    private static let maxCacheableUTF16Count = 65_536
    private static let strippedNoiseCache = BoundedLockedCache<String, String>(capacity: 512)
    private static let parsedBlocksCache = BoundedLockedCache<String, [MarkdownBlock]>(capacity: 512)
    private static let parsedUserQuoteCache = BoundedLockedCache<String, UserQuoteParseResult>(capacity: 256)

    fileprivate static let pairedNoiseTagList: [String] = [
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

    fileprivate static let danglingNoiseTagList: [String] = [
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
    public static func stripProtocolNoise(_ raw: String, cacheable: Bool = true) -> String {
        if raw.isEmpty { return "" }
        let withinCacheLimit = raw.utf16.count <= maxCacheableUTF16Count
        if cacheable, withinCacheLimit, let cached = strippedNoiseCache.get(raw) {
            return cached
        }

        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        if normalized.isEmpty { return "" }

        if !normalized.contains("<")
            && !normalized.contains("::")
            && !normalized.contains("sidecar://")
            && !normalized.contains("SIDECAR://")
            && !normalized.contains("[agent.codex_apps_")
            && !normalized.contains("\n\n\n") {
            let fastCleaned = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
            if cacheable, withinCacheLimit {
                strippedNoiseCache.set(raw, value: fastCleaned)
            }
            return fastCleaned
        }

        let re = PrecompiledMarkdownRegexes.shared
        var fencedSlots: [String] = []
        var working = stashFencedCodeBlocks(normalized, slots: &fencedSlots)

        var inlineSlots: [String] = []
        working = stashInlineCodeSpans(working, slots: &inlineSlots)

        if working.contains("<") {
            let loweredWorking = working.lowercased()
            if loweredWorking.contains("</response-annotations") {
                working = applyPairedRegex(working, regex: re.responseAnnotations, close: re.responseAnnotationsClose, template: "")
            }
            if loweredWorking.contains("</") {
                for entry in re.pairedTags where loweredWorking.contains(entry.tagCheck) {
                    working = applyPairedRegex(working, regex: entry.regex, close: entry.close, template: "")
                }
            }
            if working.contains("<") {
                working = applyRegex(working, regex: re.danglingTags, template: "")
                working = applyRegex(working, regex: re.promptData, template: "")
                if loweredWorking.contains("</user_request") {
                    working = applyPairedRegex(working, regex: re.userRequest, close: re.userRequestClose, template: "$1")
                }
                working = applyRegex(working, regex: re.shellId, template: "")
            }
        }
        working = replaceSidecarLinks(working)
        if working.contains("::") {
            working = applyRegex(working, regex: re.codeComment, template: "")
            working = applyRegex(working, regex: re.writingBlock, template: "$1")
        }
        if working.contains("[agent.codex_apps_") {
            working = applyRegex(working, regex: re.codexAppsAgent, template: "")
        }
        if working.contains("\n\n\n") {
            working = applyRegex(working, regex: re.excessNewlines, template: "\n\n")
        }

        working = restoreProtectedCode(working, inlineSlots: inlineSlots, fencedSlots: fencedSlots)

        let finalCleaned = working.trimmingCharacters(in: .whitespacesAndNewlines)
        if cacheable, withinCacheLimit {
            strippedNoiseCache.set(raw, value: finalCleaned)
        }
        return finalCleaned
    }

    /// Extracts leading quoted blocks (> 引用（...）：, > 引用：, > **[引用自 ...]**, or plain leading > )
    /// from a user message while returning the remaining body text cleanly.
    public static func parseUserQuotedPrefixDetailed(_ text: String) -> (quotes: [ParsedUserQuote], body: String) {
        if text.isEmpty { return ([], "") }
        let withinCacheLimit = text.utf16.count <= maxCacheableUTF16Count
        if withinCacheLimit, let cached = parsedUserQuoteCache.get(text) {
            return (cached.quotes, cached.body)
        }

        let cleaned = stripProtocolNoise(text)
        guard !cleaned.isEmpty else { return ([], "") }

        let lines = cleaned.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        guard let firstLine = lines.first, parseBlockquoteLine(firstLine) != nil else {
            if withinCacheLimit {
                parsedUserQuoteCache.set(text, value: UserQuoteParseResult(quotes: [], body: cleaned))
            }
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
            if withinCacheLimit {
                parsedUserQuoteCache.set(text, value: UserQuoteParseResult(quotes: [], body: cleaned))
            }
            return ([], cleaned)
        }
        if withinCacheLimit {
            parsedUserQuoteCache.set(text, value: UserQuoteParseResult(quotes: quotes, body: body))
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
    public static func parse(_ text: String, messageId: String = "m", cacheable: Bool = true) -> [MarkdownBlock] {
        if text.isEmpty { return [] }
        let cacheKey = (cacheable && text.utf16.count <= maxCacheableUTF16Count) ? "\(messageId)\u{0000}\(text)" : nil
        if let cacheKey, let cached = parsedBlocksCache.get(cacheKey) {
            return cached
        }

        let cleaned = stripProtocolNoise(text, cacheable: cacheable)
        guard !cleaned.isEmpty else {
            if let cacheKey { parsedBlocksCache.set(cacheKey, value: []) }
            return []
        }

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
                        rawText: line,
                        hasInlineFormula: !MarkdownFormula.inlineMatches(in: heading.text).isEmpty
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
                var headers = splitTableRow(line).map(normalizeTableCell)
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
                    var cells = splitTableRow(rowLine).map(normalizeTableCell)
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
                let columnCount = max(headers.count, rows.map(\.count).max() ?? 0)
                if headers.count < columnCount {
                    headers.append(contentsOf: Array(repeating: "", count: columnCount - headers.count))
                }
                rows = rows.map { row in
                    row.count < columnCount
                        ? row + Array(repeating: "", count: columnCount - row.count)
                        : row
                }
                let tableHasFormula = headers.contains(where: { !MarkdownFormula.inlineMatches(in: $0).isEmpty })
                    || rows.contains(where: { row in row.contains(where: { !MarkdownFormula.inlineMatches(in: $0).isEmpty }) })
                blocks.append(
                    MarkdownBlock(
                        id: nextId("tbl"),
                        kind: .table(headers: headers, rows: rows),
                        rawText: rawLines.joined(separator: "\n"),
                        hasInlineFormula: tableHasFormula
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
                let quoteJoined = quoteLines.joined(separator: "\n")
                blocks.append(
                    MarkdownBlock(
                        id: nextId("bq"),
                        kind: .blockquote(lines: quoteLines),
                        rawText: rawLines.joined(separator: "\n"),
                        hasInlineFormula: !MarkdownFormula.inlineMatches(in: quoteJoined).isEmpty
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
                                checked: parsed.checked,
                                hasInlineFormula: !MarkdownFormula.inlineMatches(in: parsed.text).isEmpty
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
                                checked: last.checked,
                                hasInlineFormula: !MarkdownFormula.inlineMatches(in: merged).isEmpty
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
                        rawText: rawLines.joined(separator: "\n"),
                        hasInlineFormula: items.contains(where: \.hasInlineFormula)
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
                                text: parsed.text,
                                hasInlineFormula: !MarkdownFormula.inlineMatches(in: parsed.text).isEmpty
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
                                text: merged,
                                hasInlineFormula: !MarkdownFormula.inlineMatches(in: merged).isEmpty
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
                        rawText: rawLines.joined(separator: "\n"),
                        hasInlineFormula: items.contains(where: \.hasInlineFormula)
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
                        rawText: paraText,
                        hasInlineFormula: !MarkdownFormula.inlineMatches(in: paraText).isEmpty
                    )
                )
            }
        }

        if let cacheKey {
            parsedBlocksCache.set(cacheKey, value: blocks)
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
        guard let regex = PrecompiledMarkdownRegexes.shared.inlineCode else {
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
        guard let regex = PrecompiledMarkdownRegexes.shared.sidecarLink else {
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
        guard !inlineSlots.isEmpty || !fencedSlots.isEmpty,
              let regex = PrecompiledMarkdownRegexes.shared.protectedCodeSlot else { return input }
        let text = input as NSString
        let matches = regex.matches(in: input, range: NSRange(location: 0, length: text.length))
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

    private static func applyRegex(
        _ input: String,
        regex: NSRegularExpression?,
        template: String
    ) -> String {
        guard let regex else { return input }
        let range = NSRange(location: 0, length: (input as NSString).length)
        return regex.stringByReplacingMatches(in: input, options: [], range: range, withTemplate: template)
    }

    private static func applyPairedRegex(
        _ input: String, regex: NSRegularExpression?, close: NSRegularExpression?, template: String
    ) -> String {
        guard let regex, let close else { return input }
        let fullRange = NSRange(location: 0, length: input.utf16.count)
        var end = 0
        close.enumerateMatches(in: input, range: fullRange) { match, _, _ in
            if let match { end = NSMaxRange(match.range) }
        }
        guard end > 0 else { return input }
        // A streaming suffix may contain thousands of unclosed opening tags. Leave it
        // for the dangling-tag pass so each opener cannot scan to the end of the reply.
        return regex.stringByReplacingMatches(in: input, options: [],
            range: NSRange(location: 0, length: end), withTemplate: template)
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

    private static func normalizeTableCell(_ cell: String) -> String {
        let trimmed = cell.trimmingCharacters(in: .whitespaces)
        guard trimmed.contains("<") else { return trimmed }
        return trimmed.replacingOccurrences(
            of: "<br\\s*/?>",
            with: "\n",
            options: [.regularExpression, .caseInsensitive]
        )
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
    private static let planCache = BoundedLockedCache<String, OptionalPlanCacheBox>(capacity: 128)

    /// Scans the last 25 non-user message texts (most recent first) for JSON plan/todos/steps
    /// arrays or Markdown checklists (- [x], - [ ], - [~]), deduplicating up to 12 items.
    /// Returns nil if fewer than 2 items are found.
    public static func extract(fromTexts texts: [String]) -> HubPlanSummary? {
        guard !texts.isEmpty else { return nil }
        let startIdx = max(0, texts.count - maxScanMessages)
        var sigParts: [String] = ["\(texts.count):\(startIdx)"]
        sigParts.reserveCapacity(texts.count - startIdx + 1)
        for idx in startIdx..<texts.count {
            let item = texts[idx]
            var hash: UInt64 = 0xcbf29ce484222325
            for byte in item.utf8 {
                hash ^= UInt64(byte)
                hash &*= 0x100000001b3
            }
            let midIdx = item.index(item.startIndex, offsetBy: item.count / 2)
            let midEnd = item.index(midIdx, offsetBy: min(16, item.distance(from: midIdx, to: item.endIndex)))
            sigParts.append("\(item.count):\(String(hash, radix: 16)):\(item.prefix(16)):\(item[midIdx..<midEnd]):\(item.suffix(16))")
        }
        let cacheKey = sigParts.joined(separator: "|")
        if let cached = planCache.get(cacheKey) {
            return cached.summary
        }

        for idx in stride(from: texts.count - 1, through: startIdx, by: -1) {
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
                let summary = HubPlanSummary(items: deduped)
                planCache.set(cacheKey, value: OptionalPlanCacheBox(summary: summary))
                return summary
            }
        }
        planCache.set(cacheKey, value: OptionalPlanCacheBox(summary: nil))
        return nil
    }

    private static func extractItemsFromText(_ rawText: String) -> [(text: String, status: String)] {
        let src = rawText
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let trimmed = src.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let re = PrecompiledMarkdownRegexes.shared

        // 1. JSON candidates (plan / todos / steps / items)
        var jsonCandidates: [String] = []
        if (trimmed.hasPrefix("{") && trimmed.hasSuffix("}")) || (trimmed.hasPrefix("[") && trimmed.hasSuffix("]")) {
            if trimmed.count < maxJSONCandidateChars {
                jsonCandidates.append(trimmed)
            }
        }
        if src.contains("```"), let fenceRegex = re.planFence {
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
           src.contains("["),
           let keyRegex = re.planJsonKey,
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
        guard src.contains("[") && src.contains("]") else { return [] }
        let lines = src.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var inFence = false
        var out: [(text: String, status: String)] = []
        guard let checklistRegex = re.planChecklist else {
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
        let re = PrecompiledMarkdownRegexes.shared
        if s.contains("**"), let boldRe = re.planBold {
            s = boldRe.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: "$1")
        }
        if s.contains("`"), let codeRe = re.planInlineCode {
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

// MARK: - 5. Native Artifact Reference & Markdown Link Preprocessor

public struct HubArtifactPreviewRequest: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { "\(path)\u{0000}\(cwd)" }
    public var path: String
    public var cwd: String

    public init(path: String, cwd: String = "") {
        self.path = path
        self.cwd = cwd
    }

    public var filename: String {
        HubArtifactReference.filename(for: path)
    }
}

public enum HubArtifactReference {
    public static let scheme = "harnesshub-artifact"
    public static let previewHost = "preview"

    public static let supportedExtensions: Set<String> = [
        "pdf", "mp4", "m4v", "mov", "webm", "ogv", "mp3", "m4a", "wav", "ogg", "opus", "flac",
        "html", "htm", "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "yaml", "yml",
        "xml", "log", "rtf", "vtt", "srt", "toml", "py", "js", "mjs", "ts", "tsx", "jsx",
        "css", "sh", "sql", "swift", "go", "rs", "java", "cpp", "c", "h",
        "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
        "zip", "gz", "tar", "7z", "epub", "mkv", "avi", "heic", "parquet",
        "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico",
    ]

    public static let imageExtensions: Set<String> = [
        "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico", "heic",
    ]

    private static let queryValueAllowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))

    public static func filename(for reference: String) -> String {
        let clean = stripLineAnchor(from: reference.trimmingCharacters(in: .whitespacesAndNewlines))
        let last = clean.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? clean
        if let decoded = last.removingPercentEncoding, !decoded.isEmpty {
            return decoded
        }
        return last.isEmpty ? reference : last
    }

    public static func fileExtension(for reference: String) -> String {
        let name = filename(for: reference)
        guard let dot = name.lastIndex(of: "."), dot > name.startIndex else { return "" }
        return String(name[name.index(after: dot)...]).lowercased()
    }

    public static func hasSupportedExtension(_ candidate: String) -> Bool {
        let ext = fileExtension(for: candidate)
        return !ext.isEmpty && supportedExtensions.contains(ext)
    }

    public static func artifactReference(raw: String, cwd: String = "", bareName: Bool = true) -> String? {
        resolve(raw: raw, cwd: cwd, bareName: bareName, allowDeferredBareRelative: false)?.path
    }

    public static func resolve(
        raw: String,
        cwd: String = "",
        bareName: Bool = true,
        allowDeferredBareRelative: Bool = false
    ) -> HubArtifactPreviewRequest? {
        var ref = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if ref.hasPrefix("<") && ref.hasSuffix(">") && ref.count >= 2 {
            ref = String(ref.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard !ref.isEmpty, ref.count <= 4096, !ref.hasPrefix("//"), !containsControlCharacters(ref) else {
            return nil
        }

        let cleanCwd = sanitizeCwd(cwd)

        // 1. Custom internal preview scheme: harnesshub-artifact://preview?path=...&cwd=...
        if ref.lowercased().hasPrefix("\(scheme)://"), let url = URL(string: ref),
           let parsed = parsePreviewURL(url) {
            return HubArtifactPreviewRequest(
                path: parsed.path,
                cwd: parsed.cwd.isEmpty ? cleanCwd : parsed.cwd
            )
        }

        // 2. Hub media API URLs (/api/media/artifact?path=... or /api/media/file?path=... or full http(s) URL)
        if let extracted = extractMediaQueryReference(from: ref) {
            let effectiveCwd = extracted.cwd.isEmpty ? cleanCwd : extracted.cwd
            return resolve(
                raw: extracted.path,
                cwd: effectiveCwd,
                bareName: true,
                allowDeferredBareRelative: true
            )
        }

        // Reject other server API routes
        if isHubReservedRoute(ref) {
            return nil
        }

        // 3. file:// URLs (both percent-encoded and raw spaces/Unicode)
        if ref.lowercased().hasPrefix("file://") {
            guard let localPath = extractLocalPathFromFileURI(ref),
                  !containsDotDotSegment(localPath),
                  hasSupportedExtension(localPath) else {
                return nil
            }
            return HubArtifactPreviewRequest(path: localPath, cwd: cleanCwd)
        }

        // 4. sandbox:/mnt/data/...
        if ref.lowercased().hasPrefix("sandbox:/mnt/data/") {
            let stripped = stripLineAnchor(from: ref)
            let suffix = String(stripped.dropFirst("sandbox:".count))
            guard !containsDotDotSegment(suffix), hasSupportedExtension(suffix) else { return nil }
            return HubArtifactPreviewRequest(path: stripped, cwd: cleanCwd)
        }

        // 5. Absolute POSIX, ~/..., or Windows drive C:\...
        let isWindowsAbs = isWindowsDrivePath(ref)
        let isPosixOrTilde = ref.hasPrefix("/") || ref.hasPrefix("~/")
        if isWindowsAbs || isPosixOrTilde {
            let cleaned = stripLineAnchor(from: ref)
            guard !cleaned.hasPrefix("//"),
                  !containsDotDotSegment(cleaned),
                  hasSupportedExtension(cleaned) else {
                return nil
            }
            if !isWindowsAbs && cleaned.contains(":") {
                // Decode percent-encoding check or reject unexpected colons
                return nil
            }
            return HubArtifactPreviewRequest(path: cleaned, cwd: cleanCwd)
        }

        // Reject any other URI scheme (https:, http:, mailto:, javascript:, data:, sidecar:, etc.) or fragment
        if ref.hasPrefix("#") || hasURIScheme(ref) || ref.contains(" :") {
            return nil
        }

        // 6. Relative path (e.g. output/demo.mp4, ./report.pdf, or bare filename when cwd / link context allows)
        let cleanedRel = stripLineAnchor(from: ref)
        guard !cleanedRel.isEmpty,
              !cleanedRel.contains(":"),
              !containsDotDotSegment(cleanedRel),
              hasSupportedExtension(cleanedRel) else {
            return nil
        }

        let normalizedForSlash = cleanedRel.hasPrefix("./") ? String(cleanedRel.dropFirst(2)) : cleanedRel
        let hasSubdirSlash = normalizedForSlash.contains("/") || normalizedForSlash.contains("\\") || cleanedRel.hasPrefix("./")
        if !bareName && !hasSubdirSlash {
            return nil
        }
        if !hasSubdirSlash && cleanCwd.isEmpty && !allowDeferredBareRelative {
            return nil
        }
        return HubArtifactPreviewRequest(path: cleanedRel, cwd: cleanCwd)
    }

    public static func buildPreviewURL(_ request: HubArtifactPreviewRequest) -> URL? {
        buildPreviewURL(path: request.path, cwd: request.cwd)
    }

    public static func buildPreviewURL(path: String, cwd: String = "") -> URL? {
        let trimmedPath = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPath.isEmpty,
              let encPath = trimmedPath.addingPercentEncoding(withAllowedCharacters: queryValueAllowed) else {
            return nil
        }
        var urlString = "\(scheme)://\(previewHost)?path=\(encPath)"
        let cleanCwd = sanitizeCwd(cwd)
        if !cleanCwd.isEmpty,
           let encCwd = cleanCwd.addingPercentEncoding(withAllowedCharacters: queryValueAllowed) {
            urlString += "&cwd=\(encCwd)"
        }
        return URL(string: urlString)
    }

    public static func parsePreviewURL(_ url: URL) -> HubArtifactPreviewRequest? {
        guard url.scheme?.lowercased() == scheme else { return nil }
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = comps.queryItems else {
            return nil
        }
        let path = items.first(where: { $0.name == "path" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !path.isEmpty else { return nil }
        let cwd = sanitizeCwd(items.first(where: { $0.name == "cwd" })?.value ?? "")
        return HubArtifactPreviewRequest(path: path, cwd: cwd)
    }

    public static func extractFromOpenURL(
        _ url: URL,
        activeBaseURL: URL? = nil,
        fallbackCwd: String = ""
    ) -> HubArtifactPreviewRequest? {
        if let direct = parsePreviewURL(url) {
            return HubArtifactPreviewRequest(
                path: direct.path,
                cwd: direct.cwd.isEmpty ? sanitizeCwd(fallbackCwd) : direct.cwd
            )
        }

        let lowerScheme = url.scheme?.lowercased()
        if lowerScheme == "http" || lowerScheme == "https" {
            let pathLower = url.path.lowercased()
            guard pathLower == "/api/media/artifact" || pathLower == "/api/media/file" else {
                return nil
            }
            if let activeBaseURL,
               let activeHost = activeBaseURL.host?.lowercased(),
               let targetHost = url.host?.lowercased(),
               activeHost != targetHost {
                return nil
            }
            return resolve(
                raw: url.absoluteString,
                cwd: fallbackCwd,
                bareName: true,
                allowDeferredBareRelative: true
            )
        }

        if lowerScheme == "file" || lowerScheme == "sandbox" || lowerScheme == nil || lowerScheme?.isEmpty == true {
            return resolve(
                raw: url.absoluteString,
                cwd: fallbackCwd,
                bareName: true,
                allowDeferredBareRelative: true
            )
        }
        return nil
    }

    /// Rewrites Markdown file/video links (including unencoded spaces, Chinese characters, and balanced parentheses),
    /// angle-bracket paths (`</Volumes/...>`), and artifact inline code spans (`` `/Volumes/.../out.mp4` ``)
    /// into `harnesshub-artifact://preview?...` links before Foundation `AttributedString(markdown:)` runs.
    public static func preprocessInlineMarkdown(_ raw: String, cwd: String = "") -> String {
        guard !raw.isEmpty, raw.contains(".") else { return raw }
        guard raw.contains("(") || raw.contains("`") || raw.contains("<") else { return raw }

        var slots: [String] = []
        var markerPrefix = "\u{0002}HHART"
        while raw.contains(markerPrefix) { markerPrefix += "X" }

        func stash(_ fragment: String) -> String {
            let idx = slots.count
            slots.append(fragment)
            return "\(markerPrefix)\(idx)\u{0002}"
        }

        // Pass 1: Protect inline code spans (`...` / ``...``). Convert standalone/inline artifact paths (`bareName: false`)
        // unless the code span itself is the label of an outer `[`code`](target)` Markdown link.
        let afterCode = rewriteInlineCodeSpans(raw, cwd: cwd, stash: stash)

        // Pass 2: Rewrite Markdown links `[label](target)` (excluding images `![alt](target)`).
        let afterLinks = rewriteMarkdownLinks(afterCode, cwd: cwd, stash: stash)

        // Pass 3: Rewrite angle-bracket local paths `</Users/...>`, `</Volumes/...>`, `<~/...>`, `<file:///...>`.
        let afterAngles = rewriteAngleBracketPaths(afterLinks, cwd: cwd, stash: stash)

        guard !slots.isEmpty else { return afterAngles }
        return restoreSlots(afterAngles, markerPrefix: markerPrefix, slots: slots)
    }

    // MARK: Private Helpers

    private static func sanitizeCwd(_ cwd: String) -> String {
        let trimmed = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed.hasPrefix("__") { return "" }
        return trimmed
    }

    private static func containsControlCharacters(_ s: String) -> Bool {
        for scalar in s.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F {
                return true
            }
        }
        return false
    }

    private static func containsDotDotSegment(_ path: String) -> Bool {
        let candidates = [path, path.removingPercentEncoding].compactMap { $0 }
        for item in candidates {
            let parts = item.split(whereSeparator: { $0 == "/" || $0 == "\\" })
            if parts.contains("..") {
                return true
            }
        }
        return false
    }

    private static func isHubReservedRoute(_ ref: String) -> Bool {
        let lower = ref.lowercased()
        for prefix in ["/api/", "/openclaw-native/"] {
            if lower.hasPrefix(prefix) { return true }
        }
        return lower == "/api" || lower == "/openclaw-native"
    }

    private static func extractMediaQueryReference(from ref: String) -> (path: String, cwd: String)? {
        let lower = ref.lowercased()
        let isRelativeMedia = lower.hasPrefix("/api/media/artifact?") || lower.hasPrefix("/api/media/file?")
        let isHTTPMedia = (lower.hasPrefix("http://") || lower.hasPrefix("https://"))
            && (lower.contains("/api/media/artifact?") || lower.contains("/api/media/file?"))
        guard isRelativeMedia || isHTTPMedia else { return nil }

        let parseCandidate = isRelativeMedia ? "https://hub.local\(ref)" : ref
        let comps = URLComponents(string: parseCandidate)
            ?? parseCandidate.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed).flatMap(URLComponents.init(string:))
        guard let comps else { return nil }
        let pathLower = comps.path.lowercased()
        guard pathLower == "/api/media/artifact" || pathLower == "/api/media/file",
              let items = comps.queryItems,
              let targetPath = items.first(where: { $0.name == "path" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !targetPath.isEmpty else {
            return nil
        }
        let targetCwd = items.first(where: { $0.name == "cwd" })?.value ?? ""
        return (targetPath, sanitizeCwd(targetCwd))
    }

    private static func extractLocalPathFromFileURI(_ ref: String) -> String? {
        let rawAfterScheme = String(ref.dropFirst("file://".count))
        guard !rawAfterScheme.isEmpty else { return nil }
        var body = rawAfterScheme
        if body.lowercased().hasPrefix("localhost/") {
            body = "/" + String(body.dropFirst("localhost/".count))
        } else if !body.hasPrefix("/") && !isWindowsDrivePath(body) {
            // Reject non-localhost remote file://host/share
            return nil
        }
        body = stripLineAnchor(from: body)
        if let qIdx = body.firstIndex(where: { $0 == "?" || $0 == "#" }) {
            body = String(body[..<qIdx])
        }
        if body.count >= 3, body.first == "/" {
            let dropSlash = String(body.dropFirst())
            if isWindowsDrivePath(dropSlash) {
                body = dropSlash
            }
        }
        if let decoded = body.removingPercentEncoding, !decoded.isEmpty {
            return decoded
        }
        return body
    }

    private static func isWindowsDrivePath(_ s: String) -> Bool {
        let scalars = Array(s.unicodeScalars.prefix(3))
        guard scalars.count == 3 else { return false }
        let first = scalars[0].value
        let isAlpha = (first >= 65 && first <= 90) || (first >= 97 && first <= 122)
        return isAlpha && scalars[1] == ":" && (scalars[2] == "/" || scalars[2] == "\\")
    }

    private static func hasURIScheme(_ s: String) -> Bool {
        guard let colon = s.firstIndex(of: ":"), colon > s.startIndex else { return false }
        let prefix = s[..<colon]
        guard let first = prefix.unicodeScalars.first else { return false }
        let firstVal = first.value
        guard (firstVal >= 65 && firstVal <= 90) || (firstVal >= 97 && firstVal <= 122) else { return false }
        for scalar in prefix.unicodeScalars.dropFirst() {
            let v = scalar.value
            let ok = (v >= 65 && v <= 90) || (v >= 97 && v <= 122) || (v >= 48 && v <= 57)
                || scalar == "+" || scalar == "-" || scalar == "."
            if !ok { return false }
        }
        return true
    }

    /// Strips `#L42`, `#L42-L50`, or `:42` / `:42:10` line-number suffixes from file references.
    public static func stripLineAnchor(from raw: String) -> String {
        var clean = raw
        if let hashIdx = clean.lastIndex(of: "#") {
            let suffix = clean[clean.index(after: hashIdx)...]
            if suffix.first == "L" || suffix.first == "l" {
                let rest = suffix.dropFirst()
                if !rest.isEmpty && rest.allSatisfy({ $0.isNumber || $0 == "-" || $0 == "L" || $0 == "l" }) {
                    clean = String(clean[..<hashIdx])
                }
            }
        }
        // Check trailing :line or :line:col (without stripping Windows drive C:\...)
        let searchStart = isWindowsDrivePath(clean) ? clean.index(clean.startIndex, offsetBy: 2) : clean.startIndex
        if searchStart < clean.endIndex, let firstColon = clean[searchStart...].firstIndex(of: ":") {
            let tail = clean[clean.index(after: firstColon)...]
            if !tail.isEmpty && tail.allSatisfy({ $0.isNumber || $0 == ":" }) {
                let candidate = String(clean[..<firstColon])
                if candidate.contains(".") {
                    clean = candidate
                }
            }
        }
        return clean
    }

    private static func rewriteInlineCodeSpans(
        _ input: String,
        cwd: String,
        stash: (String) -> String
    ) -> String {
        guard input.contains("`") else { return input }
        var out = ""
        var i = input.startIndex
        while i < input.endIndex {
            if input[i] != "`" {
                out.append(input[i])
                i = input.index(after: i)
                continue
            }
            let tickStart = i
            var tickCount = 0
            while i < input.endIndex && input[i] == "`" {
                tickCount += 1
                i = input.index(after: i)
            }
            // Only rewrite single or double backtick inline spans; leave 3+ fences untouched
            guard tickCount <= 2 else {
                out.append(contentsOf: input[tickStart..<i])
                continue
            }
            let delimiter = String(repeating: "`", count: tickCount)
            var search = i
            var closeStart: String.Index? = nil
            while search < input.endIndex {
                if input[search] == "\n" { break }
                if input[search...].hasPrefix(delimiter) {
                    let afterTicks = input.index(search, offsetBy: tickCount)
                    if afterTicks == input.endIndex || input[afterTicks] != "`" {
                        closeStart = search
                        break
                    }
                    // Skip longer run of backticks
                    while search < input.endIndex && input[search] == "`" {
                        search = input.index(after: search)
                    }
                    continue
                }
                search = input.index(after: search)
            }
            guard let foundClose = closeStart else {
                out.append(contentsOf: input[tickStart..<i])
                continue
            }
            let closeEnd = input.index(foundClose, offsetBy: tickCount)
            let fullSpan = String(input[tickStart..<closeEnd])
            var inner = String(input[i..<foundClose])
            if inner.count >= 2 && inner.first == " " && inner.last == " " {
                inner = String(inner.dropFirst().dropLast())
            }

            // Do not wrap if this code span is already inside `[`code`](...)`
            let precededByBracket = tickStart > input.startIndex && input[input.index(before: tickStart)] == "["
            let followedByLinkClose = closeEnd < input.endIndex && input[closeEnd...].hasPrefix("](")
            if !precededByBracket && !followedByLinkClose,
               let req = resolve(raw: inner, cwd: cwd, bareName: false, allowDeferredBareRelative: false),
               let previewURL = buildPreviewURL(req) {
                out += stash("[\(fullSpan)](\(previewURL.absoluteString))")
            } else {
                out += stash(fullSpan)
            }
            i = closeEnd
        }
        return out
    }

    private static func rewriteMarkdownLinks(
        _ input: String,
        cwd: String,
        stash: (String) -> String
    ) -> String {
        guard input.contains("[") && input.contains("](") else { return input }
        var out = ""
        var i = input.startIndex
        while i < input.endIndex {
            if input[i] == "\\" {
                let next = input.index(after: i)
                if next < input.endIndex {
                    out.append(input[i])
                    out.append(input[next])
                    i = input.index(after: next)
                    continue
                }
            }
            if input[i] == "!",
               input.index(after: i) < input.endIndex,
               input[input.index(after: i)] == "[" {
                out.append("![")
                i = input.index(i, offsetBy: 2)
                continue
            }
            guard input[i] == "[" else {
                out.append(input[i])
                i = input.index(after: i)
                continue
            }

            // Scan `[label]` on the same line
            let labelStart = input.index(after: i)
            var cursor = labelStart
            var bracketDepth = 1
            var closeBracket: String.Index? = nil
            while cursor < input.endIndex && input[cursor] != "\n" {
                let ch = input[cursor]
                if ch == "\\" {
                    let next = input.index(after: cursor)
                    cursor = next < input.endIndex ? input.index(after: next) : next
                    continue
                }
                if ch == "[" {
                    bracketDepth += 1
                } else if ch == "]" {
                    bracketDepth -= 1
                    if bracketDepth == 0 {
                        closeBracket = cursor
                        break
                    }
                }
                cursor = input.index(after: cursor)
            }

            guard let labelEnd = closeBracket,
                  labelEnd > labelStart,
                  input.index(after: labelEnd) < input.endIndex,
                  input[input.index(after: labelEnd)] == "(" else {
                out.append(input[i])
                i = input.index(after: i)
                continue
            }

            let openParen = input.index(after: labelEnd)
            let destScanStart = input.index(after: openParen)
            if let parsedDest = scanLinkDestination(in: input, from: destScanStart) {
                let label = String(input[labelStart..<labelEnd])
                if let req = resolve(
                    raw: parsedDest.target,
                    cwd: cwd,
                    bareName: true,
                    allowDeferredBareRelative: true
                ), let previewURL = buildPreviewURL(req) {
                    out += stash("[\(label)](\(previewURL.absoluteString))")
                    i = parsedDest.afterCloseParen
                    continue
                }
            }

            out.append(input[i])
            i = input.index(after: i)
        }
        return out
    }

    private static func scanLinkDestination(
        in input: String,
        from start: String.Index
    ) -> (target: String, afterCloseParen: String.Index)? {
        var idx = start
        while idx < input.endIndex && (input[idx] == " " || input[idx] == "\t") {
            idx = input.index(after: idx)
        }
        guard idx < input.endIndex, input[idx] != "\n" else { return nil }

        // Angle-bracket form: [label](</Volumes/tmp/a b.mp4> "optional title")
        if input[idx] == "<" {
            let innerStart = input.index(after: idx)
            var scan = innerStart
            while scan < input.endIndex && input[scan] != ">" && input[scan] != "\n" {
                scan = input.index(after: scan)
            }
            guard scan < input.endIndex, input[scan] == ">" else { return nil }
            let target = String(input[innerStart..<scan])
            var rest = input.index(after: scan)
            while rest < input.endIndex && input[rest] != ")" && input[rest] != "\n" {
                rest = input.index(after: rest)
            }
            guard rest < input.endIndex, input[rest] == ")" else { return nil }
            return (target, input.index(after: rest))
        }

        // Standard / raw path form (supports spaces, CJK, and balanced parentheses inside filenames)
        var scan = idx
        var parenDepth = 1
        var closeParen: String.Index? = nil
        var inQuotes: Character? = nil
        while scan < input.endIndex && input[scan] != "\n" {
            let ch = input[scan]
            if ch == "\\" {
                let next = input.index(after: scan)
                scan = next < input.endIndex ? input.index(after: next) : next
                continue
            }
            if let q = inQuotes {
                if ch == q { inQuotes = nil }
                scan = input.index(after: scan)
                continue
            }
            if (ch == "\"" || ch == "'"),
               scan > idx,
               input[input.index(before: scan)].isWhitespace {
                inQuotes = ch
                scan = input.index(after: scan)
                continue
            }
            if ch == "(" {
                parenDepth += 1
            } else if ch == ")" {
                parenDepth -= 1
                if parenDepth == 0 {
                    closeParen = scan
                    break
                }
            }
            scan = input.index(after: scan)
        }

        guard let endParen = closeParen else { return nil }
        var rawInside = String(input[idx..<endParen]).trimmingCharacters(in: .whitespaces)
        // Strip optional trailing Markdown link title: `path "title"` or `path 'title'`
        if rawInside.count >= 3, (rawInside.last == "\"" || rawInside.last == "'") {
            let quoteChar = rawInside.last!
            let withoutClosing = rawInside.dropLast()
            if let openQuote = withoutClosing.lastIndex(of: quoteChar),
               openQuote > withoutClosing.startIndex,
               withoutClosing[withoutClosing.index(before: openQuote)].isWhitespace {
                rawInside = String(withoutClosing[..<openQuote]).trimmingCharacters(in: .whitespaces)
            }
        }
        guard !rawInside.isEmpty else { return nil }
        return (rawInside, input.index(after: endParen))
    }

    private static func rewriteAngleBracketPaths(
        _ input: String,
        cwd: String,
        stash: (String) -> String
    ) -> String {
        guard input.contains("<") && input.contains(">") else { return input }
        var out = ""
        var i = input.startIndex
        while i < input.endIndex {
            guard input[i] == "<" else {
                out.append(input[i])
                i = input.index(after: i)
                continue
            }
            let innerStart = input.index(after: i)
            var scan = innerStart
            while scan < input.endIndex && input[scan] != ">" && input[scan] != "<" && input[scan] != "\n" {
                scan = input.index(after: scan)
            }
            guard scan < input.endIndex, input[scan] == ">" else {
                out.append(input[i])
                i = input.index(after: i)
                continue
            }
            let inner = String(input[innerStart..<scan]).trimmingCharacters(in: .whitespaces)
            let looksLikeLocalAnglePath = inner.hasPrefix("/")
                || inner.hasPrefix("~/")
                || inner.lowercased().hasPrefix("file://")
                || inner.lowercased().hasPrefix("sandbox:/mnt/data/")
                || isWindowsDrivePath(inner)
            if looksLikeLocalAnglePath,
               let req = resolve(raw: inner, cwd: cwd, bareName: false, allowDeferredBareRelative: false),
               let previewURL = buildPreviewURL(req) {
                let escapedLabel = inner
                    .replacingOccurrences(of: "\\", with: "\\\\")
                    .replacingOccurrences(of: "[", with: "\\[")
                    .replacingOccurrences(of: "]", with: "\\]")
                out += stash("[\(escapedLabel)](\(previewURL.absoluteString))")
                i = input.index(after: scan)
                continue
            }
            out.append(input[i])
            i = input.index(after: i)
        }
        return out
    }

    private static func restoreSlots(_ text: String, markerPrefix: String, slots: [String]) -> String {
        var current = text
        for pass in 0..<4 {
            guard current.contains(markerPrefix) else { break }
            var rebuilt = ""
            var idx = current.startIndex
            var replacedAny = false
            while idx < current.endIndex {
                guard let found = current[idx...].range(of: markerPrefix) else {
                    rebuilt.append(contentsOf: current[idx...])
                    break
                }
                rebuilt.append(contentsOf: current[idx..<found.lowerBound])
                var digitsEnd = found.upperBound
                while digitsEnd < current.endIndex && current[digitsEnd].isNumber {
                    digitsEnd = current.index(after: digitsEnd)
                }
                if digitsEnd > found.upperBound,
                   digitsEnd < current.endIndex,
                   current[digitsEnd] == "\u{0002}",
                   let slotIdx = Int(current[found.upperBound..<digitsEnd]),
                   slots.indices.contains(slotIdx) {
                    rebuilt += slots[slotIdx]
                    idx = current.index(after: digitsEnd)
                    replacedAny = true
                } else {
                    rebuilt.append(contentsOf: current[found.lowerBound..<digitsEnd])
                    idx = digitsEnd
                }
            }
            current = rebuilt
            if !replacedAny || pass == 3 { break }
        }
        return current
    }
}

@MainActor
public enum HubArtifactLinkDispatcher {
    public static var openHandler: (@MainActor (HubArtifactPreviewRequest) -> Bool)? = nil
}
