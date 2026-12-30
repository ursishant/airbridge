// Native macOS AppKit wrapper for AirBridge.
// Hosts the local AirBridge web UI in a single NSWindow backed by WKWebView,
// handles Dock drag-and-drop via application(_:open:), and registers macOS
// Services text sharing via NSServices -> POST /api/clipboard.
//
// Build (macOS 12+):
//   swiftc -O -target arm64-apple-macos12.0 -framework Cocoa -framework WebKit \
//     -o airbridge-macos-app AirBridgeApp.swift

import Cocoa
import WebKit

private struct LauncherConfig: Decodable {
    let enginePath: String?
    let dataDir: String?
    let uploadsDir: String?
    let port: Int?
}

private struct UnifiedConfig: Decodable {
    struct NetworkSettings: Decodable {
        let httpPort: Int?
    }

    let port: Int?
    let uploadsDir: String?
    let networkSettings: NetworkSettings?
}

private struct ResolvedConfig {
    let enginePath: String
    let dataDir: String
    let uploadsDir: String
    let port: Int

    var healthURL: URL {
        URL(string: "http://127.0.0.1:\(port)/api/health")!
    }

    var uploadURL: URL {
        URL(string: "http://127.0.0.1:\(port)/api/upload")!
    }

    var clipboardURL: URL {
        URL(string: "http://127.0.0.1:\(port)/api/clipboard")!
    }

    var dashboardURL: URL {
        URL(string: "http://localhost:\(port)")!
    }
}

private struct UploadEntry {
    let fileURL: URL
    let relativePath: String
}

private func resolveConfig() -> ResolvedConfig {
    let env = ProcessInfo.processInfo.environment
    let fm = FileManager.default
    let homeDir = fm.homeDirectoryForCurrentUser.path

    var launcherCfg: LauncherConfig?
    if let resourceURL = Bundle.main.resourceURL {
        let cfgURL = resourceURL.appendingPathComponent("launcher-config.json")
        if let data = try? Data(contentsOf: cfgURL) {
            launcherCfg = try? JSONDecoder().decode(LauncherConfig.self, from: data)
        }
    }

    let defaultDataDir = (homeDir as NSString).appendingPathComponent(".airbridge")
    let dataDir = nonEmpty(env["AIRBRIDGE_DATA_DIR"])
        ?? nonEmpty(launcherCfg?.dataDir)
        ?? defaultDataDir

    var unifiedCfg: UnifiedConfig?
    let unifiedCfgPath = (dataDir as NSString).appendingPathComponent("config.json")
    if let data = try? Data(contentsOf: URL(fileURLWithPath: unifiedCfgPath)) {
        unifiedCfg = try? JSONDecoder().decode(UnifiedConfig.self, from: data)
    }

    let defaultUploadsDir = ((homeDir as NSString).appendingPathComponent("Downloads") as NSString)
        .appendingPathComponent("AirBridge")
    let uploadsDir = nonEmpty(env["AIRBRIDGE_UPLOADS_DIR"])
        ?? nonEmpty(launcherCfg?.uploadsDir)
        ?? nonEmpty(unifiedCfg?.uploadsDir)
        ?? defaultUploadsDir

    var port = 5050
    if let envPortStr = nonEmpty(env["PORT"]), let parsed = Int(envPortStr), (1...65535).contains(parsed) {
        port = parsed
    } else if let cfgPort = launcherCfg?.port, (1...65535).contains(cfgPort) {
        port = cfgPort
    } else if let netPort = unifiedCfg?.networkSettings?.httpPort, (1...65535).contains(netPort) {
        port = netPort
    } else if let cfgPort = unifiedCfg?.port, (1...65535).contains(cfgPort) {
        port = cfgPort
    }

    let candidateEngines: [String] = [
        nonEmpty(env["AIRBRIDGE_ENGINE_PATH"]),
        nonEmpty(launcherCfg?.enginePath),
        ((homeDir as NSString).appendingPathComponent(".local/bin/airbridge")),
        "/opt/homebrew/bin/airbridge",
        "/usr/local/bin/airbridge",
    ].compactMap { $0 }

    let enginePath = candidateEngines.first { fm.isExecutableFile(atPath: $0) }
        ?? candidateEngines.first
        ?? ""

    return ResolvedConfig(
        enginePath: enginePath,
        dataDir: dataDir,
        uploadsDir: uploadsDir,
        port: port
    )
}

private func nonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
        return nil
    }
    return trimmed
}

private func isLoopbackHost(_ host: String?) -> Bool {
    guard let lower = host?.lowercased() else { return false }
    return lower == "localhost" || lower == "127.0.0.1" || lower == "::1"
}

private func sanitizeFilename(_ raw: String) -> String {
    let base = (raw as NSString).lastPathComponent
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: ":", with: "_")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    return base.isEmpty ? "download" : base
}

private func uniqueDestinationURL(in directory: URL, filename: String) -> URL {
    let fm = FileManager.default
    let safeName = sanitizeFilename(filename)
    let initial = directory.appendingPathComponent(safeName)
    if !fm.fileExists(atPath: initial.path) {
        return initial
    }

    let nsName = safeName as NSString
    let ext = nsName.pathExtension
    let stem = nsName.deletingPathExtension

    for idx in 1...9999 {
        let candidateName = ext.isEmpty ? "\(stem) (\(idx))" : "\(stem) (\(idx)).\(ext)"
        let candidate = directory.appendingPathComponent(candidateName)
        if !fm.fileExists(atPath: candidate.path) {
            return candidate
        }
    }
    return directory.appendingPathComponent("\(UUID().uuidString)-\(safeName)")
}

private func collectUploadEntries(from urls: [URL]) -> [UploadEntry] {
    let fm = FileManager.default
    var entries: [UploadEntry] = []

    for rawURL in urls {
        guard rawURL.isFileURL else { continue }
        let resolvedURL = rawURL.resolvingSymlinksInPath()
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: resolvedURL.path, isDirectory: &isDir) else { continue }

        if !isDir.boolValue {
            entries.append(UploadEntry(fileURL: resolvedURL, relativePath: rawURL.lastPathComponent))
            continue
        }

        let rootName = rawURL.lastPathComponent
        let rootPath = resolvedURL.path.hasSuffix("/") ? resolvedURL.path : resolvedURL.path + "/"
        guard let enumerator = fm.enumerator(
            at: resolvedURL,
            includingPropertiesForKeys: [.isRegularFileKey, .isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else {
            continue
        }

        for case let childURL as URL in enumerator {
            guard let values = try? childURL.resourceValues(forKeys: [.isRegularFileKey]),
                  values.isRegularFile == true else {
                continue
            }
            let childPath = childURL.resolvingSymlinksInPath().path
            let relSubpath: String
            if childPath.hasPrefix(rootPath) {
                relSubpath = String(childPath.dropFirst(rootPath.count))
            } else {
                relSubpath = childURL.lastPathComponent
            }
            let relPath = rootName + "/" + relSubpath
            entries.append(UploadEntry(fileURL: childURL, relativePath: relPath))
        }
    }

    return entries
}

private func createMultipartBodyFile(entries: [UploadEntry], boundary: String) throws -> URL {
    let fm = FileManager.default
    let tempURL = fm.temporaryDirectory.appendingPathComponent("airbridge-upload-\(UUID().uuidString).tmp")
    fm.createFile(atPath: tempURL.path, contents: nil, attributes: [.posixPermissions: 0o600])

    let out = try FileHandle(forWritingTo: tempURL)
    defer {
        try? out.close()
    }

    func writeString(_ text: String) throws {
        if let data = text.data(using: .utf8) {
            try out.write(contentsOf: data)
        }
    }

    let pathsJSON = try JSONSerialization.data(withJSONObject: entries.map { $0.relativePath }, options: [])
    try writeString("--\(boundary)\r\n")
    try writeString("Content-Disposition: form-data; name=\"paths\"\r\n")
    try writeString("Content-Type: application/json; charset=utf-8\r\n\r\n")
    try out.write(contentsOf: pathsJSON)
    try writeString("\r\n")

    let chunkSize = 64 * 1024
    for entry in entries {
        let headerFilename = entry.fileURL.lastPathComponent
            .replacingOccurrences(of: "\"", with: "_")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")

        try writeString("--\(boundary)\r\n")
        try writeString("Content-Disposition: form-data; name=\"files\"; filename=\"\(headerFilename)\"\r\n")
        try writeString("Content-Type: application/octet-stream\r\n\r\n")

        let input = try FileHandle(forReadingFrom: entry.fileURL)
        defer {
            try? input.close()
        }
        while true {
            let chunk = try input.read(upToCount: chunkSize)
            guard let chunk = chunk, !chunk.isEmpty else { break }
            try out.write(contentsOf: chunk)
        }
        try writeString("\r\n")
    }

    try writeString("--\(boundary)--\r\n")
    return tempURL
}

private final class AirBridgeAppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private let config = resolveConfig()
    private let workerQueue = DispatchQueue(label: "com.airbridge.mac.worker", qos: .userInitiated)
    private let urlSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 10
        cfg.timeoutIntervalForResource = 600
        return URLSession(configuration: cfg)
    }()

    private var window: NSWindow?
    private var webView: WKWebView?
    private var activeDownloads: Set<WKDownload> = []
    private var isServerReady = false
    private var isBootstrapping = false
    private var hasLoadedDashboard = false
    private var pendingDropURLs: [URL] = []
    private var pendingClipboardTexts: [String] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        setupMainMenu()

        NSApp.servicesProvider = self
        NSUpdateDynamicServices()

        ensureWindow()
        focusOrShowWindow()
        bootstrapServerAndLoad()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        focusOrShowWindow()
        if !hasLoadedDashboard && !isBootstrapping {
            bootstrapServerAndLoad()
        }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        let fileURLs = urls.filter { $0.isFileURL }
        guard !fileURLs.isEmpty else {
            focusOrShowWindow()
            return
        }

        focusOrShowWindow()
        if isServerReady {
            uploadDroppedURLs(fileURLs)
        } else {
            pendingDropURLs.append(contentsOf: fileURLs)
            if !isBootstrapping {
                bootstrapServerAndLoad()
            }
        }
    }

    @objc func sendTextToAirBridge(
        _ pboard: NSPasteboard,
        userData: String?,
        error: AutoreleasingUnsafeMutablePointer<NSString?>
    ) {
        guard let rawText = pboard.string(forType: .string),
              !rawText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            error.pointee = "No text selected to send to AirBridge." as NSString
            return
        }

        focusOrShowWindow()
        if isServerReady {
            postClipboardText(rawText)
        } else {
            pendingClipboardTexts.append(rawText)
            if !isBootstrapping {
                bootstrapServerAndLoad()
            }
        }
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu(title: "AirBridge")
        appMenu.addItem(withTitle: "About AirBridge", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide AirBridge", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthersItem = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthersItem.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit AirBridge", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        let viewMenuItem = NSMenuItem()
        mainMenu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: "View")
        let reloadItem = NSMenuItem(title: "Reload", action: #selector(reloadWebView(_:)), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)
        viewMenuItem.submenu = viewMenu

        let windowMenuItem = NSMenuItem()
        mainMenu.addItem(windowMenuItem)
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenuItem.submenu = windowMenu

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    @objc private func reloadWebView(_ sender: Any?) {
        webView?.reload()
    }

    private func ensureWindow() {
        if window != nil {
            return
        }

        let contentRect = NSRect(x: 0, y: 0, width: 1150, height: 820)
        let win = NSWindow(
            contentRect: contentRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = "AirBridge"
        win.minSize = NSSize(width: 480, height: 420)
        win.isReleasedWhenClosed = false
        win.center()

        let webConfig = WKWebViewConfiguration()
        webConfig.websiteDataStore = .default()
        webConfig.preferences.javaScriptCanOpenWindowsAutomatically = false

        let wv = WKWebView(frame: contentRect, configuration: webConfig)
        wv.autoresizingMask = [.width, .height]
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = false

        win.contentView = wv
        self.window = win
        self.webView = wv
    }

    private func focusOrShowWindow() {
        ensureWindow()
        guard let win = window else { return }
        if win.isMiniaturized {
            win.deminiaturize(nil)
        }
        win.makeKeyAndOrderFront(nil)
        if #available(macOS 14.0, *) {
            NSApp.activate()
        } else {
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    private func bootstrapServerAndLoad() {
        isBootstrapping = true
        workerQueue.async { [weak self] in
            guard let self = self else { return }
            var healthy = self.checkServerHealthSync()
            if !healthy {
                self.startLocalServerIfAvailable()
                for _ in 0..<32 {
                    Thread.sleep(forTimeInterval: 0.25)
                    if self.checkServerHealthSync() {
                        healthy = true
                        break
                    }
                }
            }

            DispatchQueue.main.async {
                self.isBootstrapping = false
                self.isServerReady = healthy
                self.loadDashboard()
                if healthy {
                    self.flushPendingActions()
                }
            }
        }
    }

    private func loadDashboard() {
        ensureWindow()
        hasLoadedDashboard = true
        let request = URLRequest(url: config.dashboardURL)
        webView?.load(request)
    }

    private func flushPendingActions() {
        if !pendingDropURLs.isEmpty {
            let urls = pendingDropURLs
            pendingDropURLs.removeAll()
            uploadDroppedURLs(urls)
        }
        if !pendingClipboardTexts.isEmpty {
            let texts = pendingClipboardTexts
            pendingClipboardTexts.removeAll()
            for text in texts {
                postClipboardText(text)
            }
        }
    }

    private func checkServerHealthSync() -> Bool {
        let sem = DispatchSemaphore(value: 0)
        var ok = false
        var req = URLRequest(url: config.healthURL)
        req.timeoutInterval = 1.0
        let task = urlSession.dataTask(with: req) { _, response, _ in
            if let http = response as? HTTPURLResponse, http.statusCode == 200 {
                ok = true
            }
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + 1.5)
        return ok
    }

    private func startLocalServerIfAvailable() {
        let fm = FileManager.default
        guard !config.enginePath.isEmpty, fm.isExecutableFile(atPath: config.enginePath) else {
            return
        }

        let logDir = (fm.homeDirectoryForCurrentUser.path as NSString)
            .appendingPathComponent("Library/Logs/AirBridge")
        try? fm.createDirectory(atPath: logDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? fm.createDirectory(atPath: config.dataDir, withIntermediateDirectories: true)
        try? fm.createDirectory(atPath: config.uploadsDir, withIntermediateDirectories: true)

        let logPath = (logDir as NSString).appendingPathComponent("airbridge.log")
        if !fm.fileExists(atPath: logPath) {
            fm.createFile(atPath: logPath, contents: nil, attributes: [.posixPermissions: 0o600])
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: config.enginePath)
        process.arguments = ["--hidden"]
        var env = ProcessInfo.processInfo.environment
        env["AIRBRIDGE_DATA_DIR"] = config.dataDir
        env["AIRBRIDGE_UPLOADS_DIR"] = config.uploadsDir
        env["PORT"] = String(config.port)
        env["AUTO_OPEN"] = "false"
        process.environment = env

        if let logHandle = FileHandle(forWritingAtPath: logPath) {
            _ = try? logHandle.seekToEnd()
            process.standardOutput = logHandle
            process.standardError = logHandle
        }

        do {
            try process.run()
        } catch {
            fputs("AirBridge: failed to launch engine at \(config.enginePath): \(error)\n", stderr)
        }
    }

    private func uploadDroppedURLs(_ urls: [URL]) {
        workerQueue.async { [weak self] in
            guard let self = self else { return }
            let entries = collectUploadEntries(from: urls)
            guard !entries.isEmpty else { return }

            let batchSize = 50
            var index = 0
            while index < entries.count {
                let end = min(index + batchSize, entries.count)
                let batch = Array(entries[index..<end])
                index = end
                self.uploadBatchSync(batch)
            }
        }
    }

    private func uploadBatchSync(_ batch: [UploadEntry]) {
        let boundary = "AirBridgeBoundary-\(UUID().uuidString)"
        guard let bodyFileURL = try? createMultipartBodyFile(entries: batch, boundary: boundary) else {
            fputs("AirBridge: failed to prepare multipart upload body\n", stderr)
            return
        }

        var request = URLRequest(url: config.uploadURL)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")

        let sem = DispatchSemaphore(value: 0)
        let task = urlSession.uploadTask(with: request, fromFile: bodyFileURL) { _, response, error in
            try? FileManager.default.removeItem(at: bodyFileURL)
            if let error = error {
                fputs("AirBridge: Dock drop upload failed: \(error)\n", stderr)
            } else if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                fputs("AirBridge: Dock drop upload returned HTTP \(http.statusCode)\n", stderr)
            }
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + 600)
    }

    private func postClipboardText(_ text: String) {
        workerQueue.async { [weak self] in
            guard let self = self else { return }
            let senderName = Host.current().localizedName ?? "Mac"
            let payload: [String: Any] = [
                "text": text,
                "from": senderName,
            ]
            guard let body = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
                return
            }

            var request = URLRequest(url: self.config.clipboardURL)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body

            let task = self.urlSession.dataTask(with: request) { _, response, error in
                if let error = error {
                    fputs("AirBridge: Services clipboard send failed: \(error)\n", stderr)
                } else if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                    fputs("AirBridge: Services clipboard send returned HTTP \(http.statusCode)\n", stderr)
                }
            }
            task.resume()
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }

        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }

        let scheme = (url.scheme ?? "").lowercased()
        if scheme == "about" || scheme == "blob" || scheme == "data" {
            decisionHandler(.allow)
            return
        }

        if (scheme == "http" || scheme == "https"), isLoopbackHost(url.host) {
            decisionHandler(.allow)
            return
        }

        if navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }

        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if let httpResponse = navigationResponse.response as? HTTPURLResponse {
            let disposition = (httpResponse.value(forHTTPHeaderField: "Content-Disposition") ?? "").lowercased()
            if disposition.contains("attachment") {
                decisionHandler(.download)
                return
            }
        }

        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
            return
        }

        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
        activeDownloads.insert(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
        activeDownloads.insert(download)
    }

    // MARK: - WKDownloadDelegate

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let fm = FileManager.default
        let downloadsDir = fm.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? fm.homeDirectoryForCurrentUser.appendingPathComponent("Downloads")
        try? fm.createDirectory(at: downloadsDir, withIntermediateDirectories: true)
        let destination = uniqueDestinationURL(in: downloadsDir, filename: suggestedFilename)
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        activeDownloads.remove(download)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        activeDownloads.remove(download)
        fputs("AirBridge: download failed: \(error)\n", stderr)
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection

        let finish: (NSApplication.ModalResponse) -> Void = { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }

        if let win = window {
            panel.beginSheetModal(for: win, completionHandler: finish)
        } else {
            finish(panel.runModal())
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isLoopbackHost(url.host) {
                webView.load(navigationAction.request)
            } else {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "AirBridge"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        if let win = window {
            alert.beginSheetModal(for: win) { _ in completionHandler() }
        } else {
            alert.runModal()
            completionHandler()
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "AirBridge"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        if let win = window {
            alert.beginSheetModal(for: win) { response in
                completionHandler(response == .alertFirstButtonReturn)
            }
        } else {
            completionHandler(alert.runModal() == .alertFirstButtonReturn)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "AirBridge"
        alert.informativeText = prompt
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")

        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input

        if let win = window {
            alert.beginSheetModal(for: win) { response in
                completionHandler(response == .alertFirstButtonReturn ? input.stringValue : nil)
            }
        } else {
            let response = alert.runModal()
            completionHandler(response == .alertFirstButtonReturn ? input.stringValue : nil)
        }
    }
}

let app = NSApplication.shared
let delegate = AirBridgeAppDelegate()
app.delegate = delegate
app.run()
