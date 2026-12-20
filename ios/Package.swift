// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "HarnessHubIOS",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "HarnessHubCore",
            targets: ["HarnessHubCore"]
        ),
        .executable(
            name: "harness-hub-ios-verify",
            targets: ["HarnessHubVerify"]
        ),
    ],
    targets: [
        .target(
            name: "HarnessHubCore",
            path: "Sources/HarnessHubCore"
        ),
        .executableTarget(
            name: "HarnessHubVerify",
            dependencies: ["HarnessHubCore"],
            path: "Sources/HarnessHubVerify"
        ),
    ]
)
