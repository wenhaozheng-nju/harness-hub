import Foundation

public struct EndpointProbeResult: Identifiable, Equatable, Codable, Sendable {
    public var endpoint: HubEndpoint
    public var reachable: Bool
    public var statusCode: Int
    public var latencyMs: Int
    public var errorSummary: String?
    public var checkedAt: Date

    public var id: String { endpoint.id }

    public var effectiveScoreMs: Int {
        guard reachable else { return Int.max }
        return latencyMs + endpoint.kind.preferencePenaltyMs
    }

    public init(
        endpoint: HubEndpoint,
        reachable: Bool,
        statusCode: Int,
        latencyMs: Int,
        errorSummary: String? = nil,
        checkedAt: Date = Date()
    ) {
        self.endpoint = endpoint
        self.reachable = reachable
        self.statusCode = statusCode
        self.latencyMs = latencyMs
        self.errorSummary = errorSummary
        self.checkedAt = checkedAt
    }
}

public typealias HubEndpointProbeResult = EndpointProbeResult

public struct EndpointRaceReport: Equatable, Codable, Sendable {
    public var winner: EndpointProbeResult?
    public var results: [EndpointProbeResult]
    public var tailscale: TailscaleStatusSnapshot
    public var completedAt: Date

    public init(
        winner: EndpointProbeResult?,
        results: [EndpointProbeResult],
        tailscale: TailscaleStatusSnapshot,
        completedAt: Date = Date()
    ) {
        self.winner = winner
        self.results = results
        self.tailscale = tailscale
        self.completedAt = completedAt
    }
}

/// Selects the active endpoint without flapping across equally-usable private routes
/// (for example NAS LAN vs Mac LAN that proxy the same Hub backend).
public enum EndpointSelectionPolicy {
    public static func selectWinner(
        from report: EndpointRaceReport,
        currentEndpoint: HubEndpoint?,
        pinnedEndpointId: String?,
        forceIgnorePin: Bool,
        hasActiveConnection: Bool
    ) -> HubEndpoint? {
        if !forceIgnorePin,
           let pinnedId = pinnedEndpointId,
           let pinned = report.results.first(where: { $0.endpoint.id == pinnedId && $0.reachable }) {
            return pinned.endpoint
        }

        if !forceIgnorePin,
           hasActiveConnection,
           let current = currentEndpoint,
           current.enabled,
           let currentResult = report.results.first(where: {
               $0.endpoint.id == current.id
                   && $0.endpoint.baseURLString == current.baseURLString
                   && $0.reachable
           }) {
            // Upgrade from public HTTPS relay when a direct LAN/Tailscale private route becomes reachable.
            if current.kind == .publicHttps,
               let privateBest = report.results
                   .filter({ $0.reachable && ($0.endpoint.kind == .lanNas || $0.endpoint.kind == .tailscaleNas || $0.endpoint.kind == .lanMac) })
                   .min(by: { $0.effectiveScoreMs < $1.effectiveScoreMs }) {
                return privateBest.endpoint
            }
            return currentResult.endpoint
        }

        return report.winner?.endpoint ?? report.results.first(where: { $0.reachable })?.endpoint
    }
}

public actor EndpointRacer {
    private let session: URLSession
    private let timeoutInterval: TimeInterval

    public init(timeoutInterval: TimeInterval = 2.4, session: URLSession? = nil) {
        self.timeoutInterval = timeoutInterval
        if let session {
            self.session = session
        } else {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.timeoutIntervalForRequest = timeoutInterval
            cfg.timeoutIntervalForResource = timeoutInterval + 0.5
            cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
            cfg.waitsForConnectivity = false
            self.session = URLSession(configuration: cfg)
        }
    }

    public func probeSingle(_ endpoint: HubEndpoint) async -> EndpointProbeResult {
        await Self.performProbe(endpoint: endpoint, session: session, timeoutInterval: timeoutInterval)
    }

    public func raceAll(_ endpoints: [HubEndpoint], preferredEndpointId: String? = nil) async -> EndpointRaceReport {
        let tailscale = TailscaleDetector.inspectCurrentInterfaces()
        let activeList = endpoints.filter(\.enabled)
        guard !activeList.isEmpty else {
            return EndpointRaceReport(winner: nil, results: [], tailscale: tailscale)
        }

        let sessionRef = self.session
        let timeout = self.timeoutInterval
        let results = await withTaskGroup(of: EndpointProbeResult.self, returning: [EndpointProbeResult].self) { group in
            for ep in endpoints {
                group.addTask {
                    await Self.performProbe(endpoint: ep, session: sessionRef, timeoutInterval: timeout)
                }
            }
            var out: [EndpointProbeResult] = []
            for await item in group {
                out.append(item)
            }
            return out
        }

        let orderIndex = Dictionary(uniqueKeysWithValues: endpoints.enumerated().map { ($0.element.id, $0.offset) })
        let sortedByOriginal = results.sorted {
            (orderIndex[$0.endpoint.id] ?? 999) < (orderIndex[$1.endpoint.id] ?? 999)
        }

        let winner: EndpointProbeResult?
        if let preferredEndpointId,
           let preferred = sortedByOriginal.first(where: { $0.endpoint.id == preferredEndpointId && $0.reachable }) {
            winner = preferred
        } else {
            winner = sortedByOriginal
                .filter(\.reachable)
                .min { lhs, rhs in lhs.effectiveScoreMs < rhs.effectiveScoreMs }
        }

        return EndpointRaceReport(
            winner: winner,
            results: sortedByOriginal,
            tailscale: tailscale
        )
    }

    public nonisolated static func validateHealthResponse(
        statusCode: Int,
        data: Data,
        healthPath: String
    ) -> (ok: Bool, errorSummary: String?) {
        guard (200..<300).contains(statusCode) else {
            return (false, "HTTP \(statusCode)")
        }
        let path = healthPath.lowercased()
        let body = String(data: data.prefix(4096), encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        if path.hasSuffix("/api/auth/status") {
            guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  obj["authenticated"] is Bool
            else {
                return (false, "无效认证状态响应")
            }
            return (true, nil)
        }

        let lowerBody = body.lowercased()
        if lowerBody == "ok" || (lowerBody.hasPrefix("ok") && body.count <= 16) {
            return (true, nil)
        }

        if let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            if obj["authenticated"] is Bool {
                return (true, nil)
            }
            if let okFlag = obj["ok"] as? Bool {
                return okFlag ? (true, nil) : (false, (obj["error"] as? String) ?? "健康检查返回失败")
            }
            if let status = (obj["status"] as? String)?.lowercased(), status == "ok" || status == "healthy" {
                return (true, nil)
            }
        }

        return (false, "非预期健康响应")
    }

    private nonisolated static func performProbe(
        endpoint: HubEndpoint,
        session: URLSession,
        timeoutInterval: TimeInterval
    ) async -> EndpointProbeResult {
        guard endpoint.enabled else {
            return EndpointProbeResult(
                endpoint: endpoint,
                reachable: false,
                statusCode: 0,
                latencyMs: 0,
                errorSummary: "已禁用"
            )
        }
        guard let url = endpoint.healthURL else {
            return EndpointProbeResult(
                endpoint: endpoint,
                reachable: false,
                statusCode: 0,
                latencyMs: 0,
                errorSummary: "无效地址"
            )
        }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeoutInterval)
        req.httpMethod = "GET"
        req.setValue("HarnessHubIOS/2.0", forHTTPHeaderField: "User-Agent")

        let start = ContinuousClock.now
        do {
            let (data, response) = try await session.data(for: req)
            let elapsed = start.duration(to: ContinuousClock.now)
            let ms = max(1, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let verdict = validateHealthResponse(statusCode: code, data: data, healthPath: endpoint.healthPath)
            return EndpointProbeResult(
                endpoint: endpoint,
                reachable: verdict.ok,
                statusCode: code,
                latencyMs: ms,
                errorSummary: verdict.errorSummary
            )
        } catch {
            let elapsed = start.duration(to: ContinuousClock.now)
            let ms = max(1, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
            return EndpointProbeResult(
                endpoint: endpoint,
                reachable: false,
                statusCode: 0,
                latencyMs: ms,
                errorSummary: Self.compactError(error)
            )
        }
    }

    private nonisolated static func compactError(_ error: Error) -> String {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain {
            switch nsErr.code {
            case NSURLErrorTimedOut:
                return "连接超时"
            case NSURLErrorCannotConnectToHost:
                return "端口不可达"
            case NSURLErrorNotConnectedToInternet:
                return "无网络连接"
            case NSURLErrorCannotFindHost:
                return "DNS 解析失败"
            case NSURLErrorAppTransportSecurityRequiresSecureConnection:
                return "ATS 拦截明文 HTTP"
            default:
                return "网络错误 (\(nsErr.code))"
            }
        }
        return error.localizedDescription
    }
}
