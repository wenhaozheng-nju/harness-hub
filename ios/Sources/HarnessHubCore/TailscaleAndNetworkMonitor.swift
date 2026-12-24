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
    private let queue = DispatchQueue(label: "io.harnesshub.ios.network-monitor")
    private let lock = NSLock()
    private let debounceInterval: TimeInterval
    private var monitor: nw_path_monitor_t?
    private var pendingWork: DispatchWorkItem?
    private var onUpdate: (@Sendable (Bool, TailscaleStatusSnapshot) -> Void)?

    public init(debounceInterval: TimeInterval = 0.25) {
        self.debounceInterval = max(0, debounceInterval)
    }

    deinit {
        stop()
    }

    public func start(onUpdate: @escaping @Sendable (Bool, TailscaleStatusSnapshot) -> Void) {
        stop()
        let freshMonitor = nw_path_monitor_create()
        lock.lock()
        self.onUpdate = onUpdate
        self.monitor = freshMonitor
        lock.unlock()

        nw_path_monitor_set_queue(freshMonitor, queue)
        nw_path_monitor_set_update_handler(freshMonitor) { [weak self] path in
            guard let self else { return }
            let isSatisfied = (nw_path_get_status(path) == nw_path_status_satisfied)
            self.scheduleEmission(isSatisfied: isSatisfied)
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
        lock.unlock()

        work?.cancel()
        if let activeMonitor {
            nw_path_monitor_cancel(activeMonitor)
        }
    }

    private func scheduleEmission(isSatisfied: Bool) {
        lock.lock()
        pendingWork?.cancel()
        let callback = onUpdate
        if debounceInterval <= 0 {
            pendingWork = nil
            lock.unlock()
            let ts = TailscaleDetector.inspectCurrentInterfaces()
            callback?(isSatisfied, ts)
            return
        }
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let latestCallback = self.onUpdate
            self.lock.unlock()
            let ts = TailscaleDetector.inspectCurrentInterfaces()
            latestCallback?(isSatisfied, ts)
        }
        pendingWork = item
        lock.unlock()
        queue.asyncAfter(deadline: .now() + debounceInterval, execute: item)
    }
}
