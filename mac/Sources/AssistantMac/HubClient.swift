import Foundation

/// An activity summary sent to the hub. Raw screen text is trimmed before it leaves the Mac.
struct HubEvent: Encodable, Equatable {
    let source: String
    let occurred_at: String
    let app: String?
    let window: String?
    let url: String?
    let text: String
}

struct HubClient {
    let baseURL: URL
    let token: String
    var session: URLSession = .shared

    func send(_ events: [HubEvent]) async throws {
        guard !events.isEmpty else { return }
        var req = URLRequest(url: baseURL.appendingPathComponent("events"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(events)
        let (_, resp) = try await session.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
    }

    func todaysPlan() async throws -> String {
        var req = URLRequest(url: baseURL.appendingPathComponent("plan/today"))
        // A local model can take a minute or two when it is busy.
        req.timeoutInterval = 300
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, resp) = try await session.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        struct Plan: Decodable { let plan: String }
        return try JSONDecoder().decode(Plan.self, from: data).plan
    }
}
