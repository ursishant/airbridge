import AppKit

/// Transparent NSView attached to the NSStatusBarButton to accept Finder file drag-and-drop
/// while passing standard mouse clicks through to the status bar button's NSMenu.
final class StatusBarDropView: NSView {
    var onFilesDropped: (([String]) -> Void)?

    private var isDragHighlighted = false {
        didSet {
            needsDisplay = true
        }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        registerForDraggedTypes([.fileURL])
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        registerForDraggedTypes([.fileURL])
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        if isDragHighlighted {
            NSColor.selectedContentBackgroundColor.withAlphaComponent(0.35).setFill()
            let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 4, yRadius: 4)
            path.fill()
        }
    }

    private func extractLocalFilePaths(from pasteboard: NSPasteboard) -> [String] {
        let options: [NSPasteboard.ReadingOptionKey: Any] = [
            .urlReadingFileURLsOnly: true
        ]
        guard let urls = pasteboard.readObjects(forClasses: [NSURL.self], options: options) as? [URL] else {
            return []
        }
        return urls
            .filter { $0.isFileURL }
            .map { $0.standardizedFileURL.path }
            .filter { !$0.isEmpty }
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        let paths = extractLocalFilePaths(from: sender.draggingPasteboard)
        guard !paths.isEmpty else {
            return []
        }
        isDragHighlighted = true
        return .copy
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        isDragHighlighted = false
    }

    override func draggingEnded(_ sender: NSDraggingInfo) {
        isDragHighlighted = false
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        return !extractLocalFilePaths(from: sender.draggingPasteboard).isEmpty
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        isDragHighlighted = false
        let paths = extractLocalFilePaths(from: sender.draggingPasteboard)
        guard !paths.isEmpty else {
            return false
        }
        onFilesDropped?(paths)
        return true
    }
}
