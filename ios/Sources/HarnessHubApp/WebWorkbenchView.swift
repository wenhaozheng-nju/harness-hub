#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SafariServices
import SwiftUI
import UIKit
import WebKit

/// Custom WKWebView that injects a native iOS `引用回复` (`Quote Reply`) action right into the
/// system text selection popup menu inside the Full Web Workbench (`#messagesViewport` & `#astStream`).
public final class QuoteEnabledWKWebView: WKWebView {
    override public func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard let quoteAction = NativeEditMenuBridge.makeAction(
            title: "引用回复",
            systemImage: "arrowshape.turn.up.left.fill",
            handler: { [weak self] in
                self?.evaluateJavaScript(
                    "window.__harnessHubQuoteCurrentSelection && window.__harnessHubQuoteCurrentSelection();",
                    completionHandler: nil
                )
            }
        ),
        let menu = NativeEditMenuBridge.makeMenu(options: .displayInline, children: [quoteAction])
        else { return }
        builder.insertChild(menu, atStartOfMenu: .standardEdit)
    }
}

public struct WebWorkbenchView: UIViewRepresentable {
    @ObservedObject var coordinator: AppCoordinator

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public func makeCoordinator() -> BridgeCoordinator {
        BridgeCoordinator(coordinator: coordinator)
    }

    public func makeUIView(context: Context) -> QuoteEnabledWKWebView {
        let contentController = WKUserContentController()
        let script = WKUserScript(
            source: NativeBridgeUserScript.source,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        )
        contentController.addUserScript(script)
        contentController.add(context.coordinator, name: "harnessHub")

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.userContentController = contentController
        config.allowsInlineMediaPlayback = true

        let webView = QuoteEnabledWKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 0.035, green: 0.043, blue: 0.063, alpha: 1.0)
        webView.scrollView.backgroundColor = webView.backgroundColor
        webView.allowsBackForwardNavigationGestures = true
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator

        let refresh = UIRefreshControl()
        refresh.tintColor = .cyan
        refresh.addTarget(context.coordinator, action: #selector(BridgeCoordinator.handlePullToRefresh(_:)), for: .valueChanged)
        webView.scrollView.refreshControl = refresh

        let edgeSwipe = UIScreenEdgePanGestureRecognizer(
            target: context.coordinator,
            action: #selector(BridgeCoordinator.handleLeftEdgeSwipe(_:))
        )
        edgeSwipe.edges = .left
        webView.addGestureRecognizer(edgeSwipe)

        coordinator.activeWebView = webView
        if let url = coordinator.webTargetURL {
            context.coordinator.lastLoadedOrigin = "\(url.host ?? ""):\(url.port ?? 80)"
            let sharedCookies = HTTPCookieStorage.shared.cookies ?? []
            let cookieStore = config.websiteDataStore.httpCookieStore
            Task { @MainActor in
                for cookie in sharedCookies {
                    await cookieStore.setCookie(cookie)
                }
                webView.load(URLRequest(url: url))
            }
        }
        return webView
    }

    public func updateUIView(_ webView: QuoteEnabledWKWebView, context: Context) {
        guard let target = coordinator.webTargetURL else { return }
        let targetOrigin = "\(target.host ?? ""):\(target.port ?? 80)"
        if context.coordinator.lastLoadedOrigin != targetOrigin {
            context.coordinator.lastLoadedOrigin = targetOrigin
            let sharedCookies = HTTPCookieStorage.shared.cookies ?? []
            let cookieStore = webView.configuration.websiteDataStore.httpCookieStore
            Task { @MainActor in
                for cookie in sharedCookies {
                    await cookieStore.setCookie(cookie)
                }
                webView.load(URLRequest(url: target))
            }
        } else if let frag = target.fragment, !frag.isEmpty, webView.url?.fragment != frag {
            let escaped = frag.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
            webView.evaluateJavaScript(
                "if (window.location.hash !== '#\(escaped)') { window.location.hash = '#\(escaped)'; }",
                completionHandler: nil
            )
        }
    }

    public final class BridgeCoordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
        let coordinator: AppCoordinator
        var lastLoadedOrigin: String?

        init(coordinator: AppCoordinator) {
            self.coordinator = coordinator
        }

        @MainActor
        public func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "harnessHub",
                  let body = message.body as? [String: Any],
                  let type = body["type"] as? String
            else {
                return
            }

            switch type {
            case "notify":
                let id = (body["id"] as? String) ?? UUID().uuidString
                let title = (body["title"] as? String) ?? "Harness Hub"
                let text = (body["body"] as? String) ?? ""
                let hash = (body["hash"] as? String) ?? ""
                coordinator.postLocalNotification(id: id, title: title, body: text, deepLinkHash: hash)

            case "haptic":
                let style = (body["style"] as? String) ?? "light"
                if style == "medium" {
                    coordinator.triggerHaptic(.medium)
                } else {
                    coordinator.triggerHaptic(.light)
                }

            case "copyText":
                if let text = body["text"] as? String, !text.isEmpty {
                    UIPasteboard.general.string = text
                    coordinator.triggerHaptic(.light)
                }

            default:
                break
            }
        }

        @objc
        @MainActor
        func handlePullToRefresh(_ sender: UIRefreshControl) {
            coordinator.triggerHaptic(.light)
            Task { @MainActor in
                await coordinator.raceAndConnect(preserveCurrentRoute: true)
                _ = try? await coordinator.activeWebView?.evaluateJavaScript(
                    "window.__harnessHubNativeCommand && window.__harnessHubNativeCommand('refreshReconnect');"
                )
                sender.endRefreshing()
            }
        }

        @objc
        @MainActor
        func handleLeftEdgeSwipe(_ recognizer: UIScreenEdgePanGestureRecognizer) {
            guard recognizer.state == .recognized else { return }
            coordinator.triggerHaptic(.light)
            coordinator.activeWebView?.evaluateJavaScript(
                "window.__harnessHubNativeCommand && window.__harnessHubNativeCommand('toggleDrawer');",
                completionHandler: nil
            )
        }

        @MainActor
        public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { cookies in
                for cookie in cookies {
                    HTTPCookieStorage.shared.setCookie(cookie)
                }
            }
        }

        @MainActor
        public func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }
            if navigationAction.targetFrame == nil || (url.host != nil && url.host != coordinator.activeEndpoint.baseURL?.host) {
                if ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
                   let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
                   let root = scene.windows.first?.rootViewController {
                    root.present(SFSafariViewController(url: url), animated: true)
                    decisionHandler(.cancel)
                    return
                }
            }
            decisionHandler(.allow)
        }
    }
}
#endif
