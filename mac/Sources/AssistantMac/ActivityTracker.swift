import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import IOKit.ps

/// One stretch of the same thing on screen, as sent to the hub's /activity/spans.
struct ActivitySpan: Encodable, Equatable {
    var kind: String          // active, idle, locked, asleep, private
    var app: String?
    var bundle_id: String?
    var title: String?
    var url: String?
    var started_at: Date
    var ended_at: Date

    func sameThing(as other: ActivitySpan) -> Bool {
        kind == other.kind && app == other.app && title == other.title && url == other.url
    }
}

/// What the tracker sees at one moment.
struct Sample: Equatable {
    var kind: String
    var app: String?
    var bundleId: String?
    var title: String?
    var url: String?
    var at: Date
}

/// Turns samples into spans. Pure logic, so it can be unit tested without a screen.
struct SpanBuilder {
    private(set) var closed: [ActivitySpan] = []
    private(set) var open: ActivitySpan?
    /// A gap longer than this between samples (the Mac was asleep, the app was stopped) ends the span.
    var maxGap: TimeInterval = 20

    mutating func add(_ s: Sample) {
        let span = ActivitySpan(kind: s.kind, app: s.app, bundle_id: s.bundleId, title: s.title, url: s.url,
                                started_at: s.at, ended_at: s.at)
        if var current = open {
            if current.sameThing(as: span), s.at.timeIntervalSince(current.ended_at) <= maxGap {
                current.ended_at = s.at
                open = current
                return
            }
            // Close the old span where the new one starts, unless there was a long gap.
            if s.at.timeIntervalSince(current.ended_at) <= maxGap { current.ended_at = s.at }
            closed.append(current)
        }
        open = span
    }

    /// Adds a finished span directly (sleep or lock, reported after the fact).
    mutating func addClosed(kind: String, from: Date, to: Date) {
        guard to > from else { return }
        if var current = open {
            current.ended_at = min(max(current.ended_at, current.started_at), from)
            if current.ended_at > current.started_at { closed.append(current) }
            open = nil
        }
        closed.append(ActivitySpan(kind: kind, app: nil, bundle_id: nil, title: nil, url: nil, started_at: from, ended_at: to))
    }

    /// Spans ready to send: everything closed plus a copy of the open one (the hub merges re-sends).
    mutating func drain() -> [ActivitySpan] {
        var out = closed
        closed = []
        if let o = open, o.ended_at > o.started_at { out.append(o) }
        return out
    }

    /// Put spans back after a failed send, keeping at most `cap` of them.
    mutating func restore(_ spans: [ActivitySpan], cap: Int = 2000) {
        let keep = spans.filter { s in s != open }
        closed = Array((keep + closed).suffix(cap))
    }

    mutating func reset() {
        closed = []
        open = nil
    }
}

/// Watches what is in front of Scott, cheaply.
///
/// - App switches arrive as notifications (free). A 5 second timer reads the window title and
///   idle time only; it does no screen capture or OCR (Screenpipe does that, at low rate).
/// - The timer slows to 30 seconds when the screen is idle and stops while the screen sleeps.
/// - Window titles need Accessibility for this app; without it, spans carry the app only.
@MainActor
final class ActivityTracker {
    private var builder = SpanBuilder()
    private var timer: Timer?
    private var flushTimer: Timer?
    private var sleptAt: Date?
    private var lockedAt: Date?
    private var paused = false
    private let settings: AppSettings
    private let hub: () -> HubClient
    private(set) var current: Sample?
    var onChange: ((Sample) -> Void)?

    static let idleAfter: TimeInterval = 120

    init(settings: AppSettings, hub: @escaping () -> HubClient) {
        self.settings = settings
        self.hub = hub
        let ws = NSWorkspace.shared.notificationCenter
        ws.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.sample() }
        }
        ws.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.sleptAt = Date(); self?.stopTimer() }
        }
        ws.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.woke(kind: "asleep", since: \.sleptAt) }
        }
        ws.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.stopTimer() }
        }
        ws.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.startTimer(interval: 5) }
        }
        let dist = DistributedNotificationCenter.default()
        dist.addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.lockedAt = Date(); self?.stopTimer() }
        }
        dist.addObserver(forName: .init("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.woke(kind: "locked", since: \.lockedAt) }
        }
        startTimer(interval: 5)
        flushTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in await self?.flush() }
        }
        flushTimer?.tolerance = 5
        sample()
    }

    func setPaused(_ value: Bool) {
        guard value != paused else { return }
        paused = value
        // Never keep or back-fill anything from a pause.
        builder.reset()
        if !value { sample() }
    }

    private func woke(kind: String, since keyPath: ReferenceWritableKeyPath<ActivityTracker, Date?>) {
        if let start = self[keyPath: keyPath], !paused {
            builder.addClosed(kind: kind, from: start, to: Date())
        }
        self[keyPath: keyPath] = nil
        startTimer(interval: 5)
        sample()
    }

    private func startTimer(interval: TimeInterval) {
        if let t = timer, t.timeInterval == interval { return }
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in self?.sample() }
        }
        timer?.tolerance = interval / 5
    }

    private func stopTimer() {
        timer?.invalidate()
        timer = nil
    }

    func sample() {
        guard !paused, lockedAt == nil, sleptAt == nil else { return }
        let s = Self.read(settings: settings)
        // Back off while idle: nothing changes quickly when nobody is at the keyboard.
        startTimer(interval: s.kind == "idle" ? 30 : 5)
        if s.app != current?.app || s.title != current?.title || s.kind != current?.kind { onChange?(s) }
        current = s
        builder.add(s)
    }

    func flush() async {
        guard !paused else { return }
        let spans = builder.drain()
        guard !spans.isEmpty else { return }
        do {
            try await hub().sendSpans(spans, power: Self.power())
        } catch {
            builder.restore(spans)
        }
    }

    // MARK: - Reading the screen state

    static func read(settings: AppSettings) -> Sample {
        let now = Date()
        let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
        guard let app = NSWorkspace.shared.frontmostApplication else {
            return Sample(kind: idle >= idleAfter ? "idle" : "active", at: now)
        }
        let name = app.localizedName
        var title: String?
        var url: String?
        if AXIsProcessTrusted() {
            (title, url) = windowInfo(pid: app.processIdentifier)
        }
        let kind = idle >= idleAfter ? "idle" : "active"
        if isExcluded(app: name, title: title, url: url, settings: settings) {
            return Sample(kind: "private", at: now)
        }
        return Sample(kind: kind, app: name, bundleId: app.bundleIdentifier, title: title, url: url, at: now)
    }

    nonisolated static func isExcluded(app: String?, title: String?, url: String?, settings: AppSettings) -> Bool {
        let a = (app ?? "").lowercased()
        if settings.excludedApps.contains(where: { !$0.isEmpty && a.contains($0.lowercased()) }) { return true }
        let t = (title ?? "").lowercased()
        if settings.excludedWindowWords.contains(where: { !$0.isEmpty && t.contains($0.lowercased()) }) { return true }
        if let host = url.flatMap({ URL(string: $0)?.host?.lowercased() }) {
            if settings.excludedDomains.contains(where: { d in let d = d.lowercased(); return host == d || host.hasSuffix("." + d) }) {
                return true
            }
        }
        return false
    }

    /// Focused window title, and the page URL for browsers that expose it (Safari does).
    nonisolated static func windowInfo(pid: pid_t) -> (String?, String?) {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var window: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &window) == .success,
              let win = window else { return (nil, nil) }
        let element = win as! AXUIElement
        var title: CFTypeRef?
        AXUIElementCopyAttributeValue(element, kAXTitleAttribute as CFString, &title)
        var doc: CFTypeRef?
        AXUIElementCopyAttributeValue(element, kAXDocumentAttribute as CFString, &doc)
        let docString = doc as? String
        let url = docString.flatMap { $0.hasPrefix("http") ? $0 : nil }
        return (title as? String, url)
    }

    nonisolated static func power() -> (onBattery: Bool, percent: Double?) {
        guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let list = IOPSCopyPowerSourcesList(info)?.takeRetainedValue() as? [CFTypeRef] else { return (false, nil) }
        for source in list {
            guard let d = IOPSGetPowerSourceDescription(info, source)?.takeUnretainedValue() as? [String: Any] else { continue }
            let onBattery = (d[kIOPSPowerSourceStateKey] as? String) == kIOPSBatteryPowerValue
            let cap = d[kIOPSCurrentCapacityKey] as? Double
            let max = d[kIOPSMaxCapacityKey] as? Double
            return (onBattery, cap.flatMap { c in max.map { c / $0 * 100 } })
        }
        return (false, nil)
    }

    /// Asks macOS to show the Accessibility prompt. Only called from a button in Settings.
    nonisolated static func requestAccessibility() {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    }
}
