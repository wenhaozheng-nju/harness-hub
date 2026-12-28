#if os(iOS)
import BackgroundTasks
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit
import UserNotifications

public final class HarnessHubAppDelegate: NSObject, UIApplicationDelegate, @unchecked Sendable, UNUserNotificationCenterDelegate {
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

    private final class SingleCompletionFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var isDone = false

        func claim() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard !isDone else { return false }
            isDone = true
            return true
        }
    }

    private func handleBackgroundRefresh(_ task: BGAppRefreshTask) {
        Self.scheduleNextBackgroundRefresh()
        let completion = SingleCompletionFlag()
        let work = Task { @MainActor [weak self] in
            await self?.coordinator?.performBackgroundCheckOnce()
            if completion.claim() {
                task.setTaskCompleted(success: true)
            }
        }
        task.expirationHandler = {
            work.cancel()
            if completion.claim() {
                task.setTaskCompleted(success: false)
            }
        }
    }

    public static func scheduleNextBackgroundRefresh() {
        let req = BGAppRefreshTaskRequest(identifier: bgRefreshIdentifier)
        req.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(req)
    }

    nonisolated public func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }

    nonisolated public func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let hash = (response.notification.request.content.userInfo["hash"] as? String) ?? ""
        await MainActor.run {
            guard let coord = self.coordinator else { return }
            Task { @MainActor in
                await coord.handleDeepLinkHash(hash)
            }
        }
    }
}

@main
public struct HarnessHubIOSApp: App {
    @UIApplicationDelegateAdaptor(HarnessHubAppDelegate.self) private var appDelegate
    @State private var coordinator = AppCoordinator()
    @Environment(\.scenePhase) private var scenePhase

    public init() {}

    public var body: some Scene {
        WindowGroup {
            RootShellView(coordinator: coordinator)
                .task {
                    appDelegate.coordinator = coordinator
                    await coordinator.bootstrapOnLaunch()
                }
                .onChange(of: scenePhase) { _, newPhase in
                    switch newPhase {
                    case .active:
                        Task {
                            if !coordinator.isUnlocked {
                                await coordinator.bootstrapOnLaunch()
                            } else {
                                await coordinator.raceAndConnect()
                            }
                        }
                    case .background:
                        coordinator.stopForegroundSSE()
                        coordinator.lockIfBiometricRequired()
                        HarnessHubAppDelegate.scheduleNextBackgroundRefresh()
                        if coordinator.runningSessionCount > 0 {
                            startShortGraceWindowMonitor()
                        }
                    default:
                        break
                    }
                }
        }
    }

    private final class BackgroundTaskBox: @unchecked Sendable {
        private let lock = NSLock()
        private var identifier: UIBackgroundTaskIdentifier = .invalid

        func set(_ id: UIBackgroundTaskIdentifier) {
            lock.lock()
            identifier = id
            lock.unlock()
        }

        var isValid: Bool {
            lock.lock()
            defer { lock.unlock() }
            return identifier != .invalid
        }

        func take() -> UIBackgroundTaskIdentifier {
            lock.lock()
            let current = identifier
            identifier = .invalid
            lock.unlock()
            return current
        }
    }

    private func startShortGraceWindowMonitor() {
        let app = UIApplication.shared
        let box = BackgroundTaskBox()
        let endTask: @Sendable () -> Void = {
            let id = box.take()
            if id != .invalid {
                app.endBackgroundTask(id)
            }
        }
        let id = app.beginBackgroundTask(withName: "HarnessHubActiveTurnWatch") {
            endTask()
        }
        box.set(id)
        Task { @MainActor in
            for _ in 0..<2 {
                try? await Task.sleep(nanoseconds: 8_000_000_000)
                guard box.isValid else { return }
                await coordinator.performBackgroundCheckOnce()
            }
            endTask()
        }
    }
}

private struct HubTabRefreshIdentity: Equatable {
    let tab: HubMainTab
    let endpoint: HubEndpoint
    let eligible: Bool
}

public struct RootShellView: View {
    @ObservedObject var coordinator: AppCoordinator

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        let refreshIdentity = HubTabRefreshIdentity(
            tab: coordinator.selectedTab,
            endpoint: coordinator.activeEndpoint,
            eligible: coordinator.authenticated && !coordinator.isOfflineFallback
        )
        ZStack(alignment: .bottom) {
            HubTheme.canvas.ignoresSafeArea()

            if !coordinator.isUnlocked {
                VStack(spacing: 16) {
                    Image(systemName: "faceid")
                        .font(.system(size: 48))
                        .foregroundStyle(HubTheme.accent)
                    Text("Harness Hub 已锁定")
                        .font(.headline)
                        .foregroundStyle(HubTheme.textPrimary)
                    Button("使用 Face ID 解锁") {
                        Task { await coordinator.bootstrapOnLaunch() }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.accent)
                }
            } else {
                VStack(spacing: 0) {
                    if let banner = coordinator.lastErrorBanner {
                        HStack(spacing: 8) {
                            Image(systemName: "wifi.exclamationmark")
                                .foregroundStyle(HubTheme.warn)
                            Text(banner)
                                .font(.system(size: 12))
                                .foregroundStyle(HubTheme.textPrimary)
                                .lineLimit(2)
                            Spacer()
                            Button("离线库") { coordinator.showOfflineSheet = true }
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(HubTheme.accent)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(HubTheme.warn.opacity(0.15))
                    }

                    TabView(selection: $coordinator.selectedTab) {
                        SessionsTabRootView(coordinator: coordinator)
                            .tabItem {
                                Label(HubMainTab.sessions.title, systemImage: HubMainTab.sessions.systemImage)
                            }
                            .badge(coordinator.pendingInteractions.count)
                            .tag(HubMainTab.sessions)

                        NativeUnifiedAssistantView(coordinator: coordinator)
                            .tabItem {
                                Label(HubMainTab.assistant.title, systemImage: HubMainTab.assistant.systemImage)
                            }
                            .badge(coordinator.assistantAttentionCount)
                            .tag(HubMainTab.assistant)

                        RuntimeAndSubscriptionsView(coordinator: coordinator)
                            .tabItem {
                                Label(HubMainTab.runtime.title, systemImage: HubMainTab.runtime.systemImage)
                            }
                            .tag(HubMainTab.runtime)

                        SkillsAndModelsView(coordinator: coordinator)
                            .tabItem {
                                Label(HubMainTab.skills.title, systemImage: HubMainTab.skills.systemImage)
                            }
                            .tag(HubMainTab.skills)

                        KnowledgeBaseView(coordinator: coordinator)
                            .tabItem {
                                Label(HubMainTab.kb.title, systemImage: HubMainTab.kb.systemImage)
                            }
                            .tag(HubMainTab.kb)
                    }
                    .tint(HubTheme.accent)
                    .onChange(of: refreshIdentity.tab) { _, _ in
                        coordinator.triggerHaptic(.light)
                    }
                    .task(id: refreshIdentity) {
                        if refreshIdentity.eligible {
                            await coordinator.refreshTabIfStale(refreshIdentity.tab)
                        }
                    }
                }
            }

            if let toast = coordinator.toastMessage {
                HubToastBanner(message: toast, isError: coordinator.toastIsError)
                    .padding(.bottom, 64)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .zIndex(99)
            }
        }
        .preferredColorScheme(coordinator.appearanceMode.preferredColorScheme)
        .animation(.spring(response: 0.28, dampingFraction: 0.85), value: coordinator.toastMessage)
        .environment(\.hubOpenArtifact) { req in
            coordinator.presentArtifactPreview(req)
        }
        .environment(\.openURL, OpenURLAction { url in
            if coordinator.handleIncomingArtifactURL(url) {
                return .handled
            }
            return .systemAction
        })
        .sheet(item: $coordinator.activeArtifactPreview) { req in
            ArtifactPreviewSheet(coordinator: coordinator, request: req)
        }
        .sheet(isPresented: $coordinator.showLaunchpadSheet) {
            LaunchpadSheetView(coordinator: coordinator)
        }
        .sheet(isPresented: $coordinator.showControlSheet) {
            NativeControlCenterSheet(coordinator: coordinator)
        }
        .sheet(isPresented: $coordinator.showOfflineSheet) {
            OfflineSnapshotSheet(coordinator: coordinator)
                .hubArtifactPreviewHost(coordinator: coordinator)
        }
        .sheet(isPresented: $coordinator.showJumpPalette, onDismiss: {
            coordinator.presentPendingJumpSheetIfNeeded()
        }) {
            JumpPaletteSheet(coordinator: coordinator)
        }
        .sheet(isPresented: $coordinator.showActivityInbox) {
            ActivityInboxSheet(coordinator: coordinator)
        }
        .sheet(isPresented: $coordinator.showDiffSheet) {
            let cwd = coordinator.activeDetail?.session.cwd ?? ""
            if !cwd.isEmpty {
                WorkspaceGitDiffSheet(coordinator: coordinator, cwd: cwd)
            } else {
                NavigationStack {
                    ContentUnavailableView("当前会话未绑定本地代码目录", systemImage: "folder.badge.questionmark")
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("关闭") { coordinator.showDiffSheet = false }
                            }
                        }
                }
            }
        }
        .sheet(isPresented: $coordinator.showCrossHarnessSheet) {
            CrossHarnessSheetView(coordinator: coordinator)
                .hubArtifactPreviewHost(coordinator: coordinator)
        }
    }
}
#endif

