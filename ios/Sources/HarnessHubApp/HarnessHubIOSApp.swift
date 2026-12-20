#if os(iOS)
import BackgroundTasks
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit
import UserNotifications

public final class HarnessHubAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    public static var bgRefreshIdentifier: String {
        if let ids = Bundle.main.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers") as? [String],
           let first = ids.first, !first.isEmpty {
            return first
        }
        return "io.harnesshub.ios.refresh"
    }
    weak var coordinator: AppCoordinator?

    public func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.bgRefreshIdentifier, using: nil) { [weak self] task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            self?.handleBackgroundRefresh(refreshTask)
        }
        return true
    }

    private func handleBackgroundRefresh(_ task: BGAppRefreshTask) {
        Self.scheduleNextBackgroundRefresh()
        let work = Task { @MainActor [weak self] in
            await self?.coordinator?.performBackgroundCheckOnce()
            task.setTaskCompleted(success: true)
        }
        task.expirationHandler = {
            work.cancel()
            task.setTaskCompleted(success: false)
        }
    }

    public static func scheduleNextBackgroundRefresh() {
        let req = BGAppRefreshTaskRequest(identifier: bgRefreshIdentifier)
        req.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(req)
    }

    public func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }

    public func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let hash = (info["hash"] as? String) ?? ""
        Task { @MainActor [weak self] in
            await self?.coordinator?.handleDeepLinkHash(hash)
            completionHandler()
        }
    }
}

@main
public struct HarnessHubIOSApp: App {
    @UIApplicationDelegateAdaptor(HarnessHubAppDelegate.self) private var appDelegate
    @StateObject private var coordinator = AppCoordinator()
    @Environment(\.scenePhase) private var scenePhase

    public init() {}

    public var body: some Scene {
        WindowGroup {
            RootShellView(coordinator: coordinator)
                .preferredColorScheme(.dark)
                .task {
                    appDelegate.coordinator = coordinator
                    await coordinator.bootstrapOnLaunch()
                }
                .onChange(of: scenePhase) { _, newPhase in
                    switch newPhase {
                    case .active:
                        Task {
                            await coordinator.raceAndConnect(preserveCurrentRoute: true)
                        }
                    case .background:
                        coordinator.stopForegroundSSE()
                        HarnessHubAppDelegate.scheduleNextBackgroundRefresh()
                        startShortGraceWindowMonitor()
                    default:
                        break
                    }
                }
        }
    }

    private func startShortGraceWindowMonitor() {
        var bgTask: UIBackgroundTaskIdentifier = .invalid
        bgTask = UIApplication.shared.beginBackgroundTask(withName: "HarnessHubActiveTurnWatch") {
            UIApplication.shared.endBackgroundTask(bgTask)
            bgTask = .invalid
        }
        Task { @MainActor in
            for _ in 0..<3 {
                try? await Task.sleep(nanoseconds: 8_000_000_000)
                await coordinator.performBackgroundCheckOnce()
            }
            if bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(bgTask)
            }
        }
    }
}

public struct RootShellView: View {
    @ObservedObject var coordinator: AppCoordinator

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        ZStack {
            Color(red: 0.035, green: 0.043, blue: 0.063).ignoresSafeArea()

            if !coordinator.isUnlocked {
                VStack(spacing: 16) {
                    Image(systemName: "faceid")
                        .font(.system(size: 46))
                        .foregroundStyle(.cyan)
                    Text("Harness Hub 已锁定")
                        .font(.headline)
                    Button("使用 Face ID 解锁") {
                        Task { await coordinator.bootstrapOnLaunch() }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.cyan)
                }
            } else {
                VStack(spacing: 0) {
                    topNativeBar
                    if let banner = coordinator.lastErrorBanner {
                        HStack(spacing: 8) {
                            Image(systemName: "wifi.exclamationmark")
                                .foregroundStyle(.orange)
                            Text(banner)
                                .font(.system(size: 12))
                                .foregroundStyle(Color(white: 0.90))
                                .lineLimit(2)
                            Spacer()
                            Button("离线库") { coordinator.showOfflineSheet = true }
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(.cyan)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(Color.orange.opacity(0.14))
                    }

                    switch coordinator.displayMode {
                    case .nativeChat:
                        NativeSessionConsoleView(coordinator: coordinator)
                    case .unifiedAssistant:
                        NativeUnifiedAssistantView(coordinator: coordinator)
                    case .webStudio:
                        WebWorkbenchView(coordinator: coordinator)
                            .ignoresSafeArea(edges: .bottom)
                    }
                }
            }
        }
        .sheet(isPresented: $coordinator.showControlSheet) {
            NativeControlCenterSheet(coordinator: coordinator)
        }
        .sheet(isPresented: $coordinator.showOfflineSheet) {
            OfflineSnapshotSheet(coordinator: coordinator)
        }
    }

    private var topNativeBar: some View {
        HStack(spacing: 8) {
            Picker("模式", selection: $coordinator.displayMode) {
                ForEach(WorkbenchDisplayMode.allCases) { mode in
                    Text(mode.rawValue).tag(mode)
                }
            }
            .pickerStyle(.segmented)
            .frame(maxWidth: 214)

            Spacer(minLength: 4)

            Button {
                coordinator.triggerHaptic(.light)
                coordinator.showControlSheet = true
            } label: {
                HStack(spacing: 5) {
                    Circle()
                        .fill(statusDotColor)
                        .frame(width: 7, height: 7)
                    Text(statusCapsuleText)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Capsule().fill(Color.white.opacity(0.09)))
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(Color(red: 0.035, green: 0.043, blue: 0.063))
    }

    private var statusDotColor: Color {
        if coordinator.isOfflineFallback { return .orange }
        if !coordinator.authenticated { return .yellow }
        return .green
    }

    private var statusCapsuleText: String {
        if coordinator.isOfflineFallback {
            return "离线快照 · \(coordinator.provisioningStatus.badgeText)"
        }
        if !coordinator.authenticated {
            return "\(coordinator.activeEndpoint.kind.badgeTitle) · 待登录"
        }
        let latency = coordinator.probeResults.first { $0.endpoint.id == coordinator.activeEndpoint.id }?.latencyMs
        let latPart = latency.map { " \($0)ms" } ?? ""
        return "\(coordinator.activeEndpoint.kind.badgeTitle)\(latPart)"
    }
}
#endif
