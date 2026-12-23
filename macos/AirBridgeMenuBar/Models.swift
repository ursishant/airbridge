import Foundation

struct LaunchOptions: Equatable {
    var hidden: Bool = false
    var showHelp: Bool = false
    var showVersion: Bool = false
    var portOverride: Int? = nil
    var projectRootOverride: String? = nil

    static func parse(arguments: [String]) -> LaunchOptions {
        var options = LaunchOptions()
        var index = 1
        while index < arguments.count {
            let arg = arguments[index]
            switch arg {
            case "--hidden":
                options.hidden = true
            case "-h", "--help":
                options.showHelp = true
            case "-v", "--version":
                options.showVersion = true
            case "--port":
                if index + 1 < arguments.count, let parsed = Int(arguments[index + 1]), (1...65535).contains(parsed) {
                    options.portOverride = parsed
                    index += 1
                }
            case "--project-root":
                if index + 1 < arguments.count {
                    options.projectRootOverride = arguments[index + 1]
                    index += 1
                }
            default:
                if arg.hasPrefix("--port="), let parsed = Int(String(arg.dropFirst("--port=".count))), (1...65535).contains(parsed) {
                    options.portOverride = parsed
                } else if arg.hasPrefix("--project-root=") {
                    options.projectRootOverride = String(arg.dropFirst("--project-root=".count))
                }
            }
            index += 1
        }
        return options
    }
}

struct OfficeSecurityInfo: Codable, Equatable {
    let enabled: Bool
    let requiresAuth: Bool?
    let requireApproval: Bool?
    let pin: String?
}

struct ServerInfoResponse: Codable, Equatable {
    let primaryIp: String?
    let port: Int
    let httpsPort: Int?
    let url: String
    let httpsUrl: String?
    let hostname: String?
    let connectedCount: Int?
    let officeSecurity: OfficeSecurityInfo?
}

struct HostTokenRecord: Codable, Equatable {
    let version: Int?
    let pid: Int?
    let port: Int?
    let token: String
    let updatedAt: Double?
}

struct PersistedStateFile: Codable {
    struct NetworkSettings: Codable {
        let httpPort: Int?
    }
    let networkSettings: NetworkSettings?
}

struct AutostartStatusResponse: Codable, Equatable {
    let enabled: Bool
    let supported: Bool?
    let platform: String?
    let method: String?
    let path: String?
}

struct RestartServerResponse: Codable, Equatable {
    struct RuntimeTarget: Codable, Equatable {
        let httpPort: Int
        let httpsPort: Int?
        let httpsEnabled: Bool?
    }
    let success: Bool?
    let restarting: Bool?
    let targetRuntime: RuntimeTarget?
    let error: String?
}

struct StopServerResponse: Codable, Equatable {
    let success: Bool?
    let stopping: Bool?
    let error: String?
}

struct HostStageResponse: Codable, Equatable {
    struct StagedFile: Codable, Equatable {
        let name: String
        let relativePath: String?
    }
    let success: Bool?
    let stagedCount: Int?
    let files: [StagedFile]?
    let error: String?
}

enum RuntimeConfig {
    static let defaultPort = 5050

    static func appDataDirectory(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> URL {
        if let custom = environment["AIRBRIDGE_DATA_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !custom.isEmpty {
            return URL(fileURLWithPath: custom, isDirectory: true).standardizedFileURL
        }
        return homeDirectory
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Application Support", isDirectory: true)
            .appendingPathComponent("AirBridge", isDirectory: true)
    }

    static func logsDirectory(
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> URL {
        return homeDirectory
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Logs", isDirectory: true)
            .appendingPathComponent("AirBridge", isDirectory: true)
    }

    static func resolveTargetPort(
        portOverride: Int? = nil,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        appDataDir: URL? = nil
    ) -> Int {
        if let overridePort = portOverride, (1...65535).contains(overridePort) {
            return overridePort
        }
        if let envPort = environment["PORT"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           let parsed = Int(envPort), (1...65535).contains(parsed) {
            return parsed
        }
        let dataDir = appDataDir ?? appDataDirectory(environment: environment)
        let stateURL = dataDir.appendingPathComponent(".airbridge_state.json")
        if let data = try? Data(contentsOf: stateURL),
           let decoded = try? JSONDecoder().decode(PersistedStateFile.self, from: data),
           let persistedPort = decoded.networkSettings?.httpPort,
           (1...65535).contains(persistedPort) {
            return persistedPort
        }
        return defaultPort
    }

    static func readHostToken(
        port: Int,
        appDataDir: URL = appDataDirectory()
    ) -> HostTokenRecord? {
        guard (1...65535).contains(port) else { return nil }
        let tokenURL = appDataDir.appendingPathComponent("host-token-\(port).json")
        guard let data = try? Data(contentsOf: tokenURL),
              let record = try? JSONDecoder().decode(HostTokenRecord.self, from: data),
              !record.token.isEmpty else {
            return nil
        }
        return record
    }

    static func resolveNodeBinaryPath(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
        fileManager: FileManager = .default
    ) -> String? {
        var candidates: [String] = []

        if let explicit = environment["AIRBRIDGE_NODE_BIN"], !explicit.isEmpty {
            candidates.append(explicit)
        }

        candidates.append("/opt/homebrew/bin/node")
        candidates.append("/usr/local/bin/node")

        // Check latest nvm-installed Node.js version, matching the original bash launcher
        let nvmDir = homeDirectory
            .appendingPathComponent(".nvm", isDirectory: true)
            .appendingPathComponent("versions", isDirectory: true)
            .appendingPathComponent("node", isDirectory: true)
        if let entries = try? fileManager.contentsOfDirectory(atPath: nvmDir.path) {
            let sorted = entries.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
            if let latest = sorted.last {
                candidates.append(
                    nvmDir
                        .appendingPathComponent(latest, isDirectory: true)
                        .appendingPathComponent("bin", isDirectory: true)
                        .appendingPathComponent("node")
                        .path
                )
            }
        }

        if let pathEnv = environment["PATH"] {
            for dir in pathEnv.split(separator: ":") {
                let candidate = URL(fileURLWithPath: String(dir), isDirectory: true)
                    .appendingPathComponent("node").path
                candidates.append(candidate)
            }
        }

        var seen = Set<String>()
        for candidate in candidates {
            if seen.insert(candidate).inserted && fileManager.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    static func formatPeerCount(_ count: Int) -> String {
        if count <= 0 {
            return "No peers connected"
        }
        if count == 1 {
            return "1 peer connected"
        }
        return "\(count) peers connected"
    }
}
