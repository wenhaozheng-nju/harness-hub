import Foundation

public enum HubRouteKind: String, Codable, Sendable, CaseIterable {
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

    /// Lower bonusms makes local / Tailscale private routes win ties over public relays.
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

public struct HubEndpoint: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var baseURLString: String
    public var healthPath: String
    public var kind: HubRouteKind
    public var enabled: Bool

    public init(
        id: String,
        name: String,
        baseURLString: String,
        healthPath: String = "/healthz",
        kind: HubRouteKind = .custom,
        enabled: Bool = true
    ) {
        self.id = id
        self.name = name
        self.baseURLString = HubEndpoint.normalizeBaseURL(baseURLString)
        self.healthPath = healthPath.hasPrefix("/") ? healthPath : "/" + healthPath
        self.kind = kind
        self.enabled = enabled
    }

    public var baseURL: URL? {
        URL(string: baseURLString)
    }

    public var healthURL: URL? {
        guard let base = URL(string: baseURLString) else { return nil }
        let cleanHealth = healthPath.hasPrefix("/") ? String(healthPath.dropFirst()) : healthPath
        return base.appendingPathComponent(cleanHealth)
    }

    public static func normalizeBaseURL(_ raw: String) -> String {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        return trimmed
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
                enabled: enabled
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
            enabled: true
        ),
        HubEndpoint(
            id: "tailscale-nas",
            name: "Tailscale · 异地组网直连",
            baseURLString: "http://100.64.0.10:18788",
            healthPath: "/api/bridge-health",
            kind: .tailscaleNas,
            enabled: true
        ),
    ]
}

public enum HubRoutePreserver {
    private static let allowedViews: Set<String> = [
        "launchpad", "assistant", "runtime", "skills", "kb"
    ]

    /// Preserves Harness Hub hash navigation (e.g. `#/session/codex/abc`, `#/assistant/t1`, `#/kb`)
    /// when switching across LAN / Tailscale / HTTPS endpoints.
    public static func buildTargetURL(baseURLString: String, preservingFrom currentURL: URL?) -> URL? {
        let normalizedBase = HubEndpoint.normalizeBaseURL(baseURLString)
        guard !normalizedBase.isEmpty else { return nil }
        let fragment = extractSafeFragment(from: currentURL)
        if let fragment, !fragment.isEmpty {
            return URL(string: "\(normalizedBase)/#\(fragment)")
        }
        return URL(string: "\(normalizedBase)/")
    }

    public static func buildSessionDeepLink(baseURLString: String, harness: String, sessionId: String) -> URL? {
        let normalizedBase = HubEndpoint.normalizeBaseURL(baseURLString)
        guard !normalizedBase.isEmpty, !harness.isEmpty, !sessionId.isEmpty else { return nil }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))
        guard
            let encHarness = harness.addingPercentEncoding(withAllowedCharacters: allowed),
            let encSession = sessionId.addingPercentEncoding(withAllowedCharacters: allowed)
        else {
            return nil
        }
        return URL(string: "\(normalizedBase)/#/session/\(encHarness)/\(encSession)")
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
