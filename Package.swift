// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "ScreenDraw",
    platforms: [.macOS(.v13)],
    dependencies: [
        .package(url: "https://github.com/sparkle-project/Sparkle", from: "2.6.0"),
    ],
    targets: [
        .executableTarget(
            name: "ScreenDraw",
            dependencies: [
                .product(name: "Sparkle", package: "Sparkle"),
            ],
            path: "Sources/ScreenDraw",
            linkerSettings: [
                .linkedFramework("Carbon"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("WebKit"),
            ]
        ),
        .testTarget(name: "ScreenDrawTests", dependencies: ["ScreenDraw"]),
    ]
)
