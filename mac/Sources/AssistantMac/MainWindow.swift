import AppKit
import WebKit

/// The assistant's main window: the hub's web app (http://127.0.0.1:8787/app/) in a web view,
/// so the Mac and iPhone share one set of screens. The hub key is handed to the page before it
/// loads, so nothing needs pairing on this Mac.
@MainActor
final class MainWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    static let shared = MainWindowController()

    private var window: NSWindow?
    private var webView: WKWebView?
    private var appURL: URL?

    /// Opens the window on a screen of the web app, e.g. "connections" (from a Reconnect alert).
    func show(route: String) {
        show()
        let safe = route.filter { $0.isLetter || $0.isNumber || $0 == "-" }
        webView?.evaluateJavaScript("location.hash = '\(safe)'", completionHandler: nil)
    }

    func show(settings: AppSettings = .shared) {
        if window == nil { build(settings) }
        PermissionMonitor.shared.onChange = { [weak self] in self?.tellPage(["permissions": true]) }
        PermissionMonitor.shared.start()
        // While the window is open the app shows in the Dock and Cmd-Tab, like a normal app.
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
        // Ask the page for fresh data straight away.
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('focus'))", completionHandler: nil)
    }

    private func build(_ settings: AppSettings) {
        let base = URL(string: settings.hubURL) ?? URL(string: "http://localhost:8787")!
        let url = base.appendingPathComponent("app/")
        appURL = url

        let config = WKWebViewConfiguration()
        let tokenLiteral = (try? String(data: JSONEncoder().encode(settings.hubToken), encoding: .utf8)) ?? "\"\""
        let script = """
        window.__ASSISTANT_MAC__ = { caps: ["connectMoodle", "openSettings", "openURL", "openApp"] };
        try { localStorage.setItem('hub.token', \(tokenLiteral)); } catch (e) {}
        """
        config.userContentController.addUserScript(
            WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // The page asks for sign-in windows and System Settings through this (see SetupBridge).
        config.userContentController.add(self, name: "assistant")

        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = false
        web.setValue(false, forKey: "drawsBackground") // no white flash in dark mode
        webView = web

        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1180, height: 820),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false)
        win.title = "Assistant"
        win.contentView = web
        win.minSize = NSSize(width: 380, height: 560)
        win.isReleasedWhenClosed = false
        win.delegate = self
        win.center()
        win.setFrameAutosaveName("AssistantMainWindow")
        window = win

        web.load(URLRequest(url: url))
    }

    func reload() {
        guard let web = webView, let url = appURL else { return }
        web.load(URLRequest(url: url))
    }

    // MARK: NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        // Back to a menu-bar-only app.
        NSApp.setActivationPolicy(.accessory)
        PermissionMonitor.shared.stop()
    }

    // MARK: WKScriptMessageHandler

    /// Requests from the web app (only from the hub's own pages), each checked by SetupBridge.
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let app = appURL, let origin = message.frameInfo.request.url,
              origin.scheme == app.scheme, origin.host == app.host, origin.port == app.port,
              let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
        switch action {
        case "openURL":
            if let s = body["url"] as? String, let url = URL(string: s), SetupBridge.isAllowedBrowserURL(url) {
                NSWorkspace.shared.open(url)
            }
        case "openSettings":
            if let pane = body["pane"] as? String, let url = SetupBridge.settingsURL(pane: pane) {
                NSWorkspace.shared.open(url)
            }
        case "requestAccessibility":
            ActivityTracker.requestAccessibility()
        case "openApp":
            if (body["app"] as? String) == "Tailscale", !SetupBridge.openTailscale(),
               let url = URL(string: "https://tailscale.com/download/mac") {
                NSWorkspace.shared.open(url)
            }
        case "connectMoodle":
            guard let s = body["url"] as? String, let launch = URL(string: s), launch.scheme == "https",
                  let siteS = body["site"] as? String, let site = URL(string: siteS), launch.host == site.host else { return }
            MoodleConnectWindow.open(launch: launch, site: site) { [weak self] outcome in
                switch outcome {
                case .connected(let name): self?.tellPage(["connected": "moodle", "name": name ?? ""])
                case .cancelled: self?.tellPage(["cancelled": "moodle"])
                case .failed(let msg): self?.tellPage(["error": msg])
                }
                self?.show()
            }
        default:
            break
        }
    }

    /// Lets the page know something changed (it then re-reads /setup/status).
    private func tellPage(_ detail: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: detail), let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('assistant:native', { detail: \(json) }))", completionHandler: nil)
    }

    // MARK: WKNavigationDelegate

    /// Pages of the hub stay in the window; any other link opens in the default browser.
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url, let app = appURL else { return .allow }
        let sameHub = url.scheme == app.scheme && url.host == app.host && url.port == app.port
        if sameHub || url.scheme == "about" || url.scheme == "data" { return .allow }
        NSWorkspace.shared.open(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showOffline()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        reload()
    }

    /// The hub isn't answering (it restarts by itself): show a short note and retry every 10 seconds.
    private func showOffline() {
        let html = """
        <!doctype html><meta charset="utf-8">
        <body style="font:15px -apple-system,sans-serif;color:#5E5E63;max-width:28em;margin:20vh auto;line-height:1.5;padding:0 24px">
        <h2 style="color:#1D1D1F;font-weight:600">Starting up…</h2>
        <p>The assistant's hub on this Mac isn't answering yet. It restarts by itself; this window tries again every 10 seconds.</p>
        </body>
        """
        webView?.loadHTMLString(html, baseURL: nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            guard let self, self.window?.isVisible == true else { return }
            self.reload()
        }
    }

    // MARK: WKUIDelegate

    /// Links that open a new window (target=_blank) go to the default browser.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url { NSWorkspace.shared.open(url) }
        return nil
    }
}
