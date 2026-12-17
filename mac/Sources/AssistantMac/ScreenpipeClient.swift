import Foundation

/// One item from Screenpipe's local /search API (screen text from OCR or accessibility).
struct ScreenItem: Equatable {
    let timestamp: Date
    let appName: String
    let windowName: String
    let text: String
}

/// One transcribed stretch of microphone audio.
struct SpeechItem: Equatable {
    let id: String
    let timestamp: Date
    let text: String
    let isInput: Bool
    let speakerId: Int?
    let speakerName: String?
}

/// Talks to the Screenpipe app running on this Mac (default http://localhost:3030).
struct ScreenpipeClient {
    let baseURL: URL
    let apiKey: String
    var session: URLSession = .shared

    /// Fetches screen text captured after `since`, oldest first, paging through results.
    func screenText(since: Date, maxItems: Int = 200) async throws -> [ScreenItem] {
        var items: [ScreenItem] = []
        var offset = 0
        let iso = ISO8601DateFormatter()
        while items.count < maxItems {
            var comps = URLComponents(url: baseURL.appendingPathComponent("search"), resolvingAgainstBaseURL: false)!
            comps.queryItems = [
                URLQueryItem(name: "content_type", value: "ocr"),
                URLQueryItem(name: "start_time", value: iso.string(from: since)),
                URLQueryItem(name: "limit", value: "20"),
                URLQueryItem(name: "offset", value: String(offset)),
            ]
            var req = URLRequest(url: comps.url!)
            req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
            req.setValue("api", forHTTPHeaderField: "X-Screenpipe-Client")
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
                throw URLError(.badServerResponse)
            }
            let page = try Self.decode(data)
            items += page
            if page.count < 20 { break }
            offset += 20
        }
        return items.sorted { $0.timestamp < $1.timestamp }
    }

    /// Transcribed speech since `since`, oldest first.
    func speech(since: Date, maxItems: Int = 200) async throws -> [SpeechItem] {
        var items: [SpeechItem] = []
        var offset = 0
        let iso = ISO8601DateFormatter()
        while items.count < maxItems {
            var comps = URLComponents(url: baseURL.appendingPathComponent("search"), resolvingAgainstBaseURL: false)!
            comps.queryItems = [
                URLQueryItem(name: "content_type", value: "audio"),
                URLQueryItem(name: "start_time", value: iso.string(from: since)),
                URLQueryItem(name: "limit", value: "50"),
                URLQueryItem(name: "offset", value: String(offset)),
            ]
            let data = try await get(comps.url!)
            let page = try Self.decodeSpeech(data)
            items += page
            if page.count < 50 { break }
            offset += 50
        }
        return items.sorted { $0.timestamp < $1.timestamp }
    }

    /// Names a voice in Screenpipe ("This is me"), so later speech from it is recognised.
    func nameSpeaker(id: Int, name: String) async throws {
        var req = URLRequest(url: baseURL.appendingPathComponent("speakers/update"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        req.setValue("api", forHTTPHeaderField: "X-Screenpipe-Client")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["id": id, "name": name])
        let (_, resp) = try await session.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
    }

    private func get(_ url: URL) async throws -> Data {
        var req = URLRequest(url: url)
        req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        req.setValue("api", forHTTPHeaderField: "X-Screenpipe-Client")
        let (data, resp) = try await session.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return data
    }

    static func decodeSpeech(_ data: Data) throws -> [SpeechItem] {
        struct Response: Decodable {
            struct Item: Decodable { let type: String; let content: Content }
            struct Speaker: Decodable { let id: Int?; let name: String? }
            struct Content: Decodable {
                let chunk_id: Int?
                let offset_index: Int?
                let transcription: String?
                let timestamp: String?
                let device_type: String?
                let speaker: Speaker?
            }
            let data: [Item]
        }
        let parsed = try JSONDecoder().decode(Response.self, from: data)
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let isoPlain = ISO8601DateFormatter()
        return parsed.data.compactMap { item in
            let c = item.content
            guard item.type.lowercased() == "audio",
                  let text = c.transcription?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty,
                  let ts = c.timestamp, let date = iso.date(from: ts) ?? isoPlain.date(from: ts) else { return nil }
            return SpeechItem(id: "\(c.chunk_id ?? 0)-\(c.offset_index ?? 0)", timestamp: date, text: text,
                              isInput: (c.device_type ?? "Input").lowercased() == "input",
                              speakerId: c.speaker?.id, speakerName: c.speaker?.name)
        }
    }

    static func decode(_ data: Data) throws -> [ScreenItem] {
        struct Response: Decodable {
            struct Item: Decodable { let type: String; let content: Content }
            struct Content: Decodable {
                let text: String?
                let timestamp: String?
                let app_name: String?
                let window_name: String?
            }
            let data: [Item]
        }
        let parsed = try JSONDecoder().decode(Response.self, from: data)
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let isoPlain = ISO8601DateFormatter()
        return parsed.data.compactMap { item in
            let c = item.content
            guard let text = c.text, !text.isEmpty, let ts = c.timestamp,
                  let date = iso.date(from: ts) ?? isoPlain.date(from: ts) else { return nil }
            return ScreenItem(timestamp: date, appName: c.app_name ?? "", windowName: c.window_name ?? "", text: text)
        }
    }
}
