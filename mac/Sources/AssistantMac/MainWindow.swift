import AppKit
import WebKit

/// The assistant's main window: the hub's web app (http://127.0.0.1:8787/app/) in a web view,
/// so the Mac and iPhone share one set of screens. The hub key is handed to the page before it
/// loads, so nothing needs pairing on this Mac.
@MainActor
final class MainWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    static let shared = MainWindowController()

    private var window: NSWindow?
    private var webView: WKWebView?
    private var appURL: URL?

    func show(settings: AppSettings = .shared) {
        if window == nil { build(settings) }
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
        window.__ASSISTANT_MAC__ = true;
        try { localStorage.setItem('hub.token', \(tokenLiteral)); } catch (e) {}
        """
        config.userContentController.addUserScript(
            WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))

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
