// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AgyBridgeMenuBar",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "AgyBridgeMenuBar", targets: ["AgyBridgeMenuBar"])
    ],
    targets: [
        .executableTarget(
            name: "AgyBridgeMenuBar",
            path: "Sources/AgyBridgeMenuBar"
        )
    ]
)
