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

/// Something the hub noticed that needs a look: a flight change, a security notice, a deadline.
struct HubAlert: Decodable, Identifiable, Equatable {
    let id: Int
    let kind: String
    let severity: String
    let title: String
    let body: String?
    let url: String?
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

    func alerts() async throws -> [HubAlert] {
        var components = URLComponents(url: baseURL.appendingPathComponent("alerts"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "unseen", value: "1")]
        var req = URLRequest(url: components.url!)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, resp) = try await session.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try JSONDecoder().decode([HubAlert].self, from: data)
    }

    func markSeen(_ id: Int) async throws {
        var req = URLRequest(url: baseURL.appendingPathComponent("alerts/\(id)/seen"))
        req.httpMethod = "POST"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        _ = try await session.data(for: req)
    }
}
