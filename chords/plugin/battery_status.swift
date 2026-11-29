import AppKit
import CoreText
import Darwin
import Foundation

// Foundation's read(upToCount:) can wait for the requested byte count on a
// pipe. POSIX read returns as soon as data is available, so the status item
// receives short updates without waiting for EOF or a full 4096-byte chunk.
private func readBatteryLines(from fd: Int32, onLine: (Data) -> Void) {
    let maximumLineBytes = 65_536
    var chunk = [UInt8](repeating: 0, count: 4096)
    var line = Data()
    var discarding = false
    while true {
        let count = chunk.withUnsafeMutableBytes { buffer in
            Darwin.read(fd, buffer.baseAddress, buffer.count)
        }
        if count < 0 {
            if errno == EINTR { continue }
            break
        }
        if count == 0 { break }
        for byte in chunk.prefix(count) {
            if discarding {
                if byte == 10 { discarding = false }
            } else if byte == 10 {
                onLine(line)
                line.removeAll(keepingCapacity: true)
            } else if line.count == maximumLineBytes {
                // Drop the entire oversized line, including its tail, until
                // the next newline. A suffix must not be parsed as a record.
                line.removeAll(keepingCapacity: true)
                discarding = true
            } else {
                line.append(byte)
            }
        }
    }
}

#if BATTERY_PIPE_TEST
readBatteryLines(from: STDIN_FILENO) { line in
    FileHandle.standardOutput.write(line)
    FileHandle.standardOutput.write(Data([10]))
}
#else
private struct BatteryUpdate: Decodable {
    let level: Int?
    let charging: Bool
    let full: Bool
    let live: Bool
    let at: Double?
    let connected: Bool?
}

private let remoteSize = NSSize(width: 17, height: 18)
private let chargeDotRect = NSRect(x: 11, y: 5, width: 3.5, height: 3.5)

// Keep the outline and digits in a template image so AppKit adjusts their
// contrast for the menu bar and selection. The colored dot is a separate view.
private func remoteImage(level: Int?, connected: Bool?, foreground: NSColor = .black) -> NSImage {
    let image = NSImage(size: remoteSize, flipped: false) { _ in
        foreground.setStroke()
        foreground.setFill()
        // A simple, vertical remote silhouette. Keep the connection mark
        // entirely inside its own column, away from the numeric reading.
        let body = NSBezierPath(roundedRect: NSRect(x: 9.25, y: 1.5, width: 7, height: 15), xRadius: 2, yRadius: 2)
        body.lineWidth = 1
        body.stroke()
        let dial = NSBezierPath(ovalIn: NSRect(x: 11, y: 12, width: 3.5, height: 3.5))
        dial.lineWidth = 0.8
        dial.stroke()
        if connected == false, let context = NSGraphicsContext.current?.cgContext {
            context.saveGState()
            context.setBlendMode(.clear)
            context.setLineWidth(1.8)
            context.move(to: CGPoint(x: 9.8, y: 2.6))
            context.addLine(to: CGPoint(x: 15.5, y: 15))
            context.strokePath()
            context.restoreGState()
            let slash = NSBezierPath()
            slash.move(to: NSPoint(x: 9.8, y: 2.6))
            slash.line(to: NSPoint(x: 15.5, y: 15))
            slash.lineWidth = 0.9
            slash.stroke()
        }
        if let context = NSGraphicsContext.current?.cgContext {
            let digits = Array(level.map(String.init) ?? "--")
            let fontSize: CGFloat = digits.count >= 3 ? 7 : 8
            let rowHeight = 18 / CGFloat(digits.count)
            for (index, digit) in digits.enumerated() {
                let attributes: [NSAttributedString.Key: Any] = [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: fontSize, weight: .bold),
                    .foregroundColor: foreground,
                ]
                let line = CTLineCreateWithAttributedString(NSAttributedString(string: String(digit), attributes: attributes))
                let glyphBounds = CTLineGetBoundsWithOptions(line, [.useGlyphPathBounds])
                // Use visible glyph bounds, not font line height: three bold
                // digits fit without touching or clipping in an 18pt status bar.
                let baseline = 18 - CGFloat(index + 1) * rowHeight + (rowHeight - glyphBounds.height) / 2 - glyphBounds.minY
                context.textPosition = CGPoint(x: 4.25 - glyphBounds.midX, y: baseline)
                CTLineDraw(line, context)
            }
        }
        return true
    }
    image.isTemplate = true
    let connection = connected == true ? "подключён" : connected == false ? "отключён" : "состояние неизвестно"
    image.accessibilityDescription = "Пульт Ulanzi, \(connection), " + (level.map { "заряд \($0)%" } ?? "заряд неизвестен")
    return image
}

// NSStatusBarButton automatically adapts its template image for light, dark,
// and highlighted appearances. This passive overlay colors only the charge dot
// and never receives pointer events, preserving the normal menu interaction.
private func batteryDotColor(level: Int?, connected: Bool?) -> NSColor {
    if connected == false { return .systemRed }
    switch level {
    case nil: return .systemGray
    case let value? where value <= 10: return .systemRed
    case let value? where value <= 20: return .systemYellow
    default: return .systemGreen
    }
}

if CommandLine.arguments.contains("--check-battery-dot") {
    guard batteryDotColor(level: 100, connected: false) == .systemRed,
          batteryDotColor(level: nil, connected: false) == .systemRed,
          batteryDotColor(level: 100, connected: true) == .systemGreen,
          batteryDotColor(level: 15, connected: true) == .systemYellow,
          batteryDotColor(level: 5, connected: true) == .systemRed,
          batteryDotColor(level: nil, connected: nil) == .systemGray else { exit(1) }
    print("battery-dot-ok")
    exit(0)
}

private final class BatteryDot: NSView {
    var level: Int? { didSet { needsDisplay = true } }
    var connected: Bool? { didSet { needsDisplay = true } }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        batteryDotColor(level: level, connected: connected).setFill()
        // NSButtonCell aligns the image to whole pixels. Match its actual
        // image rect instead of guessing its position from the item width.
        let fallback = NSRect(x: (bounds.width - remoteSize.width) / 2, y: (bounds.height - remoteSize.height) / 2,
                              width: remoteSize.width, height: remoteSize.height)
        let imageRect: NSRect
        if let button = superview as? NSStatusBarButton, let cell = button.cell {
            let rect = cell.imageRect(forBounds: button.bounds)
            imageRect = rect.isEmpty ? fallback : convert(rect, from: button)
        } else {
            imageRect = fallback
        }
        NSBezierPath(ovalIn: chargeDotRect.offsetBy(dx: imageRect.minX, dy: imageRect.minY)).fill()
    }
}

private final class BatteryStatus: NSObject, NSApplicationDelegate {
    private var item: NSStatusItem?
    private var update: BatteryUpdate?
    private var batteryDot: BatteryDot?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item?.button {
            let dot = BatteryDot(frame: button.bounds)
            dot.autoresizingMask = [.width, .height]
            button.addSubview(dot)
            batteryDot = dot
        }
        render()
        DispatchQueue.global(qos: .utility).async { [weak self] in
            self?.readInput()
        }
    }

    private func readInput() {
        readBatteryLines(from: STDIN_FILENO) { [weak self] line in
            guard let value = try? JSONDecoder().decode(BatteryUpdate.self, from: line),
                  value.level.map({ (0...100).contains($0) }) ?? true,
                  value.at.map({ $0.isFinite && $0 >= 0 }) ?? true else { return }
            DispatchQueue.main.async { [weak self] in
                self?.update = value
                self?.render()
            }
        }
        DispatchQueue.main.async { NSApp.terminate(nil) }
    }

    private func render() {
        guard let item else { return }
        let value = update
        let level = value?.level
        batteryDot?.level = level
        batteryDot?.connected = value?.connected
        if let button = item.button {
            button.image = remoteImage(level: level, connected: value?.connected)
            button.imagePosition = .imageOnly
            button.imageScaling = .scaleNone
            button.title = ""
            let charge = level.map { "Заряд: \($0)%" } ?? "Заряд неизвестен"
            let connection: String
            switch value?.connected {
            case true: connection = "пульт подключён"
            case false: connection = "пульт отключён"
            case nil: connection = "состояние пульта неизвестно"
            }
            button.toolTip = "\(charge), \(connection)"
        }
        let menu = NSMenu()
        let headingItem = NSMenuItem(title: level.map { "Заряд: \($0)%" } ?? "Заряд неизвестен", action: nil, keyEquivalent: "")
        headingItem.isEnabled = false
        menu.addItem(headingItem)
        let connection: String
        switch value?.connected {
        case true: connection = "Подключён"
        case false: connection = "Отключён"
        case nil: connection = "Состояние неизвестно"
        }
        let connectionItem = NSMenuItem(title: connection, action: nil, keyEquivalent: "")
        connectionItem.isEnabled = false
        menu.addItem(connectionItem)
        menu.addItem(.separator())
        let openItem = NSMenuItem(title: "Открыть Ulanzi Studio", action: #selector(openStudio), keyEquivalent: "")
        openItem.target = self
        menu.addItem(openItem)
        menu.addItem(.separator())
        let quitItem = NSMenuItem(title: "Выход", action: #selector(quit), keyEquivalent: "")
        quitItem.target = self
        menu.addItem(quitItem)
        item.menu = menu
    }

    @objc private func openStudio() {
        let url = URL(fileURLWithPath: "/Applications/Ulanzi Studio.app")
        NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
    }

    @objc private func quit() {
        // A distinct status lets the parent respect this choice instead of
        // immediately restarting the helper as if it had crashed.
        exit(64)
    }
}

#if BATTERY_PREVIEW
private func previewColor(_ hex: UInt32) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255,
            blue: CGFloat(hex & 255) / 255, alpha: 1)
}

private func drawPreviewText(_ text: String, x: CGFloat, y: CGFloat, size: CGFloat,
                             weight: NSFont.Weight, color: NSColor) {
    (text as NSString).draw(at: NSPoint(x: x, y: y), withAttributes: [
        .font: NSFont.systemFont(ofSize: size, weight: weight), .foregroundColor: color,
    ])
}

private func drawPreviewCard(x: CGFloat, connected: Bool) {
    let card = NSRect(x: x, y: 28, width: 324, height: 204)
    let background = NSRect(x: x + 12, y: 94, width: 300, height: 126)
    let ink = previewColor(0x17252c)
    let level = 70

    NSColor.white.setFill()
    NSBezierPath(roundedRect: card, xRadius: 16, yRadius: 16).fill()
    ink.setFill()
    NSBezierPath(roundedRect: background, xRadius: 11, yRadius: 11).fill()

    let glyph = remoteImage(level: level, connected: connected, foreground: .white)
    glyph.isTemplate = false
    let scale: CGFloat = 4
    let glyphRect = NSRect(x: background.midX - remoteSize.width * scale / 2,
                           y: background.midY - remoteSize.height * scale / 2,
                           width: remoteSize.width * scale, height: remoteSize.height * scale)
    glyph.draw(in: glyphRect)
    batteryDotColor(level: level, connected: connected).setFill()
    NSBezierPath(ovalIn: NSRect(x: glyphRect.minX + chargeDotRect.minX * scale,
                               y: glyphRect.minY + chargeDotRect.minY * scale,
                               width: chargeDotRect.width * scale, height: chargeDotRect.height * scale)).fill()

    drawPreviewText(connected ? "Connected" : "Disconnected", x: x + 18, y: 62,
                    size: 19, weight: .semibold, color: ink)
    drawPreviewText(connected ? "70% battery" : "70% last known", x: x + 18, y: 41,
                    size: 14, weight: .regular, color: previewColor(0x4b5c65))
}

private func renderBatteryPreview(to target: URL) throws {
    let width = 720
    let height = 328
    let scale = 2
    guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width * scale,
                                        pixelsHigh: height * scale, bitsPerSample: 8, samplesPerPixel: 4,
                                        hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                        bytesPerRow: 0, bitsPerPixel: 0),
          let context = NSGraphicsContext(bitmapImageRep: bitmap) else {
        throw CocoaError(.fileWriteUnknown)
    }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    context.cgContext.scaleBy(x: CGFloat(scale), y: CGFloat(scale))
    previewColor(0xeef3f6).setFill()
    NSRect(x: 0, y: 0, width: width, height: height).fill()
    drawPreviewText("Vibe Key AU05", x: 28, y: 273, size: 30, weight: .bold, color: previewColor(0x17252c))
    drawPreviewText("macOS menu bar · Simulated connection states", x: 29, y: 248,
                    size: 15, weight: .regular, color: previewColor(0x4b5c65))
    drawPreviewCard(x: 28, connected: true)
    drawPreviewCard(x: 368, connected: false)
    NSGraphicsContext.restoreGraphicsState()
    guard let png = bitmap.representation(using: .png, properties: [:]) else {
        throw CocoaError(.fileWriteUnknown)
    }
    try png.write(to: target, options: .atomic)
}

guard CommandLine.arguments.count == 2 else {
    FileHandle.standardError.write(Data("Usage: battery-preview OUTPUT.png\n".utf8))
    exit(2)
}
try renderBatteryPreview(to: URL(fileURLWithPath: CommandLine.arguments[1]))
#else
let app = NSApplication.shared
private let delegate = BatteryStatus()
app.delegate = delegate
app.run()
#endif
#endif
