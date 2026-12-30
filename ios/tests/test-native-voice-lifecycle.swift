import Foundation
import SwiftUI
import UIKit

final class VoiceLifecycleProbe: @unchecked Sendable {
    static let shared = VoiceLifecycleProbe()
    private let lock = NSLock()
    private var discarded = 0
    private var deactivationTimes: [Double] = []
    private var mainThreadDeactivations = 0

    func discardedController() {
        lock.withLock { discarded += 1 }
    }

    func deactivated(since start: UInt64) {
        lock.withLock {
            deactivationTimes.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
            if Thread.isMainThread { mainThreadDeactivations += 1 }
        }
    }

    func report() -> Bool {
        lock.withLock {
            print(String(
                format: "discardedControllers=%d audioDeactivations=%d mainThreadCalls=%d max=%.2fms",
                discarded, deactivationTimes.count, mainThreadDeactivations, deactivationTimes.max() ?? 0
            ))
            return discarded >= 20 && deactivationTimes.isEmpty
        }
    }
}

@MainActor
private final class StreamState: ObservableObject {
    @Published var text = ""
}

private struct VoiceComposer: View {
    let length: Int
    private var voiceState = SwiftUI.State(initialValue: HubVoiceInputController())
    private var voice: HubVoiceInputController { voiceState.wrappedValue }

    var body: some View {
        HStack {
            Text("Message size: \(length)")
            HubVoiceInputButton(controller: voice) {}
        }
    }
}

private struct Transcript: View {
    @ObservedObject var stream: StreamState

    var body: some View {
        VStack {
            Text(stream.text)
            VoiceComposer(length: stream.text.count)
        }
    }
}

@main
final class VoiceLifecycleApp: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        configurationForConnecting session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = VoiceLifecycleScene.self
        configuration.sceneClass = UIWindowScene.self
        return configuration
    }
}

final class VoiceLifecycleScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { exit(EXIT_FAILURE) }
        let stream = StreamState()
        let controller = UIHostingController(rootView: Transcript(stream: stream))
        let window = UIWindow(windowScene: scene)
        self.window = window
        window.rootViewController = controller
        window.makeKeyAndVisible()

        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(200))
            for _ in 1...40 {
                stream.text += "update "
                controller.view.layoutIfNeeded()
                try? await Task.sleep(for: .milliseconds(32))
            }
            let passed = VoiceLifecycleProbe.shared.report()
            print(passed ? "PASS idle voice teardown during streaming" : "FAIL idle voice teardown during streaming")
            exit(passed ? EXIT_SUCCESS : EXIT_FAILURE)
        }
    }
}
