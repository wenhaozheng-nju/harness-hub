import SwiftUI
import UIKit

@main
final class TranscriptTestApp: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        configurationForConnecting session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = TranscriptTestScene.self
        configuration.sceneClass = UIWindowScene.self
        return configuration
    }
}

@MainActor
private final class TranscriptFixture: ObservableObject {
    @Published var id = "cold"
    @Published var count = 0
    @Published var width: CGFloat = 390
    @Published var jump: Int?
    var nearBottom: Bool?
    let activity = NativeTranscriptScrollActivity()
}

private final class GestureScrollView: UIScrollView {
    var simulatesDragging = false
    var simulatesDecelerating = false
    override var isDragging: Bool { simulatesDragging }
    override var isDecelerating: Bool { simulatesDecelerating }
}

private struct FixtureRow: UIViewRepresentable {
    let label: String

    func makeUIView(context: Context) -> UILabel {
        let row = UILabel()
        row.backgroundColor = .systemIndigo
        row.textColor = .white
        return row
    }

    func updateUIView(_ view: UILabel, context: Context) {
        view.text = label
        view.accessibilityIdentifier = label
    }
}

private struct TranscriptFixtureView: View {
    @ObservedObject var fixture: TranscriptFixture

    var body: some View {
        ScrollViewReader { proxy in
            NativeTranscriptViewport(
                transcriptID: fixture.id,
                hasRows: fixture.count > 0,
                bottomID: "end",
                spacing: 12,
                bottomPadding: 18,
                scrollActivity: fixture.activity,
                onProximityChange: { fixture.nearBottom = $0 }
            ) {
                if fixture.count == 0 {
                    FixtureRow(label: "loading").frame(height: 60)
                } else {
                    ForEach(1...fixture.count, id: \.self) { row in
                        FixtureRow(label: "\(fixture.id)-\(row)")
                            .frame(height: row.isMultiple(of: 5) ? 310 : 52 + CGFloat(row % 11) * 7)
                            .id(row)
                    }
                }
            }
            .onChange(of: fixture.jump) { _, row in
                guard let row else { return }
                proxy.scrollTo(row, anchor: .top)
            }
        }
        .frame(width: fixture.width, height: 510)
    }
}

final class TranscriptTestScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { exit(1) }
        let fixture = TranscriptFixture()
        let controller = UIHostingController(rootView: TranscriptFixtureView(fixture: fixture))
        let window = UIWindow(windowScene: scene)
        self.window = window
        window.rootViewController = controller
        window.makeKeyAndVisible()
        Task { @MainActor in
            do {
                try await verify(fixture, in: controller)
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("\(error)\n".utf8))
                exit(1)
            }
        }
    }

    private struct Failure: Error, CustomStringConvertible { let description: String }

    private func verify(_ fixture: TranscriptFixture, in controller: UIViewController) async throws {
        let root = controller.view!
        try await until("cold load renders a loading row", root: root) {
            self.visibleHeight(of: "loading", root: root) >= 40
        }
        fixture.count = 80
        try await until("cold async load, 390 pt: latest message is visible without a scroll gesture", root: root) {
            self.visibleHeight(of: "cold-80", root: root) >= 150 && fixture.nearBottom == true
        }
        try await until("scroll activity attaches to the current native transcript viewport", root: root) {
            fixture.activity.scrollView != nil && fixture.activity.scrollView === self.find(UIScrollView.self, in: root)
        }
        fixture.jump = 45
        try await until("moving to an earlier message reports review position", root: root) {
            fixture.nearBottom == false && self.visibleHeight(of: "cold-45", root: root) >= 100
        }
        fixture.count = 81
        try await pauseForLayout(root)
        guard fixture.nearBottom == false, visibleHeight(of: "cold-81", root: root) == 0 else {
            throw Failure(description: "appending while reading history unexpectedly snapped to the latest message")
        }
        print("PASS appending while reviewing preserves the historical viewport")

        fixture.id = "cached"
        fixture.width = 830
        fixture.count = 55
        try await until("switch from older history to cached session, 830 pt: latest message is visible", root: root) {
            self.visibleHeight(of: "cached-55", root: root) >= 150 && fixture.nearBottom == true
        }
        fixture.jump = 13
        try await until("explicit jump still reveals the requested older message", root: root) {
            self.visibleHeight(of: "cached-13", root: root) >= 40 && fixture.nearBottom == false
        }
        fixture.id = "short"
        fixture.count = 1
        try await until("switch from long to one-message session: its only message is visible", root: root) {
            self.visibleHeight(of: "short-1", root: root) >= 40 && fixture.nearBottom == true
        }
        try await verifyAutomaticFollow()
    }

    private func verifyAutomaticFollow() async throws {
        let activity = NativeTranscriptScrollActivity()
        let scrollView = GestureScrollView()
        activity.scrollView = scrollView
        var requests = 0
        func feedBurst() {
            for _ in 0..<64 { activity.requestFollow { requests += 1 } }
        }

        feedBurst()
        try await Task.sleep(for: .milliseconds(240))
        guard requests == 1 else {
            throw Failure(description: "64 updates should cause one auto-follow, got \(requests)")
        }
        print("PASS 64 simultaneous progress updates coalesce into one auto-follow")

        feedBurst()
        // Let the follow run, then queue the next burst within the throttle window.
        try await Task.sleep(for: .milliseconds(30))
        feedBurst()
        scrollView.simulatesDragging = true
        feedBurst()
        try await Task.sleep(for: .milliseconds(240))
        guard requests == 2 else {
            throw Failure(description: "a delayed follow must not interrupt a new drag, got \(requests)")
        }
        scrollView.simulatesDragging = false
        scrollView.simulatesDecelerating = true
        feedBurst()
        try await Task.sleep(for: .milliseconds(30))
        guard requests == 2 else {
            throw Failure(description: "a follow must not interrupt scroll deceleration, got \(requests)")
        }
        print("PASS pending and incoming auto-follows leave simulated drag and deceleration alone")

        scrollView.simulatesDecelerating = false
        feedBurst()
        try await Task.sleep(for: .milliseconds(30))
        guard requests == 3 else {
            throw Failure(description: "auto-follow should resume after native scrolling stops, got \(requests)")
        }
        print("PASS auto-follow resumes when native scrolling stops")
    }

    private func find<T: UIView>(_ type: T.Type, in root: UIView,
                                 matching: (T) -> Bool = { _ in true }) -> T? {
        guard !root.isHidden else { return nil }
        if let view = root as? T, matching(view) { return view }
        for child in root.subviews {
            if let view = find(type, in: child, matching: matching) { return view }
        }
        return nil
    }

    private func visibleHeight(of name: String, root: UIView) -> CGFloat {
        guard let row = find(UILabel.self, in: root, matching: { $0.accessibilityIdentifier == name }),
              let scroll = find(UIScrollView.self, in: root), row.isDescendant(of: scroll) else { return 0 }
        let visible = row.convert(row.bounds, to: scroll).intersection(scroll.bounds)
        return visible.isNull ? 0 : visible.height
    }

    private func pauseForLayout(_ root: UIView) async throws {
        try await Task.sleep(for: .milliseconds(240))
        root.layoutIfNeeded()
    }

    private func until(_ title: String, root: UIView, matches: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(4)
        repeat {
            root.layoutIfNeeded()
            if matches() {
                print("PASS \(title)")
                return
            }
            try await Task.sleep(for: .milliseconds(16))
        } while ContinuousClock.now < deadline
        let scroll = find(UIScrollView.self, in: root)
        throw Failure(description: "\(title), offset \(String(describing: scroll?.contentOffset)), content \(String(describing: scroll?.contentSize)), bounds \(String(describing: scroll?.bounds))")
    }
}
