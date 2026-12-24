import Foundation

private var passedCount = 0
private var failedCount = 0

private func expect(_ condition: Bool, _ message: String) {
    if condition {
        passedCount += 1
    } else {
        failedCount += 1
        fputs("FAIL: \(message)\n", stderr)
    }
}

private func runTests() {
    // 1. CLI argument parsing
    let defaultOpts = LaunchOptions.parse(arguments: ["AirBridge"])
    expect(defaultOpts.hidden == false, "default hidden should be false")
    expect(defaultOpts.portOverride == nil, "default portOverride should be nil")
    expect(defaultOpts.projectRootOverride == nil, "default projectRootOverride should be nil")

    let hiddenOpts = LaunchOptions.parse(arguments: [
        "AirBridge", "--hidden", "--port", "6060", "--project-root=/tmp/ab"
    ])
    expect(hiddenOpts.hidden == true, "--hidden should set hidden = true")
    expect(hiddenOpts.portOverride == 6060, "--port should parse integer port")
    expect(hiddenOpts.projectRootOverride == "/tmp/ab", "--project-root= should parse path")

    let invalidPortOpts = LaunchOptions.parse(arguments: ["AirBridge", "--port=99999"])
    expect(invalidPortOpts.portOverride == nil, "out-of-range port should be ignored")

    // 2. Port resolution from persisted state & env override
    let fm = FileManager.default
    let tmpDir = fm.temporaryDirectory.appendingPathComponent("airbridge-swift-tests-\(UUID().uuidString)", isDirectory: true)
    try? fm.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tmpDir) }

    expect(
        RuntimeConfig.resolveTargetPort(portOverride: nil, environment: [:], appDataDir: tmpDir) == 5050,
        "default port should be 5050 when no env or state exists"
    )

    let stateJSON = "{\"networkSettings\":{\"httpPort\":7070}}"
    try? stateJSON.data(using: .utf8)?.write(to: tmpDir.appendingPathComponent(".airbridge_state.json"))
    expect(
        RuntimeConfig.resolveTargetPort(portOverride: nil, environment: [:], appDataDir: tmpDir) == 7070,
        "should read persisted httpPort from .airbridge_state.json"
    )
    expect(
        RuntimeConfig.resolveTargetPort(portOverride: nil, environment: ["PORT": "8080"], appDataDir: tmpDir) == 8080,
        "PORT env var should override persisted port"
    )
    expect(
        RuntimeConfig.resolveTargetPort(portOverride: 9090, environment: ["PORT": "8080"], appDataDir: tmpDir) == 9090,
        "explicit --port override should take highest precedence"
    )

    // 3. Host runtime token file parsing
    let tokenJSON = "{\"version\":1,\"pid\":1234,\"port\":7070,\"token\":\"secret-abc-123\",\"updatedAt\":1700000000000}"
    try? tokenJSON.data(using: .utf8)?.write(to: tmpDir.appendingPathComponent("host-token-7070.json"))
    let tokenRecord = RuntimeConfig.readHostToken(port: 7070, appDataDir: tmpDir)
    expect(tokenRecord?.token == "secret-abc-123", "should parse host-token-<port>.json")
    expect(RuntimeConfig.readHostToken(port: 5050, appDataDir: tmpDir) == nil, "missing port token file should return nil")

    // 4. /api/info decoding with Office Security PIN
    let infoJSON = """
    {
      "primaryIp": "192.168.1.42",
      "port": 5050,
      "url": "http://192.168.1.42:5050",
      "hostname": "MacBook-Pro",
      "connectedCount": 3,
      "officeSecurity": {
        "enabled": true,
        "requiresAuth": false,
        "requireApproval": true,
        "pin": "4829"
      }
    }
    """
    let decodedInfo = try? JSONDecoder().decode(ServerInfoResponse.self, from: Data(infoJSON.utf8))
    expect(decodedInfo?.url == "http://192.168.1.42:5050", "should decode LAN url")
    expect(decodedInfo?.connectedCount == 3, "should decode connectedCount")
    expect(decodedInfo?.officeSecurity?.enabled == true, "should decode officeSecurity.enabled")
    expect(decodedInfo?.officeSecurity?.pin == "4829", "should decode officeSecurity.pin")

    // 5. Peer count formatting
    expect(RuntimeConfig.formatPeerCount(0) == "No peers connected", "0 peers label")
    expect(RuntimeConfig.formatPeerCount(1) == "1 peer connected", "1 peer label")
    expect(RuntimeConfig.formatPeerCount(4) == "4 peers connected", "plural peers label")

    print("Swift menu bar helper tests: \(passedCount) passed, \(failedCount) failed")
    exit(failedCount == 0 ? 0 : 1)
}

@main
enum MenuBarTestsMain {
    static func main() {
        runTests()
    }
}
