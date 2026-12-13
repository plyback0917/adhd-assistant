import Foundation

/// One item from Screenpipe's local /search API (screen text from OCR or accessibility).
struct ScreenItem: Equatable {
    let timestamp: Date
    let appName: String
    let windowName: String
    let text: String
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
