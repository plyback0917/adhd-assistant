import XCTest
@testable import AssistantMac

final class SetupBridgeTests: XCTestCase {
    func testOnlyKnownPrivacyPanesOpen() {
        XCTAssertEqual(SetupBridge.settingsURL(pane: "Privacy_AllFiles")?.absoluteString,
                       "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
        XCTAssertNil(SetupBridge.settingsURL(pane: "Privacy_AllFiles&x=1"))
        XCTAssertNil(SetupBridge.settingsURL(pane: "com.apple.Passwords"))
    }

    func testBrowserLinksAreLimitedToSignInPages() {
        XCTAssertTrue(SetupBridge.isAllowedBrowserURL(URL(string: "https://accounts.google.com/o/oauth2/v2/auth?x=1")!))
        XCTAssertTrue(SetupBridge.isAllowedBrowserURL(URL(string: "https://login.tailscale.com/f/serve?node=1")!))
        XCTAssertFalse(SetupBridge.isAllowedBrowserURL(URL(string: "http://accounts.google.com/")!))
        XCTAssertFalse(SetupBridge.isAllowedBrowserURL(URL(string: "https://accounts.google.com.evil.example/")!))
        XCTAssertFalse(SetupBridge.isAllowedBrowserURL(URL(string: "file:///etc/passwd")!))
    }

    func testMoodleAppLink() {
        XCTAssertTrue(SetupBridge.isMoodleAppLink(URL(string: "moodlemobile://token=YWJjOjo6ZGVm")!))
        XCTAssertFalse(SetupBridge.isMoodleAppLink(URL(string: "https://qmplus.qmul.ac.uk/?token=x")!))
    }
}
