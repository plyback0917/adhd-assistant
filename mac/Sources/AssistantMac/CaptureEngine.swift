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

/// Keeps only Scott's own voice from the microphone. Pure logic, unit tested.
enum SpeechFilter {
    static func isMine(_ item: SpeechItem, myName: String) -> Bool {
        guard item.isInput, let name = item.speakerName?.trimmingCharacters(in: .whitespaces), !name.isEmpty else { return false }
        return name.caseInsensitiveCompare(myName.trimmingCharacters(in: .whitespaces)) == .orderedSame
    }

    /// Unnamed voices heard on the microphone recently, with a sample line each, for "Which one is you?".
    static func unnamedVoices(_ items: [SpeechItem], limit: Int = 4) -> [VoiceSample] {
        var seen: [Int: String] = [:]
        var order: [Int] = []
        for item in items.reversed() where item.isInput {
            guard let id = item.speakerId, (item.speakerName ?? "").isEmpty, item.text.count >= 12 else { continue }
            if seen[id] == nil { seen[id] = item.text; order.append(id) }
        }
        return order.prefix(limit).map { VoiceSample(id: $0, sample: String(seen[$0]!.prefix(80))) }
    }
}

struct VoiceSample: Identifiable, Equatable {
    let id: Int
    let sample: String
}

/// Runs in the background with no input needed:
/// - a light native tracker for app, window, website, idle, lock and sleep (ActivityTracker),
/// - every minute, new screen text and Scott's own speech from Screenpipe, and new browser history.
/// Pause is shared with the hub, survives restarts, and stops everything at once.
@MainActor
final class CaptureEngine: ObservableObject {
    @Published private(set) var isPaused = false
    @Published private(set) var pausedUntil: Date?
    @Published private(set) var statusLine = "Starting…"
    @Published private(set) var lastError: String?
    /// Kept here, not in the view, so the plan is still there when the menu is reopened.
    @Published private(set) var plan = ""
    @Published private(set) var isLoadingPlan = false
    /// Unseen alerts from the hub (mail, calendar, deadlines). The hub itself pops up notifications.
    @Published private(set) var alerts: [HubAlert] = []
    /// What the assistant thinks is going on, and how sure it is.
    @Published private(set) var guess: HubGuess?
    @Published private(set) var nowLine = ""
    /// Voices heard on the mic that have no name yet; shown until Scott taps "This is me".
    @Published private(set) var unnamedVoices: [VoiceSample] = []
    @Published private(set) var heardMeRecently = false

    private let settings: AppSettings
    private var lastSync = Date().addingTimeInterval(-300)
    private var lastSpeechSync = Date().addingTimeInterval(-300)
    private var timer: Timer?
    private var tracker: ActivityTracker!
    private var pausedAt = Date.distantPast

    var hub: HubClient {
        HubClient(baseURL: URL(string: settings.hubURL) ?? URL(string: "http://localhost:8787")!, token: settings.hubToken)
    }

    var screenpipe: ScreenpipeClient {
        ScreenpipeClient(baseURL: URL(string: settings.screenpipeURL) ?? URL(string: "http://localhost:3030")!,
                         apiKey: settings.screenpipeKey)
    }

    init(settings: AppSettings) {
        self.settings = settings
        // A pause survives quitting and relaunching.
        if let saved = UserDefaults.standard.object(forKey: "pausedUntil") as? Date, saved > Date() {
            pausedUntil = saved
            isPaused = true
        }
        tracker = ActivityTracker(settings: settings, hub: { [weak self] in
            self?.hub ?? HubClient(baseURL: URL(string: "http://localhost:8787")!, token: "")
        })
        tracker.setPaused(isPaused)
        tracker.onChange = { [weak self] s in
            self?.nowLine = s.kind == "private" ? "Something private" : [s.app, s.title].compactMap { $0 }.joined(separator: " · ")
        }
        timer = Timer.scheduledTimer(withTimeInterval: settings.captureIntervalSeconds, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in await self?.tick() }
        }
        timer?.tolerance = 10
        Task { await tick() }
    }

    private func setPausedLocally(until: Date?) {
        pausedUntil = until
        isPaused = until != nil
        pausedAt = Date()
        tracker.setPaused(isPaused)
        if let until {
            UserDefaults.standard.set(until, forKey: "pausedUntil")
            statusLine = "Paused until \(until.formatted(date: .omitted, time: .shortened))"
        } else {
            UserDefaults.standard.removeObject(forKey: "pausedUntil")
            // Never back-fill what happened while paused.
            lastSync = Date()
            lastSpeechSync = Date()
            BrowserHistory(settings: settings).skipToNow()
            statusLine = "Recording"
        }
    }

    func pause(minutes: Int) {
        setPausedLocally(until: Date().addingTimeInterval(TimeInterval(minutes * 60)))
        Task { try? await hub.pause(minutes: minutes) }
    }

    func pauseUntilTomorrow() {
        let cal = Calendar.current
        let now = Date()
        let start = cal.component(.hour, from: now) < 5 ? cal.startOfDay(for: now) : cal.startOfDay(for: now.addingTimeInterval(24 * 3600))
        setPausedLocally(until: start.addingTimeInterval(7 * 3600))
        Task { try? await hub.pause(minutes: nil) }
    }

    func resume() {
        setPausedLocally(until: nil)
        Task { try? await hub.resume() }
    }

    /// Deletes the last 15 minutes everywhere (hub timeline, speech, screen text).
    func forgetLast15() {
        Task {
            do {
                try await hub.forget(minutes: 15)
                statusLine = "Forgot the last 15 minutes"
            } catch {
                lastError = "Couldn't reach the hub to forget the last 15 minutes."
            }
        }
    }

    func answer(_ guess: HubGuess, _ text: String) async {
        self.guess = nil
        try? await hub.answerGuess(guess.id, answer: text)
        await refreshAlerts()
    }

    func thisIsMe(speakerId: Int) async {
        do {
            try await screenpipe.nameSpeaker(id: speakerId, name: settings.myVoiceName)
            unnamedVoices = []
            statusLine = "Got it. Only your voice will be kept."
        } catch {
            lastError = "Couldn't name the voice in Screenpipe: \(error.localizedDescription)"
        }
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
        // Alerts keep coming in while capture is paused; pausing only stops capture.
        await refreshAlerts()
        // Mirror a pause started elsewhere (e.g. from the iPhone), and let it run out.
        if let state = try? await hub.now() {
            guess = state.guess.flatMap { $0.answer == nil ? $0 : nil }
            if !state.capture.recording, let s = state.capture.paused_until,
               let until = ISO8601DateFormatter.withFractions.date(from: s),
               abs(until.timeIntervalSince(pausedUntil ?? .distantPast)) > 60 {
                setPausedLocally(until: until)
            } else if state.capture.recording, isPaused, let until = pausedUntil, until > Date().addingTimeInterval(60),
                      Date().timeIntervalSince(pausedAt) > 90 {
                // The hub was resumed elsewhere.
                setPausedLocally(until: nil)
            }
        }
        if let until = pausedUntil {
            if Date() < until { return }
            setPausedLocally(until: nil)
        }
        let sp = screenpipe
        var parts: [String] = []
        do {
            let items = try await sp.screenText(since: lastSync)
            let events = ActivityGrouper.events(from: items, excludedApps: settings.excludedApps,
                                                excludedWindowWords: settings.excludedWindowWords)
            try await hub.send(events)
            lastSync = items.last?.timestamp.addingTimeInterval(0.001) ?? Date()
            lastError = nil
        } catch {
            lastError = "Screen capture failed: \(error.localizedDescription). Is Screenpipe running and the hub reachable?"
        }
        if settings.recordSpeech {
            do {
                let heard = try await sp.speech(since: lastSpeechSync)
                let mine = heard.filter { SpeechFilter.isMine($0, myName: settings.myVoiceName) }
                try await hub.sendSpeech(mine.map {
                    HubUtterance(id: $0.id, text: $0.text, speaker: "me", is_me: true, occurred_at: $0.timestamp)
                })
                lastSpeechSync = heard.last?.timestamp.addingTimeInterval(0.001) ?? lastSpeechSync
                if !mine.isEmpty { heardMeRecently = true; parts.append("\(mine.count) said") }
                if !heardMeRecently {
                    let voices = SpeechFilter.unnamedVoices(heard)
                    if !voices.isEmpty { unnamedVoices = voices }
                }
            } catch {
                // Older Screenpipe or audio off: screen capture still works.
            }
        }
        let history = BrowserHistory(settings: settings)
        for batch in history.newVisits() {
            do {
                try await hub.sendVisits(browser: batch.browser, batch.visits)
                history.commit(file: batch.file, cursor: batch.cursor)
            } catch {
                break
            }
        }
        statusLine = "Recording" + (parts.isEmpty ? "" : " · " + parts.joined(separator: ", "))
    }
}

extension ISO8601DateFormatter {
    static let withFractions: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}
