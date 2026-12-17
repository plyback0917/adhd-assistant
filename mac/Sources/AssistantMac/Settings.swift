import Foundation
import Security
import SwiftUI
import ApplicationServices
import AppKit

/// User settings. Secrets (hub token, Screenpipe key) live in the macOS Keychain.
final class AppSettings: ObservableObject {
    static let shared = AppSettings()

    @AppStorage("hubURL") var hubURL: String = "http://localhost:8787"
    @AppStorage("screenpipeURL") var screenpipeURL: String = "http://localhost:3030"
    @AppStorage("captureIntervalSeconds") var captureIntervalSeconds: Double = 60
    /// Apps never captured. Matched case-insensitively against Screenpipe's app_name.
    @AppStorage("excludedApps") var excludedAppsRaw: String = AppSettings.defaultExcluded.joined(separator: "\n")
    /// Window titles containing any of these words are skipped (banking, private windows).
    @AppStorage("excludedWindowWords") var excludedWindowWordsRaw: String =
        ["Private Browsing", "Incognito", "bank", "Monzo", "Revolut", "PayPal", "password"].joined(separator: "\n")

    /// Websites never recorded (banking, health). Matched on the host and its subdomains.
    @AppStorage("excludedDomains") var excludedDomainsRaw: String =
        ["monzo.com", "revolut.com", "paypal.com", "hsbc.co.uk", "barclays.co.uk", "lloydsbank.com", "natwest.com",
         "santander.co.uk", "nhs.uk"].joined(separator: "\n")
    /// Microphone: transcribed on this Mac by Screenpipe; only the voice with this name is kept.
    @AppStorage("recordSpeech") var recordSpeech: Bool = true
    @AppStorage("myVoiceName") var myVoiceName: String = "Scott"
    /// Safari history needs Full Disk Access, so it is off until turned on.
    @AppStorage("readSafariHistory") var readSafariHistory: Bool = false

    static let defaultExcluded = ["1Password", "Bitwarden", "Keychain Access", "Passwords", "LastPass", "Dashlane"]

    var excludedApps: [String] { lines(excludedAppsRaw) }
    var excludedWindowWords: [String] { lines(excludedWindowWordsRaw) }
    var excludedDomains: [String] { lines(excludedDomainsRaw) }

    var hubToken: String {
        get { Keychain.read("hubToken") ?? "" }
        set { Keychain.write("hubToken", newValue); objectWillChange.send() }
    }
    var screenpipeKey: String {
        get { Keychain.read("screenpipeKey") ?? "" }
        set { Keychain.write("screenpipeKey", newValue); objectWillChange.send() }
    }

    private func lines(_ s: String) -> [String] {
        s.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }
}

enum Keychain {
    private static let service = "com.adhd-assistant.mac"

    static func read(_ key: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func write(_ key: String, _ value: String) {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        SecItemDelete(base as CFDictionary)
        guard !value.isEmpty else { return }
        var add = base
        add[kSecValueData as String] = Data(value.utf8)
        SecItemAdd(add as CFDictionary, nil)
    }
}

struct SettingsView: View {
    @ObservedObject var settings: AppSettings
    @State private var token = ""
    @State private var screenpipeKey = ""

    var body: some View {
        Form {
            Section("Hub") {
                TextField("Hub URL", text: $settings.hubURL)
                SecureField("Hub token", text: $token)
            }
            Section("Screenpipe") {
                TextField("Screenpipe URL", text: $settings.screenpipeURL)
                SecureField("Screenpipe API key", text: $screenpipeKey)
            }
            Section("Never capture these apps (one per line)") {
                TextEditor(text: $settings.excludedAppsRaw).frame(height: 90)
            }
            Section("Skip windows whose title contains (one per line)") {
                TextEditor(text: $settings.excludedWindowWordsRaw).frame(height: 90)
            }
            Section("Never record these websites (one per line)") {
                TextEditor(text: $settings.excludedDomainsRaw).frame(height: 90)
            }
            Section("Speech") {
                Toggle("Listen to the microphone (transcribed on this Mac)", isOn: $settings.recordSpeech)
                TextField("Your voice's name in Screenpipe", text: $settings.myVoiceName)
                Text("Only speech from this voice is kept. Other people's voices and sound from videos or calls are dropped.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("Window titles and Safari") {
                HStack {
                    Text(AXIsProcessTrusted() ? "Accessibility: on" : "Accessibility: off (only app names are recorded)")
                    Spacer()
                    if !AXIsProcessTrusted() {
                        Button("Turn on") { ActivityTracker.requestAccessibility() }
                    }
                }
                Toggle("Read Safari history (needs Full Disk Access)", isOn: $settings.readSafariHistory)
                if settings.readSafariHistory,
                   !FileManager.default.isReadableFile(atPath: NSHomeDirectory() + "/Library/Safari/History.db") {
                    Button("Open Full Disk Access settings") {
                        NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")!)
                    }
                }
                Text("Screenpipe keeps its own short local recording (2 days) even while the assistant is paused.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Button("Save secrets") {
                settings.hubToken = token
                settings.screenpipeKey = screenpipeKey
            }
        }
        .padding()
        .frame(width: 460)
        .onAppear {
            token = settings.hubToken
            screenpipeKey = settings.screenpipeKey
        }
    }
}
