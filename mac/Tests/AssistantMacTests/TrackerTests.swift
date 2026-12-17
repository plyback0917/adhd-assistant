import XCTest
@testable import AssistantMac

final class SpanBuilderTests: XCTestCase {
    private func s(_ t: TimeInterval, _ app: String?, _ title: String? = nil, kind: String = "active") -> Sample {
        Sample(kind: kind, app: app, bundleId: nil, title: title, url: nil, at: Date(timeIntervalSince1970: t))
    }

    func testExtendsWhileNothingChangesAndSplitsOnChange() {
        var b = SpanBuilder()
        b.add(s(0, "Word", "Essay"))
        b.add(s(5, "Word", "Essay"))
        b.add(s(10, "Safari", "YouTube"))
        let spans = b.drain()
        XCTAssertEqual(spans.count, 1) // the open Safari span has no length yet
        XCTAssertEqual(spans[0].app, "Word")
        XCTAssertEqual(spans[0].ended_at, Date(timeIntervalSince1970: 10))
    }

    func testLongGapEndsTheSpanWhereItWasLastSeen() {
        var b = SpanBuilder()
        b.add(s(0, "Word"))
        b.add(s(5, "Word"))
        b.add(s(600, "Word"))
        b.add(s(605, "Word"))
        let spans = b.drain()
        XCTAssertEqual(spans.map { $0.ended_at.timeIntervalSince1970 }, [5, 605])
    }

    func testSleepIsAddedAsItsOwnSpan() {
        var b = SpanBuilder()
        b.add(s(0, "Word"))
        b.add(s(5, "Word"))
        b.addClosed(kind: "asleep", from: Date(timeIntervalSince1970: 5), to: Date(timeIntervalSince1970: 3600))
        XCTAssertEqual(b.drain().map(\.kind), ["active", "asleep"])
    }
}

final class SpeechFilterTests: XCTestCase {
    private func item(_ text: String, speaker: Int?, name: String?, input: Bool = true) -> SpeechItem {
        SpeechItem(id: text, timestamp: Date(), text: text, isInput: input, speakerId: speaker, speakerName: name)
    }

    func testKeepsOnlyMyVoiceFromTheMicrophone() {
        XCTAssertTrue(SpeechFilter.isMine(item("hi", speaker: 1, name: "scott"), myName: "Scott"))
        XCTAssertFalse(SpeechFilter.isMine(item("hi", speaker: 2, name: nil), myName: "Scott"))
        XCTAssertFalse(SpeechFilter.isMine(item("hi", speaker: 1, name: "Scott", input: false), myName: "Scott"))
    }

    func testListsUnnamedVoicesWithASample() {
        let voices = SpeechFilter.unnamedVoices([
            item("okay so the essay intro needs work", speaker: 3, name: ""),
            item("are you coming to dinner later", speaker: 4, name: nil),
            item("from a video", speaker: 5, name: nil, input: false),
        ])
        XCTAssertEqual(voices.map(\.id), [4, 3])
    }
}
