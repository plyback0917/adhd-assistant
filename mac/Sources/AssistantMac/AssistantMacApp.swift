import SwiftUI

/// Menu-bar app: always shows whether capture is on, with one-click pause.
@main
struct AssistantMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var engine = CaptureEngine(settings: .shared)

    var body: some Scene {
        MenuBarExtra {
            MenuContent(engine: engine)
        } label: {
            // Always shows whether it is recording: a red dot, or a pause sign. Alerts add a badge.
            if engine.isPaused {
                Image(systemName: engine.alerts.isEmpty ? "pause.circle" : "pause.circle.fill")
            } else {
                Image(systemName: engine.alerts.isEmpty ? "record.circle" : "record.circle.fill")
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(.red, .primary)
            }
        }
        .menuBarExtraStyle(.window)

        Settings {
            SettingsView(settings: .shared)
        }
    }
}

struct MenuContent: View {
    @ObservedObject var engine: CaptureEngine

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                MainWindowController.shared.show()
            } label: {
                Label("Open Assistant", systemImage: "rectangle.on.rectangle")
                    .font(.headline)
            }
            Divider()
            HStack(spacing: 6) {
                Circle().fill(engine.isPaused ? Color.secondary : Color.red).frame(width: 8, height: 8)
                Text(engine.statusLine).font(.headline)
            }
            if !engine.isPaused, !engine.nowLine.isEmpty {
                Text(engine.nowLine).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            if let error = engine.lastError {
                Text(error).font(.caption).foregroundStyle(.red)
            }
            if let guess = engine.guess {
                GuessRow(guess: guess, engine: engine)
            }
            if !engine.unnamedVoices.isEmpty {
                Divider()
                Text("Which voice is yours? Tap it once so only your speech is kept.")
                    .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                ForEach(engine.unnamedVoices) { voice in
                    Button("\u{201C}\(voice.sample)\u{201D}  This is me") { Task { await engine.thisIsMe(speakerId: voice.id) } }
                }
            }
            if !engine.alerts.isEmpty {
                Divider()
                Text("Needs a look").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                ForEach(engine.alerts.filter { $0.kind != "guess" }.prefix(6)) { alert in
                    AlertRow(alert: alert, engine: engine)
                }
            }
            Divider()
            if engine.isPaused {
                Button("Resume recording") { engine.resume() }
            } else {
                Button("Pause 15 minutes") { engine.pause(minutes: 15) }
                Button("Pause 1 hour") { engine.pause(minutes: 60) }
                Button("Pause until tomorrow") { engine.pauseUntilTomorrow() }
            }
            Button("Forget the last 15 minutes") { engine.forgetLast15() }
            Divider()
            Button(engine.isLoadingPlan ? "Writing your plan…" : "Show today's plan") {
                Task { await engine.loadPlan() }
            }
            .disabled(engine.isLoadingPlan)
            if engine.isLoadingPlan {
                ProgressView().controlSize(.small)
            }
            if !engine.plan.isEmpty {
                ScrollView { PlanView(text: engine.plan) }
                    .frame(maxHeight: 320)
            }
            Divider()
            SettingsLink { Text("Settings…") }
            Button("Quit") { NSApplication.shared.terminate(nil) }
        }
        .padding(14)
        .frame(width: 340)
        // Make the panel the key window so its buttons are active, not greyed out.
        // Draw buttons ourselves so they never look greyed out when the panel isn't the key window.
        .buttonStyle(MenuButtonStyle())
        .onAppear {
            NSApp.activate(ignoringOtherApps: true)
            DispatchQueue.main.async {
                NSApp.windows.first { $0.isVisible && $0.level.rawValue > NSWindow.Level.normal.rawValue }?.makeKey()
            }
        }
    }
}

/// One alert: tap the title to open the email or event, × to dismiss.
struct AlertRow: View {
    let alert: HubAlert
    @ObservedObject var engine: CaptureEngine

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: alert.severity == "high" ? "exclamationmark.triangle.fill" : "bell")
                .foregroundStyle(alert.severity == "high" ? Color.orange : Color.secondary)
            Button {
                if let s = alert.url, s.hasPrefix("/app/") {
                    // A screen of the assistant, e.g. Connections for a sign-in that needs redoing.
                    let route = s.split(separator: "#").dropFirst().first.map(String.init) ?? "now"
                    MainWindowController.shared.show(route: route)
                } else if let s = alert.url, let url = URL(string: s) { NSWorkspace.shared.open(url) }
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(alert.title).font(.callout.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                    if let body = alert.body, !body.isEmpty {
                        Text(body).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
            }
            Button {
                Task { await engine.dismiss(alert) }
            } label: {
                Image(systemName: "xmark").font(.caption)
            }
            .frame(width: 28)
            .help("Dismiss")
        }
    }
}

/// The assistant's guess at what Scott is doing. When it is unsure it asks; one tap answers.
struct GuessRow: View {
    let guess: HubGuess
    @ObservedObject var engine: CaptureEngine

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(guess.question ?? guess.activity).font(.callout).fixedSize(horizontal: false, vertical: true)
            if guess.question != nil {
                HStack {
                    Button("Yes") { Task { await engine.answer(guess, "yes") } }
                    Button("No") { Task { await engine.answer(guess, "no") } }
                }
            } else {
                Text("\(Int(guess.confidence * 100))% sure").font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

/// Run as a menu-bar ("accessory") app even when launched as a bare binary with `swift run`.
/// Without this, macOS treats the panel as inactive and draws every button disabled.
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
    }
}

/// Full-width, always-readable menu button with a hover highlight.
struct MenuButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        HoverRow(label: configuration.label, pressed: configuration.isPressed)
    }

    private struct HoverRow<Label: View>: View {
        let label: Label
        let pressed: Bool
        @State private var hovering = false

        var body: some View {
            label
                .foregroundStyle(.primary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 5)
                .padding(.horizontal, 8)
                .background(
                    RoundedRectangle(cornerRadius: 6)
                        .fill(Color.accentColor.opacity(pressed ? 0.45 : hovering ? 0.25 : 0))
                )
                .contentShape(Rectangle())
                .onHover { hovering = $0 }
        }
    }
}

/// Lays out the plan text: section headings, numbered tasks, indented "First step" lines.
/// Tolerates stray Markdown (**bold**, # headings) from the model.
struct PlanView: View {
    let text: String

    private enum Line { case heading(String), item(String), step(String), body(String) }

    private var lines: [Line] {
        text.split(whereSeparator: \.isNewline).compactMap { raw in
            var line = raw.trimmingCharacters(in: .whitespaces)
            line = line.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "__", with: "")
            while line.hasPrefix("#") { line.removeFirst() }
            line = line.trimmingCharacters(in: .whitespaces)
            if line.isEmpty { return nil }
            let lower = line.lowercased()
            if line == line.uppercased(), line.count <= 30, line.rangeOfCharacter(from: .letters) != nil {
                return .heading(line.trimmingCharacters(in: CharacterSet(charactersIn: ":")))
            }
            if lower.hasPrefix("first step") { return .step(line) }
            if let first = line.first, first.isNumber || line.hasPrefix("- ") || line.hasPrefix("• ") {
                return .item(line.hasPrefix("- ") || line.hasPrefix("• ") ? "•" + line.dropFirst(1) : line)
            }
            return .body(line)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                switch line {
                case .heading(let t):
                    Text(t.capitalized)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .padding(.top, index == 0 ? 0 : 8)
                case .item(let t):
                    Text(t).font(.body.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                case .step(let t):
                    Text(t).font(.callout).foregroundStyle(.secondary)
                        .padding(.leading, 16).fixedSize(horizontal: false, vertical: true)
                case .body(let t):
                    Text(t).font(.callout).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
        .padding(.vertical, 4)
    }
}
