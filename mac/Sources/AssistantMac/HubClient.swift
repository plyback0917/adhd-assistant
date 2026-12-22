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

/// Whether the hub is recording, as shown in the menu bar.
struct CaptureState: Decodable, Equatable {
    let recording: Bool
    let paused_until: String?
}

/// The assistant's best guess at what Scott is doing.
struct HubGuess: Decodable, Equatable {
    let id: Int
    let activity: String
    let intent: String?
    let confidence: Double
    let question: String?
    let answer: String?
}

struct HubNow: Decodable {
    let capture: CaptureState
    let guess: HubGuess?
}

/// One line of speech sent to the hub. Only Scott's own voice is marked is_me.
struct HubUtterance: Encodable {
    let id: String
    let text: String
    let speaker: String?
    let is_me: Bool
    let occurred_at: Date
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

    private func request(_ path: String, method: String = "GET", query: [URLQueryItem] = []) -> URLRequest {
        var comps = URLComponents(url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { comps.queryItems = query }
        var req = URLRequest(url: comps.url!)
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return req
    }

    @discardableResult
    private func send(_ req: URLRequest, json body: Encodable? = nil) async throws -> Data {
        var req = req
        if let body {
            let enc = JSONEncoder()
            enc.dateEncodingStrategy = .iso8601
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try enc.encode(AnyEncodable(body))
        }
        let (data, resp) = try await session.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return data
    }

    func sendSpans(_ spans: [ActivitySpan], power: (onBattery: Bool, percent: Double?)) async throws {
        struct Power: Encodable { let on_battery: Bool; let percent: Double? }
        struct Body: Encodable { let device = "mac"; let spans: [ActivitySpan]; let power: Power }
        for chunk in stride(from: 0, to: spans.count, by: 500) {
            let part = Array(spans[chunk..<min(chunk + 500, spans.count)])
            try await send(request("activity/spans", method: "POST"),
                           json: Body(spans: part, power: Power(on_battery: power.onBattery, percent: power.percent)))
        }
    }

    func sendVisits(browser: String, _ visits: [PageVisit]) async throws {
        struct Body: Encodable { let browser: String; let visits: [PageVisit] }
        guard !visits.isEmpty else { return }
        try await send(request("activity/visits", method: "POST"), json: Body(browser: browser, visits: visits))
    }

    func sendSpeech(_ utterances: [HubUtterance]) async throws {
        struct Body: Encodable { let device = "mac"; let utterances: [HubUtterance] }
        guard !utterances.isEmpty else { return }
        try await send(request("activity/speech", method: "POST"), json: Body(utterances: utterances))
    }

    func captureState() async throws -> CaptureState {
        try JSONDecoder().decode(CaptureState.self, from: try await send(request("capture/state")))
    }

    func pause(minutes: Int?) async throws {
        struct Minutes: Encodable { let minutes: Int }
        struct Tomorrow: Encodable { let until = "tomorrow" }
        let req = request("capture/pause", method: "POST")
        if let minutes { try await send(req, json: Minutes(minutes: minutes)) } else { try await send(req, json: Tomorrow()) }
    }

    func resume() async throws {
        try await send(request("capture/resume", method: "POST"))
    }

    /// Deletes everything captured in the last `minutes` minutes.
    func forget(minutes: Int) async throws {
        try await send(request("activity", method: "DELETE", query: [URLQueryItem(name: "minutes", value: String(minutes))]))
    }

    func now() async throws -> HubNow {
        try JSONDecoder().decode(HubNow.self, from: try await send(request("activity/now")))
    }

    func answerGuess(_ id: Int, answer: String) async throws {
        struct Body: Encodable { let answer: String }
        try await send(request("guesses/\(id)/answer", method: "POST"), json: Body(answer: answer))
    }

    /// Hands the moodlemobile://token=… link from the sign-in window to the hub; returns your name.
    func finishMoodle(link: String) async throws -> String? {
        struct Body: Encodable { let url: String }
        struct Answer: Decodable { let connected: Bool; let name: String? }
        var req = request("setup/moodle/finish", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(Body(url: link))
        let (data, resp) = try await session.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else {
            struct Err: Decodable { let error: String }
            let msg = (try? JSONDecoder().decode(Err.self, from: data))?.error ?? "QMplus didn't connect"
            throw NSError(domain: "Hub", code: 1, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        return try JSONDecoder().decode(Answer.self, from: data).name
    }

    func reportPermissions(accessibility: Bool) async throws {
        struct Body: Encodable { let accessibility: Bool }
        try await send(request("setup/permissions/report", method: "POST"), json: Body(accessibility: accessibility))
    }

    func markSeen(_ id: Int) async throws {
        var req = URLRequest(url: baseURL.appendingPathComponent("alerts/\(id)/seen"))
        req.httpMethod = "POST"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        _ = try await session.data(for: req)
    }
}

/// Lets `send` take any Encodable body.
private struct AnyEncodable: Encodable {
    let value: Encodable
    init(_ value: Encodable) { self.value = value }
    func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
}
