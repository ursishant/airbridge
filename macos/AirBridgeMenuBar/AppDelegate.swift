import AppKit
import Foundation

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let options: LaunchOptions
    private let client: HostRuntimeClient
    private let supervisor: ServerSupervisor

    private var statusItem: NSStatusItem!
    private var menu: NSMenu!
    private var pollTimer: Timer?
    private var confirmationResetWorkItem: DispatchWorkItem?

    private var currentInfo: ServerInfoResponse?
    private var autostartEnabled: Bool = false
    private var isRestarting: Bool = false

    // Dynamic menu items
    private let statusHeaderItem = NSMenuItem(title: "AirBridge: Starting…", action: nil, keyEquivalent: "")
    private let lanUrlHeaderItem = NSMenuItem(title: "LAN URL: Connecting…", action: nil, keyEquivalent: "")
    private let peerCountHeaderItem = NSMenuItem(title: "Peers: —", action: nil, keyEquivalent: "")

    private lazy var openItem = NSMenuItem(title: "Open AirBridge", action: #selector(handleOpenAirBridge), keyEquivalent: "o")
    private lazy var copyUrlItem = NSMenuItem(title: "Copy LAN URL", action: #selector(handleCopyLanUrl), keyEquivalent: "c")
    private lazy var copyPinItem = NSMenuItem(title: "Copy Room PIN", action: #selector(handleCopyRoomPin), keyEquivalent: "")
    private lazy var autostartItem = NSMenuItem(title: "Launch at Startup", action: #selector(handleToggleAutostart), keyEquivalent: "")
    private lazy var restartItem = NSMenuItem(title: "Restart Server", action: #selector(handleRestartServer), keyEquivalent: "r")
    private lazy var quitItem = NSMenuItem(title: "Quit AirBridge", action: #selector(handleQuitAirBridge), keyEquivalent: "q")

    init(options: LaunchOptions) {
        self.options = options
        let initialPort = RuntimeConfig.resolveTargetPort(portOverride: options.portOverride)
        self.client = HostRuntimeClient(port: initialPort)
        self.supervisor = ServerSupervisor(
            client: client,
            projectRootOverride: options.projectRootOverride
        )
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        setupStatusItem()
        setupMenu()

        supervisor.ensureServerRunning { [weak self] ok, info in
            guard let self = self else { return }
            if !ok {
                NSApp.terminate(nil)
                return
            }
            if let info = info {
                self.currentInfo = info
                self.updateMenuUI()
            } else {
                self.refreshServerState()
            }
            self.refreshAutostartState()
            self.startPolling()

            if !self.options.hidden {
                self.supervisor.openWebAppWindow()
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        pollTimer?.invalidate()
        pollTimer = nil
    }

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.image = StatusIcon.menuBarTemplateImage()
            button.imagePosition = .imageOnly
            button.toolTip = "AirBridge — Drop files here to share"

            let dropView = StatusBarDropView(frame: button.bounds)
            dropView.autoresizingMask = [.width, .height]
            dropView.onFilesDropped = { [weak self] paths in
                self?.handleDroppedFiles(paths)
            }
            button.addSubview(dropView)
        }
    }

    private func setupMenu() {
        menu = NSMenu()
        menu.delegate = self

        statusHeaderItem.isEnabled = false
        lanUrlHeaderItem.isEnabled = false
        peerCountHeaderItem.isEnabled = false

        openItem.target = self
        copyUrlItem.target = self
        copyPinItem.target = self
        autostartItem.target = self
        restartItem.target = self
        quitItem.target = self

        copyPinItem.isHidden = true

        menu.addItem(statusHeaderItem)
        menu.addItem(lanUrlHeaderItem)
        menu.addItem(peerCountHeaderItem)
        menu.addItem(NSMenuItem.separator())
        menu.addItem(openItem)
        menu.addItem(copyUrlItem)
        menu.addItem(copyPinItem)
        menu.addItem(NSMenuItem.separator())
        menu.addItem(autostartItem)
        menu.addItem(restartItem)
        menu.addItem(quitItem)

        statusItem.menu = menu
        updateMenuUI()
    }

    private func startPolling() {
        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            self?.refreshServerState()
        }
    }

    func menuWillOpen(_ menu: NSMenu) {
        refreshServerState()
        refreshAutostartState()
    }

    private func refreshServerState() {
        client.fetchInfo { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self else { return }
                switch result {
                case .success(let info):
                    self.isRestarting = false
                    self.currentInfo = info
                case .failure:
                    if !self.isRestarting {
                        self.currentInfo = nil
                    }
                }
                self.updateMenuUI()
            }
        }
    }

    private func refreshAutostartState() {
        client.fetchAutostartStatus { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if case .success(let status) = result {
                    self.autostartEnabled = status.enabled
                    self.updateMenuUI()
                }
            }
        }
    }

    private func updateMenuUI() {
        if isRestarting {
            statusHeaderItem.title = "AirBridge: Restarting…"
            lanUrlHeaderItem.title = "LAN URL: Rebinding…"
            peerCountHeaderItem.title = "Peers: —"
            copyUrlItem.isEnabled = false
            copyPinItem.isHidden = true
            restartItem.isEnabled = false
        } else if let info = currentInfo {
            statusHeaderItem.title = "AirBridge: Running"
            lanUrlHeaderItem.title = info.url
            let peerText = RuntimeConfig.formatPeerCount(info.connectedCount ?? 0)
            peerCountHeaderItem.title = peerText
            copyUrlItem.isEnabled = !info.url.isEmpty
            restartItem.isEnabled = true

            if let sec = info.officeSecurity, sec.enabled, let pin = sec.pin, !pin.isEmpty {
                copyPinItem.title = "Copy Room PIN (\(pin))"
                copyPinItem.isHidden = false
                copyPinItem.isEnabled = true
            } else {
                copyPinItem.isHidden = true
            }

            if let button = statusItem?.button, confirmationResetWorkItem == nil {
                button.toolTip = "AirBridge — \(info.url) (\(peerText))"
            }
        } else {
            statusHeaderItem.title = "AirBridge: Offline"
            lanUrlHeaderItem.title = "LAN URL: Unavailable"
            peerCountHeaderItem.title = "Peers: —"
            copyUrlItem.isEnabled = false
            copyPinItem.isHidden = true
            restartItem.isEnabled = true
            if let button = statusItem?.button, confirmationResetWorkItem == nil {
                button.toolTip = "AirBridge — Server offline"
            }
        }

        autostartItem.state = autostartEnabled ? .on : .off
        autostartItem.isEnabled = (client.currentHostToken() != nil)
    }

    // MARK: - Menu Actions

    @objc private func handleOpenAirBridge() {
        if currentInfo == nil {
            supervisor.ensureServerRunning { [weak self] ok, info in
                guard let self = self, ok else { return }
                self.currentInfo = info
                self.updateMenuUI()
                self.supervisor.openWebAppWindow()
            }
        } else {
            supervisor.openWebAppWindow()
        }
    }

    @objc private func handleCopyLanUrl() {
        guard let url = currentInfo?.url, !url.isEmpty else { return }
        copyToPasteboard(url)
        showBriefNotification(title: "AirBridge", message: "Copied LAN URL: \(url)")
    }

    @objc private func handleCopyRoomPin() {
        guard let sec = currentInfo?.officeSecurity, sec.enabled, let pin = sec.pin, !pin.isEmpty else { return }
        copyToPasteboard(pin)
        showBriefNotification(title: "AirBridge", message: "Copied Room PIN to clipboard")
    }

    @objc private func handleToggleAutostart() {
        let nextValue = !autostartEnabled
        client.setAutostart(enabled: nextValue) { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self else { return }
                switch result {
                case .success(let status):
                    self.autostartEnabled = status.enabled
                    self.updateMenuUI()
                case .failure(let error):
                    self.showBriefNotification(title: "AirBridge", message: "Autostart update failed: \(error.localizedDescription)")
                }
            }
        }
    }

    @objc private func handleRestartServer() {
        if currentInfo == nil {
            // Server is offline: attempt to start it directly
            isRestarting = true
            updateMenuUI()
            supervisor.ensureServerRunning { [weak self] _, info in
                guard let self = self else { return }
                self.isRestarting = false
                self.currentInfo = info
                self.updateMenuUI()
            }
            return
        }

        isRestarting = true
        updateMenuUI()

        client.restartServer { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self else { return }
                switch result {
                case .success(let resp):
                    if let targetPort = resp.targetRuntime?.httpPort {
                        self.client.updatePort(targetPort)
                    }
                    self.showBriefNotification(title: "AirBridge", message: "Restarting AirBridge server…")
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                        self.refreshServerState()
                    }
                case .failure(let error):
                    self.isRestarting = false
                    self.updateMenuUI()
                    self.showBriefNotification(title: "AirBridge", message: "Restart failed: \(error.localizedDescription)")
                }
            }
        }
    }

    @objc private func handleQuitAirBridge() {
        pollTimer?.invalidate()
        pollTimer = nil

        client.stopServer { [weak self] _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                // Give the server a brief moment to flush shutdown, then clean up managed child if still alive
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                    self.supervisor.terminateManagedProcessIfRunning()
                    NSApp.terminate(nil)
                }
            }
        }
    }

    // MARK: - Drag and Drop Staging

    private func handleDroppedFiles(_ paths: [String]) {
        guard !paths.isEmpty else { return }
        client.stageFiles(paths: paths) { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self else { return }
                switch result {
                case .success(let response):
                    let count = response.stagedCount ?? response.files?.count ?? paths.count
                    let label = count == 1 ? "1 file" : "\(count) files"
                    self.flashConfirmationIcon(tooltip: "AirBridge — Shared \(label)")
                    self.showBriefNotification(title: "AirBridge", message: "Staged \(label) for LAN sharing")
                case .failure(let error):
                    self.showBriefNotification(title: "AirBridge", message: "Could not share files: \(error.localizedDescription)")
                }
            }
        }
    }

    // MARK: - Helpers

    private func copyToPasteboard(_ text: String) {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
    }

    private func flashConfirmationIcon(tooltip: String) {
        confirmationResetWorkItem?.cancel()
        if let button = statusItem?.button {
            button.image = StatusIcon.confirmationTemplateImage()
            button.toolTip = tooltip
        }
        let reset = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.confirmationResetWorkItem = nil
            self.statusItem?.button?.image = StatusIcon.menuBarTemplateImage()
            self.updateMenuUI()
        }
        confirmationResetWorkItem = reset
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: reset)
    }

    private func showBriefNotification(title: String, message: String) {
        // Use osascript with argument array (no shell/script interpolation) so notifications work
        // reliably on macOS 11+ even when launched ad-hoc or unsigned.
        DispatchQueue.global(qos: .utility).async {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            process.arguments = [
                "-e",
                "on run argv",
                "-e",
                "display notification (item 1 of argv) with title (item 2 of argv)",
                "-e",
                "end run",
                message,
                title
            ]
            process.standardOutput = Pipe()
            process.standardError = Pipe()
            try? process.run()
        }
    }
}
