import AppKit
import ApplicationServices
import WebKit

/// What the web app may ask the Mac app to do while connecting things. Every request is checked
/// against a fixed list: only sign-in pages of known services, only the privacy panes below, only
/// the Tailscale app. The page itself can never open an arbitrary link or setting.
enum SetupBridge {
    /// System Settings privacy panes, by the names the hub uses.
    static let panes: Set<String> = ["Privacy_Accessibility", "Privacy_AllFiles", "Privacy_ScreenCapture", "Privacy_Microphone"]

    static func settingsURL(pane: String) -> URL? {
        guard panes.contains(pane) else { return nil }
        return URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")
    }

    /// Sign-in and download pages the app opens in the default browser for you.
    static func isAllowedBrowserURL(_ url: URL) -> Bool {
        guard url.scheme == "https", let host = url.host?.lowercased() else { return false }
        return host == "accounts.google.com" || host == "tailscale.com" || host.hasSuffix(".tailscale.com")
    }

    /// The link Moodle answers with once you're signed in: moodlemobile://token=…
    static func isMoodleAppLink(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "moodlemobile" && url.absoluteString.contains("token=")
    }

    static func openTailscale() -> Bool {
        let ids = ["io.tailscale.ipn.macsys", "io.tailscale.ipn.macos"]
        for id in ids {
            if let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) {
                NSWorkspace.shared.openApplication(at: app, configuration: .init())
                return true
            }
        }
        let path = URL(fileURLWithPath: "/Applications/Tailscale.app")
        if FileManager.default.fileExists(atPath: path.path) {
            NSWorkspace.shared.openApplication(at: path, configuration: .init())
            return true
        }
        return false
    }
}

/// Reports this app's own permissions to the hub (only this app can know if it has Accessibility),
/// often while the window is open, so the Connections screen updates live as you flip a switch.
@MainActor
final class PermissionMonitor {
    static let shared = PermissionMonitor()
    private var timer: Timer?
    private var last: Bool?
    var onChange: (() -> Void)?

    func start() {
        report(force: true)
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in
            Task { @MainActor in PermissionMonitor.shared.report() }
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in PermissionMonitor.shared.report(force: true) }
        }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }

    func report(force: Bool = false) {
        let ax = AXIsProcessTrusted()
        guard force || ax != last else { return }
        let changed = last != nil && ax != last
        last = ax
        let settings = AppSettings.shared
        let hub = HubClient(baseURL: URL(string: settings.hubURL) ?? URL(string: "http://localhost:8787")!, token: settings.hubToken)
        Task {
            try? await hub.reportPermissions(accessibility: ax)
            if changed || force { await MainActor.run { self.onChange?() } }
        }
    }
}

enum MoodleOutcome {
    case connected(String?)
    case cancelled
    case failed(String)
}

/// QMplus (Moodle) sign-in in the app's own window, the way the official Moodle app does it:
/// you sign in with your university account, Moodle answers with a moodlemobile://token=… link,
/// and the app catches that link and hands it to the hub. Nothing to copy or paste.
@MainActor
final class MoodleConnectWindow: NSObject, WKNavigationDelegate, NSWindowDelegate {
    static var current: MoodleConnectWindow?

    private var window: NSWindow?
    private var web: WKWebView?
    private var finished = false
    private let site: URL
    private let onDone: (MoodleOutcome) -> Void

    init(launch: URL, site: URL, onDone: @escaping (MoodleOutcome) -> Void) {
        self.site = site
        self.onDone = onDone
        super.init()
        let config = WKWebViewConfiguration()
        // The default store keeps you signed in to QMplus between reconnects.
        config.websiteDataStore = .default()
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        // A normal Safari user agent: some university sign-in pages refuse unknown browsers.
        web.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15"
        self.web = web
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 520, height: 720),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered, defer: false)
        win.title = "Sign in to \(site.host ?? "QMplus")"
        win.contentView = web
        win.isReleasedWhenClosed = false
        win.delegate = self
        win.center()
        window = win
        web.load(URLRequest(url: launch))
    }

    static func open(launch: URL, site: URL, onDone: @escaping (MoodleOutcome) -> Void) {
        current?.close()
        let w = MoodleConnectWindow(launch: launch, site: site, onDone: onDone)
        current = w
        NSApp.activate(ignoringOtherApps: true)
        w.window?.makeKeyAndOrderFront(nil)
    }

    func close() {
        window?.delegate = nil
        window?.close()
        web?.stopLoading()
        if MoodleConnectWindow.current === self { MoodleConnectWindow.current = nil }
    }

    private func finish(with link: URL) {
        guard !finished else { return }
        finished = true
        window?.title = "Connecting…"
        let settings = AppSettings.shared
        let hub = HubClient(baseURL: URL(string: settings.hubURL) ?? URL(string: "http://localhost:8787")!, token: settings.hubToken)
        Task { @MainActor in
            do {
                let name = try await hub.finishMoodle(link: link.absoluteString)
                self.close()
                self.onDone(.connected(name))
            } catch {
                self.close()
                self.onDone(.failed(error.localizedDescription))
            }
        }
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url else { return .cancel }
        if SetupBridge.isMoodleAppLink(url) {
            finish(with: url)
            return .cancel
        }
        // Sign-in pages only (https); anything else (mailto:, other apps) is ignored.
        if url.scheme == "https" || url.scheme == "about" { return .allow }
        return .cancel
    }

    /// Some Moodle versions show a "Launch the app" link instead of redirecting; take it from the page.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let host = webView.url?.host { window?.title = "Sign in: \(host)" }
        guard webView.url?.host == site.host, webView.url?.path.contains("/admin/tool/mobile/launch.php") == true else { return }
        webView.evaluateJavaScript("(document.querySelector('#launchapp') || document.querySelector('a[href^=\"moodlemobile:\"]'))?.href || ''") { [weak self] value, _ in
            guard let s = value as? String, let url = URL(string: s), SetupBridge.isMoodleAppLink(url) else { return }
            Task { @MainActor in self?.finish(with: url) }
        }
    }

    // MARK: NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        if !finished { onDone(.cancelled) }
        finished = true
        if MoodleConnectWindow.current === self { MoodleConnectWindow.current = nil }
    }
}
