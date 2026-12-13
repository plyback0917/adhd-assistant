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
            Button(engine.isLoadingPlan ? "Writing your plan…" : "Show today's plan") {
                Task { await engine.loadPlan() }
            }
            .disabled(engine.isLoadingPlan)
            if engine.isLoadingPlan {
                ProgressView().controlSize(.small)
            }
            if !engine.plan.isEmpty {
                ScrollView { Text(engine.plan).font(.body).textSelection(.enabled) }
                    .frame(maxHeight: 260)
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
