// swift-tools-version: 6.0
// Bots.app: a small native shell around the bots that runs on this Mac (docs/mac-app.md). It is built with mac/build.sh, which wraps this
// executable in an app bundle with install/install.sh inside it.
import PackageDescription

let package = Package(
	name: "Bots",
	platforms: [.macOS(.v14)],
	targets: [
		.executableTarget(name: "Bots", path: "Sources/Bots", linkerSettings: [.linkedFramework("WebKit"), .linkedFramework("IOKit"), .linkedFramework("ServiceManagement"), .linkedFramework("UserNotifications")]),
		.testTarget(name: "BotsTests", dependencies: ["Bots"], path: "Tests/BotsTests"),
	]
)
