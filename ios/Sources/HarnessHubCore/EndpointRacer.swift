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
        req.setValue("HarnessHubIOS/1.0", forHTTPHeaderField: "User-Agent")

        let start = ContinuousClock.now
        do {
            let (data, response) = try await session.data(for: req)
            let elapsed = start.duration(to: ContinuousClock.now)
            let ms = max(1, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let body = String(data: data.prefix(128), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let ok = (200..<300).contains(code) && (body.isEmpty || body.lowercased().contains("ok") || body.hasPrefix("{"))
            return EndpointProbeResult(
                endpoint: endpoint,
                reachable: ok,
                statusCode: code,
                latencyMs: ms,
                errorSummary: ok ? nil : "HTTP \(code)"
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

    public func raceAll(_ endpoints: [HubEndpoint]) async -> EndpointRaceReport {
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
                    let racer = EndpointRacer(timeoutInterval: timeout, session: sessionRef)
                    return await racer.probeSingle(ep)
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
        let winner = sortedByOriginal
            .filter(\.reachable)
            .min { lhs, rhs in lhs.effectiveScoreMs < rhs.effectiveScoreMs }

        return EndpointRaceReport(
            winner: winner,
            results: sortedByOriginal,
            tailscale: tailscale
        )
    }

    private static func compactError(_ error: Error) -> String {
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
