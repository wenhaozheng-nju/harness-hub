import Foundation

public enum HubRouteKind: String, Codable, Sendable, CaseIterable, Hashable {
    case lanNas = "lan_nas"
    case tailscaleNas = "tailscale_nas"
    case lanMac = "lan_mac"
    case publicHttps = "public_https"
    case custom = "custom"

    public var badgeTitle: String {
        switch self {
        case .lanNas:
            return "LAN · NAS"
        case .tailscaleNas:
            return "Tailscale"
        case .lanMac:
            return "LAN · Mac"
        case .publicHttps:
            return "公网 HTTPS"
        case .custom:
            return "自定义"
        }
    }

    /// Lower penalty makes local / Tailscale private routes win ties over public relays.
    public var preferencePenaltyMs: Int {
        switch self {
        case .lanNas:
            return 0
        case .tailscaleNas:
            return 8
        case .lanMac:
            return 12
        case .custom:
            return 20
        case .publicHttps:
            return 120
        }
    }
}

public struct HubEndpoint: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var baseURLString: String
    public var healthPath: String
    public var kind: HubRouteKind
    public var enabled: Bool
    public var isBundledPreset: Bool

    public init(
        id: String,
        name: String,
        baseURLString: String,
        healthPath: String = "/healthz",
        kind: HubRouteKind = .custom,
        enabled: Bool = true,
        isBundledPreset: Bool = false
    ) {
        self.id = id
        self.name = name
        self.baseURLString = HubEndpoint.normalizeBaseURL(baseURLString)
        let trimmedHealth = healthPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedHealth.isEmpty {
            self.healthPath = "/healthz"
        } else {
            self.healthPath = trimmedHealth.hasPrefix("/") ? trimmedHealth : "/" + trimmedHealth
        }
        self.kind = kind
        self.enabled = enabled
        self.isBundledPreset = isBundledPreset
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, baseURLString, healthPath, kind, enabled, isBundledPreset
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let id = try c.decode(String.self, forKey: .id)
        let name = try c.decode(String.self, forKey: .name)
        let base = try c.decode(String.self, forKey: .baseURLString)
        let health = (try? c.decodeIfPresent(String.self, forKey: .healthPath)) ?? "/healthz"
        let kind = (try? c.decodeIfPresent(HubRouteKind.self, forKey: .kind)) ?? .custom
        let enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
        let bundled = (try? c.decodeIfPresent(Bool.self, forKey: .isBundledPreset)) ?? false
        self.init(
            id: id,
            name: name,
            baseURLString: base,
            healthPath: health,
            kind: kind,
            enabled: enabled,
            isBundledPreset: bundled
        )
    }

    public var isValidBaseURL: Bool {
        Self.validateBaseURL(baseURLString) != nil
    }

    public var baseURL: URL? {
        Self.validateBaseURL(baseURLString)
    }

    public var originString: String? {
        guard let url = baseURL, let scheme = url.scheme?.lowercased(), let host = url.host, !host.isEmpty else {
            return nil
        }
        let hostPart = host.contains(":") ? "[\(host)]" : host
        if let port = url.port {
            return "\(scheme)://\(hostPart):\(port)"
        }
        return "\(scheme)://\(hostPart)"
    }

    public var healthURL: URL? {
        guard let base = baseURL, var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let basePath = comps.path.hasSuffix("/") ? String(comps.path.dropLast()) : comps.path
        let suffix = healthPath.hasPrefix("/") ? healthPath : "/" + healthPath
        comps.path = basePath + suffix
        comps.query = nil
        comps.fragment = nil
        return comps.url
    }

    public static func normalizeBaseURL(_ raw: String) -> String {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let validated = validateBaseURL(trimmed) {
            var text = validated.absoluteString
            while text.hasSuffix("/") {
                text.removeLast()
            }
            return text
        }
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        return trimmed
    }

    /// Strictly validates an HTTP/HTTPS endpoint base URL with a non-empty host.
    public static func validateBaseURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) != nil {
            return nil
        }
        guard var comps = URLComponents(string: trimmed) else { return nil }
        guard let scheme = comps.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return nil
        }
        guard let host = comps.host?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty else {
            return nil
        }
        if let port = comps.port, !(1...65535).contains(port) {
            return nil
        }
        comps.scheme = scheme
        comps.query = nil
        comps.fragment = nil
        while comps.path.hasSuffix("/") {
            comps.path.removeLast()
        }
        return comps.url
    }

    public static var defaultEndpoints: [HubEndpoint] {
        if let bundlePresets = loadBundlePresetEndpoints(), !bundlePresets.isEmpty {
            return bundlePresets
        }
        return fallbackTemplateEndpoints
    }

    public static func loadBundlePresetEndpoints(bundle: Bundle = .main) -> [HubEndpoint]? {
        guard let rawList = bundle.object(forInfoDictionaryKey: "HarnessHubPresetEndpoints") as? [[String: Any]],
              !rawList.isEmpty
        else {
            return nil
        }
        let parsed = parsePresetDictionaries(rawList)
        return parsed.isEmpty ? nil : parsed
    }

    public static func parsePresetDictionaries(_ rawList: [[String: Any]]) -> [HubEndpoint] {
        rawList.compactMap { item in
            let urlRaw = (item["url"] as? String) ?? (item["baseURL"] as? String)
            guard
                let id = item["id"] as? String, !id.isEmpty,
                let name = item["name"] as? String, !name.isEmpty,
                let url = urlRaw, !url.isEmpty
            else {
                return nil
            }
            guard validateBaseURL(url) != nil else { return nil }
            let health = (item["healthPath"] as? String) ?? "/healthz"
            let rawKind = (item["kind"] as? String) ?? "custom"
            let kind: HubRouteKind
            switch rawKind {
            case "lan_nas", "lanNas":
                kind = .lanNas
            case "tailscale_nas", "tailscaleNas", "tailscale":
                kind = .tailscaleNas
            case "lan_mac", "lanMac":
                kind = .lanMac
            case "public_https", "publicHttps":
                kind = .publicHttps
            default:
                kind = HubRouteKind(rawValue: rawKind) ?? .custom
            }
            let enabled = (item["enabled"] as? Bool) ?? true
            return HubEndpoint(
                id: id,
                name: name,
                baseURLString: url,
                healthPath: health,
                kind: kind,
                enabled: enabled,
                isBundledPreset: true
            )
        }
    }

    public static let fallbackTemplateEndpoints: [HubEndpoint] = [
        HubEndpoint(
            id: "lan-nas",
            name: "局域网 · NAS 网关",
            baseURLString: "http://nas.local:18788",
            healthPath: "/api/bridge-health",
            kind: .lanNas,
            enabled: true,
            isBundledPreset: true
        ),
        HubEndpoint(
            id: "tailscale-nas",
            name: "Tailscale · 异地组网直连",
            baseURLString: "http://100.64.0.10:18788",
            healthPath: "/api/bridge-health",
            kind: .tailscaleNas,
            enabled: true,
            isBundledPreset: true
        ),
    ]
}

/// Pure native top-level & deep-link navigation destinations for Harness Hub iOS v2.0.
public enum HubNativeDestination: Hashable, Sendable, Codable {
    case sessions
    case session(harness: String, sessionId: String)
    case launchpad(harness: String?)
    case assistant(threadId: String?)
    case runtime
    case skills
    case kb

    public var hashString: String {
        HubDeepLinkParser.formatHash(self)
    }
}

public enum HubDeepLinkParser {
    private static let pathAllowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))

    public static func parse(hash: String) -> HubNativeDestination {
        var cleaned = hash.trimmingCharacters(in: .whitespacesAndNewlines)
        if let hashIndex = cleaned.firstIndex(of: "#") {
            cleaned = String(cleaned[cleaned.index(after: hashIndex)...])
        }
        if cleaned.hasPrefix("/") {
            cleaned = String(cleaned.dropFirst())
        }
        if let qIdx = cleaned.firstIndex(of: "?") {
            cleaned = String(cleaned[..<qIdx])
        }
        let rawParts = cleaned
            .split(separator: "/")
            .map { String($0).removingPercentEncoding ?? String($0) }
            .filter { !$0.isEmpty }
        guard let head = rawParts.first?.lowercased() else {
            return .sessions
        }
        switch head {
        case "session":
            if rawParts.count >= 3 {
                let harness = rawParts[1].lowercased()
                let sessionId = rawParts.dropFirst(2).joined(separator: "/")
                if !harness.isEmpty && !sessionId.isEmpty {
                    return .session(harness: harness, sessionId: sessionId)
                }
            }
            return .sessions
        case "sessions":
            return .sessions
        case "launchpad":
            let h = rawParts.count >= 2 ? rawParts[1].lowercased() : nil
            return .launchpad(harness: (h?.isEmpty == false) ? h : nil)
        case "assistant":
            let tid = rawParts.count >= 2 ? rawParts.dropFirst().joined(separator: "/") : nil
            return .assistant(threadId: (tid?.isEmpty == false) ? tid : nil)
        case "runtime", "overview", "subscriptions":
            return .runtime
        case "skills":
            return .skills
        case "kb", "memory", "sim":
            return .kb
        default:
            return .sessions
        }
    }

    public static func parse(url: URL) -> HubNativeDestination {
        if let fragment = url.fragment, !fragment.isEmpty {
            return parse(hash: fragment)
        }
        return parse(hash: url.path)
    }

    public static func formatHash(_ destination: HubNativeDestination) -> String {
        switch destination {
        case .sessions:
            return "#/sessions"
        case let .session(harness, sessionId):
            let h = encodeSegment(harness)
            let s = encodeSegment(sessionId)
            return "#/session/\(h)/\(s)"
        case let .launchpad(harness):
            if let harness, !harness.isEmpty {
                return "#/launchpad/\(encodeSegment(harness))"
            }
            return "#/launchpad"
        case let .assistant(threadId):
            if let threadId, !threadId.isEmpty {
                return "#/assistant/\(encodeSegment(threadId))"
            }
            return "#/assistant"
        case .runtime:
            return "#/runtime"
        case .skills:
            return "#/skills"
        case .kb:
            return "#/kb"
        }
    }

    private static func encodeSegment(_ raw: String) -> String {
        raw.addingPercentEncoding(withAllowedCharacters: pathAllowed) ?? raw
    }
}

/// Lightweight native deep-link & hash helper (preserves route format for notifications and cross-endpoint switches).
public enum HubRoutePreserver {
    private static let allowedViews: Set<String> = [
        "sessions", "launchpad", "assistant", "runtime", "skills", "kb"
    ]

    public static func parse(hash: String) -> HubNativeDestination {
        HubDeepLinkParser.parse(hash: hash)
    }

    public static func parse(url: URL) -> HubNativeDestination {
        HubDeepLinkParser.parse(url: url)
    }

    public static func formatHash(_ destination: HubNativeDestination) -> String {
        HubDeepLinkParser.formatHash(destination)
    }

    /// Preserves Harness Hub hash navigation (e.g. #/session/codex/abc, #/assistant/t1, #/kb)
    /// when switching across LAN / Tailscale / HTTPS endpoints.
    public static func buildTargetURL(baseURLString: String, preservingFrom currentURL: URL?) -> URL? {
        guard let validBase = HubEndpoint.validateBaseURL(baseURLString) else { return nil }
        let normalizedBase = HubEndpoint.normalizeBaseURL(validBase.absoluteString)
        let fragment = extractSafeFragment(from: currentURL)
        if let fragment, !fragment.isEmpty {
            return URL(string: "\(normalizedBase)/#\(fragment)")
        }
        return URL(string: "\(normalizedBase)/")
    }

    public static func buildSessionDeepLink(baseURLString: String, harness: String, sessionId: String) -> URL? {
        guard let validBase = HubEndpoint.validateBaseURL(baseURLString), !harness.isEmpty, !sessionId.isEmpty else {
            return nil
        }
        let normalizedBase = HubEndpoint.normalizeBaseURL(validBase.absoluteString)
        let hash = HubDeepLinkParser.formatHash(.session(harness: harness, sessionId: sessionId))
        return URL(string: "\(normalizedBase)/\(hash)")
    }

    public static func extractSafeFragment(from url: URL?) -> String? {
        guard let rawFragment = url?.fragment, !rawFragment.isEmpty else { return nil }
        let trimmed = rawFragment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let clean = trimmed.hasPrefix("/") ? trimmed : "/" + trimmed
        let parts = clean.split(separator: "/").map(String.init)
        guard let head = parts.first?.lowercased() else { return nil }
        if head == "session", parts.count >= 3 {
            return clean
        }
        if head == "assistant", parts.count >= 2 {
            return clean
        }
        if allowedViews.contains(head) {
            return "/" + head
        }
        return nil
    }
}

public struct HubEndpointConfigState: Codable, Equatable, Sendable {
    public var endpoints: [HubEndpoint]
    public var pinnedEndpointId: String?
    public var lastBundledPresets: [String: HubEndpoint]

    public init(
        endpoints: [HubEndpoint] = [],
        pinnedEndpointId: String? = nil,
        lastBundledPresets: [String: HubEndpoint] = [:]
    ) {
        self.endpoints = endpoints
        self.pinnedEndpointId = pinnedEndpointId
        self.lastBundledPresets = lastBundledPresets
    }
}

/// Persists endpoint configurations and seamlessly refreshes unmodified Info.plist presets
/// whenever a rebuilt IPA ships updated preset URLs or health paths.
public struct HubEndpointConfigStore: Sendable {
    public let storageKey: String
    public let legacyEndpointsKey: String

    public init(
        storageKey: String = "io.harnesshub.ios.endpoint-config.v2",
        legacyEndpointsKey: String = "io.harnesshub.ios.endpoints.v1"
    ) {
        self.storageKey = storageKey
        self.legacyEndpointsKey = legacyEndpointsKey
    }

    public static func merge(
        persisted: HubEndpointConfigState?,
        bundledPresets: [HubEndpoint]
    ) -> HubEndpointConfigState {
        let normalizedBundled = bundledPresets.map { ep -> HubEndpoint in
            var copy = ep
            copy.isBundledPreset = true
            return copy
        }
        let bundledMap = Dictionary(uniqueKeysWithValues: normalizedBundled.map { ($0.id, $0) })

        guard let persisted, !persisted.endpoints.isEmpty else {
            return HubEndpointConfigState(
                endpoints: normalizedBundled,
                pinnedEndpointId: nil,
                lastBundledPresets: bundledMap
            )
        }

        var merged: [HubEndpoint] = []
        var seenIds = Set<String>()

        for preset in normalizedBundled {
            seenIds.insert(preset.id)
            if let existing = persisted.endpoints.first(where: { $0.id == preset.id }) {
                let previousBundled = persisted.lastBundledPresets[preset.id]
                let wasUnmodifiedPreset: Bool
                if let previousBundled {
                    wasUnmodifiedPreset =
                        existing.baseURLString == previousBundled.baseURLString &&
                        existing.healthPath == previousBundled.healthPath &&
                        existing.name == previousBundled.name &&
                        existing.kind == previousBundled.kind
                } else {
                    wasUnmodifiedPreset = true
                }
                if wasUnmodifiedPreset {
                    var refreshed = preset
                    refreshed.enabled = existing.enabled
                    merged.append(refreshed)
                } else {
                    merged.append(existing)
                }
            } else {
                merged.append(preset)
            }
        }

        for existing in persisted.endpoints where !seenIds.contains(existing.id) {
            if let prevBundled = persisted.lastBundledPresets[existing.id],
               existing.baseURLString == prevBundled.baseURLString &&
               existing.healthPath == prevBundled.healthPath &&
               existing.name == prevBundled.name {
                continue
            }
            if existing.isValidBaseURL {
                var custom = existing
                custom.isBundledPreset = false
                merged.append(custom)
                seenIds.insert(custom.id)
            }
        }

        let validPinned: String?
        if let pin = persisted.pinnedEndpointId, merged.contains(where: { $0.id == pin && $0.enabled }) {
            validPinned = pin
        } else {
            validPinned = nil
        }

        return HubEndpointConfigState(
            endpoints: merged,
            pinnedEndpointId: validPinned,
            lastBundledPresets: bundledMap
        )
    }

    public func load(
        userDefaults: UserDefaults = .standard,
        bundle: Bundle = .main
    ) -> HubEndpointConfigState {
        let bundled = HubEndpoint.loadBundlePresetEndpoints(bundle: bundle) ?? HubEndpoint.fallbackTemplateEndpoints
        var persisted: HubEndpointConfigState?
        if let data = userDefaults.data(forKey: storageKey),
           let decoded = try? JSONDecoder().decode(HubEndpointConfigState.self, from: data) {
            persisted = decoded
        } else if let legacyData = userDefaults.data(forKey: legacyEndpointsKey),
                  let legacyList = try? JSONDecoder().decode([HubEndpoint].self, from: legacyData) {
            persisted = HubEndpointConfigState(endpoints: legacyList)
        }
        let merged = Self.merge(persisted: persisted, bundledPresets: bundled)
        save(merged, userDefaults: userDefaults)
        return merged
    }

    public func save(_ state: HubEndpointConfigState, userDefaults: UserDefaults = .standard) {
        guard let data = try? JSONEncoder().encode(state) else { return }
        userDefaults.set(data, forKey: storageKey)
    }

    public func resetToBundledPresets(
        userDefaults: UserDefaults = .standard,
        bundle: Bundle = .main
    ) -> HubEndpointConfigState {
        let bundled = HubEndpoint.loadBundlePresetEndpoints(bundle: bundle) ?? HubEndpoint.fallbackTemplateEndpoints
        let state = Self.merge(persisted: nil, bundledPresets: bundled)
        save(state, userDefaults: userDefaults)
        return state
    }
}
