import Combine
import Foundation
import os
import SwiftUI
import UIKit

typealias SwiftUICatalystState<Value> = SwiftUI.State<Value>

private final class TabFixtureProtocol: URLProtocol, @unchecked Sendable {
    private struct State {
        var requests: [String: Int] = [:]
        var cancellations: [String: Int] = [:]
        var slow: Set<String> = []
        var failsOnce: Set<String> = []
    }

    private static let state = OSAllocatedUnfairLock(initialState: State())
    private let pendingResponse = OSAllocatedUnfairLock(initialState: true)

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    static func calls(_ path: String) -> Int { state.withLock { $0.requests[path, default: 0] } }
    static func cancelled(_ path: String) -> Int { state.withLock { $0.cancellations[path, default: 0] } }
    static func delay(_ path: String) { _ = state.withLock { $0.slow.insert(path) } }
    static func failNext(_ path: String) { _ = state.withLock { $0.failsOnce.insert(path) } }

    override func startLoading() {
        guard let url = request.url else { return }
        let path = url.path
        let (slow, fail) = Self.state.withLock { state in
            state.requests[path, default: 0] += 1
            return (state.slow.contains(path), state.failsOnce.remove(path) != nil)
        }
        let body = switch path {
        case "/api/sessions": #"{"sessions":[{"harness":"codex","id":"tab-fixture","title":"Tab fixture"}]}"#
        case "/api/sessions/codex/tab-fixture": #"{"session":{"harness":"codex","id":"tab-fixture","title":"Tab fixture"},"messages":[{"id":"prompt","role":"user","text":"Original input"}]}"#
        case "/api/assistant/state": #"{"threads":[{"id":"work","title":"Assistant fixture","status":"idle"}],"activeThread":{"id":"work","title":"Assistant fixture","turns":[]}}"#
        case "/api/overview": #"{"checkedAt":"2026-01-01T00:00:00Z"}"#
        case "/api/skills": #"{"skills":[{"folder":"tab-fixture-skill","name":"Tab fixture skill","status":"same"}]}"#
        case "/api/kb": #"{"totalEntries":1,"currentMd":"Native tab fixture"}"#
        default: "{}"
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(slow ? 5_000 : 70)) { [weak self] in
            guard let self, self.takePendingResponse() else { return }
            let response = HTTPURLResponse(url: url, statusCode: fail ? 500 : 200, httpVersion: "HTTP/1.1",
                                           headerFields: ["Content-Type": "application/json"])!
            self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            self.client?.urlProtocol(self, didLoad: Data(body.utf8))
            self.client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {
        guard let path = request.url?.path, takePendingResponse() else { return }
        Self.state.withLock { $0.cancellations[path, default: 0] += 1 }
    }

    private func takePendingResponse() -> Bool {
        pendingResponse.withLock { pending in
            guard pending else { return false }
            pending = false
            return true
        }
    }
}

@main
final class NativeTabTestApp: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = NativeTabTestScene.self
        configuration.sceneClass = UIWindowScene.self
        return configuration
    }
}

final class NativeTabTestScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { exit(1) }
        let urlConfig = URLSessionConfiguration.ephemeral
        urlConfig.protocolClasses = [TabFixtureProtocol.self]
        let urlSession = URLSession(configuration: urlConfig)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let coordinator = AppCoordinator(apiClient: HubAPIClient(session: urlSession, sseSession: urlSession),
                                         snapshotStore: OfflineSnapshotStore(fileURL: directory.appendingPathComponent("snapshots.json")))
        coordinator.activeEndpoint = endpoint("initial")
        coordinator.authenticated = true
        coordinator.isUnlocked = true
        let controller = UIHostingController(rootView: RootShellView(coordinator: coordinator)
            .environment(\.horizontalSizeClass, .compact))
        let window = UIWindow(windowScene: scene)
        self.window = window
        window.rootViewController = controller
        window.makeKeyAndVisible()

        Task { @MainActor in
            let status = await run(coordinator: coordinator, controller: controller)
            self.window?.isHidden = true
            urlSession.invalidateAndCancel()
            try? FileManager.default.removeItem(at: directory)
            exit(status)
        }
    }

    private func endpoint(_ id: String) -> HubEndpoint {
        HubEndpoint(id: id, name: "Fixture", baseURLString: "https://\(id).fixture.test",
                    healthPath: "/api/bridge-health", kind: .custom)
    }

    private func tabController(_ controller: UIViewController) -> UITabBarController? {
        if let tabs = controller as? UITabBarController { return tabs }
        return controller.children.lazy.compactMap { self.tabController($0) }.first
    }

    private func select(_ tab: HubMainTab, using tabs: UITabBarController) -> Bool {
        if #available(macCatalyst 18, *), let item = tabs.tabs.first(where: { $0.title == tab.title }) {
            let previous = tabs.selectedTab
            guard tabs.delegate?.tabBarController?(tabs, shouldSelectTab: item) != false else { return false }
            tabs.selectedTab = item
            tabs.delegate?.tabBarController?(tabs, didSelectTab: item, previousTab: previous)
            return true
        }
        guard let index = HubMainTab.allCases.firstIndex(of: tab), let children = tabs.viewControllers,
              children.indices.contains(index) else { return false }
        let child = children[index]
        guard tabs.delegate?.tabBarController?(tabs, shouldSelect: child) != false else { return false }
        tabs.selectedViewController = child
        tabs.delegate?.tabBarController?(tabs, didSelect: child)
        return true
    }

    private func tabCount(_ tabs: UITabBarController?) -> Int {
        guard let tabs else { return 0 }
        if #available(macCatalyst 18, *), !tabs.tabs.isEmpty { return tabs.tabs.count }
        return tabs.viewControllers?.count ?? 0
    }

    private func waitFor(_ condition: () -> Bool, timeout: Duration = .seconds(2)) async -> Bool {
        let clock = ContinuousClock()
        let deadline = clock.now + timeout
        while !condition(), clock.now < deadline { try? await Task.sleep(for: .milliseconds(10)) }
        return condition()
    }

    private func run(coordinator: AppCoordinator, controller: UIViewController) async -> Int32 {
        guard await waitFor({ self.tabCount(self.tabController(controller)) == HubMainTab.allCases.count }),
              let tabs = tabController(controller) else {
            print("FAIL production shell did not mount its five native tabs (observed \(tabCount(tabController(controller))))")
            return 1
        }
        var failed = false
        func check(_ value: Bool, _ label: String) {
            print("\(value ? "PASS" : "FAIL") \(label)")
            failed = failed || !value
        }
        func tap(_ tab: HubMainTab) async -> Bool {
            guard select(tab, using: tabs) else { return false }
            return await waitFor { coordinator.selectedTab == tab }
        }

        let summary = HubSessionSummary(harness: "codex", sessionId: "tab-fixture", title: "Tab fixture")
        await coordinator.openSession(summary)
        coordinator.sessionComposerText = "会话中的未发送草稿"
        coordinator.assistantComposerText = "助手中的未发送草稿"

        var coldCounts: [Int] = []
        for (tab, path, loaded) in [
            (.assistant, "/api/assistant/state", { coordinator.assistantState.activeThread?.id == "work" }),
            (.runtime, "/api/overview", { coordinator.bridgeDiagnostics != nil && coordinator.subscriptionsSnapshot != nil && coordinator.overviewSnapshot != nil }),
            (.skills, "/api/skills", { coordinator.skillsSnapshot != nil }),
            (.kb, "/api/kb", { coordinator.kbSnapshot?.currentMd == "Native tab fixture" }),
        ] as [(HubMainTab, String, () -> Bool)] {
            check(await tap(tab), "Native tab controller can select \(tab.rawValue)")
            check(await waitFor(loaded), "\(tab.rawValue) displays a fetched snapshot")
            try? await Task.sleep(for: .milliseconds(220))
            let count = TabFixtureProtocol.calls(path)
            coldCounts.append(count)
            check(count == 1, "Cold \(tab.rawValue) started exactly one \(path) request (observed \(count))")
        }
        print("METRIC cold assistant/runtime/skills/kb requests \(coldCounts)")
        check(await tap(.sessions), "Return to the native Sessions tab")
        check(coordinator.sessionNavigationPath.map(\.id) == [summary.id] && coordinator.activeDetail?.messages.first?.text == "Original input",
              "Returning to Sessions keeps its navigation and transcript")
        check(coordinator.sessionComposerText == "会话中的未发送草稿" && coordinator.assistantComposerText == "助手中的未发送草稿",
              "Both drafts survive a pass through all five tabs")
        try? await Task.sleep(for: .milliseconds(300))

        let tracked = ["/api/sessions", "/api/assistant/state", "/api/overview", "/api/skills", "/api/kb"]
        let warmBefore = tracked.map(TabFixtureProtocol.calls)
        var coordinatorChanges = 0
        let subscription = coordinator.objectWillChange.sink { _ in coordinatorChanges += 1 }
        check(select(.assistant, using: tabs) && coordinator.selectedTab == .assistant && coordinatorChanges == 0,
              "A native selection updates its binding without publishing a whole-coordinator change (observed \(coordinatorChanges))")
        subscription.cancel()
        for tab in [HubMainTab.runtime, .skills, .kb, .sessions, .assistant, .runtime, .skills] {
            _ = await tap(tab)
            try? await Task.sleep(for: .milliseconds(25))
        }
        try? await Task.sleep(for: .milliseconds(300))
        let warmAfter = tracked.map(TabFixtureProtocol.calls)
        check(warmAfter == warmBefore, "Rapid warm revisits reuse loaded data (\(warmBefore) to \(warmAfter))")

        // A transport change refreshes the visible tab. Other tabs traversed before
        // the destination settles should not fetch. A request started on the old
        // selection should cancel promptly and must not paint the new tab later.
        let initialOverview = coordinator.overviewSnapshot
        coordinator.activeEndpoint = endpoint("slow")
        let traversedBefore = ["/api/assistant/state", "/api/skills", "/api/kb"].map(TabFixtureProtocol.calls)
        for tab in [HubMainTab.assistant, .skills, .kb] {
            _ = await tap(tab)
            try? await Task.sleep(for: .milliseconds(25))
        }
        TabFixtureProtocol.delay("/api/overview")
        let slowStart = TabFixtureProtocol.calls("/api/overview")
        check(await tap(.runtime), "Enter Runtime with a slow endpoint")
        check(await waitFor({ TabFixtureProtocol.calls("/api/overview") > slowStart }), "Slow Runtime request starts while selected")
        check(["/api/assistant/state", "/api/skills", "/api/kb"].map(TabFixtureProtocol.calls) == traversedBefore,
              "Crossing three stale tabs quickly only refreshes the settled destination")
        check(await tap(.sessions), "Sessions can become active while Runtime HTTP is unfinished")
        check(await waitFor({ TabFixtureProtocol.cancelled("/api/overview") > 0 }), "Leaving Runtime cancels its unfinished request")
        check(coordinator.overviewSnapshot == initialOverview && !coordinator.toastIsError,
              "Cancelled Runtime refresh preserves prior data and reports no error")
        check(coordinator.sessionNavigationPath.map(\.id) == [summary.id] && coordinator.sessionComposerText == "会话中的未发送草稿",
              "Slow-path switching preserves the open session and its in-progress draft")

        TabFixtureProtocol.failNext("/api/kb")
        let attempts = TabFixtureProtocol.calls("/api/kb")
        _ = await tap(.kb)
        let firstAttempt = await waitFor { TabFixtureProtocol.calls("/api/kb") == attempts + 1 && coordinator.toastIsError }
        check(firstAttempt, "A visible KB endpoint failure stays observable")
        _ = await tap(.skills)
        try? await Task.sleep(for: .milliseconds(45))
        _ = await tap(.kb)
        check(await waitFor({ TabFixtureProtocol.calls("/api/kb") == attempts + 2 && !coordinator.isLoadingKB }),
              "Immediately revisiting a failed tab retries instead of treating its data as fresh")

        return failed ? 1 : 0
    }
}
