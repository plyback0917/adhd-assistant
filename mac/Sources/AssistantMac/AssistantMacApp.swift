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
            Image(systemName: engine.isPaused ? "pause.circle" : "brain.head.profile")
        }
        .menuBarExtraStyle(.window)

        Settings {
            SettingsView(settings: .shared)
        }
    }
}

struct MenuContent: View {
    @ObservedObject var engine: CaptureEngine
    @State private var plan: String = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(engine.statusLine).font(.headline)
            if let error = engine.lastError {
                Text(error).font(.caption).foregroundStyle(.red)
            }
            Divider()
            if engine.isPaused {
                Button("Resume capture") { engine.resume() }
            } else {
                Button("Pause 30 minutes") { engine.pause(for: 30 * 60) }
                Button("Pause 1 hour") { engine.pause(for: 60 * 60) }
                Button("Pause until tomorrow") { engine.pauseUntilTomorrow() }
            }
            Divider()
            Button("Show today's plan") {
                Task { plan = (try? await engine.hub.todaysPlan()) ?? "Couldn't reach the hub." }
            }
            if !plan.isEmpty {
                ScrollView { Text(plan).font(.body).textSelection(.enabled) }
                    .frame(maxHeight: 260)
            }
            Divider()
            SettingsLink { Text("Settings…") }
            Button("Quit") { NSApplication.shared.terminate(nil) }
        }
        .padding(14)
        .frame(width: 340)
        // Make the panel the key window so its buttons are active, not greyed out.
        .onAppear { NSApp.activate(ignoringOtherApps: true) }
    }
}

/// Run as a menu-bar ("accessory") app even when launched as a bare binary with `swift run`.
/// Without this, macOS treats the panel as inactive and draws every button disabled.
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
    }
}
