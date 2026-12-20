import Foundation
import LocalAuthentication
import Security

public struct HubStoredCredentials: Codable, Equatable, Sendable {
    public var username: String
    public var password: String
    public var biometricLockEnabled: Bool

    public init(username: String, password: String, biometricLockEnabled: Bool = false) {
        self.username = username
        self.password = password
        self.biometricLockEnabled = biometricLockEnabled
    }
}

public struct HubLoginResult: Sendable {
    public var authenticated: Bool
    public var username: String?
    public var sessionCookie: HTTPCookie?
    public var errorMessage: String?

    public init(
        authenticated: Bool,
        username: String? = nil,
        sessionCookie: HTTPCookie? = nil,
        errorMessage: String? = nil
    ) {
        self.authenticated = authenticated
        self.username = username
        self.sessionCookie = sessionCookie
        self.errorMessage = errorMessage
    }
}

public final class KeychainAuthStore: Sendable {
    public let service: String
    public let account: String

    public init(
        service: String = "io.harnesshub.ios.auth",
        account: String = "nas-hub-credentials"
    ) {
        self.service = service
        self.account = account
    }

    public func saveCredentials(_ credentials: HubStoredCredentials) throws {
        let data = try JSONEncoder().encode(credentials)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)

        var insert = query
        insert[kSecValueData as String] = data
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(insert as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(
                domain: "KeychainAuthStore",
                code: Int(status),
                userInfo: [NSLocalizedDescriptionKey: "Keychain 写入失败 (\(status))"]
            )
        }
    }

    public func loadCredentials() -> HubStoredCredentials? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return try? JSONDecoder().decode(HubStoredCredentials.self, from: data)
    }

    public func deleteCredentials() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }

    public func authenticateBiometricsIfNeeded(reason: String = "解锁 Harness Hub 控制台") async -> Bool {
        guard let creds = loadCredentials(), creds.biometricLockEnabled else {
            return true
        }
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            return true
        }
        return await withCheckedContinuation { continuation in
            context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
                continuation.resume(returning: ok)
            }
        }
    }

    /// Logs in against any NAS / Tailscale / HTTPS Harness Hub endpoint and returns the
    /// `harness_hub_session` cookie so both native URLSession and WKWebView stay signed in
    /// across origin switches without re-typing passwords.
    public func login(endpoint: HubEndpoint, credentials: HubStoredCredentials, session: URLSession = .shared) async -> HubLoginResult {
        guard let baseURL = endpoint.baseURL else {
            return HubLoginResult(authenticated: false, errorMessage: "无效服务器地址")
        }
        let loginURL = baseURL.appendingPathComponent("api/auth/login")
        var req = URLRequest(url: loginURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6.0)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload = [
            "username": credentials.username,
            "password": credentials.password,
        ]
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)

        do {
            let (data, response) = try await session.data(for: req)
            guard let http = response as? HTTPURLResponse else {
                return HubLoginResult(authenticated: false, errorMessage: "非 HTTP 响应")
            }
            var headerFields: [String: String] = [:]
            for (k, v) in http.allHeaderFields {
                if let ks = k as? String, let vs = v as? String {
                    headerFields[ks] = vs
                }
            }
            let cookies = HTTPCookie.cookies(withResponseHeaderFields: headerFields, for: baseURL)
            let hubCookie = cookies.first { $0.name == "harness_hub_session" }
            if let hubCookie {
                HTTPCookieStorage.shared.setCookie(hubCookie)
            }

            if http.statusCode == 200 {
                let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                let user = json?["username"] as? String ?? credentials.username
                return HubLoginResult(authenticated: true, username: user, sessionCookie: hubCookie)
            }
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let errText = json?["error"] as? String ?? "HTTP \(http.statusCode)"
            return HubLoginResult(authenticated: false, errorMessage: errText)
        } catch {
            return HubLoginResult(authenticated: false, errorMessage: error.localizedDescription)
        }
    }
}
