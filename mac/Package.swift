// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "AssistantMac",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "AssistantMac", path: "Sources/AssistantMac"),
        .testTarget(name: "AssistantMacTests", dependencies: ["AssistantMac"], path: "Tests/AssistantMacTests"),
    ]
)
