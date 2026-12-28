import Darwin
import Foundation
import Network

public struct TailscaleStatusSnapshot: Equatable, Codable, Sendable {
    public var isTunnelActive: Bool
    public var tunnelInterface: String?
    public var tailscaleIPv4: String?
    public var localLANIPv4: String?
    public var checkedAt: Date

    public init(
        isTunnelActive: Bool,
        tunnelInterface: String? = nil,
        tailscaleIPv4: String? = nil,
        localLANIPv4: String? = nil,
        checkedAt: Date = Date()
    ) {
        self.isTunnelActive = isTunnelActive
        self.tunnelInterface = tunnelInterface
        self.tailscaleIPv4 = tailscaleIPv4
        self.localLANIPv4 = localLANIPv4
        self.checkedAt = checkedAt
    }

    public var summaryText: String {
        if isTunnelActive, let ip = tailscaleIPv4 {
            return "Tailscale 已连接 (\(ip))"
        }
        if let lan = localLANIPv4 {
            return "局域网 (\(lan)) · Tailscale 未启用"
        }
        return "未检测到局域网或 Tailscale 隧道"
    }
}

public enum TailscaleDetector {
    /// Tailscale uses RFC 6598 CGNAT range 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
    /// bound to a tunnel interface (`utun*` on iOS/macOS, `tailscale*` on Linux).
    public static func isTailscaleCGNATIPv4(_ ip: String) -> Bool {
        let octets = ip.split(separator: ".", omittingEmptySubsequences: false)
        guard octets.count == 4 else { return false }
        guard
            let a = UInt8(octets[0]),
            let b = UInt8(octets[1]),
            UInt8(octets[2]) != nil,
            UInt8(octets[3]) != nil
        else {
            return false
        }
        return a == 100 && (b >= 64 && b <= 127)
    }

    public static func isPrivateLANIPv4(_ ip: String) -> Bool {
        let octets = ip.split(separator: ".", omittingEmptySubsequences: false)
        guard octets.count == 4,
              let a = UInt8(octets[0]),
              let b = UInt8(octets[1]),
              UInt8(octets[2]) != nil,
              UInt8(octets[3]) != nil
        else {
            return false
        }
        if a == 192 && b == 168 { return true }
        if a == 10 { return true }
        if a == 172 && (16...31).contains(b) { return true }
        return false
    }

    public static func isTunnelInterfaceName(_ name: String) -> Bool {
        let lower = name.lowercased()
        return lower.hasPrefix("utun") || lower.hasPrefix("tailscale") || lower.hasPrefix("ipsec")
    }

    public static func evaluateInterfaces(_ entries: [(name: String, ipv4: String, isUp: Bool)]) -> TailscaleStatusSnapshot {
        var tunnelName: String?
        var tsIP: String?
        var lanIP: String?

        for entry in entries where entry.isUp {
            if isTunnelInterfaceName(entry.name) && isTailscaleCGNATIPv4(entry.ipv4) {
                tunnelName = entry.name
                tsIP = entry.ipv4
            } else if !isTunnelInterfaceName(entry.name) && entry.name != "lo0" && isPrivateLANIPv4(entry.ipv4) {
                if lanIP == nil || entry.ipv4.hasPrefix("192.168.") {
                    lanIP = entry.ipv4
                }
            }
        }

        return TailscaleStatusSnapshot(
            isTunnelActive: tsIP != nil,
            tunnelInterface: tunnelName,
            tailscaleIPv4: tsIP,
            localLANIPv4: lanIP
        )
    }

    public static func inspectCurrentInterfaces() -> TailscaleStatusSnapshot {
        var ifaddrPtr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddrPtr) == 0, let firstAddr = ifaddrPtr else {
            return TailscaleStatusSnapshot(isTunnelActive: false)
        }
        defer { freeifaddrs(firstAddr) }

        var collected: [(name: String, ipv4: String, isUp: Bool)] = []
        var cursor: UnsafeMutablePointer<ifaddrs>? = firstAddr
        while let current = cursor {
            let interface = current.pointee
            let flags = Int32(interface.ifa_flags)
            let isUp = (flags & IFF_UP) != 0 && (flags & IFF_LOOPBACK) == 0
            if let addr = interface.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) {
                let name = String(cString: interface.ifa_name)
                var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                let res = getnameinfo(
                    addr,
                    socklen_t(addr.pointee.sa_len),
                    &hostname,
                    socklen_t(hostname.count),
                    nil,
                    0,
                    NI_NUMERICHOST
                )
                if res == 0 {
                    let ip = hostname.withUnsafeBufferPointer { buf in
                        String(decoding: buf.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
                    }
                    if !ip.isEmpty {
                        collected.append((name: name, ipv4: ip, isUp: isUp))
                    }
                }
            }
            cursor = interface.ifa_next
        }
        return evaluateInterfaces(collected)
    }
}

public typealias NetworkInterfaceDetector = TailscaleDetector

/// Recreate-safe network path watcher with light debouncing so repeated start/stop cycles
/// and rapid Wi-Fi / Tailscale transitions never reuse a cancelled nw_path_monitor_t.
public final class NetworkPathWatcher: @unchecked Sendable {
    public struct InterfacePathFlags: Equatable, Sendable {
        public var usesWifi: Bool
        public var usesCellular: Bool
        public var usesWired: Bool
        public var usesOther: Bool

        public init(
            usesWifi: Bool = false,
            usesCellular: Bool = false,
            usesWired: Bool = false,
            usesOther: Bool = false
        ) {
            self.usesWifi = usesWifi
            self.usesCellular = usesCellular
            self.usesWired = usesWired
            self.usesOther = usesOther
        }

        public var signaturePart: String {
            var parts: [String] = []
            if usesWifi { parts.append("wifi") }
            if usesCellular { parts.append("cellular") }
            if usesWired { parts.append("wired") }
            if usesOther { parts.append("other") }
            return parts.isEmpty ? "none" : parts.joined(separator: ",")
        }
    }

    public static func pathSignature(
        isSatisfied: Bool,
        interfaces: InterfacePathFlags,
        snapshot: TailscaleStatusSnapshot
    ) -> String {
        [
            isSatisfied ? "1" : "0",
            interfaces.signaturePart,
            snapshot.isTunnelActive ? "1" : "0",
            snapshot.tunnelInterface ?? "",
            snapshot.tailscaleIPv4 ?? "",
            snapshot.localLANIPv4 ?? "",
        ].joined(separator: "|")
    }

    private let queue = DispatchQueue(label: "io.harnesshub.ios.network-monitor")
    private let lock = NSLock()
    private let debounceInterval: TimeInterval
    private var monitor: nw_path_monitor_t?
    private var pendingWork: DispatchWorkItem?
    private var onUpdate: (@Sendable (Bool, TailscaleStatusSnapshot) -> Void)?
    private var lastSignature: String?
    private var suppressNextEmission: Bool = false

    public init(debounceInterval: TimeInterval = 0.25) {
        self.debounceInterval = max(0, debounceInterval)
    }

    deinit {
        stop()
    }

    public func start(
        emitInitial: Bool = true,
        onUpdate: @escaping @Sendable (Bool, TailscaleStatusSnapshot) -> Void
    ) {
        stop()
        let freshMonitor = nw_path_monitor_create()
        lock.lock()
        self.onUpdate = onUpdate
        self.monitor = freshMonitor
        self.lastSignature = nil
        self.suppressNextEmission = !emitInitial
        lock.unlock()

        nw_path_monitor_set_queue(freshMonitor, queue)
        nw_path_monitor_set_update_handler(freshMonitor) { [weak self] path in
            guard let self else { return }
            let isSatisfied = (nw_path_get_status(path) == nw_path_status_satisfied)
            let interfaces = InterfacePathFlags(
                usesWifi: nw_path_uses_interface_type(path, nw_interface_type_wifi),
                usesCellular: nw_path_uses_interface_type(path, nw_interface_type_cellular),
                usesWired: nw_path_uses_interface_type(path, nw_interface_type_wired),
                usesOther: nw_path_uses_interface_type(path, nw_interface_type_other)
            )
            self.scheduleEmission(isSatisfied: isSatisfied, interfaces: interfaces)
        }
        nw_path_monitor_start(freshMonitor)
    }

    public func stop() {
        lock.lock()
        let activeMonitor = monitor
        let work = pendingWork
        monitor = nil
        pendingWork = nil
        onUpdate = nil
        lastSignature = nil
        suppressNextEmission = false
        lock.unlock()

        work?.cancel()
        if let activeMonitor {
            nw_path_monitor_cancel(activeMonitor)
        }
    }

    private func scheduleEmission(isSatisfied: Bool, interfaces: InterfacePathFlags) {
        lock.lock()
        pendingWork?.cancel()
        if debounceInterval <= 0 {
            pendingWork = nil
            lock.unlock()
            emitIfChanged(isSatisfied: isSatisfied, interfaces: interfaces)
            return
        }
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.emitIfChanged(isSatisfied: isSatisfied, interfaces: interfaces)
        }
        pendingWork = item
        lock.unlock()
        queue.asyncAfter(deadline: .now() + debounceInterval, execute: item)
    }

    private func emitIfChanged(isSatisfied: Bool, interfaces: InterfacePathFlags) {
        let ts = TailscaleDetector.inspectCurrentInterfaces()
        let signature = Self.pathSignature(isSatisfied: isSatisfied, interfaces: interfaces, snapshot: ts)
        lock.lock()
        let latestCallback = self.onUpdate
        let shouldSuppress = self.suppressNextEmission
        self.suppressNextEmission = false
        let unchanged = (self.lastSignature == signature)
        self.lastSignature = signature
        lock.unlock()
        guard !shouldSuppress, !unchanged else { return }
        latestCallback?(isSatisfied, ts)
    }
}
