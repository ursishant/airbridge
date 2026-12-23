import AppKit
import Foundation

final class ServerSupervisor {
    let client: HostRuntimeClient
    private let projectRootOverride: String?
    private var managedProcess: Process?
    private var logFileHandle: FileHandle?

    init(client: HostRuntimeClient, projectRootOverride: String? = nil) {
        self.client = client
        self.projectRootOverride = projectRootOverride
    }

    func resolveProjectRoot(fileManager: FileManager = .default) -> URL? {
        var candidates: [URL] = []

        if let overridePath = projectRootOverride, !overridePath.isEmpty {
            candidates.append(URL(fileURLWithPath: overridePath, isDirectory: true))
        }
        if let envRoot = ProcessInfo.processInfo.environment["AIRBRIDGE_PROJECT_ROOT"], !envRoot.isEmpty {
            candidates.append(URL(fileURLWithPath: envRoot, isDirectory: true))
        }

        // Standard layout: <projectRoot>/AirBridge.app/Contents/MacOS/AirBridge
        let bundleURL = Bundle.main.bundleURL
        if bundleURL.pathExtension == "app" {
            candidates.append(bundleURL.deletingLastPathComponent())
        }

        let execURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        let execGrandParent = execURL
            .deletingLastPathComponent() // MacOS
            .deletingLastPathComponent() // Contents
            .deletingLastPathComponent() // AirBridge.app
            .deletingLastPathComponent() // projectRoot
        candidates.append(execGrandParent)

        candidates.append(URL(fileURLWithPath: fileManager.currentDirectoryPath, isDirectory: true))

        for candidate in candidates {
            let serverEntry = candidate
                .appendingPathComponent("server", isDirectory: true)
                .appendingPathComponent("index.js")
            if fileManager.fileExists(atPath: serverEntry.path) {
                return candidate.standardizedFileURL
            }
        }
        return nil
    }

    /// Checks whether a local server is already running; if not, starts `node server/index.js`.
    /// Returns true if a local server is reachable or was launched, false if Node.js is missing.
    func ensureServerRunning(completion: @escaping (Bool, ServerInfoResponse?) -> Void) {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }

            // 1. Attach to already-running local server if /api/info responds
            if let existingInfo = self.client.fetchInfoSync(timeout: 1.0) {
                DispatchQueue.main.async {
                    completion(true, existingInfo)
                }
                return
            }

            // 2. Locate Node.js with the preserved fallback order
            guard let nodeBin = RuntimeConfig.resolveNodeBinaryPath() else {
                DispatchQueue.main.async {
                    self.showMissingNodeAlert()
                    completion(false, nil)
                }
                return
            }

            guard let projectRoot = self.resolveProjectRoot() else {
                DispatchQueue.main.async {
                    self.showAlert(
                        title: "AirBridge Server Not Found",
                        message: "Could not locate server/index.js next to AirBridge.app."
                    )
                    completion(false, nil)
                }
                return
            }

            // 3. Spawn node server/index.js with AUTO_OPEN=false
            do {
                try self.spawnServerProcess(nodeBinary: nodeBin, projectRoot: projectRoot)
            } catch {
                DispatchQueue.main.async {
                    self.showAlert(
                        title: "Failed to Start AirBridge",
                        message: error.localizedDescription
                    )
                    completion(false, nil)
                }
                return
            }

            // 4. Poll /api/info for up to 5 seconds (20 x 250ms)
            for _ in 0..<20 {
                if let info = self.client.fetchInfoSync(timeout: 0.5) {
                    DispatchQueue.main.async {
                        completion(true, info)
                    }
                    return
                }
                Thread.sleep(forTimeInterval: 0.25)
            }

            DispatchQueue.main.async {
                completion(true, nil)
            }
        }
    }

    private func spawnServerProcess(nodeBinary: String, projectRoot: URL) throws {
        let fm = FileManager.default
        let logDir = RuntimeConfig.logsDirectory()
        try fm.createDirectory(at: logDir, withIntermediateDirectories: true, attributes: [
            .posixPermissions: 0o700
        ])
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: logDir.path)

        let logURL = logDir.appendingPathComponent("airbridge.log")
        if !fm.fileExists(atPath: logURL.path) {
            fm.createFile(atPath: logURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        let handle = try FileHandle(forWritingTo: logURL)
        _ = try handle.seekToEnd()
        self.logFileHandle = handle

        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodeBinary)
        process.arguments = [projectRoot.appendingPathComponent("server/index.js").path]
        process.currentDirectoryURL = projectRoot

        var env = ProcessInfo.processInfo.environment
        env["AUTO_OPEN"] = "false"
        let nodeDir = URL(fileURLWithPath: nodeBinary).deletingLastPathComponent().path
        let basePath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = "\(nodeDir):/opt/homebrew/bin:/usr/local/bin:\(basePath)"
        process.environment = env

        process.standardOutput = handle
        process.standardError = handle
        process.terminationHandler = { [weak self] _ in
            self?.managedProcess = nil
        }

        try process.run()
        self.managedProcess = process
    }

    func openWebAppWindow() {
        let urlString = "http://localhost:\(client.port)"
        let fm = FileManager.default
        let chromiumApps = [
            "/Applications/Google Chrome.app",
            "/Applications/Brave Browser.app",
            "/Applications/Microsoft Edge.app"
        ]

        for appPath in chromiumApps where fm.fileExists(atPath: appPath) {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            process.arguments = [
                "-na", appPath,
                "--args",
                "--app=\(urlString)",
                "--window-size=1150,820"
            ]
            do {
                try process.run()
                return
            } catch {
                // Fall through to next browser / default browser
            }
        }

        if let url = URL(string: urlString) {
            NSWorkspace.shared.open(url)
        }
    }

    func terminateManagedProcessIfRunning() {
        guard let proc = managedProcess, proc.isRunning else { return }
        proc.terminate()
    }

    private func showMissingNodeAlert() {
        showAlert(
            title: "Node.js Not Found",
            message: "Please install Node.js from https://nodejs.org to run AirBridge."
        )
    }

    private func showAlert(title: String, message: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }
}
