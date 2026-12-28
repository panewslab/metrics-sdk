// swift-tools-version: 5.9
import PackageDescription

let metrics = Target.target(
  name: "Metrics", path: "ios/sources/metrics",
  resources: [.process("PrivacyInfo.xcprivacy")]
)
let package = Package(
  name: "Metrics",
  platforms: [.iOS(.v13)],
  products: [.library(name: "Metrics", targets: ["Metrics"])],
  targets: [
    metrics,
    .testTarget(name: "MetricsTests", dependencies: ["Metrics"], path: "ios/tests"),
  ]
)

#if os(macOS)
  package.dependencies.append(
    .package(url: "https://github.com/microsoft/plcrashreporter.git", exact: "1.12.2"))
  package.targets.append(
    .target(
      name: "MetricsCrashes",
      dependencies: [.product(name: "CrashReporter", package: "plcrashreporter")],
      path: "ios/sources/crashbridge"
    ))
  metrics.dependencies.append(.target(name: "MetricsCrashes", condition: .when(platforms: [.iOS])))
#endif
