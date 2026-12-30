import Foundation

public enum HubVoiceEngineMode: String, CaseIterable, Identifiable, Codable, Sendable {
    case whisper = "whisper"
    case system = "system"

    public static let storageKey = "hh.voice.engine"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .whisper: return "Mac Whisper 高精度（推荐）"
        case .system: return "iOS 系统实时听写"
        }
    }

    public var shortLabel: String {
        switch self {
        case .whisper: return "Whisper"
        case .system: return "系统"
        }
    }
}

public enum HubVoiceLocale: String, CaseIterable, Identifiable, Codable, Sendable {
    case auto = "auto"
    case zhCN = "zh-CN"
    case enUS = "en-US"
    case zhHK = "zh-HK"

    public static let storageKey = "hh.voice.locale"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .auto: return "自动（中英混说）"
        case .zhCN: return "中文（普通话）"
        case .enUS: return "English (US)"
        case .zhHK: return "粤语（香港）"
        }
    }

    public var shortLabel: String {
        switch self {
        case .auto: return "自动"
        case .zhCN: return "中"
        case .enUS: return "EN"
        case .zhHK: return "粤"
        }
    }

    public var explicitLocaleIdentifier: String? {
        switch self {
        case .auto: return nil
        case .zhCN: return "zh-CN"
        case .enUS: return "en-US"
        case .zhHK: return "zh-HK"
        }
    }

    public func resolvedLocaleIdentifier(preferredLanguages: [String] = Locale.preferredLanguages) -> String {
        if let explicit = explicitLocaleIdentifier {
            return explicit
        }
        for raw in preferredLanguages {
            let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if normalized.isEmpty { continue }
            let lower = normalized.lowercased().replacingOccurrences(of: "_", with: "-")
            if lower.hasPrefix("zh-hk") || lower.hasPrefix("yue") {
                return "zh-HK"
            }
            if lower.hasPrefix("zh-tw") || lower.hasPrefix("zh-hant") {
                return "zh-TW"
            }
            if lower.hasPrefix("zh") {
                return "zh-CN"
            }
            if lower.hasPrefix("en") {
                return "en-US"
            }
            return normalized
        }
        return "zh-CN"
    }
}

public struct HubVoiceTranscribeResponse: Equatable, Sendable {
    public let text: String
    public let engine: String
    public let model: String
    public let language: String
    public let elapsedMs: Int

    public init(text: String, engine: String = "", model: String = "", language: String = "", elapsedMs: Int = 0) {
        self.text = text
        self.engine = engine
        self.model = model
        self.language = language
        self.elapsedMs = elapsedMs
    }

    public static func fromJSON(_ obj: [String: Any]) -> HubVoiceTranscribeResponse {
        HubVoiceTranscribeResponse(
            text: HubJSON.str(obj, "text").trimmingCharacters(in: .whitespacesAndNewlines),
            engine: HubJSON.str(obj, "engine"),
            model: HubJSON.str(obj, "model"),
            language: HubJSON.str(obj, "language"),
            elapsedMs: HubJSON.optInt(obj, "elapsedMs") ?? 0
        )
    }
}

public enum HubVoicePermissionStatus: String, Equatable, Sendable {
    case notDetermined
    case authorized
    case denied
    case restricted
}

public enum HubVoicePermissionResolution: Equatable, Sendable {
    case ready
    case needsRequest(speech: Bool, microphone: Bool)
    case denied(title: String, message: String, openSettings: Bool)

    public static func evaluateMicrophoneOnly(_ microphone: HubVoicePermissionStatus) -> HubVoicePermissionResolution {
        switch microphone {
        case .authorized:
            return .ready
        case .notDetermined:
            return .needsRequest(speech: false, microphone: true)
        case .restricted:
            return .denied(
                title: "系统限制麦克风访问",
                message: "当前设备的系统策略或屏幕使用时间限制了麦克风权限。",
                openSettings: false
            )
        case .denied:
            return .denied(
                title: "未开启麦克风权限",
                message: "请在 iOS 设置 → Harness Hub 中开启麦克风权限后再使用语音输入。",
                openSettings: true
            )
        }
    }

    public static func evaluate(
        speech: HubVoicePermissionStatus,
        microphone: HubVoicePermissionStatus
    ) -> HubVoicePermissionResolution {
        if speech == .restricted || microphone == .restricted {
            return .denied(
                title: "系统限制语音输入",
                message: "当前设备的系统策略或屏幕使用时间限制了语音识别或麦克风权限。",
                openSettings: false
            )
        }
        if microphone == .denied && speech == .denied {
            return .denied(
                title: "需要麦克风与语音识别权限",
                message: "请在 iOS 设置中允许 Harness Hub 访问麦克风与语音识别。",
                openSettings: true
            )
        }
        if microphone == .denied {
            return .denied(
                title: "未开启麦克风权限",
                message: "请在 iOS 设置 → Harness Hub 中开启麦克风权限后再使用语音输入。",
                openSettings: true
            )
        }
        if speech == .denied {
            return .denied(
                title: "未开启语音识别权限",
                message: "请在 iOS 设置 → Harness Hub 中开启语音识别权限后再使用语音输入。",
                openSettings: true
            )
        }
        let needSpeech = speech == .notDetermined
        let needMic = microphone == .notDetermined
        if needSpeech || needMic {
            return .needsRequest(speech: needSpeech, microphone: needMic)
        }
        return .ready
    }
}

public enum HubVoiceInputState: Equatable, Sendable {
    case idle
    case requestingPermission
    case listening
    case transcribing
    case finishing
    case error(String)

    public var isRecording: Bool {
        switch self {
        case .listening, .finishing:
            return true
        default:
            return false
        }
    }

    public var isTranscribing: Bool {
        self == .transcribing
    }

    public var isActive: Bool {
        switch self {
        case .requestingPermission, .listening, .transcribing, .finishing:
            return true
        default:
            return false
        }
    }

    public var errorMessage: String? {
        if case .error(let message) = self {
            return message
        }
        return nil
    }
}

public struct HubVoiceDraftComposer: Equatable, Sendable {
    public private(set) var baseText: String = ""
    public private(set) var committedSegments: [String] = []
    public private(set) var partialTranscript: String = ""

    public init() {}

    public mutating func begin(baseText: String) {
        self.baseText = baseText
        self.committedSegments = []
        self.partialTranscript = ""
    }

    @discardableResult
    public mutating func updateTranscript(_ raw: String, isFinal: Bool) -> String {
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if isFinal {
            if !cleaned.isEmpty {
                committedSegments.append(cleaned)
            }
            partialTranscript = ""
        } else {
            partialTranscript = cleaned
        }
        return composedText
    }

    public mutating func commitCurrentPartial() {
        let cleaned = partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleaned.isEmpty {
            committedSegments.append(cleaned)
        }
        partialTranscript = ""
    }

    @discardableResult
    public mutating func finish() -> String {
        commitCurrentPartial()
        return composedText
    }

    @discardableResult
    public mutating func cancel() -> String {
        let restored = baseText
        committedSegments = []
        partialTranscript = ""
        return restored
    }

    public var spokenText: String {
        var combined = ""
        for segment in committedSegments {
            combined = Self.join(base: combined, spoken: segment)
        }
        let partial = partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        if !partial.isEmpty {
            combined = Self.join(base: combined, spoken: partial)
        }
        return combined
    }

    public var hasSpokenContent: Bool {
        !spokenText.isEmpty
    }

    public var composedText: String {
        Self.join(base: baseText, spoken: spokenText)
    }

    public static func join(base: String, spoken: String) -> String {
        let cleanSpoken = spoken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanSpoken.isEmpty else { return base }
        guard !base.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return cleanSpoken }

        guard let lastScalar = base.unicodeScalars.last,
              let firstScalar = cleanSpoken.unicodeScalars.first else {
            return base + cleanSpoken
        }

        if CharacterSet.whitespacesAndNewlines.contains(lastScalar) {
            return base + cleanSpoken
        }
        if isLeadingPunctuation(firstScalar) {
            return base + cleanSpoken
        }
        if needsBoundarySpace(before: lastScalar, after: firstScalar) {
            return base + " " + cleanSpoken
        }
        return base + cleanSpoken
    }

    private static func isASCIIWordScalar(_ scalar: Unicode.Scalar) -> Bool {
        let v = scalar.value
        return (v >= 0x30 && v <= 0x39)
            || (v >= 0x41 && v <= 0x5A)
            || (v >= 0x61 && v <= 0x7A)
    }

    private static func isASCIITrailingPunctuation(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x2C, 0x2E, 0x3B, 0x3A, 0x21, 0x3F: // , . ; : ! ?
            return true
        default:
            return false
        }
    }

    private static func isLeadingPunctuation(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x2C, 0x2E, 0x3B, 0x3A, 0x21, 0x3F, 0x29, 0x5D, 0x7D,
             0x3001, 0x3002, 0xFF0C, 0xFF1B, 0xFF1A, 0xFF01, 0xFF1F, 0xFF09, 0x300B, 0x300D, 0x3011:
            return true
        default:
            return false
        }
    }

    private static func isCJKScalar(_ scalar: Unicode.Scalar) -> Bool {
        let v = scalar.value
        return (v >= 0x4E00 && v <= 0x9FFF)
            || (v >= 0x3400 && v <= 0x4DBF)
            || (v >= 0x3040 && v <= 0x30FF)
            || (v >= 0xAC00 && v <= 0xD7AF)
    }

    private static func needsBoundarySpace(before: Unicode.Scalar, after: Unicode.Scalar) -> Bool {
        if isASCIIWordScalar(before) && isASCIIWordScalar(after) {
            return true
        }
        if isASCIITrailingPunctuation(before) && (isASCIIWordScalar(after) || isCJKScalar(after)) {
            return true
        }
        if isASCIIWordScalar(before) && isCJKScalar(after) {
            return true
        }
        if isCJKScalar(before) && isASCIIWordScalar(after) {
            return true
        }
        return false
    }
}

public enum HubVoiceAudioMeter {
    public static func normalizedDecibels(_ decibels: Float) -> Float {
        guard decibels.isFinite else { return 0 }
        let minDb: Float = -54.0
        let maxDb: Float = -6.0
        let clamped = min(max(decibels, minDb), maxDb)
        return (clamped - minDb) / (maxDb - minDb)
    }

    public static func normalizedLevel(rms: Float) -> Float {
        guard rms.isFinite, rms > 0 else { return 0 }
        let decibels = 20.0 * log10(rms)
        return normalizedDecibels(decibels)
    }

    public static func smoothed(current: Float, target: Float) -> Float {
        let safeCurrent = current.isFinite ? min(max(current, 0), 1) : 0
        let safeTarget = target.isFinite ? min(max(target, 0), 1) : 0
        let factor: Float = safeTarget >= safeCurrent ? 0.55 : 0.25
        return min(max(safeCurrent + (safeTarget - safeCurrent) * factor, 0), 1)
    }

    public static func barHeights(level: Float, barCount: Int = 5, phase: Double = 0) -> [Double] {
        let count = max(1, barCount)
        let safeLevel = Double(level.isFinite ? min(max(level, 0), 1) : 0)
        return (0..<count).map { idx in
            let position = count == 1 ? 0.5 : Double(idx) / Double(count - 1)
            let envelope = 1.0 - abs(position - 0.5) * 0.9
            let wave = 0.85 + 0.15 * sin(phase + Double(idx) * 1.15)
            let height = 0.20 + safeLevel * 0.80 * envelope * wave
            return min(max(height, 0.18), 1.0)
        }
    }
}
