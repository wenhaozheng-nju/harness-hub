import SwiftUI
import UIKit

// Command Line Tools only include the SwiftUI.State property wrapper.
typealias SwiftUICatalystState<Value> = SwiftUI.State<Value>

private final class ChoiceURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        if request.httpMethod == "POST", url.path.hasSuffix("/respond") {
            var body = request.httpBody ?? Data()
            if body.isEmpty, let stream = request.httpBodyStream {
                stream.open()
                defer { stream.close() }
                var buffer = [UInt8](repeating: 0, count: 4_096)
                while true {
                    let count = stream.read(&buffer, maxLength: buffer.count)
                    guard count > 0 else { break }
                    body.append(contentsOf: buffer.prefix(count))
                }
            }
            let json = (try? JSONSerialization.jsonObject(with: body)) ?? NSNull()
            let receipt = URL(fileURLWithPath: ProcessInfo.processInfo.environment["HUB_CHOICE_QA_RECEIPT"]!)
            let output: [String: Any] = ["body": json, "path": url.path, "method": request.httpMethod!]
            try! JSONSerialization.data(withJSONObject: output).write(to: receipt, options: .atomic)
        }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"ok":true}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@main
final class ChoiceQAApp: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        configurationForConnecting session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = ChoiceQAScene.self
        return configuration
    }
}

private struct ChoiceFixture: View {
    @ObservedObject var coordinator: AppCoordinator
    @SwiftUICatalystState private var presenting = true

    var body: some View {
        Color.clear
            .sheet(isPresented: $presenting) {
                PendingInteractionsSheet(coordinator: coordinator, interactions: coordinator.pendingInteractions)
            }
    }
}

final class ChoiceQAScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { exit(1) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ChoiceURLProtocol.self]
        let api = HubAPIClient(session: URLSession(configuration: config))
        let receipt = URL(fileURLWithPath: ProcessInfo.processInfo.environment["HUB_CHOICE_QA_RECEIPT"]!)
        let store = OfflineSnapshotStore(fileURL: receipt.deletingLastPathComponent().appendingPathComponent("snapshots.json"))
        let coordinator = AppCoordinator(apiClient: api, snapshotStore: store)
        coordinator.activeEndpoint = HubEndpoint(id: "choice", name: "Fixture", baseURLString: "https://choice.fixture.test", healthPath: "/healthz", kind: .custom)
        coordinator.authenticated = true
        let mode = ProcessInfo.processInfo.environment["HUB_CHOICE_QA_MODE"]!
        let row: String
        if mode == "question" {
            row = #"""
            {"requestId":"ask-native","harness":"claude-mac","sessionId":"choice-session","kind":"user_input","title":"Choice fixture","questions":[{"id":"single","question":"Choose one","allowFreeform":false,"options":[{"label":"Alpha pick","value":"wire-a"},{"label":"Beta pick","value":"wire-b"}]},{"id":"multi","question":"Choose two","allowFreeform":false,"multiSelect":true,"options":[{"label":"Gamma pick","value":"wire-g"},{"label":"Delta pick","value":"wire-d"}]}]}
            """#
        } else {
            row = #"""
            {"requestId":"ask-native","harness":"claude-mac","sessionId":"choice-session","kind":"form_elicitation","title":"Choice fixture","schema":{"required":["focus","layers"],"properties":{"focus":{"type":"string","title":"Focus","oneOf":[{"const":"focus-a","title":"Alpha pick"},{"const":"focus-b","title":"Beta pick"}]},"layers":{"type":"array","title":"Layers","items":{"oneOf":[{"const":"layer-g","title":"Gamma pick"},{"const":"layer-d","title":"Delta pick"}]}}}}}
            """#
        }
        let json = try! JSONSerialization.jsonObject(with: Data(row.utf8)) as! [String: Any]
        coordinator.pendingInteractions = [HubPendingInteraction.fromJSON(json)!]
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: ChoiceFixture(coordinator: coordinator))
        self.window = window
        window.makeKeyAndVisible()
    }
}
