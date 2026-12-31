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
    @Published var tallLastLines = 0
    @Published var width: CGFloat = 390
    @Published var jump: Int?
    @Published var isBusy = false
    @Published var isLoading = false
    @Published var navPath: [String] = []
    @Published var followBottomIntent = true
    @Published var usesHistoryPages = false
    @Published var historyWindow = NativeTranscriptHistoryWindow()
    @Published var scrollTarget: NativeTranscriptHistoryWindow.ScrollTarget?

    struct HistoryRow: Identifiable { let id: String }

    var historyRows: [HistoryRow] {
        (0..<count).map { HistoryRow(id: "history-\($0 + 1)") }
    }
    var nearBottom: Bool?
    let activity = NativeTranscriptScrollActivity()
    var pushedNearBottom: Bool?
    let pushedActivity = NativeTranscriptScrollActivity()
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

private struct DynamicMarkdownFixtureRow: View {
    let id: String
    let lineCount: Int

    var body: some View {
        let text = (1...max(1, lineCount))
            .map { "[\(id) line \($0)] Native transcript verification row with realistic wrapped multiline content." }
            .joined(separator: "\n")
        VStack(alignment: .leading, spacing: 6) {
            Text(id).font(.system(size: 11, weight: .bold))
            Text(text)
                .font(.system(size: 15))
                .lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(FixtureRow(label: id).opacity(0.02))
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct TranscriptFixtureView: View {
    @ObservedObject var fixture: TranscriptFixture

    private var hasTranscriptRows: Bool {
        fixture.count > 0 || (!fixture.isLoading && fixture.isBusy)
    }

    var body: some View {
        NavigationStack(path: $fixture.navPath) {
            transcriptContent
                .navigationDestination(for: String.self) { pushedId in
                    pushedTranscriptContent(sessionId: pushedId)
                }
        }
        .frame(width: fixture.width, height: 510)
    }

    private var transcriptContent: some View {
        ScrollViewReader { proxy in
            NativeTranscriptViewport(
                transcriptID: fixture.id,
                hasRows: hasTranscriptRows,
                bottomID: "end",
                spacing: 12,
                bottomPadding: 18,
                scrollActivity: fixture.activity,
                onProximityChange: { isNear in
                    fixture.nearBottom = isNear
                    if !fixture.historyWindow.isReviewing && !isNear && !fixture.activity.isUserScrolling && fixture.followBottomIntent {
                        fixture.activity.requestFollow {
                            proxy.scrollTo("end", anchor: .bottom)
                        }
                    }
                }
            ) {
                if fixture.count == 0 {
                    FixtureRow(label: "loading").frame(height: 60)
                } else if fixture.usesHistoryPages {
                    let rows = fixture.historyRows
                    ForEach(rows[fixture.historyWindow.range(in: rows)]) { row in
                        DynamicMarkdownFixtureRow(id: row.id, lineCount: 6)
                            .id(row.id)
                    }
                } else if fixture.tallLastLines > 0 {
                    ForEach(1...fixture.count, id: \.self) { row in
                        let lines = (row == fixture.count) ? fixture.tallLastLines : (row.isMultiple(of: 4) ? 18 : 3)
                        DynamicMarkdownFixtureRow(id: "\(fixture.id)-\(row)", lineCount: lines)
                            .id(row)
                    }
                } else {
                    ForEach(1...fixture.count, id: \.self) { row in
                        FixtureRow(label: "\(fixture.id)-\(row)")
                            .frame(height: row.isMultiple(of: 5) ? 310 : 52 + CGFloat(row % 11) * 7)
                            .id(row)
                    }
                }
            }
            .refreshable { }
            .task(id: fixture.scrollTarget) {
                guard let target = fixture.scrollTarget else { return }
                await Task.yield()
                guard !Task.isCancelled, fixture.scrollTarget == target else { return }
                proxy.scrollTo(target.id, anchor: target.anchor)
                fixture.scrollTarget = nil
            }
            .onChange(of: fixture.jump) { _, row in
                guard let row else { return }
                fixture.followBottomIntent = false
                proxy.scrollTo(row, anchor: .top)
            }
        }
    }

    private func pushedTranscriptContent(sessionId: String) -> some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                NativeTranscriptViewport(
                    transcriptID: sessionId,
                    hasRows: hasTranscriptRows,
                    bottomID: "end",
                    spacing: 12,
                    bottomPadding: 18,
                    scrollActivity: fixture.pushedActivity,
                    onProximityChange: { isNear in
                        fixture.pushedNearBottom = isNear
                        if !isNear && !fixture.pushedActivity.isUserScrolling && fixture.followBottomIntent {
                            fixture.pushedActivity.requestFollow {
                                proxy.scrollTo("end", anchor: .bottom)
                            }
                        }
                    }
                ) {
                    if fixture.count == 0 {
                        FixtureRow(label: "loading").frame(height: 60)
                    } else {
                        ForEach(1...fixture.count, id: \.self) { row in
                            let lines = (row == fixture.count) ? max(3, fixture.tallLastLines) : (row.isMultiple(of: 4) ? 20 : 3)
                            DynamicMarkdownFixtureRow(id: "\(sessionId)-\(row)", lineCount: lines)
                                .id(row)
                        }
                    }
                }
                .refreshable { }
            }
            Text("Composer Dock").padding(12)
        }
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

        // Regression: NavigationStack push into 80 dynamic-height multiline messages with a 90-line tall last message.
        // Previously LazyVStack + defaultScrollAnchor(.bottom) exploded contentSize to >110,000pt and rendered 0 visible rows.
        fixture.width = 390
        fixture.followBottomIntent = true
        fixture.isLoading = false
        fixture.isBusy = false
        fixture.tallLastLines = 90
        fixture.count = 80
        fixture.pushedNearBottom = nil
        fixture.navPath = ["pushed-tall"]
        try await until("NavigationStack push with 80 dynamic messages + 90-line tall last reply renders non-blank viewport", root: root) {
            self.visibleHeight(of: "pushed-tall-80", root: root) >= 240 && fixture.pushedNearBottom == true
        }

        // Regression: Cold-opening a RUNNING session (isBusy == true during ProgressView loading -> 80 dynamic rows).
        fixture.navPath = []
        try await pauseForLayout(root)
        fixture.count = 0
        fixture.isLoading = true
        fixture.isBusy = true
        fixture.tallLastLines = 60
        fixture.pushedNearBottom = nil
        fixture.navPath = ["pushed-running"]
        try await until("cold running session renders loading state before rows arrive", root: root) {
            self.visibleHeight(of: "loading", root: root) >= 40
        }
        fixture.count = 80
        fixture.isLoading = false
        try await until("cold running session positions at latest tall message once rows arrive", root: root) {
            self.visibleHeight(of: "pushed-running-80", root: root) >= 240 && fixture.pushedNearBottom == true
        }

        // Regression: Width change (iPad 830pt -> iPhone/SplitView 390pt) while following bottom keeps latest tall message visible.
        fixture.width = 830
        try await pauseForLayout(root)
        fixture.width = 390
        try await until("width shrink 830pt -> 390pt while following bottom keeps latest tall message visible", root: root) {
            self.visibleHeight(of: "pushed-running-80", root: root) >= 240 && fixture.pushedNearBottom == true
        }

        // Regression: Same last message grows from 3 lines -> 90 lines while idle (cached preview -> fresh detail).
        fixture.navPath = []
        try await pauseForLayout(root)
        fixture.id = "grow-tail"
        fixture.isBusy = false
        fixture.isLoading = false
        fixture.followBottomIntent = true
        fixture.tallLastLines = 3
        fixture.count = 40
        try await until("initial preview tail row is visible", root: root) {
            self.visibleHeight(of: "grow-tail-40", root: root) >= 40 && fixture.nearBottom == true
        }
        fixture.tallLastLines = 90
        try await until("growing tail message keeps viewport locked to bottom without manual scroll", root: root) {
            self.visibleHeight(of: "grow-tail-40", root: root) >= 240 && fixture.nearBottom == true
        }

        // Regression: iPad 830pt switching from 80 tall dynamic messages -> 1 short message -> 80 tall messages.
        fixture.width = 830
        fixture.id = "ipad-tall"
        fixture.tallLastLines = 80
        fixture.count = 60
        try await until("iPad 830pt tall 60-message session renders non-blank viewport", root: root) {
            self.visibleHeight(of: "ipad-tall-60", root: root) >= 240 && fixture.nearBottom == true
        }
        fixture.id = "ipad-one"
        fixture.tallLastLines = 2
        fixture.count = 1
        try await until("iPad 830pt switch to 1-message session renders its row cleanly", root: root) {
            self.visibleHeight(of: "ipad-one-1", root: root) >= 30 && fixture.nearBottom == true
        }

        try await verifyPaginatedHistory(fixture, root: root)
        try await verifyAutomaticFollow()
    }

    private func verifyPaginatedHistory(_ fixture: TranscriptFixture, root: UIView) async throws {
        fixture.usesHistoryPages = true
        for width: CGFloat in [390, 830] {
            fixture.id = "paginated-\(width)"
            fixture.width = width
            fixture.count = 1_000
            fixture.historyWindow.showLatest()
            fixture.followBottomIntent = true
            try await until("\(width) pt, a 1,000-row open only mounts the latest \(NativeTranscriptHistoryWindow.recentCount) rows", root: root) {
                self.nativeHistoryRowCount(in: root) == NativeTranscriptHistoryWindow.recentCount &&
                    self.visibleHeight(of: "history-1000", root: root) > 40
            }

            fixture.scrollTarget = fixture.historyWindow.jump(to: "history-500", in: fixture.historyRows)
            try await until("\(width) pt, jump to row 500 mounts only its \(NativeTranscriptHistoryWindow.pageCount)-row page", root: root) {
                self.nativeHistoryRowCount(in: root) == NativeTranscriptHistoryWindow.pageCount &&
                    self.visibleHeight(of: "history-500", root: root) > 40
            }

            let before = fixture.activity.scrollView?.contentOffset.y
            fixture.count += 10
            try await pauseForLayout(root)
            guard let before, let after = fixture.activity.scrollView?.contentOffset.y, abs(before - after) < 1,
                  visibleHeight(of: "history-500", root: root) > 40,
                  nativeHistoryRowCount(in: root) == NativeTranscriptHistoryWindow.pageCount else {
                throw Failure(description: "\(width) pt, appending must leave the historical row and viewport stable")
            }
            print("PASS \(width) pt, appending ten rows preserves the historical scroll offset")

            let older = fixture.historyWindow.move(.older, in: fixture.historyRows)
            fixture.scrollTarget = older
            try await until("\(width) pt, paging older retains overlap", root: root) {
                older.map { self.visibleHeight(of: $0.id, root: root) > 1 } ?? false
            }
            let newer = fixture.historyWindow.move(.newer, in: fixture.historyRows)
            fixture.scrollTarget = newer
            try await until("\(width) pt, paging newer restores the next overlapping range", root: root) {
                newer.map { self.visibleHeight(of: $0.id, root: root) > 1 } ?? false
            }
            fixture.scrollTarget = fixture.historyWindow.move(.earliest, in: fixture.historyRows)
            try await until("\(width) pt, the first message is reachable without an unbounded expand", root: root) {
                self.visibleHeight(of: "history-1", root: root) > 40 &&
                    self.nativeHistoryRowCount(in: root) == NativeTranscriptHistoryWindow.pageCount
            }

            fixture.historyWindow.showLatest()
            fixture.scrollTarget = .init(id: "end", anchor: .bottom)
            try await until("\(width) pt, return to latest shows appended row 1,010", root: root) {
                self.nativeHistoryRowCount(in: root) == NativeTranscriptHistoryWindow.recentCount &&
                    self.visibleHeight(of: "history-1010", root: root) > 40
            }
        }
    }

    private func nativeHistoryRowCount(in root: UIView) -> Int {
        guard !root.isHidden else { return 0 }
        let local = root is UILabel && root.accessibilityIdentifier?.hasPrefix("history-") == true ? 1 : 0
        return local + root.subviews.reduce(0) { $0 + nativeHistoryRowCount(in: $1) }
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
        guard let row = find(UILabel.self, in: root, matching: { $0.accessibilityIdentifier == name }) else { return 0 }
        var ancestor = row.superview
        var scroll: UIScrollView?
        while let view = ancestor {
            if let sv = view as? UIScrollView {
                scroll = sv
                break
            }
            ancestor = view.superview
        }
        guard let scroll else { return 0 }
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
