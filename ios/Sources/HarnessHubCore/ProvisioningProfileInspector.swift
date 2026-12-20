import Foundation

public enum ProvisioningUrgency: String, Codable, Equatable, Sendable {
    case healthy
    case renewSoon
    case critical
    case expired
    case unavailable
}

public struct ProvisioningProfileStatus: Codable, Equatable, Sendable {
    public var appIdName: String?
    public var teamName: String?
    public var teamIdentifier: String?
    public var uuid: String?
    public var creationDate: Date?
    public var expirationDate: Date?
    public var isFreePersonalCycle: Bool
    public var remainingSeconds: TimeInterval?
    public var urgency: ProvisioningUrgency

    public init(
        appIdName: String? = nil,
        teamName: String? = nil,
        teamIdentifier: String? = nil,
        uuid: String? = nil,
        creationDate: Date? = nil,
        expirationDate: Date? = nil,
        isFreePersonalCycle: Bool = false,
        remainingSeconds: TimeInterval? = nil,
        urgency: ProvisioningUrgency = .unavailable
    ) {
        self.appIdName = appIdName
        self.teamName = teamName
        self.teamIdentifier = teamIdentifier
        self.uuid = uuid
        self.creationDate = creationDate
        self.expirationDate = expirationDate
        self.isFreePersonalCycle = isFreePersonalCycle
        self.remainingSeconds = remainingSeconds
        self.urgency = urgency
    }

    public var badgeText: String {
        guard let rem = remainingSeconds else {
            return "模拟器 / 未嵌签"
        }
        if rem <= 0 {
            return "签名已过期"
        }
        let hours = Int(rem / 3600)
        if hours >= 48 {
            let days = Int((rem / 86400).rounded(.down))
            return "签余 \(days)天\(hours % 24)h"
        }
        return "签余 \(max(1, hours))h · 待续签"
    }

    public func reminderDates(now: Date = Date()) -> [(identifier: String, fireDate: Date, title: String, body: String)] {
        guard let exp = expirationDate, exp > now else { return [] }
        let candidates: [(offsetHours: Double, id: String, title: String, body: String)] = [
            (
                36,
                "io.harnesshub.ios.sign-36h",
                "Harness Hub 免费签名剩余 36 小时",
                "Mac 同局域网 Wi-Fi 下 Sideloadly 会自动无感续签，也可通过 SideStore 随时刷新签名。"
            ),
            (
                12,
                "io.harnesshub.ios.sign-12h",
                "Harness Hub 签名将在 12 小时后到期",
                "请在到期前保持手机与 Mac 同局域网自动续签，或打开 SideStore 一键刷新签名。"
            ),
        ]
        return candidates.compactMap { item in
            let fire = exp.addingTimeInterval(-item.offsetHours * 3600)
            guard fire > now.addingTimeInterval(60) else { return nil }
            return (item.id, fire, item.title, item.body)
        }
    }
}

public enum ProvisioningProfileInspector {
    public static func inspectMainBundle(now: Date = Date()) -> ProvisioningProfileStatus {
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url)
        else {
            return ProvisioningProfileStatus(urgency: .unavailable)
        }
        return parseMobileProvisionData(data, now: now)
    }

    /// Extracts the XML PropertyList embedded inside Apple's CMS-signed `.mobileprovision` container.
    public static func parseMobileProvisionData(_ data: Data, now: Date = Date()) -> ProvisioningProfileStatus {
        let startMarker = Data("<?xml".utf8)
        let endMarker = Data("</plist>".utf8)

        guard
            let startRange = data.range(of: startMarker),
            let endRange = data.range(of: endMarker, in: startRange.lowerBound..<data.endIndex)
        else {
            return ProvisioningProfileStatus(urgency: .unavailable)
        }

        let xmlSlice = data.subdata(in: startRange.lowerBound..<endRange.upperBound)
        guard
            let plist = try? PropertyListSerialization.propertyList(from: xmlSlice, options: [], format: nil) as? [String: Any]
        else {
            return ProvisioningProfileStatus(urgency: .unavailable)
        }

        let appIdName = plist["AppIDName"] as? String
        let teamName = plist["TeamName"] as? String
        let teamIds = plist["TeamIdentifier"] as? [String]
        let uuid = plist["UUID"] as? String
        let creation = plist["CreationDate"] as? Date
        let expiration = plist["ExpirationDate"] as? Date

        guard let exp = expiration else {
            return ProvisioningProfileStatus(
                appIdName: appIdName,
                teamName: teamName,
                teamIdentifier: teamIds?.first,
                uuid: uuid,
                creationDate: creation,
                urgency: .unavailable
            )
        }

        let totalWindow = creation.map { exp.timeIntervalSince($0) } ?? (7 * 86400)
        let isSevenDay = totalWindow <= (8.5 * 86400)
        let remaining = exp.timeIntervalSince(now)
        let urgency: ProvisioningUrgency
        if remaining <= 0 {
            urgency = .expired
        } else if remaining <= 12 * 3600 {
            urgency = .critical
        } else if remaining <= 48 * 3600 {
            urgency = .renewSoon
        } else {
            urgency = .healthy
        }

        return ProvisioningProfileStatus(
            appIdName: appIdName,
            teamName: teamName,
            teamIdentifier: teamIds?.first,
            uuid: uuid,
            creationDate: creation,
            expirationDate: exp,
            isFreePersonalCycle: isSevenDay,
            remainingSeconds: remaining,
            urgency: urgency
        )
    }
}
