import CoreFoundation
import Foundation

// MARK: - Defensive JSON Helpers

public enum HubJSON {
    static func isCFBoolean(_ value: Any) -> Bool {
        guard let num = value as? NSNumber else { return false }
        return CFGetTypeID(num) == CFBooleanGetTypeID()
    }

    public static func str(_ dict: [String: Any], _ keys: String..., default fallback: String = "") -> String {
        for key in keys {
            guard let raw = dict[key] else { continue }
            if let s = raw as? String {
                return s
            }
            if !isCFBoolean(raw), let num = raw as? NSNumber {
                return num.stringValue
            }
        }
        return fallback
    }

    public static func trimmedStr(_ dict: [String: Any], _ keys: String..., default fallback: String = "") -> String {
        for key in keys {
            if let s = dict[key] as? String {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { return t }
            }
        }
        return fallback
    }

    public static func optStr(_ dict: [String: Any], _ keys: String...) -> String? {
        for key in keys {
            guard let raw = dict[key] else { continue }
            if let s = raw as? String {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { return t }
            } else if !isCFBoolean(raw), let num = raw as? NSNumber {
                return num.stringValue
            }
        }
        return nil
    }

    public static func bool(_ dict: [String: Any], _ keys: String..., default fallback: Bool = false) -> Bool {
        for key in keys {
            guard let raw = dict[key] else { continue }
            if isCFBoolean(raw), let num = raw as? NSNumber { return num.boolValue }
            if let n = raw as? NSNumber { return n.boolValue }
            if let s = raw as? String {
                switch s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                case "true", "1", "yes": return true
                case "false", "0", "no": return false
                default: break
                }
            }
        }
        return fallback
    }

    public static func optBool(_ dict: [String: Any], _ keys: String...) -> Bool? {
        for key in keys {
            guard let raw = dict[key] else { continue }
            if isCFBoolean(raw), let num = raw as? NSNumber { return num.boolValue }
            if let s = raw as? String {
                switch s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                case "true", "1": return true
                case "false", "0": return false
                default: break
                }
            }
        }
        return nil
    }

    public static func int(_ dict: [String: Any], _ keys: String..., default fallback: Int = 0) -> Int {
        optInt(dict, keys) ?? fallback
    }

    public static func optInt(_ dict: [String: Any], _ keys: String...) -> Int? {
        optInt(dict, keys)
    }

    private static func optInt(_ dict: [String: Any], _ keys: [String]) -> Int? {
        for key in keys {
            guard let raw = dict[key] else { continue }
            if !isCFBoolean(raw) {
                if let i = raw as? Int { return i }
                if let n = raw as? NSNumber { return n.intValue }
            }
            if let s = raw as? String, let v = Int(s.trimmingCharacters(in: .whitespacesAndNewlines)) { return v }
            if let s = raw as? String, let d = Double(s.trimmingCharacters(in: .whitespacesAndNewlines)), d.isFinite {
                let rounded = d.rounded()
                guard rounded >= -9_223_372_036_854_775_808.0, rounded < 9_223_372_036_854_775_808.0 else {
                    continue
                }
                return Int(rounded)
            }
        }
        return nil
    }

    public static func double(_ dict: [String: Any], _ keys: String..., default fallback: Double = 0) -> Double {
        optDouble(dict, keys) ?? fallback
    }

    public static func optDouble(_ dict: [String: Any], _ keys: String...) -> Double? {
        optDouble(dict, keys)
    }

    private static func optDouble(_ dict: [String: Any], _ keys: [String]) -> Double? {
        for key in keys {
            guard let raw = dict[key] else { continue }
            if !isCFBoolean(raw) {
                if let d = raw as? Double, d.isFinite { return d }
                if let n = raw as? NSNumber {
                    let d = n.doubleValue
                    if d.isFinite { return d }
                }
            }
            if let s = raw as? String, let d = Double(s.trimmingCharacters(in: .whitespacesAndNewlines)), d.isFinite {
                return d
            }
        }
        return nil
    }

    public static func strArray(_ dict: [String: Any], _ keys: String...) -> [String] {
        for key in keys {
            if let arr = dict[key] as? [Any] {
                return arr.compactMap { item in
                    if let s = item as? String {
                        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                        return t.isEmpty ? nil : t
                    }
                    if !isCFBoolean(item), let n = item as? NSNumber {
                        return n.stringValue
                    }
                    return nil
                }
            }
        }
        return []
    }

    public static func dict(_ dict: [String: Any], _ keys: String...) -> [String: Any]? {
        for key in keys {
            if let d = dict[key] as? [String: Any] { return d }
        }
        return nil
    }

    public static func dictArray(_ dict: [String: Any], _ keys: String...) -> [[String: Any]] {
        for key in keys {
            if let arr = dict[key] as? [[String: Any]] { return arr }
        }
        return []
    }

    public static func doubleMap(_ dict: [String: Any], _ keys: String...) -> [String: Double] {
        for key in keys {
            if let raw = dict[key] as? [String: Any] {
                var out: [String: Double] = [:]
                for (k, v) in raw {
                    if !isCFBoolean(v), let d = v as? Double, d.isFinite {
                        out[k] = d
                    } else if !isCFBoolean(v), let n = v as? NSNumber, n.doubleValue.isFinite {
                        out[k] = n.doubleValue
                    } else if let s = v as? String, let d = Double(s), d.isFinite {
                        out[k] = d
                    }
                }
                return out
            }
        }
        return [:]
    }

    public static func intMap(_ dict: [String: Any], _ keys: String...) -> [String: Int] {
        for key in keys {
            if let raw = dict[key] as? [String: Any] {
                var out: [String: Int] = [:]
                for (k, v) in raw {
                    if !isCFBoolean(v), let i = v as? Int {
                        out[k] = i
                    } else if !isCFBoolean(v), let n = v as? NSNumber {
                        out[k] = n.intValue
                    } else if let s = v as? String, let i = Int(s) {
                        out[k] = i
                    }
                }
                return out
            }
        }
        return [:]
    }

    public static func boolMap(_ dict: [String: Any], _ keys: String...) -> [String: Bool] {
        for key in keys {
            if let raw = dict[key] as? [String: Any] {
                var out: [String: Bool] = [:]
                for (k, v) in raw {
                    if isCFBoolean(v), let n = v as? NSNumber {
                        out[k] = n.boolValue
                    } else if let n = v as? NSNumber {
                        out[k] = n.boolValue
                    }
                }
                return out
            }
        }
        return [:]
    }

    static func formatTokenPrices(_ input: Double?, _ output: Double?) -> String {
        guard let input, let output, input.isFinite, output.isFinite else { return "" }
        let fmt: (Double) -> String = { val in
            if val >= 10 { return String(format: "%.1f", val) }
            return String(format: "%.2f", val)
        }
        return "$\(fmt(input)) / $\(fmt(output))"
    }
}

// MARK: - 1. Session Groups

public struct HubGroupColor: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var hex: String

    public init(id: String, label: String, hex: String) {
        self.id = id
        self.label = label
        self.hex = hex
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubGroupColor? {
        let id = HubJSON.trimmedStr(dict, "id")
        guard !id.isEmpty else { return nil }
        let hex = HubJSON.trimmedStr(dict, "hex", default: "#6366f1")
        let label = HubJSON.trimmedStr(dict, "label", default: id)
        return HubGroupColor(id: id, label: label, hex: hex)
    }

    public static let defaults: [HubGroupColor] = [
        HubGroupColor(id: "indigo", label: "靛蓝", hex: "#6366f1"),
        HubGroupColor(id: "orange", label: "活力橙", hex: "#f97316"),
        HubGroupColor(id: "emerald", label: "翡翠绿", hex: "#10b981"),
        HubGroupColor(id: "purple", label: "紫罗兰", hex: "#a855f7"),
        HubGroupColor(id: "pink", label: "玫粉", hex: "#ec4899"),
        HubGroupColor(id: "sky", label: "天青", hex: "#38bdf8"),
        HubGroupColor(id: "amber", label: "琥珀", hex: "#f59e0b"),
        HubGroupColor(id: "rose", label: "绯红", hex: "#f43f5e"),
    ]
}

public struct HubSessionGroup: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var color: String
    public var icon: String
    public var order: Int
    public var createdAtMs: Double
    public var memberCount: Int

    public init(
        id: String,
        name: String,
        color: String = "indigo",
        icon: String = "📁",
        order: Int = 0,
        createdAtMs: Double = 0,
        memberCount: Int = 0
    ) {
        self.id = id
        self.name = name
        self.color = color
        self.icon = icon
        self.order = order
        self.createdAtMs = createdAtMs
        self.memberCount = memberCount
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSessionGroup? {
        let id = HubJSON.trimmedStr(dict, "id")
        let name = HubJSON.trimmedStr(dict, "name")
        guard !id.isEmpty, !name.isEmpty else { return nil }
        return HubSessionGroup(
            id: id,
            name: name,
            color: HubJSON.trimmedStr(dict, "color", default: "indigo"),
            icon: HubJSON.trimmedStr(dict, "icon", default: "📁"),
            order: HubJSON.int(dict, "order"),
            createdAtMs: HubJSON.double(dict, "createdAtMs"),
            memberCount: HubJSON.int(dict, "memberCount")
        )
    }
}

// MARK: - 2. Harnesses & Capabilities

public struct HubModelOption: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var rawLabel: String
    public var provider: String
    public var group: String
    public var family: String
    public var contextWindow: Int?
    public var maxOutputTokens: Int?
    public var efforts: [String]
    public var defaultEffort: String
    public var supportsVision: Bool
    public var supportsToolCalls: Bool?
    public var deprecated: Bool
    public var quotaText: String
    public var quotaPct: Double?
    public var inputPrice: Double?
    public var outputPrice: Double?
    public var harnesses: [String]

    public init(
        id: String,
        label: String? = nil,
        rawLabel: String = "",
        provider: String = "",
        group: String = "",
        family: String = "",
        contextWindow: Int? = nil,
        maxOutputTokens: Int? = nil,
        efforts: [String] = [],
        defaultEffort: String = "",
        supportsVision: Bool = false,
        supportsToolCalls: Bool? = nil,
        deprecated: Bool = false,
        quotaText: String = "",
        quotaPct: Double? = nil,
        inputPrice: Double? = nil,
        outputPrice: Double? = nil,
        harnesses: [String] = []
    ) {
        self.id = id
        let resolvedRaw = rawLabel.isEmpty ? (label ?? "") : rawLabel
        self.rawLabel = resolvedRaw
        if let explicit = label, !explicit.isEmpty, explicit != id {
            self.label = HubModelDisplayFormatter.normalizeExplicitLabel(explicit)
        } else {
            self.label = HubModelDisplayFormatter.formatIdentifier(id)
        }
        self.provider = provider
        self.group = group
        self.family = family
        self.contextWindow = contextWindow
        self.maxOutputTokens = maxOutputTokens
        self.efforts = efforts
        self.defaultEffort = defaultEffort
        self.supportsVision = supportsVision
        self.supportsToolCalls = supportsToolCalls
        self.deprecated = deprecated
        self.quotaText = quotaText
        self.quotaPct = quotaPct
        self.inputPrice = inputPrice
        self.outputPrice = outputPrice
        self.harnesses = harnesses
    }

    public static func fromAny(_ raw: Any) -> HubModelOption? {
        if let s = raw as? String {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            return HubModelOption(id: trimmed)
        }
        if let dict = raw as? [String: Any] {
            return fromJSON(dict)
        }
        return nil
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubModelOption? {
        let id = HubJSON.trimmedStr(dict, "id", "modelId", "model", "name")
        guard !id.isEmpty else { return nil }
        let rawLabel = HubJSON.trimmedStr(dict, "rawLabel", "displayName", "label", "name")
        let explicitLabel = HubJSON.trimmedStr(dict, "displayName", "label", "rawLabel", "name", default: id)
        var efforts = HubJSON.strArray(dict, "efforts", "reasoningEfforts", "providerEfforts")
        if efforts.isEmpty, let caps = HubJSON.dict(dict, "capabilities"),
           let supports = HubJSON.dict(caps, "supports") {
            efforts = HubJSON.strArray(supports, "reasoning_effort")
        }
        let defaultEffort = HubJSON.trimmedStr(dict, "defaultEffort", "defaultReasoningEffort")
        var inputPrice = HubJSON.optDouble(dict, "inputPrice")
        var outputPrice = HubJSON.optDouble(dict, "outputPrice")
        if let tp = HubJSON.dict(dict, "tokenPrices") {
            inputPrice = inputPrice ?? HubJSON.optDouble(tp, "input", "inputPerMillion")
            outputPrice = outputPrice ?? HubJSON.optDouble(tp, "output", "outputPerMillion")
        }
        let quotaPct = HubJSON.optDouble(dict, "quotaPct", "remainingPct", "quotaRemainingPct")
        var quotaText = HubJSON.trimmedStr(dict, "quotaText", "quotaLabel", "badge")
        if quotaText.isEmpty, let pct = quotaPct {
            quotaText = "\(Int(pct.rounded()))%"
        }
        let harnesses = HubJSON.strArray(dict, "harnesses")
        return HubModelOption(
            id: id,
            label: explicitLabel,
            rawLabel: rawLabel,
            provider: HubJSON.trimmedStr(dict, "provider", "owned_by", "vendor"),
            group: HubJSON.trimmedStr(dict, "group", "category", "tier"),
            family: HubJSON.trimmedStr(dict, "family"),
            contextWindow: HubJSON.optInt(dict, "contextWindow", "context_window"),
            maxOutputTokens: HubJSON.optInt(dict, "maxOutputTokens", "max_output_tokens"),
            efforts: efforts,
            defaultEffort: defaultEffort,
            supportsVision: HubJSON.bool(dict, "supportsVision", "vision"),
            supportsToolCalls: HubJSON.optBool(dict, "supportsToolCalls", "toolCalls"),
            deprecated: HubJSON.bool(dict, "deprecated"),
            quotaText: quotaText,
            quotaPct: quotaPct,
            inputPrice: inputPrice,
            outputPrice: outputPrice,
            harnesses: harnesses
        )
    }
}

public enum HubModelDisplayFormatter {
    public static func cleanModelDisplayLabel(
        _ rawIdOrLabel: String,
        options: [HubModelOption] = []
    ) -> String {
        let trimmed = rawIdOrLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        if let exact = options.first(where: { $0.id == trimmed })
            ?? options.first(where: { $0.id.caseInsensitiveCompare(trimmed) == .orderedSame }) {
            if !exact.label.isEmpty && exact.label != exact.id {
                return normalizeExplicitLabel(exact.label)
            }
            if !exact.rawLabel.isEmpty && exact.rawLabel != exact.id {
                return normalizeExplicitLabel(exact.rawLabel)
            }
            return formatIdentifier(exact.id)
        }

        let strippedMyClaude = stripMyClaudePrefix(trimmed)
        if strippedMyClaude != trimmed,
           let matched = options.first(where: { $0.id.caseInsensitiveCompare(strippedMyClaude) == .orderedSame }) {
            if !matched.label.isEmpty && matched.label != matched.id {
                return normalizeExplicitLabel(matched.label)
            }
        }

        if looksLikeExplicitDisplayLabel(trimmed) {
            return normalizeExplicitLabel(trimmed)
        }
        return formatIdentifier(trimmed)
    }

    public static func normalizeExplicitLabel(_ label: String) -> String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if !looksLikeExplicitDisplayLabel(trimmed) {
            return formatIdentifier(trimmed)
        }
        return normalizeBracketContextSuffix(in: trimmed)
    }

    public static func formatIdentifier(_ raw: String) -> String {
        var work = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !work.isEmpty else { return "" }

        var contextSuffix = ""
        if let bracketRange = work.range(of: #"\[([0-9]+[kKmM])\]$"#, options: .regularExpression) {
            let inner = work[bracketRange].dropFirst().dropLast().uppercased()
            contextSuffix = inner
            work.removeSubrange(bracketRange)
        }

        var providerPrefix = ""
        let slashParts = work.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        var leaf = work
        if slashParts.count >= 2 {
            providerPrefix = mapProviderName(slashParts[0])
            leaf = slashParts.last ?? work
        } else if let colonIdx = work.firstIndex(of: ":") {
            let head = String(work[..<colonIdx])
            let tail = String(work[work.index(after: colonIdx)...])
            let mappedHead = mapProviderName(head)
            if !mappedHead.isEmpty && !tail.isEmpty && isKnownProviderKey(head) {
                providerPrefix = mappedHead
                leaf = tail
            }
        }

        if let colonIdx = leaf.firstIndex(of: ":") {
            let tag = String(leaf[leaf.index(after: colonIdx)...])
            leaf = String(leaf[..<colonIdx])
            if contextSuffix.isEmpty,
               tag.range(of: #"^[0-9]+[kKmM]$"#, options: .regularExpression) != nil {
                contextSuffix = tag.uppercased()
            }
        }

        leaf = stripMyClaudePrefix(leaf)
        leaf = leaf.replacingOccurrences(
            of: #"-(?:20\d{2}-\d{2}-\d{2}|20\d{6})$"#,
            with: "",
            options: .regularExpression
        )

        let formattedLeaf = humanizeModelLeaf(leaf)
        var result = formattedLeaf
        if !contextSuffix.isEmpty && !result.localizedCaseInsensitiveContains("(\(contextSuffix))") {
            result += " (\(contextSuffix))"
        }

        if !providerPrefix.isEmpty {
            if providerPrefix == "Gemini App" && result.lowercased().hasPrefix("gemini app") {
                return result
            }
            if !result.lowercased().hasPrefix(providerPrefix.lowercased()) {
                result = "\(providerPrefix) · \(result)"
            }
        }
        return result
    }

    private static func looksLikeExplicitDisplayLabel(_ value: String) -> Bool {
        if value.contains(" · ") || value.contains(" ") {
            let lower = value.lowercased()
            if lower.hasPrefix("my-claude-")
                || lower.hasPrefix("gemini_app/")
                || lower.hasPrefix("github-copilot/")
                || lower.hasPrefix("ollama/")
                || lower.hasPrefix("openrouter/") {
                return false
            }
            return true
        }
        for scalar in value.unicodeScalars where scalar.value >= 0x4E00 && scalar.value <= 0x9FFF {
            return true
        }
        return false
    }

    private static func normalizeBracketContextSuffix(in text: String) -> String {
        guard let range = text.range(of: #"\s*\[([0-9]+[kKmM])\]$"#, options: .regularExpression) else {
            return text
        }
        let matched = String(text[range]).trimmingCharacters(in: .whitespaces)
        let inner = matched.dropFirst().dropLast().uppercased()
        var base = text
        base.removeSubrange(range)
        return "\(base) (\(inner))"
    }

    private static func stripMyClaudePrefix(_ value: String) -> String {
        if value.lowercased().hasPrefix("my-claude-") {
            return String(value.dropFirst("my-claude-".count))
        }
        return value
    }

    private static func isKnownProviderKey(_ raw: String) -> Bool {
        switch raw.lowercased() {
        case "gemini_app", "gemini-app", "github-copilot", "copilot",
             "ollama", "openrouter", "minimax", "azure", "azure-openai",
             "anthropic", "openai", "antigravity", "xai", "google":
            return true
        default:
            return false
        }
    }

    private static func mapProviderName(_ raw: String) -> String {
        switch raw.lowercased() {
        case "gemini_app", "gemini-app": return "Gemini App"
        case "github-copilot", "copilot": return "Copilot"
        case "ollama": return "Ollama"
        case "openrouter": return "OpenRouter"
        case "minimax": return "MiniMax"
        case "azure", "azure-openai": return "Azure"
        case "anthropic": return "Anthropic"
        case "openai": return "OpenAI"
        case "antigravity": return "Antigravity"
        case "xai": return "xAI"
        case "google": return "Google"
        default: return raw
        }
    }

    private static func humanizeModelLeaf(_ leaf: String) -> String {
        let trimmed = leaf.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let lower = trimmed.lowercased()

        switch lower {
        case "gemini-app-neon": return "Gemini App 4 Neon"
        case "gemini-app-hydrogen", "gemini-app-helium": return "Gemini App 4 Hydrogen"
        case "gemini-app-auto": return "Gemini App Auto"
        case "gemini-auto": return "Gemini Auto"
        case "gemini-fast": return "Gemini Fast"
        case "gemini-thinking": return "Gemini Thinking"
        case "gemini-pro": return "Gemini Pro"
        case "muse-auto": return "Muse Auto"
        case "auto": return "Auto"
        default: break
        }

        // Preserve deliberate mixed-case vendor model slugs (e.g. Qwen3.8-27B-Uncensored, DeepSeek-R1)
        let hasUppercase = trimmed.unicodeScalars.contains { CharacterSet.uppercaseLetters.contains($0) }
        let hasLowercase = trimmed.unicodeScalars.contains { CharacterSet.lowercaseLetters.contains($0) }
        if hasUppercase && hasLowercase {
            return trimmed
        }

        // Normalize claude-<tier>-<major>-<minor> into Claude <Tier> <major>.<minor>
        var normalized = lower.replacingOccurrences(
            of: #"^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?=-|$)"#,
            with: "claude-$1-$2.$3",
            options: .regularExpression
        )

        // Normalize gpt-<ver> into GPT-<ver>
        if normalized.hasPrefix("gpt-oss-") {
            let rest = String(normalized.dropFirst("gpt-oss-".count))
            let tailTokens = rest.split(separator: "-").map { titleToken(String($0)) }
            return (["GPT-OSS"] + tailTokens).joined(separator: " ")
        }
        if let gptMatch = normalized.range(of: #"^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$"#, options: .regularExpression) {
            let full = String(normalized[gptMatch])
            let parts = full.split(separator: "-", omittingEmptySubsequences: true).map(String.init)
            if parts.count >= 2 {
                let head = "GPT-\(parts[1])"
                let tail = parts.dropFirst(2).map(titleToken)
                return ([head] + tail).joined(separator: " ")
            }
        }

        normalized = normalized.replacingOccurrences(of: "_", with: "-")
        let tokens = normalized.split(separator: "-", omittingEmptySubsequences: true).map { titleToken(String($0)) }
        return tokens.joined(separator: " ")
    }

    private static func titleToken(_ token: String) -> String {
        let lower = token.lowercased()
        switch lower {
        case "gpt": return "GPT"
        case "oss": return "OSS"
        case "ai": return "AI"
        case "cli": return "CLI"
        case "api": return "API"
        case "claude": return "Claude"
        case "gemini": return "Gemini"
        case "grok": return "Grok"
        case "qwen": return "Qwen"
        case "deepseek": return "DeepSeek"
        case "minimax": return "MiniMax"
        case "muse": return "Muse"
        case "codex": return "Codex"
        case "xhigh": return "XHigh"
        default:
            if lower.range(of: #"^\d+(?:\.\d+)?[bBkKmM]$"#, options: .regularExpression) != nil {
                return lower.uppercased()
            }
            guard let first = lower.first else { return token }
            return first.uppercased() + lower.dropFirst()
        }
    }
}

public struct HubFlowItemPlacement: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

public struct HubFlowArrangement: Equatable, Sendable {
    public var placements: [HubFlowItemPlacement]
    public var totalSize: (width: Double, height: Double)

    public static func == (lhs: HubFlowArrangement, rhs: HubFlowArrangement) -> Bool {
        lhs.placements == rhs.placements
            && lhs.totalSize.width == rhs.totalSize.width
            && lhs.totalSize.height == rhs.totalSize.height
    }
}

public enum HubFlowLayoutMath {
    /// Arranges flow items while strictly clamping any item wider than `maxWidth` via `measureClamped`.
    public static func arrange(
        count: Int,
        maxWidth: Double,
        horizontalSpacing: Double = 6,
        verticalSpacing: Double = 6,
        measureUnconstrained: (Int) -> (width: Double, height: Double),
        measureClamped: (Int, Double) -> (width: Double, height: Double)
    ) -> HubFlowArrangement {
        let hasFiniteBound = maxWidth.isFinite && maxWidth > 0
        var placements: [HubFlowItemPlacement] = []
        placements.reserveCapacity(count)

        var currentX: Double = 0
        var currentY: Double = 0
        var rowHeight: Double = 0
        var maxUsedWidth: Double = 0

        for idx in 0..<count {
            let raw = measureUnconstrained(idx)
            let itemWidth: Double
            let itemHeight: Double
            if hasFiniteBound && raw.width > maxWidth {
                let remeasured = measureClamped(idx, maxWidth)
                itemWidth = max(0, min(remeasured.width, maxWidth))
                itemHeight = max(0, remeasured.height)
            } else {
                itemWidth = max(0, hasFiniteBound ? min(raw.width, maxWidth) : raw.width)
                itemHeight = max(0, raw.height)
            }

            if hasFiniteBound && currentX > 0 && currentX + itemWidth > maxWidth {
                currentX = 0
                currentY += rowHeight + verticalSpacing
                rowHeight = 0
            }

            placements.append(
                HubFlowItemPlacement(
                    x: currentX,
                    y: currentY,
                    width: itemWidth,
                    height: itemHeight
                )
            )
            rowHeight = max(rowHeight, itemHeight)
            maxUsedWidth = max(maxUsedWidth, currentX + itemWidth)
            currentX += itemWidth + horizontalSpacing
        }

        let finalWidth = hasFiniteBound ? min(maxWidth, maxUsedWidth) : maxUsedWidth
        return HubFlowArrangement(
            placements: placements,
            totalSize: (width: finalWidth, height: currentY + rowHeight)
        )
    }
}

public enum HubUnifiedModelCatalog {
    public static let orderedHarnesses: [String] = [
        "codex", "antigravity", "copilot", "claude-mac", "claude", "openclaw", "gemini", "muse"
    ]

    public static func mergeOptionLists(
        primary: [HubModelOption],
        secondary: [HubModelOption],
        harness: String = ""
    ) -> [HubModelOption] {
        var result: [HubModelOption] = []
        var indexById: [String: Int] = [:]
        let cleanHarness = harness.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        func ingest(_ option: HubModelOption) {
            let cleanId = option.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanId.isEmpty else { return }
            var candidate = option
            candidate.id = cleanId
            if !cleanHarness.isEmpty && !candidate.harnesses.contains(cleanHarness) {
                candidate.harnesses.append(cleanHarness)
            }
            if let idx = indexById[cleanId] {
                result[idx] = mergeTwo(existing: result[idx], incoming: candidate)
            } else {
                indexById[cleanId] = result.count
                result.append(candidate)
            }
        }

        for item in primary { ingest(item) }
        for item in secondary { ingest(item) }
        return result
    }

    public static func modelsForHarness(
        _ harness: String,
        modelOptionsByHarness: [String: [HubModelOption]],
        capabilities: [String: HubHarnessDescriptor],
        modelsByHarness: [String: [String]],
        scoredHarnesses: [String: [AssistantScoredModel]] = [:],
        overviewModels: [HubModelOption] = []
    ) -> [HubModelOption] {
        let key = harness.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !key.isEmpty else { return [] }

        var merged = mergeOptionLists(
            primary: modelOptionsByHarness[key] ?? modelOptionsByHarness[harness] ?? [],
            secondary: capabilities[key]?.models ?? capabilities[harness]?.models ?? [],
            harness: key
        )

        if let scored = scoredHarnesses[key] ?? scoredHarnesses[harness], !scored.isEmpty {
            let fromScores = scored.filter { !$0.unroutable }.map { item in
                HubModelOption(
                    id: item.modelId,
                    label: item.displayName,
                    rawLabel: item.displayName,
                    group: item.tier,
                    contextWindow: item.contextWindow,
                    efforts: item.efforts,
                    supportsToolCalls: item.supportsToolCalls,
                    quotaText: item.remainingPct.map { "\(Int($0.rounded()))%" } ?? "",
                    quotaPct: item.remainingPct,
                    harnesses: [key]
                )
            }
            merged = mergeOptionLists(primary: merged, secondary: fromScores, harness: key)
        }

        if let rawIds = modelsByHarness[key] ?? modelsByHarness[harness], !rawIds.isEmpty {
            let rawOpts = rawIds.compactMap { id -> HubModelOption? in
                let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : HubModelOption(id: trimmed, harnesses: [key])
            }
            merged = mergeOptionLists(primary: merged, secondary: rawOpts, harness: key)
        }

        if key == "copilot", !overviewModels.isEmpty {
            merged = mergeOptionLists(primary: merged, secondary: overviewModels, harness: key)
        }

        if merged.isEmpty {
            switch key {
            case "gemini":
                return [
                    HubModelOption(id: "gemini-auto", label: "Gemini (自动/当前)", harnesses: ["gemini"]),
                    HubModelOption(id: "gemini-fast", label: "Gemini 快速 (Fast)", harnesses: ["gemini"]),
                    HubModelOption(id: "gemini-thinking", label: "Gemini 思考 (Thinking)", harnesses: ["gemini"]),
                    HubModelOption(id: "gemini-pro", label: "Gemini Pro", harnesses: ["gemini"]),
                ]
            case "muse":
                return [
                    HubModelOption(id: "muse-auto", label: "Muse 研究引擎 (Auto)", harnesses: ["muse"]),
                ]
            default:
                break
            }
        }
        return merged
    }

    public static func mergeAll(
        modelOptionsByHarness: [String: [HubModelOption]],
        capabilities: [String: HubHarnessDescriptor],
        modelsByHarness: [String: [String]] = [:],
        scoredHarnesses: [String: [AssistantScoredModel]] = [:],
        overviewModels: [HubModelOption] = []
    ) -> [HubModelOption] {
        var allHarnesses: [String] = []
        var seenHarnesses = Set<String>()
        for h in orderedHarnesses where seenHarnesses.insert(h).inserted {
            allHarnesses.append(h)
        }
        let extraKeys = Set(modelOptionsByHarness.keys)
            .union(capabilities.keys)
            .union(modelsByHarness.keys)
            .union(scoredHarnesses.keys)
            .map { $0.lowercased() }
            .filter { $0 != "all" && !$0.isEmpty }
            .sorted()
        for h in extraKeys where seenHarnesses.insert(h).inserted {
            allHarnesses.append(h)
        }

        var unified: [HubModelOption] = []
        var indexById: [String: Int] = [:]

        func upsert(_ model: HubModelOption, harness: String?) {
            let cleanId = model.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanId.isEmpty else { return }
            var item = model
            item.id = cleanId
            if let h = harness, !h.isEmpty, !item.harnesses.contains(h) {
                item.harnesses.append(h)
            }
            if let idx = indexById[cleanId] {
                unified[idx] = mergeTwo(existing: unified[idx], incoming: item)
            } else {
                indexById[cleanId] = unified.count
                unified.append(item)
            }
        }

        for h in allHarnesses {
            let perHarness = modelsForHarness(
                h,
                modelOptionsByHarness: modelOptionsByHarness,
                capabilities: capabilities,
                modelsByHarness: modelsByHarness,
                scoredHarnesses: scoredHarnesses,
                overviewModels: []
            )
            // Only include built-in Gemini/Muse fallback entries when no real harness data exists yet or when online/configured
            let hasExplicitSource = !(modelOptionsByHarness[h]?.isEmpty ?? true)
                || !(capabilities[h]?.models.isEmpty ?? true)
                || !(modelsByHarness[h]?.isEmpty ?? true)
                || !(scoredHarnesses[h]?.isEmpty ?? true)
            if !hasExplicitSource && (h == "gemini" || h == "muse") && capabilities[h]?.online != true {
                continue
            }
            for opt in perHarness {
                upsert(opt, harness: h)
            }
        }

        for ovModel in overviewModels {
            let cleanId = ovModel.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanId.isEmpty else { continue }
            if indexById[cleanId] != nil {
                upsert(ovModel, harness: nil)
            } else {
                upsert(ovModel, harness: "copilot")
            }
        }

        return unified
    }

    private static func mergeTwo(existing: HubModelOption, incoming: HubModelOption) -> HubModelOption {
        var merged = existing
        let existingIsRaw = merged.label.isEmpty || merged.label == merged.id
        let incomingHasClean = !incoming.label.isEmpty && incoming.label != incoming.id
        if existingIsRaw && incomingHasClean {
            merged.label = incoming.label
        }
        if merged.rawLabel.isEmpty && !incoming.rawLabel.isEmpty {
            merged.rawLabel = incoming.rawLabel
        }
        if merged.provider.isEmpty && !incoming.provider.isEmpty {
            merged.provider = incoming.provider
        }
        if merged.group.isEmpty && !incoming.group.isEmpty {
            merged.group = incoming.group
        }
        if merged.family.isEmpty && !incoming.family.isEmpty {
            merged.family = incoming.family
        }
        if merged.contextWindow == nil {
            merged.contextWindow = incoming.contextWindow
        }
        if merged.maxOutputTokens == nil {
            merged.maxOutputTokens = incoming.maxOutputTokens
        }
        if !incoming.efforts.isEmpty {
            var seen = Set(merged.efforts)
            for eff in incoming.efforts where seen.insert(eff).inserted {
                merged.efforts.append(eff)
            }
        }
        if merged.defaultEffort.isEmpty && !incoming.defaultEffort.isEmpty {
            merged.defaultEffort = incoming.defaultEffort
        }
        if !merged.supportsVision && incoming.supportsVision {
            merged.supportsVision = true
        }
        if merged.supportsToolCalls == nil {
            merged.supportsToolCalls = incoming.supportsToolCalls
        }
        if incoming.deprecated {
            merged.deprecated = true
        }
        if merged.quotaText.isEmpty && !incoming.quotaText.isEmpty {
            merged.quotaText = incoming.quotaText
        }
        if merged.quotaPct == nil {
            merged.quotaPct = incoming.quotaPct
        }
        if merged.inputPrice == nil {
            merged.inputPrice = incoming.inputPrice
        }
        if merged.outputPrice == nil {
            merged.outputPrice = incoming.outputPrice
        }
        for h in incoming.harnesses where !merged.harnesses.contains(h) {
            merged.harnesses.append(h)
        }
        return merged
    }
}

public struct HubOpenClawAgent: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var workspace: String
    public var isInternal: Bool
    public var defaultModel: String
    public var defaultThinking: String

    public init(
        id: String,
        name: String,
        workspace: String = "",
        isInternal: Bool = false,
        defaultModel: String = "",
        defaultThinking: String = ""
    ) {
        self.id = id
        self.name = name
        self.workspace = workspace
        self.isInternal = isInternal
        self.defaultModel = defaultModel
        self.defaultThinking = defaultThinking
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubOpenClawAgent? {
        let id = HubJSON.trimmedStr(dict, "id", "agentId")
        guard !id.isEmpty else { return nil }
        let name = HubJSON.trimmedStr(dict, "name", "label", default: id)
        return HubOpenClawAgent(
            id: id,
            name: name,
            workspace: HubJSON.trimmedStr(dict, "workspace", "cwd"),
            isInternal: HubJSON.bool(dict, "isInternal", "internal"),
            defaultModel: HubJSON.trimmedStr(dict, "defaultModel", "model"),
            defaultThinking: HubJSON.trimmedStr(dict, "defaultThinking", "thinking")
        )
    }
}

public struct HubOpenClawChannel: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubOpenClawChannel? {
        let id = HubJSON.trimmedStr(dict, "id", "channel", "value")
        let name = HubJSON.trimmedStr(dict, "name", "label", default: id.isEmpty ? "仅同步在 OpenClaw 面板" : id)
        return HubOpenClawChannel(id: id, name: name)
    }
}

public struct HubHarnessDescriptor: Identifiable, Codable, Equatable, Hashable, Sendable {
    public static let allHarnessIds: [String] = [
        "codex", "openclaw", "copilot", "antigravity", "muse", "claude", "claude-mac", "gemini"
    ]

    public var id: String
    public var label: String
    public var shortLabel: String
    public var supportsImageInput: Bool
    public var defaultModel: String
    public var models: [HubModelOption]
    public var efforts: [String]
    public var permissions: [String]
    public var modes: [String]
    public var channels: [HubOpenClawChannel]
    public var online: Bool

    public init(
        id: String,
        label: String,
        shortLabel: String,
        supportsImageInput: Bool = false,
        defaultModel: String = "",
        models: [HubModelOption] = [],
        efforts: [String] = [],
        permissions: [String] = [],
        modes: [String] = [],
        channels: [HubOpenClawChannel] = [],
        online: Bool = true
    ) {
        self.id = id
        self.label = label
        self.shortLabel = shortLabel
        self.supportsImageInput = supportsImageInput
        self.defaultModel = defaultModel
        self.models = models
        self.efforts = efforts
        self.permissions = permissions
        self.modes = modes
        self.channels = channels
        self.online = online
    }

    public static func defaultLabels(for harness: String) -> (label: String, shortLabel: String) {
        switch harness.lowercased() {
        case "codex": return ("Codex", "Codex")
        case "openclaw": return ("OpenClaw", "Claw")
        case "copilot": return ("Copilot", "Copilot")
        case "antigravity": return ("反重力 Antigravity", "反重力")
        case "muse": return ("Muse", "Muse")
        case "claude": return ("Claude Win", "Claude")
        case "claude-mac": return ("Claude Mac", "Claude Mac")
        case "gemini": return ("Gemini", "Gemini")
        default: return (harness, harness)
        }
    }

    public static func defaultPermissions(for harness: String) -> [String] {
        switch harness.lowercased() {
        case "codex": return ["danger-full-access", "workspace-write", "read-only"]
        case "claude", "claude-mac": return ["bypassPermissions", "manual", "dontAsk", "acceptEdits", "plan", "auto"]
        case "copilot": return ["allow-all", "sandbox"]
        case "antigravity": return ["turbo", "auto", "default", "request_review"]
        default: return []
        }
    }

    public static func defaultDescriptor(for harness: String) -> HubHarnessDescriptor {
        let key = harness.lowercased()
        let names = defaultLabels(for: key)
        return HubHarnessDescriptor(
            id: key,
            label: names.label,
            shortLabel: names.shortLabel,
            supportsImageInput: false,
            defaultModel: "",
            models: [],
            efforts: [],
            permissions: defaultPermissions(for: key),
            modes: [],
            online: true
        )
    }

    public static func fromJSON(harness: String, dict: [String: Any]) -> HubHarnessDescriptor {
        let key = HubJSON.trimmedStr(dict, "harness", "id", default: harness).lowercased()
        let names = defaultLabels(for: key)
        let rawModels = (dict["models"] as? [Any]) ?? []
        let models = rawModels.compactMap(HubModelOption.fromAny)
        var efforts = HubJSON.strArray(dict, "efforts", "reasoningEfforts", "thinkingLevels")
        if efforts.isEmpty {
            efforts = Array(NSOrderedSet(array: models.flatMap(\.efforts)).compactMap { $0 as? String })
        }
        var permissions = HubJSON.strArray(dict, "permissions", "permissionModes", "sandboxes", "permissionPresets")
        if permissions.isEmpty, let rawPerms = dict["permissions"] as? [[String: Any]] {
            permissions = rawPerms.compactMap { HubJSON.optStr($0, "id", "value", "name") }
        }
        if permissions.isEmpty {
            permissions = defaultPermissions(for: key)
        }
        var modes = HubJSON.strArray(dict, "modes", "collaborationModes", "museModes")
        if modes.isEmpty, let rawModes = dict["modes"] as? [[String: Any]] {
            modes = rawModes.compactMap { HubJSON.optStr($0, "id", "value", "name") }
        }
        let defaultModel = HubJSON.trimmedStr(dict, "defaultModel", "model", default: models.first?.id ?? "")
        let channels = HubJSON.dictArray(dict, "channels").compactMap(HubOpenClawChannel.fromJSON)
        return HubHarnessDescriptor(
            id: key,
            label: HubJSON.trimmedStr(dict, "label", "name", default: names.label),
            shortLabel: HubJSON.trimmedStr(dict, "shortLabel", default: names.shortLabel),
            supportsImageInput: HubJSON.bool(dict, "supportsImageInput"),
            defaultModel: defaultModel,
            models: models,
            efforts: efforts,
            permissions: permissions,
            modes: modes,
            channels: channels,
            online: HubJSON.bool(dict, "online", "ok", default: true)
        )
    }
}

// MARK: - 3. Message Images, Upload Items, Artifacts & Session Links

public struct HubMessageImage: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var url: String
    public var mimeType: String
    public var bytes: Int
    public var alt: String
    public var localPath: String

    public var id: String {
        url.isEmpty ? (localPath.isEmpty ? "\(alt)-\(bytes)" : localPath) : url
    }

    public init(
        url: String,
        mimeType: String = "image/png",
        bytes: Int = 0,
        alt: String = "",
        localPath: String = ""
    ) {
        self.url = url
        self.mimeType = mimeType
        self.bytes = bytes
        self.alt = alt
        self.localPath = localPath
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubMessageImage? {
        let url = HubJSON.trimmedStr(dict, "url", "src", "href")
        let localPath = HubJSON.trimmedStr(dict, "localPath", "sourcePath", "path")
        guard !url.isEmpty || !localPath.isEmpty else { return nil }
        return HubMessageImage(
            url: url,
            mimeType: HubJSON.trimmedStr(dict, "mimeType", "mime", default: "image/png"),
            bytes: HubJSON.int(dict, "bytes", "size"),
            alt: HubJSON.trimmedStr(dict, "alt", "name", "label"),
            localPath: localPath
        )
    }
}

public struct HubImageUploadItem: Identifiable, Sendable, Equatable, Hashable {
    public var id: String
    public var name: String
    public var mimeType: String
    public var base64Data: String
    public var byteCount: Int

    public init(
        id: String = UUID().uuidString,
        name: String,
        mimeType: String,
        base64Data: String,
        byteCount: Int
    ) {
        self.id = id
        self.name = name
        self.mimeType = mimeType
        self.base64Data = base64Data
        self.byteCount = byteCount
    }

    public func toRequestJSON() -> [String: Any] {
        [
            "name": name,
            "mimeType": mimeType,
            "data": base64Data,
        ]
    }
}

public struct HubSessionArtifact: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var kind: String
    public var url: String
    public var content: String
    public var mimeType: String

    public init(
        id: String,
        title: String,
        kind: String = "document",
        url: String = "",
        content: String = "",
        mimeType: String = ""
    ) {
        self.id = id
        self.title = title
        self.kind = kind
        self.url = url
        self.content = content
        self.mimeType = mimeType
    }

    public static func fromJSON(_ dict: [String: Any], fallbackIndex: Int = 0) -> HubSessionArtifact? {
        let title = HubJSON.trimmedStr(dict, "title", "name", "label")
        let url = HubJSON.trimmedStr(dict, "url", "artifactUrl", "href", "path")
        let content = HubJSON.str(dict, "content", "text", "body")
        guard !title.isEmpty || !url.isEmpty || !content.isEmpty else { return nil }
        let id = HubJSON.trimmedStr(dict, "id", default: "art-\(fallbackIndex)")
        return HubSessionArtifact(
            id: id,
            title: title.isEmpty ? (url.isEmpty ? "产物 \(fallbackIndex + 1)" : url) : title,
            kind: HubJSON.trimmedStr(dict, "kind", "type", default: "document"),
            url: url,
            content: content,
            mimeType: HubJSON.trimmedStr(dict, "mimeType", "mime")
        )
    }
}

public struct HubSessionLink: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var kind: String
    public var fromHarness: String
    public var fromSessionId: String
    public var fromTitle: String
    public var toHarness: String
    public var toSessionId: String
    public var toTitle: String
    public var mode: String
    public var includeDiff: Bool
    public var note: String
    public var createdAtMs: Double

    public init(
        id: String,
        kind: String = "handoff",
        fromHarness: String = "",
        fromSessionId: String = "",
        fromTitle: String = "",
        toHarness: String = "",
        toSessionId: String = "",
        toTitle: String = "",
        mode: String = "",
        includeDiff: Bool = false,
        note: String = "",
        createdAtMs: Double = 0
    ) {
        self.id = id
        self.kind = kind
        self.fromHarness = fromHarness
        self.fromSessionId = fromSessionId
        self.fromTitle = fromTitle
        self.toHarness = toHarness
        self.toSessionId = toSessionId
        self.toTitle = toTitle
        self.mode = mode
        self.includeDiff = includeDiff
        self.note = note
        self.createdAtMs = createdAtMs
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSessionLink? {
        let fromDict = HubJSON.dict(dict, "from")
        let toDict = HubJSON.dict(dict, "to")
        let fromH = fromDict.map { HubJSON.trimmedStr($0, "harness") } ?? HubJSON.trimmedStr(dict, "fromHarness")
        let fromSid = fromDict.map { HubJSON.trimmedStr($0, "sessionId", "id") } ?? HubJSON.trimmedStr(dict, "fromSessionId")
        let fromTitle = fromDict.map { HubJSON.trimmedStr($0, "title") } ?? HubJSON.trimmedStr(dict, "fromTitle")
        let toH = toDict.map { HubJSON.trimmedStr($0, "harness") } ?? HubJSON.trimmedStr(dict, "toHarness")
        let toSid = toDict.map { HubJSON.trimmedStr($0, "sessionId", "id") } ?? HubJSON.trimmedStr(dict, "toSessionId")
        let toTitle = toDict.map { HubJSON.trimmedStr($0, "title") } ?? HubJSON.trimmedStr(dict, "toTitle")
        let id = HubJSON.trimmedStr(dict, "id", default: "\(fromH):\(fromSid)->\(toH):\(toSid)")
        guard !id.isEmpty, (!fromSid.isEmpty || !toSid.isEmpty) else { return nil }
        return HubSessionLink(
            id: id,
            kind: HubJSON.trimmedStr(dict, "kind", default: "handoff"),
            fromHarness: fromH,
            fromSessionId: fromSid,
            fromTitle: fromTitle.isEmpty ? fromSid : fromTitle,
            toHarness: toH,
            toSessionId: toSid,
            toTitle: toTitle.isEmpty ? toSid : toTitle,
            mode: HubJSON.trimmedStr(dict, "mode"),
            includeDiff: HubJSON.bool(dict, "includeDiff"),
            note: HubJSON.trimmedStr(dict, "note"),
            createdAtMs: HubJSON.double(dict, "createdAtMs")
        )
    }
}

public struct HubSessionLinksBundle: Codable, Equatable, Sendable {
    public var incoming: [HubSessionLink]
    public var outgoing: [HubSessionLink]
    public var recent: [HubSessionLink]

    public init(
        incoming: [HubSessionLink] = [],
        outgoing: [HubSessionLink] = [],
        recent: [HubSessionLink] = []
    ) {
        self.incoming = incoming
        self.outgoing = outgoing
        self.recent = recent
    }

    public var allSessionLinks: [HubSessionLink] {
        var seen = Set<String>()
        return (incoming + outgoing).filter { seen.insert($0.id).inserted }
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSessionLinksBundle {
        let linksObj = HubJSON.dict(dict, "links") ?? dict
        let incoming = HubJSON.dictArray(linksObj, "incoming").compactMap(HubSessionLink.fromJSON)
        let outgoing = HubJSON.dictArray(linksObj, "outgoing").compactMap(HubSessionLink.fromJSON)
        let recent = HubJSON.dictArray(dict, "recent").compactMap(HubSessionLink.fromJSON)
        return HubSessionLinksBundle(incoming: incoming, outgoing: outgoing, recent: recent)
    }
}

// MARK: - 4. Rich Pending Interactions

public struct HubInteractionAction: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var style: String

    public init(id: String, label: String, style: String = "secondary") {
        self.id = id
        self.label = label
        self.style = style
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubInteractionAction? {
        let id = HubJSON.trimmedStr(dict, "id", "value")
        guard !id.isEmpty else { return nil }
        let label = HubJSON.trimmedStr(dict, "label", "title", default: id)
        let style = HubJSON.trimmedStr(dict, "style", default: "secondary")
        return HubInteractionAction(id: id, label: label, style: style)
    }
}

public struct HubInteractionOption: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var description: String
    public var value: String

    public init(id: String? = nil, label: String, description: String = "", value: String? = nil) {
        let resolvedValue = (value?.isEmpty == false) ? value! : label
        self.id = (id?.isEmpty == false) ? id! : resolvedValue
        self.label = label
        self.description = description
        self.value = resolvedValue
    }

    public static func fromJSON(_ dict: [String: Any], index: Int = 0) -> HubInteractionOption? {
        let label = HubJSON.trimmedStr(dict, "label", "title", "text", "value")
        guard !label.isEmpty else { return nil }
        let value = HubJSON.trimmedStr(dict, "value", "id", default: label)
        let desc = HubJSON.trimmedStr(dict, "description")
        return HubInteractionOption(id: "\(index)-\(value)", label: label, description: desc, value: value)
    }
}

public struct HubInteractionQuestion: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var header: String
    public var question: String
    public var options: [HubInteractionOption]
    public var allowFreeform: Bool
    public var multiSelect: Bool
    public var isSecret: Bool
    public var allowEmpty: Bool?

    public init(
        id: String,
        header: String = "",
        question: String,
        options: [HubInteractionOption] = [],
        allowFreeform: Bool = true,
        multiSelect: Bool = false,
        isSecret: Bool = false,
        allowEmpty: Bool? = nil
    ) {
        self.id = id
        self.header = header
        self.question = question
        self.options = options
        self.allowFreeform = allowFreeform
        self.multiSelect = multiSelect
        self.isSecret = isSecret
        self.allowEmpty = allowEmpty
    }

    public static func fromJSON(_ dict: [String: Any], index: Int = 0) -> HubInteractionQuestion {
        let id = HubJSON.trimmedStr(dict, "id", default: "q\(index + 1)")
        let header = HubJSON.trimmedStr(dict, "header")
        let question = HubJSON.trimmedStr(dict, "question", "prompt", "title")
        let rawOpts = (dict["options"] as? [Any]) ?? (dict["choices"] as? [Any]) ?? []
        let options: [HubInteractionOption] = rawOpts.enumerated().compactMap { idx, raw in
            if let s = raw as? String {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                return t.isEmpty ? nil : HubInteractionOption(id: "\(idx)-\(t)", label: t, value: t)
            }
            if let d = raw as? [String: Any] {
                return HubInteractionOption.fromJSON(d, index: idx)
            }
            return nil
        }
        let isOther = HubJSON.bool(dict, "isOther", default: true)
        let allowFreeform = HubJSON.optBool(dict, "allowFreeform") ?? (options.isEmpty ? true : isOther)
        return HubInteractionQuestion(
            id: id,
            header: header,
            question: question,
            options: options,
            allowFreeform: allowFreeform,
            multiSelect: HubJSON.bool(dict, "multiSelect", "isMultiSelect"),
            isSecret: HubJSON.bool(dict, "isSecret"),
            allowEmpty: HubJSON.optBool(dict, "allowEmpty")
        )
    }
}

public enum HubJSONValue: Sendable, Equatable {
    case string(String)
    case bool(Bool)
    case int(Int)
    case double(Double)
    case stringArray([String])

    public var jsonObject: Any {
        switch self {
        case let .string(v): return v
        case let .bool(v): return v
        case let .int(v): return v
        case let .double(v): return v
        case let .stringArray(v): return v
        }
    }
}

public struct HubInteractionFormField: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { name }
    public var name: String
    public var title: String
    public var description: String
    public var type: String
    public var required: Bool
    public var enumValues: [String]
    public var enumTitles: [String: String]
    public var defaultValue: String
    public var isMultiSelect: Bool
    public var defaultValues: [String]

    public init(
        name: String,
        title: String = "",
        description: String = "",
        type: String = "string",
        required: Bool = false,
        enumValues: [String] = [],
        enumTitles: [String: String] = [:],
        defaultValue: String = "",
        isMultiSelect: Bool = false,
        defaultValues: [String] = []
    ) {
        self.name = name
        self.title = title.isEmpty ? name : title
        self.description = description
        self.type = type
        self.required = required
        self.enumValues = enumValues
        self.enumTitles = enumTitles
        self.defaultValue = defaultValue
        self.isMultiSelect = isMultiSelect
        self.defaultValues = defaultValues
    }

    private enum CodingKeys: String, CodingKey {
        case name, title, description, type, required, enumValues, enumTitles, defaultValue, isMultiSelect, defaultValues
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let name = try c.decode(String.self, forKey: .name)
        self.name = name
        let title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        self.title = title.isEmpty ? name : title
        self.description = (try? c.decodeIfPresent(String.self, forKey: .description)) ?? ""
        self.type = (try? c.decodeIfPresent(String.self, forKey: .type)) ?? "string"
        self.required = (try? c.decodeIfPresent(Bool.self, forKey: .required)) ?? false
        self.enumValues = (try? c.decodeIfPresent([String].self, forKey: .enumValues)) ?? []
        self.enumTitles = (try? c.decodeIfPresent([String: String].self, forKey: .enumTitles)) ?? [:]
        self.defaultValue = (try? c.decodeIfPresent(String.self, forKey: .defaultValue)) ?? ""
        self.isMultiSelect = (try? c.decodeIfPresent(Bool.self, forKey: .isMultiSelect)) ?? false
        self.defaultValues = (try? c.decodeIfPresent([String].self, forKey: .defaultValues)) ?? []
    }

    public func displayTitle(for enumValue: String) -> String {
        enumTitles[enumValue] ?? enumValue
    }

    /// Converts a string form input into the JSON-typed value expected by the field's schema type.
    public func coerceFormValue(_ raw: String) -> HubJSONValue? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        switch type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "boolean":
            switch trimmed.lowercased() {
            case "true", "1", "yes": return .bool(true)
            case "false", "0", "no": return .bool(false)
            default: return nil
            }
        case "integer":
            guard let v = Int(trimmed) else { return nil }
            return .int(v)
        case "number":
            guard let v = Double(trimmed), v.isFinite else { return nil }
            return .double(v)
        default:
            return .string(trimmed)
        }
    }

    private static func extractScalarChoices(from spec: [String: Any]) -> (values: [String], titles: [String: String]) {
        var values: [String] = []
        var titles: [String: String] = [:]
        if let rawEnum = spec["enum"] as? [Any] {
            let enumNames = spec["enumNames"] as? [Any] ?? []
            for (idx, item) in rawEnum.enumerated() {
                let strVal: String?
                if let s = item as? String {
                    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                    strVal = t.isEmpty ? nil : t
                } else if HubJSON.isCFBoolean(item), let n = item as? NSNumber {
                    strVal = n.boolValue ? "true" : "false"
                } else if let n = item as? NSNumber {
                    strVal = n.stringValue
                } else {
                    strVal = nil
                }
                if let strVal {
                    values.append(strVal)
                    if idx < enumNames.count, let label = enumNames[idx] as? String {
                        let trimmedLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmedLabel.isEmpty && trimmedLabel != strVal {
                            titles[strVal] = trimmedLabel
                        }
                    }
                }
            }
        }
        if values.isEmpty {
            let union = (spec["oneOf"] as? [[String: Any]]) ?? (spec["anyOf"] as? [[String: Any]]) ?? []
            for entry in union {
                let constVal: String?
                if let s = HubJSON.optStr(entry, "const") {
                    constVal = s
                } else if let rawConst = entry["const"], HubJSON.isCFBoolean(rawConst), let n = rawConst as? NSNumber {
                    constVal = n.boolValue ? "true" : "false"
                } else {
                    constVal = nil
                }
                if let constVal {
                    values.append(constVal)
                    let label = HubJSON.trimmedStr(entry, "title", "label")
                    if !label.isEmpty && label != constVal {
                        titles[constVal] = label
                    }
                }
            }
        }
        return (values, titles)
    }

    public static func listFromSchema(_ schema: [String: Any]?) -> [HubInteractionFormField] {
        guard let schema, let props = schema["properties"] as? [String: Any] else { return [] }
        let requiredSet = Set(HubJSON.strArray(schema, "required"))
        let keys = props.keys.sorted()
        return keys.compactMap { key in
            guard let fieldDict = props[key] as? [String: Any] else { return nil }
            let fieldType = HubJSON.trimmedStr(fieldDict, "type", default: "string")
            let defaultVal: String
            if let s = fieldDict["default"] as? String {
                defaultVal = s
            } else if let rawDefault = fieldDict["default"], HubJSON.isCFBoolean(rawDefault), let n = rawDefault as? NSNumber {
                defaultVal = n.boolValue ? "true" : "false"
            } else if let n = fieldDict["default"] as? NSNumber {
                defaultVal = n.stringValue
            } else {
                defaultVal = ""
            }
            var isMultiSelect = false
            var defaultValues: [String] = []
            var extracted = extractScalarChoices(from: fieldDict)
            if extracted.values.isEmpty, fieldType.lowercased() == "array", let items = fieldDict["items"] as? [String: Any] {
                let itemChoices = extractScalarChoices(from: items)
                if !itemChoices.values.isEmpty {
                    extracted = itemChoices
                    isMultiSelect = true
                    defaultValues = HubJSON.strArray(fieldDict, "default")
                }
            }
            return HubInteractionFormField(
                name: key,
                title: HubJSON.trimmedStr(fieldDict, "title", default: key),
                description: HubJSON.trimmedStr(fieldDict, "description"),
                type: fieldType,
                required: requiredSet.contains(key),
                enumValues: extracted.values,
                enumTitles: extracted.titles,
                defaultValue: defaultVal,
                isMultiSelect: isMultiSelect,
                defaultValues: defaultValues
            )
        }
    }
}

public enum HubInteractionResponsePayload: Sendable, Equatable {
    case approval(decision: String)
    case exitPlanMode(action: String, feedback: String?)
    case userInput(answers: [String: [String]])
    case formElicitation(action: String, content: [String: HubJSONValue])
    case raw(decision: String?, answer: String?, value: String?)

    public func toJSON() -> [String: Any] {
        switch self {
        case let .approval(decision):
            return ["decision": decision, "action": decision]
        case let .exitPlanMode(action, feedback):
            var body: [String: Any] = ["action": action, "decision": action]
            if let feedback, !feedback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                body["feedback"] = feedback
            }
            return body
        case let .userInput(answers):
            var wireAnswers: [String: Any] = [:]
            for (qId, list) in answers {
                let cleaned = list.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                wireAnswers[qId] = ["answers": cleaned]
            }
            var body: [String: Any] = ["answers": wireAnswers]
            if answers.count == 1, let firstVal = answers.values.first?.first {
                body["answer"] = firstVal
                body["value"] = firstVal
            }
            return body
        case let .formElicitation(action, content):
            return [
                "action": action,
                "content": content.mapValues(\.jsonObject),
            ]
        case let .raw(decision, answer, value):
            var body: [String: Any] = [:]
            if let decision, !decision.isEmpty { body["decision"] = decision }
            if let answer, !answer.isEmpty { body["answer"] = answer }
            if let value, !value.isEmpty { body["value"] = value }
            return body
        }
    }
}

// MARK: - 5. Composer Assist

public struct HubComposerTrigger: Hashable, Sendable {
    public let marker: String
    public let query: String
    public let range: NSRange
    private let literal: String

    private static let patterns = [
        try! NSRegularExpression(pattern: #"(?:^|[\s,，。、：；！？()（）【】「」\[\]"'<>\p{Han}])([@＠])([^\s@＠$＄]*)\z"#),
        try! NSRegularExpression(pattern: #"(?:^|\s)([$＄])([^\s@＠$＄]*)\z"#),
        try! NSRegularExpression(pattern: #"(?:^|[\s，。、：；！？（【「])([/／])([^/／\s:]*|(?:effort|think)[ \t]+[^/／\s:]*)\z"#, options: .caseInsensitive),
    ]
    private static let normalizedMarkers = ["＠": "@", "／": "/", "＄": "$"]
    private static let triggerCharacters = CharacterSet(charactersIn: "@＠/／$＄")

    public static func detect(in text: String, selection: NSRange) -> Self? {
        let value = text as NSString
        guard selection.length == 0, selection.location > 0, selection.location <= value.length else { return nil }
        let maxTriggerLength = 88
        // Only an eligible trigger and its preceding boundary can affect completion.
        // Two extra UTF-16 units keep supplementary CJK boundary characters intact.
        var start = max(0, selection.location - maxTriggerLength - 2)
        if start > 0, (0xDC00...0xDFFF).contains(value.character(at: start)) {
            start -= 1
        }
        let matchRange = NSRange(location: start, length: selection.location - start)
        // Fast UTF-16 scan avoids substring allocation on every ordinary keystroke.
        guard value.rangeOfCharacter(from: triggerCharacters, options: [], range: matchRange).location != NSNotFound else {
            return nil
        }
        let input = value.substring(with: matchRange)
        let windowStart = start
        let candidates = patterns.compactMap { pattern -> Self? in
            guard let match = pattern.firstMatch(in: input, range: NSRange(location: 0, length: matchRange.length)) else { return nil }
            let marker = match.range(at: 1)
            let start = windowStart + marker.location
            guard selection.location - start <= maxTriggerLength else { return nil }
            let literal = (input as NSString).substring(with: marker)
            return Self(
                marker: normalizedMarkers[literal] ?? literal,
                query: (input as NSString).substring(with: match.range(at: 2)),
                range: NSRange(location: start, length: selection.location - start),
                literal: literal
            )
        }
        return candidates.max { $0.range.location < $1.range.location }
    }

    public func replacing(in text: String, with insertion: String) -> (text: String, selection: NSRange)? {
        let value = text as NSString
        guard NSMaxRange(range) <= value.length, value.substring(with: range) == literal + query else { return nil }
        let suffix = value.substring(from: NSMaxRange(range))
        var inserted = insertion
        if !inserted.isEmpty, inserted.last?.isWhitespace == false, suffix.first?.isWhitespace != true {
            inserted += " "
        }
        return (
            value.replacingCharacters(in: range, with: inserted),
            NSRange(location: range.location + inserted.utf16.count, length: 0)
        )
    }
}

public struct HubSlashCommand: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var cmd: String
    public var altTrigger: String
    public var label: String
    public var desc: String
    public var category: String
    public var badge: String
    public var actionKind: String
    public var actionOptionKey: String
    public var actionOptionValue: String
    public var actionInsertText: String

    public init(
        id: String,
        cmd: String,
        altTrigger: String = "",
        label: String,
        desc: String = "",
        category: String = "mode",
        badge: String = "",
        actionKind: String = "",
        actionOptionKey: String = "",
        actionOptionValue: String = "",
        actionInsertText: String = ""
    ) {
        self.id = id
        self.cmd = cmd
        self.altTrigger = altTrigger
        self.label = label
        self.desc = desc
        self.category = category
        self.badge = badge
        self.actionKind = actionKind
        self.actionOptionKey = actionOptionKey
        self.actionOptionValue = actionOptionValue
        self.actionInsertText = actionInsertText
    }

    public static func fromJSON(_ dict: [String: Any], index: Int = 0) -> HubSlashCommand? {
        let cmd = HubJSON.trimmedStr(dict, "cmd", "command")
        guard !cmd.isEmpty else { return nil }
        let action = HubJSON.dict(dict, "action") ?? [:]
        let actionKind = HubJSON.trimmedStr(action, "kind", default: HubJSON.trimmedStr(dict, "actionKind"))
        let optionKey = HubJSON.trimmedStr(action, "key", "optionKey", "target", "name", default: HubJSON.trimmedStr(dict, "actionOptionKey"))
        let optionVal = HubJSON.trimmedStr(action, "value", "optionValue", default: HubJSON.trimmedStr(dict, "actionOptionValue"))
        let insertText = HubJSON.str(action, "text", "insertText", default: HubJSON.str(dict, "actionInsertText"))
        return HubSlashCommand(
            id: HubJSON.trimmedStr(dict, "id", default: "slash-\(index)-\(cmd)"),
            cmd: cmd,
            altTrigger: HubJSON.trimmedStr(dict, "altTrigger"),
            label: HubJSON.trimmedStr(dict, "label", "title", default: cmd),
            desc: HubJSON.trimmedStr(dict, "desc", "description"),
            category: HubJSON.trimmedStr(dict, "category", default: "mode"),
            badge: HubJSON.trimmedStr(dict, "badge"),
            actionKind: actionKind,
            actionOptionKey: optionKey,
            actionOptionValue: optionVal,
            actionInsertText: insertText
        )
    }
}

public struct HubMentionItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var category: String
    public var kind: String
    public var label: String
    public var sublabel: String
    public var insertText: String
    public var badge: String
    public var harness: String
    public var sessionId: String

    public init(
        id: String,
        category: String = "file",
        kind: String = "file",
        label: String,
        sublabel: String = "",
        insertText: String,
        badge: String = "",
        harness: String = "",
        sessionId: String = ""
    ) {
        self.id = id
        self.category = category
        self.kind = kind
        self.label = label
        self.sublabel = sublabel
        self.insertText = insertText
        self.badge = badge
        self.harness = harness
        self.sessionId = sessionId
    }

    public static func fromJSON(_ dict: [String: Any], index: Int = 0) -> HubMentionItem? {
        let label = HubJSON.trimmedStr(dict, "label", "name")
        let insertText = HubJSON.str(dict, "insertText", "value")
        guard !label.isEmpty || !insertText.isEmpty else { return nil }
        let resolvedLabel = label.isEmpty ? insertText : label
        return HubMentionItem(
            id: HubJSON.trimmedStr(dict, "id", default: "mention-\(index)-\(resolvedLabel)"),
            category: HubJSON.trimmedStr(dict, "category", "kind", default: "file"),
            kind: HubJSON.trimmedStr(dict, "kind", "category", default: "file"),
            label: resolvedLabel,
            sublabel: HubJSON.trimmedStr(dict, "sublabel", "desc", "path"),
            insertText: insertText.isEmpty ? "@\(resolvedLabel) " : insertText,
            badge: HubJSON.trimmedStr(dict, "badge"),
            harness: HubJSON.trimmedStr(dict, "harness"),
            sessionId: HubJSON.trimmedStr(dict, "sessionId")
        )
    }
}

/// Bounds repeated automatic bottom-follow attempts when proximity remains non-near
/// (e.g., when keyboard overlap or layout prevents the bottom anchor from becoming visible).
public struct HubAutoFollowGate: Equatable, Sendable {
    public let maxNonNearRetries: Int
    public private(set) var consecutiveNonNearFollows: Int = 0

    public init(maxNonNearRetries: Int = 3) {
        self.maxNonNearRetries = max(1, maxNonNearRetries)
    }

    public var canFollowFromNonNear: Bool {
        consecutiveNonNearFollows < maxNonNearRetries
    }

    public mutating func markNearBottom() {
        consecutiveNonNearFollows = 0
    }

    public mutating func resetBackoff() {
        consecutiveNonNearFollows = 0
    }

    public mutating func consumePermission(fromNonNearProximity: Bool) -> Bool {
        if fromNonNearProximity {
            guard consecutiveNonNearFollows < maxNonNearRetries else {
                return false
            }
            consecutiveNonNearFollows += 1
            return true
        }
        consecutiveNonNearFollows = 0
        return true
    }
}

// MARK: - 6. Unified Assistant (Exact Backend Contract)

public struct AssistantMasterModel: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var provider: String
    public var tier: String
    public var consumesCopilotPool: Bool
    public var badge: String

    public init(
        id: String,
        label: String,
        provider: String = "",
        tier: String = "balanced",
        consumesCopilotPool: Bool = false,
        badge: String = ""
    ) {
        self.id = id
        self.label = label
        self.provider = provider
        self.tier = tier
        self.consumesCopilotPool = consumesCopilotPool
        self.badge = badge
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantMasterModel? {
        let id = HubJSON.trimmedStr(dict, "id")
        guard !id.isEmpty else { return nil }
        return AssistantMasterModel(
            id: id,
            label: HubJSON.trimmedStr(dict, "label", "name", default: id),
            provider: HubJSON.trimmedStr(dict, "provider"),
            tier: HubJSON.trimmedStr(dict, "tier", default: "balanced"),
            consumesCopilotPool: HubJSON.bool(dict, "consumesCopilotPool"),
            badge: HubJSON.trimmedStr(dict, "badge")
        )
    }
}

public struct AssistantPreferences: Codable, Equatable, Hashable, Sendable {
    public var masterModel: String
    /// Strictly "auto" or "plan" per unified-assistant.mjs contract.
    public var dispatchMode: String
    public var autoEscalate: Bool
    public var autoFallbackMaster: Bool

    public init(
        masterModel: String = "gemini-app:gemini-app-neon",
        dispatchMode: String = "auto",
        autoEscalate: Bool = true,
        autoFallbackMaster: Bool = true
    ) {
        self.masterModel = masterModel
        self.dispatchMode = (dispatchMode == "plan") ? "plan" : "auto"
        self.autoEscalate = autoEscalate
        self.autoFallbackMaster = autoFallbackMaster
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantPreferences {
        let rawMode = HubJSON.trimmedStr(dict, "dispatchMode", default: "auto")
        let normalizedMode = (rawMode == "plan") ? "plan" : "auto"
        return AssistantPreferences(
            masterModel: HubJSON.trimmedStr(dict, "masterModel", default: "gemini-app:gemini-app-neon"),
            dispatchMode: normalizedMode,
            autoEscalate: HubJSON.bool(dict, "autoEscalate", default: true),
            autoFallbackMaster: HubJSON.bool(dict, "autoFallbackMaster", default: true)
        )
    }
}

public struct AssistantMasterHealth: Codable, Equatable, Hashable, Sendable {
    public var checkedAtMs: Double
    public var geminiOk: Bool
    public var geminiSignedIn: Bool
    public var geminiCaptchaBlocked: Bool
    public var geminiError: String
    public var geminiLatencyMs: Int?
    public var geminiModeCooldowns: [String: Int]
    public var copilotOk: Bool
    public var copilotModelCount: Int
    public var copilotError: String
    public var copilotLatencyMs: Int?

    public init(
        checkedAtMs: Double = 0,
        geminiOk: Bool = false,
        geminiSignedIn: Bool = false,
        geminiCaptchaBlocked: Bool = false,
        geminiError: String = "",
        geminiLatencyMs: Int? = nil,
        geminiModeCooldowns: [String: Int] = [:],
        copilotOk: Bool = false,
        copilotModelCount: Int = 0,
        copilotError: String = "",
        copilotLatencyMs: Int? = nil
    ) {
        self.checkedAtMs = checkedAtMs
        self.geminiOk = geminiOk
        self.geminiSignedIn = geminiSignedIn
        self.geminiCaptchaBlocked = geminiCaptchaBlocked
        self.geminiError = geminiError
        self.geminiLatencyMs = geminiLatencyMs
        self.geminiModeCooldowns = geminiModeCooldowns
        self.copilotOk = copilotOk
        self.copilotModelCount = copilotModelCount
        self.copilotError = copilotError
        self.copilotLatencyMs = copilotLatencyMs
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantMasterHealth {
        let gemini = HubJSON.dict(dict, "geminiApp") ?? [:]
        let copilot = HubJSON.dict(dict, "copilotApi") ?? [:]
        var cooldowns: [String: Int] = [:]
        if let rawModes = gemini["modeCooldowns"] as? [String: Any] {
            for (mode, val) in rawModes {
                if let entry = val as? [String: Any] {
                    if let remMs = HubJSON.optDouble(entry, "remainingMs"), remMs > 0 {
                        cooldowns[mode] = Int(ceil(remMs / 1000.0))
                    } else if let mins = HubJSON.optInt(entry, "remainingMinutes"), mins > 0 {
                        cooldowns[mode] = mins * 60
                    }
                } else if let num = val as? NSNumber, num.intValue > 0 {
                    cooldowns[mode] = num.intValue
                }
            }
        }
        return AssistantMasterHealth(
            checkedAtMs: HubJSON.double(dict, "checkedAtMs"),
            geminiOk: HubJSON.bool(gemini, "ok"),
            geminiSignedIn: HubJSON.bool(gemini, "signedIn"),
            geminiCaptchaBlocked: HubJSON.bool(gemini, "captchaBlocked"),
            geminiError: HubJSON.trimmedStr(gemini, "error"),
            geminiLatencyMs: HubJSON.optInt(gemini, "latencyMs"),
            geminiModeCooldowns: cooldowns,
            copilotOk: HubJSON.bool(copilot, "ok"),
            copilotModelCount: HubJSON.int(copilot, "modelCount"),
            copilotError: HubJSON.trimmedStr(copilot, "error"),
            copilotLatencyMs: HubJSON.optInt(copilot, "latencyMs")
        )
    }
}

public struct AssistantQuotaPulse: Codable, Equatable, Hashable, Sendable {
    public var capturedAtMs: Double
    public var copilotRemainingPct: Double?
    public var antigravityMinPct: Double?
    public var antigravityWeeklyMinPct: Double?
    public var antigravityFiveHourMinPct: Double?
    public var antigravityDailyMinPct: Double?
    public var antigravityHasDailyWindow: Bool
    public var antigravityGroupsSummary: String
    public var codexAccountPct: Double?
    public var azureRemainingUsd: Double?
    public var azureRemainingPct: Double?
    public var museRemainingPct: Double?
    public var geminiStatus: String
    public var geminiRemainingPct: Double?
    public var geminiLabel: String
    public var geminiCooldownDetail: String

    public init(
        capturedAtMs: Double = 0,
        copilotRemainingPct: Double? = nil,
        antigravityMinPct: Double? = nil,
        antigravityWeeklyMinPct: Double? = nil,
        antigravityFiveHourMinPct: Double? = nil,
        antigravityDailyMinPct: Double? = nil,
        antigravityHasDailyWindow: Bool = false,
        antigravityGroupsSummary: String = "",
        codexAccountPct: Double? = nil,
        azureRemainingUsd: Double? = nil,
        azureRemainingPct: Double? = nil,
        museRemainingPct: Double? = nil,
        geminiStatus: String = "unknown",
        geminiRemainingPct: Double? = nil,
        geminiLabel: String = "额度未知",
        geminiCooldownDetail: String = ""
    ) {
        self.capturedAtMs = capturedAtMs
        self.copilotRemainingPct = copilotRemainingPct
        self.antigravityMinPct = antigravityMinPct
        self.antigravityWeeklyMinPct = antigravityWeeklyMinPct
        self.antigravityFiveHourMinPct = antigravityFiveHourMinPct
        self.antigravityDailyMinPct = antigravityDailyMinPct
        self.antigravityHasDailyWindow = antigravityHasDailyWindow
        self.antigravityGroupsSummary = antigravityGroupsSummary
        self.codexAccountPct = codexAccountPct
        self.azureRemainingUsd = azureRemainingUsd
        self.azureRemainingPct = azureRemainingPct
        self.museRemainingPct = museRemainingPct
        self.geminiStatus = geminiStatus
        self.geminiRemainingPct = geminiRemainingPct
        self.geminiLabel = geminiLabel
        self.geminiCooldownDetail = geminiCooldownDetail
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantQuotaPulse {
        let agyGroups = HubJSON.dictArray(dict, "antigravityGroups")
        let agySummary: String
        if let explicit = HubJSON.optStr(dict, "antigravityGroupsSummary") {
            agySummary = explicit
        } else {
            agySummary = agyGroups.compactMap { g -> String? in
                let label = HubJSON.trimmedStr(g, "label", "groupName")
                guard !label.isEmpty else { return nil }
                if let pct = HubJSON.optDouble(g, "remainingPct") {
                    return "\(label) \(Int(pct.rounded()))%"
                }
                return label
            }.joined(separator: " · ")
        }

        let gemObj = HubJSON.dict(dict, "geminiAppQuota") ?? [:]
        let gemStatus = HubJSON.trimmedStr(gemObj, "status", default: HubJSON.trimmedStr(dict, "geminiStatus", default: "unknown"))
        let gemPct = HubJSON.optDouble(gemObj, "remainingPct") ?? HubJSON.optDouble(dict, "geminiRemainingPct")

        let gemLabel: String
        if let explicitLabel = HubJSON.optStr(dict, "geminiLabel") {
            gemLabel = explicitLabel
        } else if let gemPct {
            gemLabel = "\(Int(gemPct.rounded()))%"
        } else {
            switch gemStatus {
            case "captcha": gemLabel = "需人机验证"
            case "offline": gemLabel = "离线/未登录"
            case "cooldown": gemLabel = "模式冷却"
            case "available": gemLabel = "可用 · 额度未知"
            default: gemLabel = "额度未知"
            }
        }

        let cooldownDict = HubJSON.dict(gemObj, "modeCooldowns") ?? HubJSON.dict(dict, "geminiAppModeCooldowns") ?? [:]
        let cooldownParts = cooldownDict.keys.sorted().compactMap { name -> String? in
            guard let entry = cooldownDict[name] as? [String: Any] else { return nil }
            let remMs = HubJSON.double(entry, "remainingMs")
            let mins = Int(ceil(remMs / 60_000.0))
            return mins > 0 ? "\(name) 冷却 \(mins) 分钟" : "\(name) 冷却"
        }
        let gemDetail = HubJSON.optStr(dict, "geminiCooldownDetail")
            ?? ([gemPct != nil ? "独立额度" : "上游未公开额度数值"] + cooldownParts).joined(separator: " · ")

        return AssistantQuotaPulse(
            capturedAtMs: HubJSON.double(dict, "capturedAtMs"),
            copilotRemainingPct: HubJSON.optDouble(dict, "copilotRemainingPct"),
            antigravityMinPct: HubJSON.optDouble(dict, "antigravityMinPct"),
            antigravityWeeklyMinPct: HubJSON.optDouble(dict, "antigravityWeeklyMinPct"),
            antigravityFiveHourMinPct: HubJSON.optDouble(dict, "antigravityFiveHourMinPct"),
            antigravityDailyMinPct: HubJSON.optDouble(dict, "antigravityDailyMinPct"),
            antigravityHasDailyWindow: HubJSON.bool(dict, "antigravityHasDailyWindow"),
            antigravityGroupsSummary: agySummary,
            codexAccountPct: HubJSON.optDouble(dict, "codexAccountPct", "codexPrimaryRemainingPct"),
            azureRemainingUsd: HubJSON.optDouble(dict, "azureRemainingUsd"),
            azureRemainingPct: HubJSON.optDouble(dict, "azureRemainingPct"),
            museRemainingPct: HubJSON.optDouble(dict, "museRemainingPct"),
            geminiStatus: gemStatus,
            geminiRemainingPct: gemPct,
            geminiLabel: gemLabel,
            geminiCooldownDetail: gemDetail
        )
    }
}

public struct AssistantRepairEvidenceRow: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { field }
    public var field: String
    public var label: String
    public var value: String

    public init(field: String, label: String, value: String) {
        self.field = field
        self.label = label
        self.value = value
    }
}

public struct AssistantRepairEvidence: Codable, Equatable, Hashable, Sendable {
    public var change: String
    public var related: String
    public var test: String
    public var readback: String

    public init(
        change: String = "",
        related: String = "",
        test: String = "",
        readback: String = ""
    ) {
        self.change = change
        self.related = related
        self.test = test
        self.readback = readback
    }

    public var isEmpty: Bool {
        orderedRows.isEmpty
    }

    public var orderedRows: [AssistantRepairEvidenceRow] {
        let pairs: [(String, String, String)] = [
            ("change", "实际改动", change),
            ("related", "同类路径排查", related),
            ("test", "针对性测试", test),
            ("readback", "正常入口读回", readback),
        ]
        return pairs.compactMap { field, label, raw in
            let v = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return v.isEmpty ? nil : AssistantRepairEvidenceRow(field: field, label: label, value: v)
        }
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantRepairEvidence? {
        let ev = AssistantRepairEvidence(
            change: HubJSON.trimmedStr(dict, "change"),
            related: HubJSON.trimmedStr(dict, "related"),
            test: HubJSON.trimmedStr(dict, "test"),
            readback: HubJSON.trimmedStr(dict, "readback")
        )
        return ev.isEmpty ? nil : ev
    }
}

public struct AssistantEscalationPlan: Codable, Equatable, Hashable, Sendable {
    public var harness: String
    public var projectCwd: String
    public var projectId: String
    public var projectName: String
    public var agentId: String
    public var model: String
    public var reasoningEffort: String
    public var reason: String
    public var handoffPrompt: String

    public init(
        harness: String = "",
        projectCwd: String = "",
        projectId: String = "",
        projectName: String = "",
        agentId: String = "",
        model: String = "",
        reasoningEffort: String = "",
        reason: String = "",
        handoffPrompt: String = ""
    ) {
        self.harness = harness
        self.projectCwd = projectCwd
        self.projectId = projectId
        self.projectName = projectName
        self.agentId = agentId
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.reason = reason
        self.handoffPrompt = handoffPrompt
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantEscalationPlan? {
        let harness = HubJSON.trimmedStr(dict, "harness")
        let model = HubJSON.trimmedStr(dict, "model")
        let reason = HubJSON.trimmedStr(dict, "reason")
        guard !harness.isEmpty || !model.isEmpty || !reason.isEmpty else { return nil }
        return AssistantEscalationPlan(
            harness: harness,
            projectCwd: HubJSON.trimmedStr(dict, "projectCwd", "cwd"),
            projectId: HubJSON.trimmedStr(dict, "projectId"),
            projectName: HubJSON.trimmedStr(dict, "projectName"),
            agentId: HubJSON.trimmedStr(dict, "agentId"),
            model: model,
            reasoningEffort: HubJSON.trimmedStr(dict, "reasoningEffort", "effort"),
            reason: reason,
            handoffPrompt: HubJSON.trimmedStr(dict, "handoffPrompt")
        )
    }
}

public struct AssistantAcceptance: Codable, Equatable, Hashable, Sendable {
    public var verdict: String
    public var checkedAtMs: Double
    public var verifierModel: String
    public var summary: String
    public var unmetGaps: [String]
    public var repairEvidence: AssistantRepairEvidence?
    public var shouldEscalate: Bool
    public var escalationPlan: AssistantEscalationPlan?
    public var pendingBridgeCutover: Bool
    public var hasCutoverReceipt: Bool
    public var cutoverSummary: String?
    public var completionStopReason: String?

    public init(
        verdict: String = "unverified",
        checkedAtMs: Double = 0,
        verifierModel: String = "",
        summary: String = "",
        unmetGaps: [String] = [],
        repairEvidence: AssistantRepairEvidence? = nil,
        shouldEscalate: Bool = false,
        escalationPlan: AssistantEscalationPlan? = nil,
        pendingBridgeCutover: Bool = false,
        hasCutoverReceipt: Bool = false,
        cutoverSummary: String? = nil,
        completionStopReason: String? = nil
    ) {
        self.verdict = verdict
        self.checkedAtMs = checkedAtMs
        self.verifierModel = verifierModel
        self.summary = summary
        self.unmetGaps = unmetGaps
        self.repairEvidence = repairEvidence
        self.shouldEscalate = shouldEscalate
        self.escalationPlan = escalationPlan
        self.pendingBridgeCutover = pendingBridgeCutover
        self.hasCutoverReceipt = hasCutoverReceipt
        self.cutoverSummary = cutoverSummary
        self.completionStopReason = completionStopReason
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantAcceptance? {
        let verdict = HubJSON.trimmedStr(dict, "verdict")
        let summary = HubJSON.trimmedStr(dict, "summary")
        guard !verdict.isEmpty || !summary.isEmpty else { return nil }
        let receipt = HubJSON.dict(dict, "cutoverReceipt")
        var cutoverSummary = HubJSON.optStr(dict, "cutoverSummary")
        if cutoverSummary == nil, let receipt {
            let digest = HubJSON.trimmedStr(receipt, "bootDigest", "expectedDigest")
            let pid = HubJSON.optInt(receipt, "pid")
            let parts = [pid.map { "PID \($0)" }, digest.isEmpty ? nil : "digest \(digest)"].compactMap { $0 }
            if !parts.isEmpty {
                cutoverSummary = parts.joined(separator: " · ")
            }
        }
        return AssistantAcceptance(
            verdict: verdict.isEmpty ? "unverified" : verdict,
            checkedAtMs: HubJSON.double(dict, "checkedAtMs"),
            verifierModel: HubJSON.trimmedStr(dict, "verifierModel"),
            summary: summary,
            unmetGaps: HubJSON.strArray(dict, "unmetGaps"),
            repairEvidence: HubJSON.dict(dict, "repairEvidence").flatMap(AssistantRepairEvidence.fromJSON),
            shouldEscalate: HubJSON.bool(dict, "shouldEscalate"),
            escalationPlan: HubJSON.dict(dict, "escalationPlan").flatMap(AssistantEscalationPlan.fromJSON),
            pendingBridgeCutover: HubJSON.bool(dict, "pendingBridgeCutover"),
            hasCutoverReceipt: receipt != nil || HubJSON.bool(dict, "hasCutoverReceipt"),
            cutoverSummary: cutoverSummary,
            completionStopReason: HubJSON.optStr(dict, "completionStopReason")
        )
    }
}

public struct AssistantRoutingDecision: Codable, Equatable, Hashable, Sendable {
    public var action: String
    public var difficulty: String
    public var harness: String
    public var projectCwd: String
    public var projectId: String
    public var projectName: String
    public var agentId: String
    public var model: String
    public var reasoningEffort: String
    public var mode: String
    public var permission: String
    public var targetSessionId: String
    public var targetSessionTitle: String
    public var contextMatchReason: String
    public var workflow: String
    public var titleForNewSession: String
    public var rationale: String
    public var quotaRationale: String
    public var outcomeCriteria: [String]
    public var guardrailAdjustments: [String]
    public var modelScoreTotal: Double?
    public var modelScoreCapability: Double?
    public var modelScoreCost: Double?
    public var tokenPriceSummary: String?

    public init(
        action: String = "",
        difficulty: String = "",
        harness: String = "",
        projectCwd: String = "",
        projectId: String = "",
        projectName: String = "",
        agentId: String = "",
        model: String = "",
        reasoningEffort: String = "",
        mode: String = "",
        permission: String = "",
        targetSessionId: String = "",
        targetSessionTitle: String = "",
        contextMatchReason: String = "",
        workflow: String = "",
        titleForNewSession: String = "",
        rationale: String = "",
        quotaRationale: String = "",
        outcomeCriteria: [String] = [],
        guardrailAdjustments: [String] = [],
        modelScoreTotal: Double? = nil,
        modelScoreCapability: Double? = nil,
        modelScoreCost: Double? = nil,
        tokenPriceSummary: String? = nil
    ) {
        self.action = action
        self.difficulty = difficulty
        self.harness = harness
        self.projectCwd = projectCwd
        self.projectId = projectId
        self.projectName = projectName
        self.agentId = agentId
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.mode = mode
        self.permission = permission
        self.targetSessionId = targetSessionId
        self.targetSessionTitle = targetSessionTitle
        self.contextMatchReason = contextMatchReason
        self.workflow = workflow
        self.titleForNewSession = titleForNewSession
        self.rationale = rationale
        self.quotaRationale = quotaRationale
        self.outcomeCriteria = outcomeCriteria
        self.guardrailAdjustments = guardrailAdjustments
        self.modelScoreTotal = modelScoreTotal
        self.modelScoreCapability = modelScoreCapability
        self.modelScoreCost = modelScoreCost
        self.tokenPriceSummary = tokenPriceSummary
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantRoutingDecision? {
        let action = HubJSON.trimmedStr(dict, "action")
        let harness = HubJSON.trimmedStr(dict, "harness")
        let rationale = HubJSON.trimmedStr(dict, "rationale")
        guard !action.isEmpty || !harness.isEmpty || !rationale.isEmpty else { return nil }
        let scoreObj = HubJSON.dict(dict, "modelScore") ?? [:]
        let total = HubJSON.optDouble(dict, "modelScoreTotal") ?? HubJSON.optDouble(scoreObj, "total")
        let cap = HubJSON.optDouble(dict, "modelScoreCapability") ?? HubJSON.optDouble(scoreObj, "capabilityScore", "capability")
        let cost = HubJSON.optDouble(dict, "modelScoreCost") ?? HubJSON.optDouble(scoreObj, "costScore", "cost")
        var priceText = HubJSON.optStr(dict, "tokenPriceSummary") ?? HubJSON.optStr(scoreObj, "tokenPriceSummary")
        if priceText == nil, let tp = HubJSON.dict(dict, "tokenPrices") ?? HubJSON.dict(scoreObj, "tokenPrices") {
            let formatted = HubJSON.formatTokenPrices(
                HubJSON.optDouble(tp, "input", "inputPerMillion"),
                HubJSON.optDouble(tp, "output", "outputPerMillion")
            )
            if !formatted.isEmpty { priceText = formatted }
        }
        return AssistantRoutingDecision(
            action: action,
            difficulty: HubJSON.trimmedStr(dict, "difficulty"),
            harness: harness,
            projectCwd: HubJSON.trimmedStr(dict, "projectCwd", "cwd"),
            projectId: HubJSON.trimmedStr(dict, "projectId"),
            projectName: HubJSON.trimmedStr(dict, "projectName"),
            agentId: HubJSON.trimmedStr(dict, "agentId"),
            model: HubJSON.trimmedStr(dict, "model"),
            reasoningEffort: HubJSON.trimmedStr(dict, "reasoningEffort", "effort"),
            mode: HubJSON.trimmedStr(dict, "mode"),
            permission: HubJSON.trimmedStr(dict, "permission", "sandbox", "claudeMode", "agyPermission"),
            targetSessionId: HubJSON.trimmedStr(dict, "targetSessionId"),
            targetSessionTitle: HubJSON.trimmedStr(dict, "targetSessionTitle"),
            contextMatchReason: HubJSON.trimmedStr(dict, "contextMatchReason"),
            workflow: HubJSON.trimmedStr(dict, "workflow"),
            titleForNewSession: HubJSON.trimmedStr(dict, "titleForNewSession"),
            rationale: rationale,
            quotaRationale: HubJSON.trimmedStr(dict, "quotaRationale"),
            outcomeCriteria: HubJSON.strArray(dict, "outcomeCriteria"),
            guardrailAdjustments: HubJSON.strArray(dict, "guardrailAdjustments"),
            modelScoreTotal: total,
            modelScoreCapability: cap,
            modelScoreCost: cost,
            tokenPriceSummary: priceText
        )
    }
}

public struct AssistantDispatchSummary: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var attempt: Int
    public var action: String
    public var harness: String
    public var sessionId: String
    public var sessionKey: String
    public var sessionTitle: String
    public var projectName: String
    public var cwd: String
    public var agentId: String
    public var model: String
    public var reasoningEffort: String
    public var runId: String
    public var status: String
    public var liveSessionStatus: String
    public var startedAtMs: Double
    public var finishedAtMs: Double
    public var progressText: String
    public var latestTool: String
    public var replyPreview: String
    public var replyImagesCount: Int
    public var errorText: String
    public var workflow: String
    public var escalatedFromAttempt: Int?
    public var escalationReason: String
    public var repairContinuation: Bool
    public var infraRecoveryReason: String
    public var pendingCutoverImmediate: Bool?
    public var hasPendingCutover: Bool
    public var acceptance: AssistantAcceptance?

    public var id: String {
        if !runId.isEmpty { return runId }
        return "attempt-\(attempt)-\(harness)-\(sessionId)"
    }

    public var isRunning: Bool {
        acceptance == nil && (status == "running" || status == "waiting_input")
    }

    /// Mirrors web/assistant-status.js getAssistantDispatchOutcome(dispatch) verbatim.
    public var outcome: String {
        if status == "interrupted" { return "interrupted" }
        guard let acceptance else {
            return status == "error" ? "failed" : ""
        }
        if acceptance.verdict == "unverified" || acceptance.verifierModel == "fallback" {
            return "needs_review"
        }
        if acceptance.verdict == "passed" {
            return "completed"
        }
        if hasPendingCutover || acceptance.pendingBridgeCutover {
            return "awaiting_cutover"
        }
        if acceptance.verdict == "partial" {
            return "partial"
        }
        if acceptance.verdict == "failed" {
            return (acceptance.shouldEscalate && acceptance.escalationPlan != nil)
                ? "needs_escalation"
                : "failed"
        }
        return "needs_review"
    }

    public init(
        attempt: Int = 1,
        action: String = "create_session",
        harness: String = "",
        sessionId: String = "",
        sessionKey: String = "",
        sessionTitle: String = "",
        projectName: String = "",
        cwd: String = "",
        agentId: String = "",
        model: String = "",
        reasoningEffort: String = "",
        runId: String = "",
        status: String = "running",
        liveSessionStatus: String = "",
        startedAtMs: Double = 0,
        finishedAtMs: Double = 0,
        progressText: String = "",
        latestTool: String = "",
        replyPreview: String = "",
        replyImagesCount: Int = 0,
        errorText: String = "",
        workflow: String = "",
        escalatedFromAttempt: Int? = nil,
        escalationReason: String = "",
        repairContinuation: Bool = false,
        infraRecoveryReason: String = "",
        pendingCutoverImmediate: Bool? = nil,
        hasPendingCutover: Bool = false,
        acceptance: AssistantAcceptance? = nil
    ) {
        self.attempt = attempt
        self.action = action
        self.harness = harness
        self.sessionId = sessionId
        self.sessionKey = sessionKey
        self.sessionTitle = sessionTitle
        self.projectName = projectName
        self.cwd = cwd
        self.agentId = agentId
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.runId = runId
        self.status = status
        self.liveSessionStatus = liveSessionStatus
        self.startedAtMs = startedAtMs
        self.finishedAtMs = finishedAtMs
        self.progressText = progressText
        self.latestTool = latestTool
        self.replyPreview = replyPreview
        self.replyImagesCount = replyImagesCount
        self.errorText = errorText
        self.workflow = workflow
        self.escalatedFromAttempt = escalatedFromAttempt
        self.escalationReason = escalationReason
        self.repairContinuation = repairContinuation
        self.infraRecoveryReason = infraRecoveryReason
        self.pendingCutoverImmediate = pendingCutoverImmediate
        self.hasPendingCutover = hasPendingCutover
        self.acceptance = acceptance
    }

    public static func fromJSON(_ dict: [String: Any], fallbackIndex: Int = 0) -> AssistantDispatchSummary {
        let pendingCutover = HubJSON.dict(dict, "pendingCutover")
        let pendingImmediate = pendingCutover.flatMap { HubJSON.optBool($0, "autoReloadAuthorized", "immediate") }
            ?? HubJSON.optBool(dict, "pendingCutoverImmediate")
        let replyImagesCount: Int
        if let imgs = dict["replyImages"] as? [Any] {
            replyImagesCount = imgs.count
        } else {
            replyImagesCount = HubJSON.int(dict, "replyImagesCount")
        }
        return AssistantDispatchSummary(
            attempt: HubJSON.int(dict, "attempt", default: fallbackIndex + 1),
            action: HubJSON.trimmedStr(dict, "action", default: "create_session"),
            harness: HubJSON.trimmedStr(dict, "harness"),
            sessionId: HubJSON.trimmedStr(dict, "sessionId"),
            sessionKey: HubJSON.trimmedStr(dict, "sessionKey"),
            sessionTitle: HubJSON.trimmedStr(dict, "sessionTitle", "title"),
            projectName: HubJSON.trimmedStr(dict, "projectName"),
            cwd: HubJSON.trimmedStr(dict, "cwd", "projectCwd"),
            agentId: HubJSON.trimmedStr(dict, "agentId"),
            model: HubJSON.trimmedStr(dict, "model"),
            reasoningEffort: HubJSON.trimmedStr(dict, "reasoningEffort", "effort"),
            runId: HubJSON.trimmedStr(dict, "runId", "id"),
            status: HubJSON.trimmedStr(dict, "status", default: "running"),
            liveSessionStatus: HubJSON.trimmedStr(dict, "liveSessionStatus"),
            startedAtMs: HubJSON.double(dict, "startedAtMs"),
            finishedAtMs: HubJSON.double(dict, "finishedAtMs"),
            progressText: HubJSON.trimmedStr(dict, "progressText"),
            latestTool: HubJSON.trimmedStr(dict, "latestTool"),
            replyPreview: HubJSON.str(dict, "replyPreview"),
            replyImagesCount: replyImagesCount,
            errorText: HubJSON.trimmedStr(dict, "errorText", "error"),
            workflow: HubJSON.trimmedStr(dict, "workflow"),
            escalatedFromAttempt: HubJSON.optInt(dict, "escalatedFromAttempt"),
            escalationReason: HubJSON.trimmedStr(dict, "escalationReason"),
            repairContinuation: HubJSON.bool(dict, "repairContinuation"),
            infraRecoveryReason: HubJSON.trimmedStr(dict, "infraRecoveryReason"),
            pendingCutoverImmediate: pendingImmediate,
            hasPendingCutover: pendingCutover != nil || HubJSON.bool(dict, "hasPendingCutover"),
            acceptance: HubJSON.dict(dict, "acceptance").flatMap(AssistantAcceptance.fromJSON)
        )
    }
}

public struct AssistantTurnItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var createdAtMs: Double
    public var updatedAtMs: Double
    public var userPrompt: String
    public var clientRequestId: String
    public var dispatchMode: String
    public var images: [HubMessageImage]
    public var status: String
    public var masterModelRequested: String
    public var masterModelUsed: String
    public var masterFallbackUsed: Bool
    public var masterFallbackReason: String
    public var assistantReply: String
    public var routing: AssistantRoutingDecision?
    public var dispatches: [AssistantDispatchSummary]
    public var errorText: String

    /// Exact backend confirmation status (unified-assistant.mjs sets turn.status = "awaiting_confirm").
    public var isAwaitingConfirm: Bool {
        status == "awaiting_confirm"
    }

    public var isBusy: Bool {
        let activeTurnStatuses: Set<String> = ["routing", "dispatching", "worker_running", "verifying"]
        return activeTurnStatuses.contains(status) || dispatches.contains(where: { $0.isRunning })
    }

    public var canStop: Bool {
        guard let last = dispatches.last, last.isRunning else { return false }
        return !last.runId.isEmpty || (!last.harness.isEmpty && !last.sessionId.isEmpty)
    }

    public var canEscalate: Bool {
        !isBusy && !isAwaitingConfirm && (!dispatches.isEmpty || routing != nil)
    }

    public var canReverify: Bool {
        !isBusy && !dispatches.isEmpty
    }

    public var latestDispatch: AssistantDispatchSummary? {
        dispatches.last
    }

    public init(
        id: String,
        createdAtMs: Double = 0,
        updatedAtMs: Double = 0,
        userPrompt: String = "",
        clientRequestId: String = "",
        dispatchMode: String = "auto",
        images: [HubMessageImage] = [],
        status: String = "completed",
        masterModelRequested: String = "",
        masterModelUsed: String = "",
        masterFallbackUsed: Bool = false,
        masterFallbackReason: String = "",
        assistantReply: String = "",
        routing: AssistantRoutingDecision? = nil,
        dispatches: [AssistantDispatchSummary] = [],
        errorText: String = ""
    ) {
        self.id = id
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs
        self.userPrompt = userPrompt
        self.clientRequestId = clientRequestId
        self.dispatchMode = dispatchMode
        self.images = images
        self.status = status
        self.masterModelRequested = masterModelRequested
        self.masterModelUsed = masterModelUsed
        self.masterFallbackUsed = masterFallbackUsed
        self.masterFallbackReason = masterFallbackReason
        self.assistantReply = assistantReply
        self.routing = routing
        self.dispatches = dispatches
        self.errorText = errorText
    }

    public static func fromJSON(_ dict: [String: Any], fallbackIndex: Int = 0) -> AssistantTurnItem {
        let id = HubJSON.trimmedStr(dict, "id", default: "turn-\(fallbackIndex)")
        let rawDispatches = HubJSON.dictArray(dict, "dispatches")
        let dispatches = rawDispatches.enumerated().map { idx, item in
            AssistantDispatchSummary.fromJSON(item, fallbackIndex: idx)
        }
        let images = HubJSON.dictArray(dict, "images").compactMap(HubMessageImage.fromJSON)
        return AssistantTurnItem(
            id: id,
            createdAtMs: HubJSON.double(dict, "createdAtMs"),
            updatedAtMs: HubJSON.double(dict, "updatedAtMs"),
            userPrompt: HubJSON.str(dict, "userPrompt", "prompt"),
            clientRequestId: HubJSON.trimmedStr(dict, "clientRequestId"),
            dispatchMode: HubJSON.trimmedStr(dict, "dispatchMode", default: "auto"),
            images: images,
            status: HubJSON.trimmedStr(dict, "status", default: "completed"),
            masterModelRequested: HubJSON.trimmedStr(dict, "masterModelRequested"),
            masterModelUsed: HubJSON.trimmedStr(dict, "masterModelUsed", "masterModel"),
            masterFallbackUsed: HubJSON.bool(dict, "masterFallbackUsed"),
            masterFallbackReason: HubJSON.trimmedStr(dict, "masterFallbackReason"),
            assistantReply: HubJSON.str(dict, "assistantReply", "reply"),
            routing: HubJSON.dict(dict, "routing").flatMap(AssistantRoutingDecision.fromJSON),
            dispatches: dispatches,
            errorText: HubJSON.trimmedStr(dict, "errorText", "error")
        )
    }
}

public struct AssistantLinkedSession: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { "\(harness):\(sessionId)" }
    public var harness: String
    public var sessionId: String
    public var title: String
    public var projectName: String
    public var cwd: String
    public var model: String
    public var effort: String
    public var lastUsedAtMs: Double

    public init(
        harness: String,
        sessionId: String,
        title: String,
        projectName: String = "",
        cwd: String = "",
        model: String = "",
        effort: String = "",
        lastUsedAtMs: Double = 0
    ) {
        self.harness = harness
        self.sessionId = sessionId
        self.title = title
        self.projectName = projectName
        self.cwd = cwd
        self.model = model
        self.effort = effort
        self.lastUsedAtMs = lastUsedAtMs
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantLinkedSession? {
        let harness = HubJSON.trimmedStr(dict, "harness")
        let sessionId = HubJSON.trimmedStr(dict, "sessionId", "id")
        guard !harness.isEmpty, !sessionId.isEmpty else { return nil }
        return AssistantLinkedSession(
            harness: harness,
            sessionId: sessionId,
            title: HubJSON.trimmedStr(dict, "title", default: sessionId),
            projectName: HubJSON.trimmedStr(dict, "projectName"),
            cwd: HubJSON.trimmedStr(dict, "cwd"),
            model: HubJSON.trimmedStr(dict, "model"),
            effort: HubJSON.trimmedStr(dict, "effort", "reasoningEffort"),
            lastUsedAtMs: HubJSON.double(dict, "lastUsedAtMs")
        )
    }
}

public struct AssistantThreadSummary: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var createdAtMs: Double
    public var updatedAtMs: Double
    public var turnCount: Int
    public var linkedSessionCount: Int
    public var preview: String
    public var status: String

    public init(
        id: String,
        title: String,
        createdAtMs: Double = 0,
        updatedAtMs: Double = 0,
        turnCount: Int = 0,
        linkedSessionCount: Int = 0,
        preview: String = "",
        status: String = "idle"
    ) {
        self.id = id
        self.title = title
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs
        self.turnCount = turnCount
        self.linkedSessionCount = linkedSessionCount
        self.preview = preview
        self.status = status
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantThreadSummary? {
        let id = HubJSON.trimmedStr(dict, "id")
        guard !id.isEmpty else { return nil }
        let title = HubJSON.trimmedStr(dict, "title", default: "新助手对话")
        return AssistantThreadSummary(
            id: id,
            title: title,
            createdAtMs: HubJSON.double(dict, "createdAtMs"),
            updatedAtMs: HubJSON.double(dict, "updatedAtMs"),
            turnCount: HubJSON.int(dict, "turnCount"),
            linkedSessionCount: HubJSON.int(dict, "linkedSessionCount"),
            preview: HubJSON.trimmedStr(dict, "preview"),
            status: HubJSON.trimmedStr(dict, "status", default: "idle")
        )
    }
}

public struct AssistantThreadDetail: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var createdAtMs: Double
    public var updatedAtMs: Double
    public var linkedSessions: [AssistantLinkedSession]
    public var turns: [AssistantTurnItem]

    public init(
        id: String,
        title: String,
        createdAtMs: Double = 0,
        updatedAtMs: Double = 0,
        linkedSessions: [AssistantLinkedSession] = [],
        turns: [AssistantTurnItem] = []
    ) {
        self.id = id
        self.title = title
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs
        self.linkedSessions = linkedSessions
        self.turns = turns
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantThreadDetail? {
        let id = HubJSON.trimmedStr(dict, "id")
        guard !id.isEmpty else { return nil }
        let linked = HubJSON.dictArray(dict, "linkedSessions").compactMap(AssistantLinkedSession.fromJSON)
        let turns = HubJSON.dictArray(dict, "turns").enumerated().map { idx, t in
            AssistantTurnItem.fromJSON(t, fallbackIndex: idx)
        }
        return AssistantThreadDetail(
            id: id,
            title: HubJSON.trimmedStr(dict, "title", default: "新助手对话"),
            createdAtMs: HubJSON.double(dict, "createdAtMs"),
            updatedAtMs: HubJSON.double(dict, "updatedAtMs"),
            linkedSessions: linked,
            turns: turns
        )
    }
}

public struct AssistantStateSnapshot: Codable, Equatable, Sendable {
    public var preferences: AssistantPreferences
    public var preferencesRevision: Int
    public var masterModels: [AssistantMasterModel]
    public var masterHealth: AssistantMasterHealth?
    public var quotaPulse: AssistantQuotaPulse?
    public var harnessOnline: [String: Bool]
    public var imageHarnesses: [String]
    public var threads: [AssistantThreadSummary]
    public var activeThread: AssistantThreadDetail?

    public init(
        preferences: AssistantPreferences = AssistantPreferences(),
        preferencesRevision: Int = 0,
        masterModels: [AssistantMasterModel] = [],
        masterHealth: AssistantMasterHealth? = nil,
        quotaPulse: AssistantQuotaPulse? = nil,
        harnessOnline: [String: Bool] = [:],
        imageHarnesses: [String] = [],
        threads: [AssistantThreadSummary] = [],
        activeThread: AssistantThreadDetail? = nil
    ) {
        self.preferences = preferences
        self.preferencesRevision = preferencesRevision
        self.masterModels = masterModels
        self.masterHealth = masterHealth
        self.quotaPulse = quotaPulse
        self.harnessOnline = harnessOnline
        self.imageHarnesses = imageHarnesses
        self.threads = threads
        self.activeThread = activeThread
    }

    public mutating func removeDeletedThreads(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        threads.removeAll { ids.contains($0.id) }
        if let id = activeThread?.id, ids.contains(id) {
            activeThread = nil
        }
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantStateSnapshot {
        let prefsDict = HubJSON.dict(dict, "preferences") ?? dict
        let preferences = AssistantPreferences.fromJSON(prefsDict)
        let models = HubJSON.dictArray(dict, "masterModels").compactMap(AssistantMasterModel.fromJSON)
        let health = HubJSON.dict(dict, "masterHealth").map(AssistantMasterHealth.fromJSON)
        let quota = HubJSON.dict(dict, "quotaSnapshot", "quotaPulse").map(AssistantQuotaPulse.fromJSON)
        let harnessOnline = HubJSON.boolMap(dict, "harnessOnline")
        let imageHarnesses = HubJSON.strArray(dict, "imageHarnesses")
        let threads = HubJSON.dictArray(dict, "threads").compactMap(AssistantThreadSummary.fromJSON)
        let activeThread = HubJSON.dict(dict, "activeThread").flatMap(AssistantThreadDetail.fromJSON)
        return AssistantStateSnapshot(
            preferences: preferences,
            preferencesRevision: HubJSON.int(dict, "preferencesRevision"),
            masterModels: models,
            masterHealth: health,
            quotaPulse: quota,
            harnessOnline: harnessOnline,
            imageHarnesses: imageHarnesses,
            threads: threads,
            activeThread: activeThread
        )
    }
}

public struct AssistantScoredModel: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var harness: String
    public var modelId: String
    public var displayName: String
    public var tier: String
    public var online: Bool
    public var quotaPool: String
    public var remainingPct: Double?
    public var quotaBlocked: Bool
    public var healthBlocked: Bool
    public var healthReason: String
    public var unroutable: Bool
    public var unavailableReason: String
    public var contextWindow: Int?
    public var supportsToolCalls: Bool?
    public var efforts: [String]
    public var cheap: Bool
    public var tokenPriceSummary: String
    public var scores: [String: Double]
    public var dimensions: [String: Double]

    public init(
        id: String? = nil,
        harness: String,
        modelId: String,
        displayName: String = "",
        tier: String = "",
        online: Bool = true,
        quotaPool: String = "",
        remainingPct: Double? = nil,
        quotaBlocked: Bool = false,
        healthBlocked: Bool = false,
        healthReason: String = "",
        unroutable: Bool = false,
        unavailableReason: String = "",
        contextWindow: Int? = nil,
        supportsToolCalls: Bool? = nil,
        efforts: [String] = [],
        cheap: Bool = false,
        tokenPriceSummary: String = "",
        scores: [String: Double] = [:],
        dimensions: [String: Double] = [:]
    ) {
        self.id = (id?.isEmpty == false) ? id! : "\(harness):\(modelId)"
        self.harness = harness
        self.modelId = modelId
        self.displayName = displayName.isEmpty ? modelId : displayName
        self.tier = tier
        self.online = online
        self.quotaPool = quotaPool
        self.remainingPct = remainingPct
        self.quotaBlocked = quotaBlocked
        self.healthBlocked = healthBlocked
        self.healthReason = healthReason
        self.unroutable = unroutable
        self.unavailableReason = unavailableReason
        self.contextWindow = contextWindow
        self.supportsToolCalls = supportsToolCalls
        self.efforts = efforts
        self.cheap = cheap
        self.tokenPriceSummary = tokenPriceSummary
        self.scores = scores
        self.dimensions = dimensions
    }

    public static func fromJSON(_ dict: [String: Any], fallbackHarness: String = "") -> AssistantScoredModel? {
        let harness = HubJSON.trimmedStr(dict, "harness", default: fallbackHarness)
        let modelId = HubJSON.trimmedStr(dict, "modelId", "id")
        guard !modelId.isEmpty else { return nil }
        var priceSummary = HubJSON.trimmedStr(dict, "tokenPriceSummary")
        if priceSummary.isEmpty, let tp = HubJSON.dict(dict, "tokenPrices") {
            priceSummary = HubJSON.formatTokenPrices(
                HubJSON.optDouble(tp, "input", "inputPerMillion"),
                HubJSON.optDouble(tp, "output", "outputPerMillion")
            )
        }
        return AssistantScoredModel(
            id: "\(harness):\(modelId)",
            harness: harness,
            modelId: modelId,
            displayName: HubJSON.trimmedStr(dict, "displayName", "name", default: modelId),
            tier: HubJSON.trimmedStr(dict, "tier"),
            online: HubJSON.bool(dict, "online", default: true),
            quotaPool: HubJSON.trimmedStr(dict, "quotaPool"),
            remainingPct: HubJSON.optDouble(dict, "remainingPct"),
            quotaBlocked: HubJSON.bool(dict, "quotaBlocked"),
            healthBlocked: HubJSON.bool(dict, "healthBlocked"),
            healthReason: HubJSON.trimmedStr(dict, "healthReason"),
            unroutable: HubJSON.bool(dict, "unroutable"),
            unavailableReason: HubJSON.trimmedStr(dict, "unavailableReason"),
            contextWindow: HubJSON.optInt(dict, "contextWindow"),
            supportsToolCalls: HubJSON.optBool(dict, "supportsToolCalls"),
            efforts: HubJSON.strArray(dict, "efforts", "providerEfforts"),
            cheap: HubJSON.bool(dict, "cheap"),
            tokenPriceSummary: priceSummary,
            scores: HubJSON.doubleMap(dict, "scores"),
            dimensions: HubJSON.doubleMap(dict, "dimensions")
        )
    }
}

public struct AssistantModelScoresPayload: Codable, Equatable, Sendable {
    public var generatedAtMs: Double
    public var total: Int
    public var harnesses: [String: [AssistantScoredModel]]

    public init(
        generatedAtMs: Double = 0,
        total: Int = 0,
        harnesses: [String: [AssistantScoredModel]] = [:]
    ) {
        self.generatedAtMs = generatedAtMs
        self.total = total
        self.harnesses = harnesses
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantModelScoresPayload {
        var parsed: [String: [AssistantScoredModel]] = [:]
        if let rawHarnesses = HubJSON.dict(dict, "harnesses") {
            for (h, val) in rawHarnesses {
                if let list = val as? [[String: Any]] {
                    parsed[h] = list.compactMap { AssistantScoredModel.fromJSON($0, fallbackHarness: h) }
                }
            }
        }
        let total = HubJSON.int(dict, "total", default: parsed.values.reduce(0) { $0 + $1.count })
        return AssistantModelScoresPayload(
            generatedAtMs: HubJSON.double(dict, "generatedAtMs"),
            total: total,
            harnesses: parsed
        )
    }
}

public struct AssistantMessageReceipt: Codable, Equatable, Sendable {
    public var accepted: Bool
    public var threadId: String?
    public var thread: AssistantThreadDetail?
    public var turn: AssistantTurnItem?

    public init(
        accepted: Bool,
        threadId: String? = nil,
        thread: AssistantThreadDetail? = nil,
        turn: AssistantTurnItem? = nil
    ) {
        self.accepted = accepted
        self.threadId = threadId
        self.thread = thread
        self.turn = turn
    }

    public static func fromJSON(_ dict: [String: Any]) -> AssistantMessageReceipt {
        let thread = HubJSON.dict(dict, "thread").flatMap(AssistantThreadDetail.fromJSON)
        let turn = HubJSON.dict(dict, "turn").map { AssistantTurnItem.fromJSON($0, fallbackIndex: 0) }
        return AssistantMessageReceipt(
            accepted: HubJSON.bool(dict, "accepted"),
            threadId: HubJSON.optStr(dict, "threadId") ?? thread?.id,
            thread: thread,
            turn: turn
        )
    }
}

// MARK: - 7. Runtime, Subscriptions, Gateways, Cron & Bridge Diagnostics

public struct HubSubscriptionBar: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var remainingPct: Double?
    public var usedPct: Double?
    public var unlimited: Bool
    public var detail: String
    public var subtext: String
    public var window: String
    public var groupName: String

    public init(
        id: String? = nil,
        label: String,
        remainingPct: Double? = nil,
        usedPct: Double? = nil,
        unlimited: Bool = false,
        detail: String = "",
        subtext: String = "",
        window: String = "",
        groupName: String = ""
    ) {
        self.id = (id?.isEmpty == false) ? id! : "\(groupName)-\(window)-\(label)"
        self.label = label
        self.remainingPct = remainingPct
        self.usedPct = usedPct
        self.unlimited = unlimited
        self.detail = detail
        self.subtext = subtext
        self.window = window
        self.groupName = groupName
    }

    public static func fromJSON(_ dict: [String: Any], index: Int = 0) -> HubSubscriptionBar? {
        let label = HubJSON.trimmedStr(dict, "label", "name")
        guard !label.isEmpty else { return nil }
        return HubSubscriptionBar(
            id: "\(index)-\(label)",
            label: label,
            remainingPct: HubJSON.optDouble(dict, "remainingPct"),
            usedPct: HubJSON.optDouble(dict, "usedPct"),
            unlimited: HubJSON.bool(dict, "unlimited"),
            detail: HubJSON.trimmedStr(dict, "detail"),
            subtext: HubJSON.trimmedStr(dict, "subtext"),
            window: HubJSON.trimmedStr(dict, "window"),
            groupName: HubJSON.trimmedStr(dict, "groupName")
        )
    }
}

public struct HubSubscriptionMetric: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var value: String
    public var sub: String

    public init(id: String? = nil, label: String, value: String, sub: String = "") {
        self.id = (id?.isEmpty == false) ? id! : label
        self.label = label
        self.value = value
        self.sub = sub
    }

    public static func fromJSON(_ dict: [String: Any], index: Int = 0) -> HubSubscriptionMetric? {
        let label = HubJSON.trimmedStr(dict, "label")
        guard !label.isEmpty else { return nil }
        return HubSubscriptionMetric(
            id: "\(index)-\(label)",
            label: label,
            value: HubJSON.trimmedStr(dict, "value", default: "-"),
            sub: HubJSON.trimmedStr(dict, "sub")
        )
    }
}

public struct HubSubscriptionBreakdownItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var value: String
    public var sub: String
    public var tone: String

    public init(id: String? = nil, label: String, value: String, sub: String = "", tone: String = "muted") {
        self.id = (id?.isEmpty == false) ? id! : label
        self.label = label
        self.value = value
        self.sub = sub
        self.tone = tone
    }

    public static func fromJSON(_ dict: [String: Any], index: Int = 0) -> HubSubscriptionBreakdownItem? {
        let label = HubJSON.trimmedStr(dict, "label", "name", "category")
        guard !label.isEmpty else { return nil }
        let value = HubJSON.trimmedStr(dict, "value", "amountText", "costText", default: HubJSON.str(dict, "amount", "cost", default: "-"))
        return HubSubscriptionBreakdownItem(
            id: "\(index)-\(label)",
            label: label,
            value: value,
            sub: HubJSON.trimmedStr(dict, "sub", "detail"),
            tone: HubJSON.trimmedStr(dict, "tone", default: "muted")
        )
    }
}

public struct HubSubscriptionCard: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var accent: String
    public var tier: String
    public var status: String
    public var statusLabel: String
    public var account: String
    public var sharedBy: [String]
    public var primaryPct: Double?
    public var resetLabel: String
    public var bars: [HubSubscriptionBar]
    public var metrics: [HubSubscriptionMetric]
    public var breakdownTitle: String
    public var breakdown: [HubSubscriptionBreakdownItem]
    public var note: String
    public var source: String

    public init(
        id: String,
        name: String,
        accent: String = "",
        tier: String = "",
        status: String = "info",
        statusLabel: String = "",
        account: String = "",
        sharedBy: [String] = [],
        primaryPct: Double? = nil,
        resetLabel: String = "",
        bars: [HubSubscriptionBar] = [],
        metrics: [HubSubscriptionMetric] = [],
        breakdownTitle: String = "",
        breakdown: [HubSubscriptionBreakdownItem] = [],
        note: String = "",
        source: String = ""
    ) {
        self.id = id
        self.name = name
        self.accent = accent
        self.tier = tier
        self.status = status
        self.statusLabel = statusLabel
        self.account = account
        self.sharedBy = sharedBy
        self.primaryPct = primaryPct
        self.resetLabel = resetLabel
        self.bars = bars
        self.metrics = metrics
        self.breakdownTitle = breakdownTitle
        self.breakdown = breakdown
        self.note = note
        self.source = source
    }

    public static func fromJSON(_ dict: [String: Any], index: Int = 0) -> HubSubscriptionCard? {
        let id = HubJSON.trimmedStr(dict, "id", default: "sub-\(index)")
        let name = HubJSON.trimmedStr(dict, "name", default: id)
        guard !name.isEmpty else { return nil }
        let bars = HubJSON.dictArray(dict, "bars").enumerated().compactMap { HubSubscriptionBar.fromJSON($1, index: $0) }
        let metrics = HubJSON.dictArray(dict, "metrics").enumerated().compactMap { HubSubscriptionMetric.fromJSON($1, index: $0) }
        let breakdown = HubJSON.dictArray(dict, "breakdown").enumerated().compactMap { HubSubscriptionBreakdownItem.fromJSON($1, index: $0) }
        return HubSubscriptionCard(
            id: id,
            name: name,
            accent: HubJSON.trimmedStr(dict, "accent"),
            tier: HubJSON.trimmedStr(dict, "tier"),
            status: HubJSON.trimmedStr(dict, "status", default: "info"),
            statusLabel: HubJSON.trimmedStr(dict, "statusLabel"),
            account: HubJSON.trimmedStr(dict, "account"),
            sharedBy: HubJSON.strArray(dict, "sharedBy"),
            primaryPct: HubJSON.optDouble(dict, "primaryPct"),
            resetLabel: HubJSON.trimmedStr(dict, "resetLabel"),
            bars: bars,
            metrics: metrics,
            breakdownTitle: HubJSON.trimmedStr(dict, "breakdownTitle"),
            breakdown: breakdown,
            note: HubJSON.trimmedStr(dict, "note"),
            source: HubJSON.trimmedStr(dict, "source")
        )
    }
}

public struct HubHarnessQuotaBadge: Codable, Equatable, Hashable, Sendable {
    public var text: String
    public var pct: Double?
    public var tone: String

    public init(text: String, pct: Double? = nil, tone: String = "muted") {
        self.text = text
        self.pct = pct
        self.tone = tone
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubHarnessQuotaBadge {
        HubHarnessQuotaBadge(
            text: HubJSON.trimmedStr(dict, "text"),
            pct: HubJSON.optDouble(dict, "pct"),
            tone: HubJSON.trimmedStr(dict, "tone", default: "muted")
        )
    }
}

public struct HubSubscriptionsSnapshot: Codable, Equatable, Sendable {
    public var checkedAt: String
    public var cached: Bool
    public var summaryLowCount: Int
    public var summaryWarnCount: Int
    public var copilotRemainingPct: Double?
    public var antigravityMinPct: Double?
    public var azureRemainingUsd: Double?
    public var azureRemainingPct: Double?
    public var gateway24hTokens: Int?
    public var gatewayMonthCostUsd: Double?
    public var harnessBadges: [String: HubHarnessQuotaBadge]
    public var items: [HubSubscriptionCard]

    public init(
        checkedAt: String = "",
        cached: Bool = false,
        summaryLowCount: Int = 0,
        summaryWarnCount: Int = 0,
        copilotRemainingPct: Double? = nil,
        antigravityMinPct: Double? = nil,
        azureRemainingUsd: Double? = nil,
        azureRemainingPct: Double? = nil,
        gateway24hTokens: Int? = nil,
        gatewayMonthCostUsd: Double? = nil,
        harnessBadges: [String: HubHarnessQuotaBadge] = [:],
        items: [HubSubscriptionCard] = []
    ) {
        self.checkedAt = checkedAt
        self.cached = cached
        self.summaryLowCount = summaryLowCount
        self.summaryWarnCount = summaryWarnCount
        self.copilotRemainingPct = copilotRemainingPct
        self.antigravityMinPct = antigravityMinPct
        self.azureRemainingUsd = azureRemainingUsd
        self.azureRemainingPct = azureRemainingPct
        self.gateway24hTokens = gateway24hTokens
        self.gatewayMonthCostUsd = gatewayMonthCostUsd
        self.harnessBadges = harnessBadges
        self.items = items
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSubscriptionsSnapshot {
        let summary = HubJSON.dict(dict, "summary") ?? [:]
        var badges: [String: HubHarnessQuotaBadge] = [:]
        if let rawBadges = HubJSON.dict(dict, "harnessBadges") {
            for (k, v) in rawBadges {
                if let d = v as? [String: Any] {
                    badges[k] = HubHarnessQuotaBadge.fromJSON(d)
                }
            }
        }
        let items = HubJSON.dictArray(dict, "items").enumerated().compactMap { HubSubscriptionCard.fromJSON($1, index: $0) }
        return HubSubscriptionsSnapshot(
            checkedAt: HubJSON.trimmedStr(dict, "checkedAt"),
            cached: HubJSON.bool(dict, "cached"),
            summaryLowCount: HubJSON.int(summary, "lowQuotaCount", default: HubJSON.int(dict, "summaryLowCount")),
            summaryWarnCount: HubJSON.int(summary, "warnQuotaCount", default: HubJSON.int(dict, "summaryWarnCount")),
            copilotRemainingPct: HubJSON.optDouble(summary, "copilotRemainingPct") ?? HubJSON.optDouble(dict, "copilotRemainingPct"),
            antigravityMinPct: HubJSON.optDouble(summary, "antigravityMinPct") ?? HubJSON.optDouble(dict, "antigravityMinPct"),
            azureRemainingUsd: HubJSON.optDouble(summary, "azureRemainingUsd") ?? HubJSON.optDouble(dict, "azureRemainingUsd"),
            azureRemainingPct: HubJSON.optDouble(summary, "azureRemainingPct") ?? HubJSON.optDouble(dict, "azureRemainingPct"),
            gateway24hTokens: HubJSON.optInt(summary, "gateway24hTokens") ?? HubJSON.optInt(dict, "gateway24hTokens"),
            gatewayMonthCostUsd: HubJSON.optDouble(summary, "gatewayMonthCostUsd") ?? HubJSON.optDouble(dict, "gatewayMonthCostUsd"),
            harnessBadges: badges,
            items: items
        )
    }
}

public struct HubGatewayProbe: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var ok: Bool
    public var statusText: String
    public var latencyMs: Int?
    public var detail: String
    public var meta: String

    public init(
        id: String,
        name: String,
        ok: Bool,
        statusText: String = "",
        latencyMs: Int? = nil,
        detail: String = "",
        meta: String = ""
    ) {
        self.id = id
        self.name = name
        self.ok = ok
        self.statusText = statusText
        self.latencyMs = latencyMs
        self.detail = detail
        self.meta = meta
    }

    public static func fromJSON(id: String, dict: [String: Any]) -> HubGatewayProbe {
        let ok = HubJSON.optBool(dict, "online") ?? HubJSON.bool(dict, "ok")
        let name = HubJSON.trimmedStr(dict, "name", default: id)
        let statusText = HubJSON.trimmedStr(dict, "statusText", default: ok ? "在线" : "离线")
        let detail = HubJSON.trimmedStr(dict, "detail", "error", "endpoint")
        var metaParts: [String] = []
        if let ep = HubJSON.optStr(dict, "endpoint"), ep != detail { metaParts.append(ep) }
        if let mc = HubJSON.optInt(dict, "modelCount"), mc > 0 { metaParts.append("\(mc) 模型") }
        if let ver = HubJSON.optStr(dict, "version") { metaParts.append("v\(ver)") }
        if let pid = HubJSON.optInt(dict, "pid") { metaParts.append("PID \(pid)") }
        let meta = HubJSON.optStr(dict, "meta") ?? metaParts.joined(separator: " · ")
        return HubGatewayProbe(
            id: id,
            name: name,
            ok: ok,
            statusText: statusText,
            latencyMs: HubJSON.optInt(dict, "latencyMs"),
            detail: detail,
            meta: meta
        )
    }
}

public struct HubMacResources: Codable, Equatable, Hashable, Sendable {
    public var hostname: String
    public var cpuModel: String
    public var cpuCores: Int
    public var load1m: Double
    public var load5m: Double
    public var load15m: Double
    public var memUsedGiB: Double
    public var memTotalGiB: Double
    public var swapUsedGiB: Double
    public var swapTotalGiB: Double
    public var diskFreeGiB: Double
    public var diskTotalGiB: Double
    public var diskUsedPct: Double
    public var uptimeSec: Int

    public init(
        hostname: String = "",
        cpuModel: String = "",
        cpuCores: Int = 0,
        load1m: Double = 0,
        load5m: Double = 0,
        load15m: Double = 0,
        memUsedGiB: Double = 0,
        memTotalGiB: Double = 0,
        swapUsedGiB: Double = 0,
        swapTotalGiB: Double = 0,
        diskFreeGiB: Double = 0,
        diskTotalGiB: Double = 0,
        diskUsedPct: Double = 0,
        uptimeSec: Int = 0
    ) {
        self.hostname = hostname
        self.cpuModel = cpuModel
        self.cpuCores = cpuCores
        self.load1m = load1m
        self.load5m = load5m
        self.load15m = load15m
        self.memUsedGiB = memUsedGiB
        self.memTotalGiB = memTotalGiB
        self.swapUsedGiB = swapUsedGiB
        self.swapTotalGiB = swapTotalGiB
        self.diskFreeGiB = diskFreeGiB
        self.diskTotalGiB = diskTotalGiB
        self.diskUsedPct = diskUsedPct
        self.uptimeSec = uptimeSec
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubMacResources {
        let loadArr = (dict["loadAvg"] as? [Any])?.compactMap { ($0 as? NSNumber)?.doubleValue } ?? []
        let mem = HubJSON.dict(dict, "memory") ?? [:]
        let swap = HubJSON.dict(dict, "swap") ?? [:]
        let disk = HubJSON.dict(dict, "diskRoot") ?? [:]
        return HubMacResources(
            hostname: HubJSON.trimmedStr(dict, "hostname"),
            cpuModel: HubJSON.trimmedStr(dict, "cpuModel"),
            cpuCores: HubJSON.int(dict, "cpuCores"),
            load1m: loadArr.indices.contains(0) ? loadArr[0] : HubJSON.double(dict, "load1m"),
            load5m: loadArr.indices.contains(1) ? loadArr[1] : HubJSON.double(dict, "load5m"),
            load15m: loadArr.indices.contains(2) ? loadArr[2] : HubJSON.double(dict, "load15m"),
            memUsedGiB: HubJSON.double(mem, "usedGiB", default: HubJSON.double(dict, "memUsedGiB")),
            memTotalGiB: HubJSON.double(mem, "totalGiB", default: HubJSON.double(dict, "memTotalGiB")),
            swapUsedGiB: HubJSON.double(swap, "usedGiB", default: HubJSON.double(dict, "swapUsedGiB")),
            swapTotalGiB: HubJSON.double(swap, "totalGiB", default: HubJSON.double(dict, "swapTotalGiB")),
            diskFreeGiB: HubJSON.double(disk, "freeGiB", default: HubJSON.double(dict, "diskFreeGiB")),
            diskTotalGiB: HubJSON.double(disk, "totalGiB", default: HubJSON.double(dict, "diskTotalGiB")),
            diskUsedPct: HubJSON.double(disk, "usedPct", default: HubJSON.double(dict, "diskUsedPct")),
            uptimeSec: HubJSON.int(dict, "uptimeSec")
        )
    }
}

public struct HubCronJob: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var description: String
    public var enabled: Bool
    public var agentId: String
    public var schedule: String
    public var status: String
    public var lastStartedAtMs: Double?
    public var durationMs: Double?
    public var consecutiveErrors: Int
    public var errorText: String

    public init(
        id: String,
        name: String,
        description: String = "",
        enabled: Bool = true,
        agentId: String = "main",
        schedule: String = "",
        status: String = "never",
        lastStartedAtMs: Double? = nil,
        durationMs: Double? = nil,
        consecutiveErrors: Int = 0,
        errorText: String = ""
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.enabled = enabled
        self.agentId = agentId
        self.schedule = schedule
        self.status = status
        self.lastStartedAtMs = lastStartedAtMs
        self.durationMs = durationMs
        self.consecutiveErrors = consecutiveErrors
        self.errorText = errorText
    }

    public static func fromJSON(_ dict: [String: Any], index: Int = 0) -> HubCronJob? {
        let id = HubJSON.trimmedStr(dict, "id", "jobId", default: "cron-\(index)")
        let name = HubJSON.trimmedStr(dict, "name", default: id)
        guard !name.isEmpty else { return nil }
        return HubCronJob(
            id: id,
            name: name,
            description: HubJSON.trimmedStr(dict, "description"),
            enabled: HubJSON.bool(dict, "enabled", default: true),
            agentId: HubJSON.trimmedStr(dict, "agentId", default: "main"),
            schedule: HubJSON.trimmedStr(dict, "schedule"),
            status: HubJSON.trimmedStr(dict, "lastStatus", "status", default: "never"),
            lastStartedAtMs: HubJSON.optDouble(dict, "lastStartedAtMs", "lastRunAtMs"),
            durationMs: HubJSON.optDouble(dict, "durationMs", "lastDurationMs"),
            consecutiveErrors: HubJSON.int(dict, "consecutiveErrors"),
            errorText: HubJSON.trimmedStr(dict, "errorText", "lastError")
        )
    }
}

public struct HubOverviewSnapshot: Codable, Equatable, Sendable {
    public var checkedAt: String
    public var gateways: [HubGatewayProbe]
    public var macResources: HubMacResources?
    public var cronJobs: [HubCronJob]
    public var models: [HubModelOption]
    public var activeRunsCount: Int

    public init(
        checkedAt: String = "",
        gateways: [HubGatewayProbe] = [],
        macResources: HubMacResources? = nil,
        cronJobs: [HubCronJob] = [],
        models: [HubModelOption] = [],
        activeRunsCount: Int = 0
    ) {
        self.checkedAt = checkedAt
        self.gateways = gateways
        self.macResources = macResources
        self.cronJobs = cronJobs
        self.models = models
        self.activeRunsCount = activeRunsCount
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubOverviewSnapshot {
        let gatewayOrder = [
            "codexAppServer", "openclawGateway", "copilotApi", "copilotDesktop",
            "antigravityHub", "museEngine", "claudeWin", "geminiDesktop", "browserosNeo",
        ]
        var gateways: [HubGatewayProbe] = []
        if let gwMap = HubJSON.dict(dict, "gateways") {
            var seen = Set<String>()
            for key in gatewayOrder {
                if let sub = gwMap[key] as? [String: Any] {
                    gateways.append(HubGatewayProbe.fromJSON(id: key, dict: sub))
                    seen.insert(key)
                }
            }
            for key in gwMap.keys.sorted() where !seen.contains(key) {
                if let sub = gwMap[key] as? [String: Any] {
                    gateways.append(HubGatewayProbe.fromJSON(id: key, dict: sub))
                }
            }
        } else if let gwArr = dict["gateways"] as? [[String: Any]] {
            gateways = gwArr.enumerated().map { idx, item in
                HubGatewayProbe.fromJSON(id: HubJSON.trimmedStr(item, "id", default: "gw-\(idx)"), dict: item)
            }
        }
        let macRes = HubJSON.dict(dict, "macResources").map(HubMacResources.fromJSON)
        let cronJobs = HubJSON.dictArray(dict, "cronJobs").enumerated().compactMap { HubCronJob.fromJSON($1, index: $0) }
        var rawModels = (dict["models"] as? [Any]) ?? []
        if rawModels.isEmpty, let copilotApi = HubJSON.dict(dict, "copilotApi") {
            rawModels = (copilotApi["models"] as? [Any])
                ?? ((copilotApi["data"] as? [String: Any])?["data"] as? [Any])
                ?? []
        }
        let models = rawModels.compactMap(HubModelOption.fromAny)
        let activeRunsCount: Int
        if let arr = dict["activeRuns"] as? [Any] {
            activeRunsCount = arr.count
        } else {
            activeRunsCount = HubJSON.int(dict, "activeRunsCount")
        }
        return HubOverviewSnapshot(
            checkedAt: HubJSON.trimmedStr(dict, "checkedAt"),
            gateways: gateways,
            macResources: macRes,
            cronJobs: cronJobs,
            models: models,
            activeRunsCount: activeRunsCount
        )
    }
}

public struct HubBridgeDiagnostics: Codable, Equatable, Hashable, Sendable {
    public var pid: Int
    public var uptimeSec: Int
    public var rssMb: Double
    public var heapUsedMb: Double
    public var sseClients: Int
    public var sseSeq: Int
    public var activeRuns: Int
    public var watchedSessions: Int
    public var draining: Bool
    public var pendingAdmissions: Int
    public var retryAfterSec: Int
    public var reason: String
    public var bootDigest: String
    public var diskDigest: String
    public var needsReload: Bool

    public init(
        pid: Int = 0,
        uptimeSec: Int = 0,
        rssMb: Double = 0,
        heapUsedMb: Double = 0,
        sseClients: Int = 0,
        sseSeq: Int = 0,
        activeRuns: Int = 0,
        watchedSessions: Int = 0,
        draining: Bool = false,
        pendingAdmissions: Int = 0,
        retryAfterSec: Int = 0,
        reason: String = "",
        bootDigest: String = "",
        diskDigest: String = "",
        needsReload: Bool = false
    ) {
        self.pid = pid
        self.uptimeSec = uptimeSec
        self.rssMb = rssMb
        self.heapUsedMb = heapUsedMb
        self.sseClients = sseClients
        self.sseSeq = sseSeq
        self.activeRuns = activeRuns
        self.watchedSessions = watchedSessions
        self.draining = draining
        self.pendingAdmissions = pendingAdmissions
        self.retryAfterSec = retryAfterSec
        self.reason = reason
        self.bootDigest = bootDigest
        self.diskDigest = diskDigest
        self.needsReload = needsReload
    }

    public static func fromJSON(healthMetrics: [String: Any], maintenance: [String: Any]) -> HubBridgeDiagnostics {
        let bootDigest = HubJSON.trimmedStr(maintenance, "bootDigest", default: HubJSON.trimmedStr(healthMetrics, "bootDigest"))
        let diskDigest = HubJSON.trimmedStr(maintenance, "diskDigest")
        let needsReload = HubJSON.optBool(maintenance, "needsReload")
            ?? (!bootDigest.isEmpty && !diskDigest.isEmpty && bootDigest != diskDigest)
        return HubBridgeDiagnostics(
            pid: HubJSON.int(healthMetrics, "pid", default: HubJSON.int(maintenance, "pid")),
            uptimeSec: HubJSON.int(healthMetrics, "uptimeSec"),
            rssMb: HubJSON.double(healthMetrics, "rssMb"),
            heapUsedMb: HubJSON.double(healthMetrics, "heapUsedMb"),
            sseClients: HubJSON.int(healthMetrics, "sseClients"),
            sseSeq: HubJSON.int(healthMetrics, "sseSeq"),
            activeRuns: HubJSON.int(healthMetrics, "activeRuns"),
            watchedSessions: HubJSON.int(healthMetrics, "watchedSessions"),
            draining: HubJSON.optBool(maintenance, "draining") ?? HubJSON.bool(healthMetrics, "draining"),
            pendingAdmissions: HubJSON.optInt(maintenance, "pendingAdmissions") ?? HubJSON.int(healthMetrics, "pendingAdmissions"),
            retryAfterSec: HubJSON.int(maintenance, "retryAfterSec"),
            reason: HubJSON.trimmedStr(maintenance, "reason"),
            bootDigest: bootDigest,
            diskDigest: diskDigest,
            needsReload: needsReload
        )
    }
}

// MARK: - 8. Skills Matrix

public struct HubSkillPresence: Codable, Equatable, Hashable, Sendable {
    public var installed: Bool
    public var symlink: Bool
    public var entryPath: String

    public init(installed: Bool = false, symlink: Bool = false, entryPath: String = "") {
        self.installed = installed
        self.symlink = symlink
        self.entryPath = entryPath
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSkillPresence {
        HubSkillPresence(
            installed: HubJSON.bool(dict, "installed"),
            symlink: HubJSON.bool(dict, "symlink"),
            entryPath: HubJSON.trimmedStr(dict, "entryPath", "realPath")
        )
    }
}

public struct HubSkillRow: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { folder }
    public var folder: String
    public var name: String
    public var description: String
    public var status: String
    public var physicalDuplicate: Bool
    public var canonicalPath: String
    public var presence: [String: HubSkillPresence]

    public init(
        folder: String,
        name: String = "",
        description: String = "",
        status: String = "same",
        physicalDuplicate: Bool = false,
        canonicalPath: String = "",
        presence: [String: HubSkillPresence] = [:]
    ) {
        self.folder = folder
        self.name = name.isEmpty ? folder : name
        self.description = description
        self.status = status
        self.physicalDuplicate = physicalDuplicate
        self.canonicalPath = canonicalPath
        self.presence = presence
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSkillRow? {
        let folder = HubJSON.trimmedStr(dict, "folder", "id")
        guard !folder.isEmpty else { return nil }
        var presence: [String: HubSkillPresence] = [:]
        if let rawPresence = HubJSON.dict(dict, "presence") {
            for (k, v) in rawPresence {
                if let pd = v as? [String: Any] {
                    presence[k] = HubSkillPresence.fromJSON(pd)
                }
            }
        }
        return HubSkillRow(
            folder: folder,
            name: HubJSON.trimmedStr(dict, "name", "declared_name", default: folder),
            description: HubJSON.trimmedStr(dict, "description"),
            status: HubJSON.trimmedStr(dict, "status", default: "same"),
            physicalDuplicate: HubJSON.bool(dict, "physicalDuplicate", "physical_duplicate"),
            canonicalPath: HubJSON.trimmedStr(dict, "canonicalPath", "canonical_path"),
            presence: presence
        )
    }
}

public struct HubSkillsSnapshot: Codable, Equatable, Sendable {
    public var total: Int
    public var same: Int
    public var diverged: Int
    public var unlinkedDuplicates: Int
    public var byHarness: [String: Int]
    public var skills: [HubSkillRow]

    public init(
        total: Int = 0,
        same: Int = 0,
        diverged: Int = 0,
        unlinkedDuplicates: Int = 0,
        byHarness: [String: Int] = [:],
        skills: [HubSkillRow] = []
    ) {
        self.total = total
        self.same = same
        self.diverged = diverged
        self.unlinkedDuplicates = unlinkedDuplicates
        self.byHarness = byHarness
        self.skills = skills
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSkillsSnapshot {
        let skills = HubJSON.dictArray(dict, "skills").compactMap(HubSkillRow.fromJSON)
        let summary = HubJSON.dict(dict, "summary") ?? dict
        return HubSkillsSnapshot(
            total: HubJSON.int(summary, "total", default: skills.count),
            same: HubJSON.int(summary, "same", default: skills.filter { $0.status == "same" }.count),
            diverged: HubJSON.int(summary, "diverged", default: skills.filter { $0.status == "diverged" }.count),
            unlinkedDuplicates: HubJSON.int(summary, "unlinkedDuplicates", default: skills.filter(\.physicalDuplicate).count),
            byHarness: HubJSON.intMap(summary, "byHarness"),
            skills: skills
        )
    }
}

public struct HubSkillCopy: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { "\(root):\(entryPath)" }
    public var root: String
    public var entryPath: String
    public var symlink: Bool
    public var sha256Short: String
    public var content: String

    public init(
        root: String,
        entryPath: String,
        symlink: Bool = false,
        sha256Short: String = "",
        content: String = ""
    ) {
        self.root = root
        self.entryPath = entryPath
        self.symlink = symlink
        self.sha256Short = sha256Short
        self.content = content
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSkillCopy {
        HubSkillCopy(
            root: HubJSON.trimmedStr(dict, "root", default: "canonical"),
            entryPath: HubJSON.trimmedStr(dict, "entryPath", "entry_path", "realPath", "path"),
            symlink: HubJSON.bool(dict, "symlink"),
            sha256Short: HubJSON.trimmedStr(dict, "sha256Short", "sha256_12", "treeSha256_12"),
            content: HubJSON.str(dict, "content")
        )
    }
}

public struct HubSkillDetail: Codable, Equatable, Sendable {
    public var skill: HubSkillRow
    public var copies: [HubSkillCopy]
    public var diff: String

    public init(skill: HubSkillRow, copies: [HubSkillCopy] = [], diff: String = "") {
        self.skill = skill
        self.copies = copies
        self.diff = diff
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubSkillDetail? {
        guard let skillDict = HubJSON.dict(dict, "skill"),
              let skill = HubSkillRow.fromJSON(skillDict)
        else {
            return nil
        }
        let copies = HubJSON.dictArray(dict, "copies").map(HubSkillCopy.fromJSON)
        let diff = HubJSON.str(dict, "diff")
        return HubSkillDetail(skill: skill, copies: copies, diff: diff)
    }
}

// MARK: - 9. Knowledge Base / SIM v2

public struct HubKBAttempt: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var action: String
    public var installState: String
    public var supersededBy: String
    public var artifactKind: String
    public var artifactRef: String
    public var rationale: String
    public var predicted: String
    public var files: [String]
    public var observedStatus: String
    public var observedSummary: String
    public var fixedTargets: [String]
    public var missedTargets: [String]
    public var evidence: String
    public var harnesses: [String]
    public var model: String
    public var date: String

    public init(
        id: String,
        action: String = "",
        installState: String = "",
        supersededBy: String = "",
        artifactKind: String = "",
        artifactRef: String = "",
        rationale: String = "",
        predicted: String = "",
        files: [String] = [],
        observedStatus: String = "unmeasured",
        observedSummary: String = "",
        fixedTargets: [String] = [],
        missedTargets: [String] = [],
        evidence: String = "",
        harnesses: [String] = [],
        model: String = "",
        date: String = ""
    ) {
        self.id = id
        self.action = action
        self.installState = installState
        self.supersededBy = supersededBy
        self.artifactKind = artifactKind
        self.artifactRef = artifactRef
        self.rationale = rationale
        self.predicted = predicted
        self.files = files
        self.observedStatus = observedStatus
        self.observedSummary = observedSummary
        self.fixedTargets = fixedTargets
        self.missedTargets = missedTargets
        self.evidence = evidence
        self.harnesses = harnesses
        self.model = model
        self.date = date
    }

    public static func fromJSON(_ dict: [String: Any], index: Int = 0) -> HubKBAttempt {
        let artifact = HubJSON.dict(dict, "artifact") ?? [:]
        let observed = HubJSON.dict(dict, "observed") ?? [:]
        let prov = HubJSON.dict(dict, "provenance") ?? [:]
        var harnesses = HubJSON.strArray(prov, "harness", "harnesses")
        if harnesses.isEmpty {
            harnesses = HubJSON.strArray(dict, "harnesses", "harness")
        }
        if harnesses.isEmpty, let singleH = HubJSON.optStr(prov, "harness") ?? HubJSON.optStr(dict, "harness") {
            harnesses = [singleH]
        }
        return HubKBAttempt(
            id: HubJSON.trimmedStr(dict, "id", "attempt_id", default: "att-\(index)"),
            action: HubJSON.trimmedStr(dict, "action"),
            installState: HubJSON.trimmedStr(dict, "install_state", "installState"),
            supersededBy: HubJSON.trimmedStr(dict, "superseded_by", "supersededBy"),
            artifactKind: HubJSON.trimmedStr(artifact, "kind", default: HubJSON.trimmedStr(dict, "artifactKind", "artifact_kind")),
            artifactRef: HubJSON.trimmedStr(artifact, "ref", default: HubJSON.trimmedStr(dict, "artifactRef", "artifact_ref")),
            rationale: HubJSON.trimmedStr(dict, "rationale"),
            predicted: HubJSON.trimmedStr(dict, "predicted"),
            files: HubJSON.strArray(dict, "files"),
            observedStatus: HubJSON.trimmedStr(observed, "status", default: HubJSON.trimmedStr(dict, "observedStatus", "observed_status", default: "unmeasured")),
            observedSummary: HubJSON.trimmedStr(observed, "summary", default: HubJSON.trimmedStr(dict, "observedSummary")),
            fixedTargets: HubJSON.strArray(observed, "fixed_targets", "fixedTargets"),
            missedTargets: HubJSON.strArray(observed, "missed_targets", "missedTargets"),
            evidence: HubJSON.trimmedStr(observed, "evidence", default: HubJSON.trimmedStr(dict, "evidence")),
            harnesses: harnesses,
            model: HubJSON.trimmedStr(prov, "model", default: HubJSON.trimmedStr(dict, "model")),
            date: HubJSON.trimmedStr(prov, "date", default: HubJSON.trimmedStr(dict, "date"))
        )
    }
}

public struct HubKBEntry: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var entryKind: String
    public var domain: String
    public var scope: String
    public var transferMode: String
    public var problem: String
    public var latestStatus: String
    public var latestDate: String
    public var latestSummary: String
    public var latestRationale: String
    public var latestArtifactRef: String
    public var attemptCount: Int
    public var unresolvedTargets: [String]
    public var fixedTargets: [String]
    public var verifiedHarnesses: [String]
    public var partialHarnesses: [String]
    public var regressedHarnesses: [String]
    public var aliasesList: [String]
    public var parentId: String
    public var canonicalFiles: [String]
    public var hasProposed: Bool
    public var unresolved: Bool
    public var resolutionState: String
    public var guardrailVariant: String
    public var guardrailLabel: String
    public var attempts: [HubKBAttempt]

    public init(
        id: String,
        entryKind: String = "problem",
        domain: String = "harness",
        scope: String = "shared",
        transferMode: String = "",
        problem: String = "",
        latestStatus: String = "unmeasured",
        latestDate: String = "",
        latestSummary: String = "",
        latestRationale: String = "",
        latestArtifactRef: String = "",
        attemptCount: Int = 0,
        unresolvedTargets: [String] = [],
        fixedTargets: [String] = [],
        verifiedHarnesses: [String] = [],
        partialHarnesses: [String] = [],
        regressedHarnesses: [String] = [],
        aliasesList: [String] = [],
        parentId: String = "",
        canonicalFiles: [String] = [],
        hasProposed: Bool = false,
        unresolved: Bool = false,
        resolutionState: String = "observing",
        guardrailVariant: String = "",
        guardrailLabel: String = "",
        attempts: [HubKBAttempt] = []
    ) {
        self.id = id
        self.entryKind = entryKind
        self.domain = domain
        self.scope = scope
        self.transferMode = transferMode
        self.problem = problem
        self.latestStatus = latestStatus
        self.latestDate = latestDate
        self.latestSummary = latestSummary
        self.latestRationale = latestRationale
        self.latestArtifactRef = latestArtifactRef
        self.attemptCount = attemptCount
        self.unresolvedTargets = unresolvedTargets
        self.fixedTargets = fixedTargets
        self.verifiedHarnesses = verifiedHarnesses
        self.partialHarnesses = partialHarnesses
        self.regressedHarnesses = regressedHarnesses
        self.aliasesList = aliasesList
        self.parentId = parentId
        self.canonicalFiles = canonicalFiles
        self.hasProposed = hasProposed
        self.unresolved = unresolved
        self.resolutionState = resolutionState
        self.guardrailVariant = guardrailVariant
        self.guardrailLabel = guardrailLabel
        self.attempts = attempts
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubKBEntry? {
        let id = HubJSON.trimmedStr(dict, "id")
        guard !id.isEmpty else { return nil }
        let gMeta = HubJSON.dict(dict, "guardrailMeta") ?? [:]
        let attempts = HubJSON.dictArray(dict, "attempts").enumerated().map { HubKBAttempt.fromJSON($1, index: $0) }
        var cFiles = HubJSON.strArray(dict, "canonicalFiles", "canonical_files")
        if cFiles.isEmpty {
            cFiles = Array(Set(attempts.flatMap(\.files))).sorted()
        }
        let hasProp = HubJSON.optBool(dict, "hasProposed")
            ?? attempts.contains { $0.installState.lowercased() == "proposed" }
        return HubKBEntry(
            id: id,
            entryKind: HubJSON.trimmedStr(dict, "entry_kind", "entryKind", default: "problem"),
            domain: HubJSON.trimmedStr(dict, "domain", default: "harness"),
            scope: HubJSON.trimmedStr(dict, "scope", default: "shared"),
            transferMode: HubJSON.trimmedStr(dict, "transfer_mode", "transferMode"),
            problem: HubJSON.trimmedStr(dict, "problem", "title", default: id),
            latestStatus: HubJSON.trimmedStr(dict, "latestStatus", default: "unmeasured"),
            latestDate: HubJSON.trimmedStr(dict, "latestDate"),
            latestSummary: HubJSON.trimmedStr(dict, "latestSummary"),
            latestRationale: HubJSON.trimmedStr(dict, "latestRationale"),
            latestArtifactRef: HubJSON.trimmedStr(dict, "latestArtifactRef"),
            attemptCount: HubJSON.int(dict, "attemptCount", default: attempts.count),
            unresolvedTargets: HubJSON.strArray(dict, "unresolvedTargets"),
            fixedTargets: HubJSON.strArray(dict, "fixedTargets"),
            verifiedHarnesses: HubJSON.strArray(dict, "verifiedHarnesses"),
            partialHarnesses: HubJSON.strArray(dict, "partialHarnesses"),
            regressedHarnesses: HubJSON.strArray(dict, "regressedHarnesses"),
            aliasesList: HubJSON.strArray(dict, "aliasesList", "aliases"),
            parentId: HubJSON.trimmedStr(dict, "parentId", "parent_id"),
            canonicalFiles: cFiles,
            hasProposed: hasProp,
            unresolved: HubJSON.bool(dict, "unresolved"),
            resolutionState: HubJSON.trimmedStr(dict, "resolutionState", default: "observing"),
            guardrailVariant: HubJSON.trimmedStr(gMeta, "variant", default: HubJSON.trimmedStr(dict, "guardrailVariant")),
            guardrailLabel: HubJSON.trimmedStr(gMeta, "label", default: HubJSON.trimmedStr(dict, "guardrailLabel")),
            attempts: attempts
        )
    }

    public static func normalizeHarnessKey(_ raw: String) -> String {
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch cleaned {
        case "claude", "claude-code", "claude_code": return "claude-code"
        case "agy", "antigravity": return "antigravity"
        case "claw", "openclaw": return "openclaw"
        case "github-copilot", "copilot": return "copilot"
        default: return cleaned
        }
    }

    public func matchesHarnessFilter(_ filter: String) -> Bool {
        let trimmed = filter.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        let normScope = Self.normalizeHarnessKey(scope)
        if normScope == "shared" || normScope == "cross-harness" {
            return true
        }
        let target = Self.normalizeHarnessKey(trimmed)
        let pool = verifiedHarnesses + partialHarnesses + regressedHarnesses
            + attempts.flatMap(\.harnesses)
            + [scope]
        return pool.contains { Self.normalizeHarnessKey($0) == target }
    }
}

public struct HubKBNativeSection: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { harness }
    public var harness: String
    public var title: String
    public var subtitle: String
    public var countLabel: String
    public var summaryMarkdown: String
    public var items: [String]

    public init(
        harness: String,
        title: String,
        subtitle: String = "",
        countLabel: String = "",
        summaryMarkdown: String = "",
        items: [String] = []
    ) {
        self.harness = harness
        self.title = title
        self.subtitle = subtitle
        self.countLabel = countLabel
        self.summaryMarkdown = summaryMarkdown
        self.items = items
    }

    public static func listFromNativeMemories(_ nm: [String: Any]?) -> [HubKBNativeSection] {
        guard let nm, !nm.isEmpty else { return [] }
        var sections: [HubKBNativeSection] = []

        if let codex = nm["codex"] as? [String: Any] {
            let v1 = HubJSON.int(codex, "v1_rollout_count")
            let v2 = HubJSON.int(codex, "v2_rollout_count")
            let notes = HubJSON.dictArray(codex, "notes").compactMap { n -> String? in
                let name = HubJSON.trimmedStr(n, "name")
                return name.isEmpty ? nil : "📌 \(name)"
            }
            let summary = HubJSON.str(codex, "v2_summary_excerpt", "v1_summary_excerpt")
            sections.append(HubKBNativeSection(
                harness: "codex",
                title: "Codex 双轨记忆与显式笔记",
                subtitle: HubJSON.bool(codex, "notes_symlinked") ? "ad_hoc 软链同源已打通" : "独立笔记",
                countLabel: "v1 \(v1) 篇 · v2 \(v2) 篇",
                summaryMarkdown: summary,
                items: notes
            ))
        }

        if let oc = nm["openclaw"] as? [String: Any] {
            let count = HubJSON.int(oc, "agent_memory_count")
            let agents = HubJSON.dictArray(oc, "agent_memories").compactMap { a -> String? in
                let name = HubJSON.trimmedStr(a, "agent")
                return name.isEmpty ? nil : "🤖 \(name)"
            }
            sections.append(HubKBNativeSection(
                harness: "openclaw",
                title: "OpenClaw 多专职 Agent 记忆库",
                subtitle: "workspace/MEMORY.md",
                countLabel: "\(count) 个专职记忆库",
                summaryMarkdown: HubJSON.str(oc, "workspace_memory_excerpt"),
                items: agents
            ))
        }

        if let cp = nm["copilot"] as? [String: Any] {
            let count = HubJSON.int(cp, "session_count")
            let cps = HubJSON.dictArray(cp, "recent_checkpoints").compactMap { c -> String? in
                let title = HubJSON.trimmedStr(c, "title")
                let sum = HubJSON.trimmedStr(c, "summary")
                if title.isEmpty && sum.isEmpty { return nil }
                return sum.isEmpty ? title : "\(title) — \(sum)"
            }
            sections.append(HubKBNativeSection(
                harness: "copilot",
                title: "GitHub Copilot 会话库与检查点",
                subtitle: "tool-pitfalls & checkpoints",
                countLabel: "\(count) 个历史会话",
                summaryMarkdown: HubJSON.str(cp, "tool_pitfalls"),
                items: cps
            ))
        }

        if let agy = nm["antigravity"] as? [String: Any] {
            let count = HubJSON.int(agy, "conversation_count")
            let convs = HubJSON.dictArray(agy, "recent_conversations").compactMap { c -> String? in
                let title = HubJSON.trimmedStr(c, "title", "id")
                return title.isEmpty ? nil : title
            }
            sections.append(HubKBNativeSection(
                harness: "antigravity",
                title: "反重力 Antigravity 全局规则",
                subtitle: "~/.gemini/GEMINI.md",
                countLabel: "\(count) 顶层会话",
                summaryMarkdown: HubJSON.str(agy, "instructions"),
                items: convs
            ))
        }

        if let claude = nm["claude_code"] as? [String: Any] {
            sections.append(HubKBNativeSection(
                harness: "claude",
                title: "Claude Code 全局指令",
                subtitle: "~/.claude/CLAUDE.md",
                countLabel: HubJSON.trimmedStr(claude, "instructions_updated_at"),
                summaryMarkdown: HubJSON.str(claude, "instructions"),
                items: []
            ))
        }

        return sections
    }
}

public struct HubKBHotspotFile: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { file }
    public var file: String
    public var count: Int
    public var problemCount: Int
    public var guardrailCount: Int
    public var unresolvedCount: Int
    public var domains: [String]

    public init(
        file: String,
        count: Int = 0,
        problemCount: Int = 0,
        guardrailCount: Int = 0,
        unresolvedCount: Int = 0,
        domains: [String] = []
    ) {
        self.file = file
        self.count = count
        self.problemCount = problemCount
        self.guardrailCount = guardrailCount
        self.unresolvedCount = unresolvedCount
        self.domains = domains
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubKBHotspotFile? {
        let f = HubJSON.trimmedStr(dict, "file")
        guard !f.isEmpty else { return nil }
        return HubKBHotspotFile(
            file: f,
            count: HubJSON.int(dict, "count"),
            problemCount: HubJSON.int(dict, "problemCount"),
            guardrailCount: HubJSON.int(dict, "guardrailCount"),
            unresolvedCount: HubJSON.int(dict, "unresolvedCount"),
            domains: HubJSON.strArray(dict, "domains")
        )
    }
}

public struct HubKBSnapshot: Codable, Equatable, Sendable {
    public var builtAt: String
    public var checkedAt: String
    public var diskAvailGiB: Double?
    public var totalEntries: Int
    public var problemCount: Int
    public var guardrailCount: Int
    public var resolvedCount: Int
    public var observingCount: Int
    public var actionNeededCount: Int
    public var unresolvedCount: Int
    public var proposedCount: Int
    public var fileIndexCount: Int
    public var hotspotCount: Int
    public var preEditHookConfigured: Bool
    public var macMcpOk: Bool
    public var winMcpOk: Bool
    public var aliasCount: Int
    public var currentMd: String
    public var docs: [String: String]
    public var entries: [HubKBEntry]
    public var guardrails: [HubKBEntry]
    public var hotspotFiles: [HubKBHotspotFile]
    public var nativeSections: [HubKBNativeSection]
    public var latestReflectionMd: String
    public var skillsSame: Int
    public var skillsDiverged: Int

    public init(
        builtAt: String = "",
        checkedAt: String = "",
        diskAvailGiB: Double? = nil,
        totalEntries: Int = 0,
        problemCount: Int = 0,
        guardrailCount: Int = 0,
        resolvedCount: Int = 0,
        observingCount: Int = 0,
        actionNeededCount: Int = 0,
        unresolvedCount: Int = 0,
        proposedCount: Int = 0,
        fileIndexCount: Int = 0,
        hotspotCount: Int = 0,
        preEditHookConfigured: Bool = false,
        macMcpOk: Bool = false,
        winMcpOk: Bool = false,
        aliasCount: Int = 0,
        currentMd: String = "",
        docs: [String: String] = [:],
        entries: [HubKBEntry] = [],
        guardrails: [HubKBEntry] = [],
        hotspotFiles: [HubKBHotspotFile] = [],
        nativeSections: [HubKBNativeSection] = [],
        latestReflectionMd: String = "",
        skillsSame: Int = 0,
        skillsDiverged: Int = 0
    ) {
        self.builtAt = builtAt
        self.checkedAt = checkedAt
        self.diskAvailGiB = diskAvailGiB
        self.totalEntries = totalEntries
        self.problemCount = problemCount
        self.guardrailCount = guardrailCount
        self.resolvedCount = resolvedCount
        self.observingCount = observingCount
        self.actionNeededCount = actionNeededCount
        self.unresolvedCount = unresolvedCount
        self.proposedCount = proposedCount
        self.fileIndexCount = fileIndexCount
        self.hotspotCount = hotspotCount
        self.preEditHookConfigured = preEditHookConfigured
        self.macMcpOk = macMcpOk
        self.winMcpOk = winMcpOk
        self.aliasCount = aliasCount
        self.currentMd = currentMd
        self.docs = docs
        self.entries = entries
        self.guardrails = guardrails
        self.hotspotFiles = hotspotFiles
        self.nativeSections = nativeSections
        self.latestReflectionMd = latestReflectionMd
        self.skillsSame = skillsSame
        self.skillsDiverged = skillsDiverged
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubKBSnapshot {
        let stats = HubJSON.dict(dict, "stats") ?? dict
        let freshness = HubJSON.dict(dict, "freshness") ?? [:]
        let skillStats = HubJSON.dict(stats, "skillStats") ?? [:]
        let gates = HubJSON.dict(dict, "antiRecurrenceGates") ?? [:]
        var docs: [String: String] = [:]
        if let rawDocs = HubJSON.dict(dict, "docs") {
            for (k, v) in rawDocs {
                if let s = v as? String { docs[k] = s }
            }
        }
        let currentMd = HubJSON.str(dict, "currentMd", default: docs["currentMd"] ?? "")
        let entries = HubJSON.dictArray(dict, "entries").compactMap(HubKBEntry.fromJSON)
        let guardrails = HubJSON.dictArray(dict, "guardrails").compactMap(HubKBEntry.fromJSON)
        let hotspotFiles = HubJSON.dictArray(dict, "hotspotFiles").compactMap(HubKBHotspotFile.fromJSON)
        let nativeMem = HubJSON.dict(dict, "nativeMemoriesMap", "nativeMemories")
        let nativeSections = HubKBNativeSection.listFromNativeMemories(nativeMem)
        let reflDict = nativeMem.flatMap { HubJSON.dict($0, "daily_reflection") }
        let latestReflectionMd = reflDict.map { HubJSON.str($0, "latest_report_md", "latest_report_excerpt") }
            ?? HubJSON.str(dict, "latestReflectionMd")

        let aliasesCount: Int
        if let c = HubJSON.optInt(stats, "aliasCount") {
            aliasesCount = c
        } else if let aliasMap = dict["aliases"] as? [String: Any] {
            aliasesCount = aliasMap.count
        } else {
            aliasesCount = 0
        }

        return HubKBSnapshot(
            builtAt: HubJSON.trimmedStr(dict, "builtAt"),
            checkedAt: HubJSON.trimmedStr(freshness, "checked_at", "checkedAt", default: HubJSON.trimmedStr(dict, "checkedAt")),
            diskAvailGiB: HubJSON.optDouble(freshness, "disk_avail_gib", "diskAvailGiB") ?? HubJSON.optDouble(dict, "diskAvailGiB"),
            totalEntries: HubJSON.int(stats, "totalEntries", default: entries.count),
            problemCount: HubJSON.int(stats, "problemCount"),
            guardrailCount: HubJSON.int(stats, "guardrailCount", default: guardrails.count),
            resolvedCount: HubJSON.int(stats, "resolvedCount"),
            observingCount: HubJSON.int(stats, "observingCount"),
            actionNeededCount: HubJSON.int(stats, "actionNeededCount"),
            unresolvedCount: HubJSON.int(stats, "unresolvedCount"),
            proposedCount: HubJSON.int(gates, "proposedEntryCount", default: HubJSON.int(stats, "proposedCount")),
            fileIndexCount: HubJSON.int(gates, "fileIndexCount", default: HubJSON.int(stats, "fileIndexCount", default: hotspotFiles.count)),
            hotspotCount: HubJSON.int(gates, "hotspotCount", default: HubJSON.int(stats, "hotspotCount")),
            preEditHookConfigured: HubJSON.bool(gates, "preEditHookConfigured"),
            macMcpOk: HubJSON.bool(gates, "macMcpOk"),
            winMcpOk: HubJSON.bool(gates, "winMcpOk"),
            aliasCount: aliasesCount,
            currentMd: currentMd,
            docs: docs,
            entries: entries,
            guardrails: guardrails,
            hotspotFiles: hotspotFiles,
            nativeSections: nativeSections,
            latestReflectionMd: latestReflectionMd,
            skillsSame: HubJSON.int(skillStats, "same"),
            skillsDiverged: HubJSON.int(skillStats, "diverged")
        )
    }
}

public struct HubKBDocPage: Codable, Equatable, Hashable, Sendable {
    public var name: String
    public var file: String
    public var totalLines: Int
    public var startLine: Int
    public var returnedLines: Int
    public var truncated: Bool
    public var content: String

    public init(
        name: String,
        file: String,
        totalLines: Int = 0,
        startLine: Int = 1,
        returnedLines: Int = 0,
        truncated: Bool = false,
        content: String = ""
    ) {
        self.name = name
        self.file = file
        self.totalLines = totalLines
        self.startLine = startLine
        self.returnedLines = returnedLines
        self.truncated = truncated
        self.content = content
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubKBDocPage {
        HubKBDocPage(
            name: HubJSON.trimmedStr(dict, "name"),
            file: HubJSON.trimmedStr(dict, "file"),
            totalLines: HubJSON.int(dict, "totalLines"),
            startLine: HubJSON.int(dict, "startLine", default: 1),
            returnedLines: HubJSON.int(dict, "returnedLines"),
            truncated: HubJSON.bool(dict, "truncated"),
            content: HubJSON.str(dict, "content")
        )
    }
}

public struct HubKBReflectionSection: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var items: [String]

    public init(id: String? = nil, title: String, items: [String]) {
        self.id = (id?.isEmpty == false) ? id! : title
        self.title = title
        self.items = items
    }
}

public struct HubKBReflectionReport: Codable, Equatable, Sendable {
    public var hours: Int
    public var windowStart: String
    public var generatedAt: String
    public var actionRequired: Bool
    public var summaryLines: [String]
    public var sections: [HubKBReflectionSection]

    public init(
        hours: Int = 26,
        windowStart: String = "",
        generatedAt: String = "",
        actionRequired: Bool = false,
        summaryLines: [String] = [],
        sections: [HubKBReflectionSection] = []
    ) {
        self.hours = hours
        self.windowStart = windowStart
        self.generatedAt = generatedAt
        self.actionRequired = actionRequired
        self.summaryLines = summaryLines
        self.sections = sections
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubKBReflectionReport {
        let rep = HubJSON.dict(dict, "report") ?? dict
        let hours = HubJSON.int(dict, "hours", default: HubJSON.int(rep, "hours", default: 26))
        let corr = (rep["correction_threads"] as? [Any]) ?? []
        let fmem = (rep["failed_memory_extractions"] as? [Any]) ?? []
        let ocf = (rep["openclaw_failures"] as? [Any]) ?? []
        let promos = (rep["learning_promotions"] as? [Any]) ?? []
        let escalations = (rep["hard_gate_escalations"] as? [Any]) ?? []
        let drift = HubJSON.dict(rep, "kb_drift") ?? [:]
        let newlyDiv = HubJSON.strArray(drift, "newly_diverged_skills")
        let unlinked = HubJSON.strArray(drift, "unlinked_copy_skills")

        let summaryLines = [
            "纠错/报错会话：\(corr.count)",
            "记忆漏提会话：\(fmem.count)",
            "OpenClaw 任务异常组：\(ocf.count)",
            "经验晋升候选：\(promos.count)",
            "新增分叉技能：\(newlyDiv.count)",
            "未软链重复技能：\(unlinked.count)",
        ]

        func describeItems(_ raw: [Any]) -> [String] {
            raw.compactMap { item in
                if let s = item as? String { return s }
                if let d = item as? [String: Any] {
                    let parts = [
                        HubJSON.optStr(d, "harness", "agent", "domain"),
                        HubJSON.optStr(d, "title", "problem", "problem_id", "job_name", "name", "id"),
                        HubJSON.optStr(d, "summary", "reason", "error"),
                    ].compactMap { $0 }
                    return parts.isEmpty ? nil : parts.joined(separator: " · ")
                }
                return nil
            }
        }

        var sections: [HubKBReflectionSection] = []
        let secDefs: [(String, String, [String])] = [
            ("hard_gate", "硬门禁升级建议", describeItems(escalations)),
            ("corrections", "纠错与报错会话", describeItems(corr)),
            ("failed_memory", "记忆漏提会话", describeItems(fmem)),
            ("openclaw_fail", "OpenClaw 异常任务", describeItems(ocf)),
            ("promotions", "经验晋升候选", describeItems(promos)),
            ("diverged_skills", "新增分叉技能", newlyDiv),
            ("unlinked_skills", "未软链重复技能", unlinked),
        ]
        for (id, title, items) in secDefs where !items.isEmpty {
            sections.append(HubKBReflectionSection(id: id, title: title, items: items))
        }

        return HubKBReflectionReport(
            hours: hours,
            windowStart: HubJSON.trimmedStr(rep, "window_start", "windowStart"),
            generatedAt: HubJSON.trimmedStr(rep, "generated_at", "generatedAt"),
            actionRequired: HubJSON.bool(rep, "action_required", "actionRequired"),
            summaryLines: summaryLines,
            sections: sections
        )
    }
}

// MARK: - 10. Cross-Harness

public struct HubHandoffPreview: Codable, Equatable, Sendable {
    public var prompt: String
    public var charCount: Int
    public var turnCount: Int
    public var hasDiff: Bool
    public var suggestedTitle: String
    public var sourceCwd: String
    public var sourceTitle: String

    public init(
        prompt: String = "",
        charCount: Int = 0,
        turnCount: Int = 0,
        hasDiff: Bool = false,
        suggestedTitle: String = "",
        sourceCwd: String = "",
        sourceTitle: String = ""
    ) {
        self.prompt = prompt
        self.charCount = charCount
        self.turnCount = turnCount
        self.hasDiff = hasDiff
        self.suggestedTitle = suggestedTitle
        self.sourceCwd = sourceCwd
        self.sourceTitle = sourceTitle
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubHandoffPreview {
        let prompt = HubJSON.str(dict, "prompt")
        return HubHandoffPreview(
            prompt: prompt,
            charCount: HubJSON.int(dict, "charCount", default: prompt.count),
            turnCount: HubJSON.int(dict, "turnCount"),
            hasDiff: HubJSON.bool(dict, "hasDiff"),
            suggestedTitle: HubJSON.trimmedStr(dict, "suggestedTitle"),
            sourceCwd: HubJSON.trimmedStr(dict, "sourceCwd"),
            sourceTitle: HubJSON.trimmedStr(dict, "sourceTitle")
        )
    }
}

public struct HubHandoffResult: Codable, Equatable, Sendable {
    public var handoffId: String
    public var runId: String
    public var harness: String
    public var sessionId: String
    public var title: String
    public var link: HubSessionLink?

    public init(
        handoffId: String,
        runId: String,
        harness: String,
        sessionId: String,
        title: String = "",
        link: HubSessionLink? = nil
    ) {
        self.handoffId = handoffId
        self.runId = runId
        self.harness = harness
        self.sessionId = sessionId
        self.title = title
        self.link = link
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubHandoffResult {
        HubHandoffResult(
            handoffId: HubJSON.trimmedStr(dict, "handoffId"),
            runId: HubJSON.trimmedStr(dict, "runId"),
            harness: HubJSON.trimmedStr(dict, "harness"),
            sessionId: HubJSON.trimmedStr(dict, "sessionId"),
            title: HubJSON.trimmedStr(dict, "title"),
            link: HubJSON.dict(dict, "link").flatMap(HubSessionLink.fromJSON)
        )
    }
}

public struct HubRelayResult: Codable, Equatable, Sendable {
    public var relayId: String
    public var runId: String
    public var harness: String
    public var sessionId: String
    public var status: String
    public var reply: String
    public var error: String
    public var pendingInteractionTitle: String
    public var pendingInteraction: HubPendingInteraction?

    public var isResumable: Bool {
        !runId.isEmpty && ["running", "timeout", "waiting_input"].contains(status)
    }
    public var durationMs: Double
    public var link: HubSessionLink?

    public init(
        relayId: String = "",
        runId: String = "",
        harness: String = "",
        sessionId: String = "",
        status: String = "running",
        reply: String = "",
        error: String = "",
        pendingInteractionTitle: String = "",
        pendingInteraction: HubPendingInteraction? = nil,
        durationMs: Double = 0,
        link: HubSessionLink? = nil
    ) {
        self.relayId = relayId
        self.runId = runId
        self.harness = harness
        self.sessionId = sessionId
        self.status = status
        self.reply = reply
        self.error = error
        self.pendingInteractionTitle = pendingInteractionTitle
        self.pendingInteraction = pendingInteraction
        self.durationMs = durationMs
        self.link = link
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubRelayResult {
        let pendingObj = HubJSON.dict(dict, "pendingInteraction")
        let pendingTitle = pendingObj.map { HubJSON.trimmedStr($0, "title", "message") }
            ?? HubJSON.trimmedStr(dict, "pendingInteractionTitle")
        let runId = HubJSON.trimmedStr(dict, "runId")
        let harness = HubJSON.trimmedStr(dict, "harness")
        let sessionId = HubJSON.trimmedStr(dict, "sessionId")
        let status = HubJSON.trimmedStr(dict, "status", default: "running")
        let scopedInteraction = pendingObj.flatMap(HubPendingInteraction.fromJSON).flatMap { item in
            status == "waiting_input" && !runId.isEmpty && !harness.isEmpty && !sessionId.isEmpty
                && item.harness == harness && item.sessionId == sessionId
                && (item.runId.isEmpty || item.runId == runId) ? item : nil
        }
        return HubRelayResult(
            relayId: HubJSON.trimmedStr(dict, "relayId"),
            runId: runId,
            harness: harness,
            sessionId: sessionId,
            status: status,
            reply: HubJSON.str(dict, "reply"),
            error: HubJSON.trimmedStr(dict, "error"),
            pendingInteractionTitle: pendingTitle,
            pendingInteraction: scopedInteraction,
            durationMs: HubJSON.double(dict, "durationMs"),
            link: HubJSON.dict(dict, "link").flatMap(HubSessionLink.fromJSON)
        )
    }
}

// MARK: - 11. Workspace Diff Metadata

public struct HubDiffFileSummary: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public var path: String
    public var status: String
    public var staged: Bool
    public var unstaged: Bool
    public var untracked: Bool
    public var additions: Int
    public var deletions: Int

    public init(
        path: String,
        status: String = "M",
        staged: Bool = false,
        unstaged: Bool = false,
        untracked: Bool = false,
        additions: Int = 0,
        deletions: Int = 0
    ) {
        self.path = path
        self.status = status
        self.staged = staged
        self.unstaged = unstaged
        self.untracked = untracked
        self.additions = additions
        self.deletions = deletions
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubDiffFileSummary? {
        let path = HubJSON.trimmedStr(dict, "path")
        guard !path.isEmpty else { return nil }
        return HubDiffFileSummary(
            path: path,
            status: HubJSON.trimmedStr(dict, "status", default: "M"),
            staged: HubJSON.bool(dict, "staged"),
            unstaged: HubJSON.bool(dict, "unstaged"),
            untracked: HubJSON.bool(dict, "untracked"),
            additions: HubJSON.int(dict, "additions"),
            deletions: HubJSON.int(dict, "deletions")
        )
    }
}

public struct HubWorkspaceDiffPayload: Codable, Equatable, Sendable {
    public var isGitRepo: Bool
    public var cwd: String
    public var repoRoot: String
    public var branch: String
    public var upstream: String
    public var ahead: Int
    public var behind: Int
    public var clean: Bool
    public var worktrees: [String]
    public var files: [HubDiffFileSummary]
    public var diff: String
    public var truncated: Bool
    public var totalFiles: Int
    public var selectedFile: String
    public var fetchedAtMs: Double

    public init(
        isGitRepo: Bool = false,
        cwd: String = "",
        repoRoot: String = "",
        branch: String = "",
        upstream: String = "",
        ahead: Int = 0,
        behind: Int = 0,
        clean: Bool = true,
        worktrees: [String] = [],
        files: [HubDiffFileSummary] = [],
        diff: String = "",
        truncated: Bool = false,
        totalFiles: Int = 0,
        selectedFile: String = "",
        fetchedAtMs: Double = 0
    ) {
        self.isGitRepo = isGitRepo
        self.cwd = cwd
        self.repoRoot = repoRoot
        self.branch = branch
        self.upstream = upstream
        self.ahead = ahead
        self.behind = behind
        self.clean = clean
        self.worktrees = worktrees
        self.files = files
        self.diff = diff
        self.truncated = truncated
        self.totalFiles = totalFiles
        self.selectedFile = selectedFile
        self.fetchedAtMs = fetchedAtMs
    }

    public static func fromJSON(_ dict: [String: Any]) -> HubWorkspaceDiffPayload {
        let files = HubJSON.dictArray(dict, "files").compactMap(HubDiffFileSummary.fromJSON)
        var worktrees = HubJSON.strArray(dict, "worktrees")
        if worktrees.isEmpty, let wtDicts = dict["worktrees"] as? [[String: Any]] {
            worktrees = wtDicts.compactMap { HubJSON.optStr($0, "path", "branch") }
        }
        let totalFiles = HubJSON.int(dict, "totalFiles", default: files.count)
        return HubWorkspaceDiffPayload(
            isGitRepo: HubJSON.bool(dict, "isGitRepo", default: false),
            cwd: HubJSON.trimmedStr(dict, "cwd"),
            repoRoot: HubJSON.trimmedStr(dict, "repoRoot"),
            branch: HubJSON.trimmedStr(dict, "branch"),
            upstream: HubJSON.trimmedStr(dict, "upstream"),
            ahead: HubJSON.int(dict, "ahead"),
            behind: HubJSON.int(dict, "behind"),
            clean: HubJSON.bool(dict, "clean", default: totalFiles == 0),
            worktrees: worktrees,
            files: files,
            diff: HubJSON.str(dict, "diff"),
            truncated: HubJSON.bool(dict, "truncated"),
            totalFiles: totalFiles,
            selectedFile: HubJSON.trimmedStr(dict, "selectedFile"),
            fetchedAtMs: HubJSON.double(dict, "fetchedAtMs")
        )
    }
}

