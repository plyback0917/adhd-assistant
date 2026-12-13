import Foundation
import Security
import SwiftUI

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

    static let defaultExcluded = ["1Password", "Bitwarden", "Keychain Access", "Passwords", "LastPass", "Dashlane"]

    var excludedApps: [String] { lines(excludedAppsRaw) }
    var excludedWindowWords: [String] { lines(excludedWindowWordsRaw) }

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
