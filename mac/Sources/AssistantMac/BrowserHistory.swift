import Foundation
import SQLite3

struct PageVisit: Encodable, Equatable {
    let url: String
    let title: String?
    let visited_at: Date
    let duration_s: Int?
}

/// Reads new visits from Chrome's (and, with Full Disk Access, Safari's) local history.
/// Cheap: it only opens a history file when its modification time changed, and reads a copy
/// so the browser is never blocked. Private/Incognito windows are never in these files.
struct BrowserHistory {
    let settings: AppSettings
    private let fm = FileManager.default
    private let home = FileManager.default.homeDirectoryForCurrentUser

    init(settings: AppSettings) {
        self.settings = settings
    }

    /// Chrome profiles: Default, Profile 1, ...
    func chromeHistoryFiles() -> [URL] {
        let base = home.appendingPathComponent("Library/Application Support/Google/Chrome")
        guard let names = try? fm.contentsOfDirectory(atPath: base.path) else { return [] }
        return names.filter { $0 == "Default" || $0.hasPrefix("Profile ") }
            .map { base.appendingPathComponent($0).appendingPathComponent("History") }
            .filter { fm.fileExists(atPath: $0.path) }
    }

    func safariHistoryFile() -> URL? {
        let f = home.appendingPathComponent("Library/Safari/History.db")
        return settings.readSafariHistory && fm.isReadableFile(atPath: f.path) ? f : nil
    }

    /// New visits since the saved cursor for each file. Cursors move forward only once sent.
    func newVisits() -> [(browser: String, file: URL, visits: [PageVisit], cursor: Double)] {
        var out: [(browser: String, file: URL, visits: [PageVisit], cursor: Double)] = []
        for file in chromeHistoryFiles() where changed(file) {
            if let r = read(file: file, chrome: true) { out.append((browser: "chrome", file: file, visits: r.0, cursor: r.1)) }
        }
        if let f = safariHistoryFile(), changed(f), let r = read(file: f, chrome: false) {
            out.append((browser: "safari", file: f, visits: r.0, cursor: r.1))
        }
        return out
    }

    func commit(file: URL, cursor: Double) {
        UserDefaults.standard.set(cursor, forKey: "history.cursor.\(file.path)")
        UserDefaults.standard.set(mtime(file), forKey: "history.mtime.\(file.path)")
    }

    /// After a pause: skip everything that happened while paused.
    func skipToNow() {
        let now = Date()
        for file in chromeHistoryFiles() {
            UserDefaults.standard.set(Self.chromeTime(now), forKey: "history.cursor.\(file.path)")
        }
        if let f = safariHistoryFile() {
            UserDefaults.standard.set(now.timeIntervalSinceReferenceDate, forKey: "history.cursor.\(f.path)")
        }
    }

    private func mtime(_ file: URL) -> Double {
        ((try? fm.attributesOfItem(atPath: file.path)[.modificationDate]) as? Date)?.timeIntervalSince1970 ?? 0
    }

    private func changed(_ file: URL) -> Bool {
        mtime(file) != UserDefaults.standard.double(forKey: "history.mtime.\(file.path)")
    }

    /// Chrome stores microseconds since 1601-01-01.
    static func chromeTime(_ d: Date) -> Double { (d.timeIntervalSince1970 + 11_644_473_600) * 1_000_000 }
    static func fromChrome(_ t: Double) -> Date { Date(timeIntervalSince1970: t / 1_000_000 - 11_644_473_600) }

    private func read(file: URL, chrome: Bool) -> ([PageVisit], Double)? {
        let key = "history.cursor.\(file.path)"
        // First run: start from now rather than importing years of history.
        var cursor = UserDefaults.standard.double(forKey: key)
        if cursor == 0 {
            cursor = chrome ? Self.chromeTime(Date()) : Date().timeIntervalSinceReferenceDate
            UserDefaults.standard.set(cursor, forKey: key)
        }
        let tmp = fm.temporaryDirectory.appendingPathComponent("assistant-history-\(UUID().uuidString)")
        defer {
            for ext in ["", "-journal", "-wal", "-shm"] { try? fm.removeItem(atPath: tmp.path + ext) }
        }
        do {
            try fm.copyItem(at: file, to: tmp)
            for ext in ["-journal", "-wal"] where fm.fileExists(atPath: file.path + ext) {
                try? fm.copyItem(atPath: file.path + ext, toPath: tmp.path + ext)
            }
        } catch {
            return nil
        }
        var db: OpaquePointer?
        guard sqlite3_open_v2(tmp.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { return nil }
        defer { sqlite3_close(db) }
        let sql = chrome
            ? "SELECT u.url, u.title, v.visit_time, v.visit_duration FROM visits v JOIN urls u ON u.id = v.url WHERE v.visit_time > ? ORDER BY v.visit_time LIMIT 500"
            : "SELECT i.url, v.title, v.visit_time, 0 FROM history_visits v JOIN history_items i ON i.id = v.history_item WHERE v.visit_time > ? ORDER BY v.visit_time LIMIT 500"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return nil }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_double(stmt, 1, cursor)
        var visits: [PageVisit] = []
        var last = cursor
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let u = sqlite3_column_text(stmt, 0) else { continue }
            let url = String(cString: u)
            let title = sqlite3_column_text(stmt, 1).map { String(cString: $0) }
            let t = sqlite3_column_double(stmt, 2)
            last = max(last, t)
            let date = chrome ? Self.fromChrome(t) : Date(timeIntervalSinceReferenceDate: t)
            let dur = chrome ? Int(sqlite3_column_int64(stmt, 3) / 1_000_000) : nil
            guard url.hasPrefix("http"),
                  !ActivityTracker.isExcluded(app: nil, title: title, url: url, settings: settings) else { continue }
            visits.append(PageVisit(url: Self.strip(url), title: title, visited_at: date, duration_s: dur))
        }
        return (visits, last)
    }

    /// Drop query strings and fragments (search terms, tokens) before anything leaves this file.
    static func strip(_ url: String) -> String {
        guard var c = URLComponents(string: url) else { return url }
        c.query = nil
        c.fragment = nil
        return c.string ?? url
    }
}
