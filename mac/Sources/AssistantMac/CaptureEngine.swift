import Foundation

/// Groups raw screen captures into one event per app/window session and drops excluded content.
/// Pure logic, so it can be unit tested without Screenpipe or the hub.
enum ActivityGrouper {
    static let maxTextPerEvent = 4000

    static func events(from items: [ScreenItem], excludedApps: [String], excludedWindowWords: [String]) -> [HubEvent] {
        let iso = ISO8601DateFormatter()
        var out: [HubEvent] = []
        var current: (app: String, window: String, start: Date, lines: [String], seen: Set<String>)?

        func flush() {
            guard let c = current, !c.lines.isEmpty else { return }
            var text = c.lines.joined(separator: "\n")
            if text.count > maxTextPerEvent { text = String(text.prefix(maxTextPerEvent)) }
            out.append(HubEvent(source: "mac.screen", occurred_at: iso.string(from: c.start),
                                app: c.app, window: c.window, url: nil, text: text))
        }

        for item in items {
            if isExcluded(item, excludedApps: excludedApps, excludedWindowWords: excludedWindowWords) { continue }
            if current?.app != item.appName || current?.window != item.windowName {
                flush()
                current = (item.appName, item.windowName, item.timestamp, [], [])
            }
            // Screens are captured repeatedly; keep each distinct line once per session.
            for line in item.text.split(whereSeparator: \.isNewline).map({ $0.trimmingCharacters(in: .whitespaces) })
            where line.count > 2 && !current!.seen.contains(line) {
                current!.seen.insert(line)
                current!.lines.append(line)
            }
        }
        flush()
        return out
    }

    static func isExcluded(_ item: ScreenItem, excludedApps: [String], excludedWindowWords: [String]) -> Bool {
        let app = item.appName.lowercased()
        if excludedApps.contains(where: { app.contains($0.lowercased()) }) { return true }
        let window = item.windowName.lowercased()
        return excludedWindowWords.contains(where: { window.contains($0.lowercased()) })
    }
}

/// Runs in the background: every interval, pulls new screen text from Screenpipe,
/// groups and filters it, and sends it to the hub. No manual input needed.
@MainActor
final class CaptureEngine: ObservableObject {
    @Published private(set) var isPaused = false
    @Published private(set) var statusLine = "Starting…"
    @Published private(set) var lastError: String?
    /// Kept here, not in the view, so the plan is still there when the menu is reopened.
    @Published private(set) var plan = ""
    @Published private(set) var isLoadingPlan = false
    /// Unseen alerts from the hub (mail, calendar, deadlines). The hub itself pops up notifications.
    @Published private(set) var alerts: [HubAlert] = []

    private let settings: AppSettings
    private var pausedUntil: Date?
    private var lastSync = Date().addingTimeInterval(-300)
    private var timer: Timer?

    var hub: HubClient {
        HubClient(baseURL: URL(string: settings.hubURL) ?? URL(string: "http://localhost:8787")!, token: settings.hubToken)
    }

    init(settings: AppSettings) {
        self.settings = settings
        timer = Timer.scheduledTimer(withTimeInterval: settings.captureIntervalSeconds, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in await self?.tick() }
        }
        Task { await tick() }
    }

    func pause(for seconds: TimeInterval) {
        pausedUntil = Date().addingTimeInterval(seconds)
        isPaused = true
        statusLine = "Paused until \(pausedUntil!.formatted(date: .omitted, time: .shortened))"
    }

    func pauseUntilTomorrow() {
        let tomorrow = Calendar.current.startOfDay(for: Date().addingTimeInterval(24 * 3600)).addingTimeInterval(7 * 3600)
        pause(for: tomorrow.timeIntervalSinceNow)
    }

    func resume() {
        pausedUntil = nil
        isPaused = false
        // Never back-fill what happened while paused.
        lastSync = Date()
        statusLine = "Capture on"
    }

    func loadPlan() async {
        guard !isLoadingPlan else { return }
        isLoadingPlan = true
        defer { isLoadingPlan = false }
        do {
            plan = try await hub.todaysPlan()
        } catch {
            plan = "Couldn't get the plan: \(error.localizedDescription). Is the hub running?"
        }
    }

    func refreshAlerts() async {
        if let fresh = try? await hub.alerts(), fresh != alerts { alerts = fresh }
    }

    func dismiss(_ alert: HubAlert) async {
        alerts.removeAll { $0.id == alert.id }
        try? await hub.markSeen(alert.id)
    }

    func tick() async {
        // Alerts keep coming in while capture is paused; pausing only stops screen capture.
        await refreshAlerts()
        if let until = pausedUntil {
            if Date() < until { return }
            resume()
        }
        let screenpipe = ScreenpipeClient(
            baseURL: URL(string: settings.screenpipeURL) ?? URL(string: "http://localhost:3030")!,
            apiKey: settings.screenpipeKey)
        let windowStart = lastSync
        do {
            let items = try await screenpipe.screenText(since: windowStart)
            let events = ActivityGrouper.events(from: items, excludedApps: settings.excludedApps,
                                                excludedWindowWords: settings.excludedWindowWords)
            try await hub.send(events)
            lastSync = items.last?.timestamp.addingTimeInterval(0.001) ?? Date()
            lastError = nil
            statusLine = "Capture on · \(events.count) \(events.count == 1 ? "activity" : "activities") sent at \(Date().formatted(date: .omitted, time: .shortened))"
        } catch {
            lastError = "Capture failed: \(error.localizedDescription). Is Screenpipe running and the hub reachable?"
        }
    }
}
