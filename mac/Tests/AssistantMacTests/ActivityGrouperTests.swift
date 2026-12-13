import XCTest
@testable import AssistantMac

final class ActivityGrouperTests: XCTestCase {
    private func item(_ t: TimeInterval, _ app: String, _ window: String, _ text: String) -> ScreenItem {
        ScreenItem(timestamp: Date(timeIntervalSince1970: t), appName: app, windowName: window, text: text)
    }

    func testGroupsByWindowAndDeduplicatesLines() {
        let items = [
            item(0, "Microsoft Word", "ECS essay.docx", "Methodology\nSampling was random"),
            item(30, "Microsoft Word", "ECS essay.docx", "Methodology\nSampling was random\nWe surveyed 40 students"),
            item(60, "Messages", "Sam", "Sam: can you send the slides tonight?"),
        ]
        let events = ActivityGrouper.events(from: items, excludedApps: [], excludedWindowWords: [])
        XCTAssertEqual(events.count, 2)
        XCTAssertEqual(events[0].text, "Methodology\nSampling was random\nWe surveyed 40 students")
        XCTAssertEqual(events[1].app, "Messages")
    }

    func testSkipsExcludedAppsAndWindows() {
        let items = [
            item(0, "1Password 8", "Vault", "secret"),
            item(10, "Safari", "Monzo – Private Browsing", "balance"),
            item(20, "Safari", "QMplus: ECS501", "Assignment due 18 Dec"),
        ]
        let events = ActivityGrouper.events(from: items, excludedApps: AppSettings.defaultExcluded,
                                            excludedWindowWords: ["Private Browsing", "Monzo"])
        XCTAssertEqual(events.map(\.window), ["QMplus: ECS501"])
    }

    func testDecodesScreenpipeSearchResponse() throws {
        let json = """
        {"data":[{"type":"OCR","content":{"frame_id":1,"text":"Hello","timestamp":"2026-12-13T10:00:00.123Z","app_name":"Safari","window_name":"QMplus"}}],
         "pagination":{"limit":20,"offset":0,"total":1}}
        """
        let items = try ScreenpipeClient.decode(Data(json.utf8))
        XCTAssertEqual(items.first?.appName, "Safari")
        XCTAssertEqual(items.first?.text, "Hello")
    }
}
