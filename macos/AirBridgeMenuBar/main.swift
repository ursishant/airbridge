import AppKit
import Foundation

let launchOptions = LaunchOptions.parse(arguments: CommandLine.arguments)

if launchOptions.showHelp {
    let helpText = """
    AirBridge macOS Menu Bar Helper

    Usage: AirBridge [options]

    Options:
      --hidden                Start in the menu bar without opening a browser window
      --port <port>           Override local AirBridge HTTP port
      --project-root <dir>    Override AirBridge repository root directory
      -v, --version           Print version information
      -h, --help              Show this help message
    """
    print(helpText)
    exit(0)
}

if launchOptions.showVersion {
    let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.1.0"
    print("AirBridge \(version)")
    exit(0)
}

let app = NSApplication.shared
let delegate = AppDelegate(options: launchOptions)
app.delegate = delegate
app.run()
