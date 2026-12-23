import AppKit

enum StatusIcon {
    /// Creates a monochrome template NSImage (18x18pt) that adapts to Light and Dark macOS menu bars.
    static func menuBarTemplateImage() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { _ in
            NSColor.black.setStroke()
            NSColor.black.setFill()

            // Base bridge platform bar
            let baseRect = NSRect(x: 3.0, y: 3.0, width: 12.0, height: 1.8)
            let basePath = NSBezierPath(roundedRect: baseRect, xRadius: 0.9, yRadius: 0.9)
            basePath.fill()

            // Center beacon dot
            let dotRect = NSRect(x: 7.75, y: 6.2, width: 2.5, height: 2.5)
            NSBezierPath(ovalIn: dotRect).fill()

            // Inner wireless arc
            let innerArc = NSBezierPath()
            innerArc.lineWidth = 1.5
            innerArc.lineCapStyle = .round
            innerArc.appendArc(
                withCenter: NSPoint(x: 9.0, y: 7.45),
                radius: 4.1,
                startAngle: 35,
                endAngle: 145
            )
            innerArc.stroke()

            // Outer wireless arc
            let outerArc = NSBezierPath()
            outerArc.lineWidth = 1.5
            outerArc.lineCapStyle = .round
            outerArc.appendArc(
                withCenter: NSPoint(x: 9.0, y: 7.45),
                radius: 7.0,
                startAngle: 38,
                endAngle: 142
            )
            outerArc.stroke()

            return true
        }
        image.isTemplate = true
        return image
    }

    /// Brief confirmation checkmark template icon shown after staging dropped files.
    static func confirmationTemplateImage() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { _ in
            NSColor.black.setStroke()
            let check = NSBezierPath()
            check.lineWidth = 2.0
            check.lineCapStyle = .round
            check.lineJoinStyle = .round
            check.move(to: NSPoint(x: 3.5, y: 9.0))
            check.line(to: NSPoint(x: 7.5, y: 5.0))
            check.line(to: NSPoint(x: 14.5, y: 13.0))
            check.stroke()
            return true
        }
        image.isTemplate = true
        return image
    }
}
