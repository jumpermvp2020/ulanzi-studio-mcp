import AppKit
import Foundation

struct ChatList: Decodable {
    struct Row: Decodable {
        let title: String
        let project: String
        let group: String
        let kind: String?
        let collapsed: Bool?
        let isUnread: Bool?
        let projectIcon: String?
        let projectColor: String?
        let projectEmoji: String?
    }
    let rows: [Row]
    let index: Int
    let offset: Int
    let total: Int
    let tick: Bool?
}

// A short mechanical detent, generated once in memory. NSSound uses the
// current output device and system volume; no process or file is created per
// movement. Restarting the sound prevents a backlog during fast rotation.
private func makeChatTick() -> NSSound? {
    let sampleRate = 44_100
    let sampleCount = 1_100 // 25 ms
    var data = Data()
    func bytes(_ value: String) { data.append(contentsOf: value.utf8) }
    func integer<T: FixedWidthInteger>(_ value: T) {
        var little = value.littleEndian
        withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
    }
    bytes("RIFF"); integer(UInt32(36 + sampleCount * 2)); bytes("WAVEfmt ")
    integer(UInt32(16)); integer(UInt16(1)); integer(UInt16(1))
    integer(UInt32(sampleRate)); integer(UInt32(sampleRate * 2))
    integer(UInt16(2)); integer(UInt16(16)); bytes("data"); integer(UInt32(sampleCount * 2))
    for index in 0..<sampleCount {
        let t = Double(index) / Double(sampleRate)
        let envelope = exp(-t * 240) * min(1, t * 12_000)
        let waveform = (sin(2 * .pi * 1_350 * t) * 0.65 + sin(2 * .pi * 2_650 * t) * 0.35) * envelope
        integer(Int16((waveform * 16_000).rounded()))
    }
    let sound = NSSound(data: data)
    sound?.volume = 0.38
    return sound
}

private let chatTick = makeChatTick()
if CommandLine.arguments.contains("--check-chat-tick") {
    guard let sound = chatTick, sound.duration > 0, sound.duration < 0.1 else { exit(1) }
    print("chat-tick-ok")
    exit(0)
}

struct ProfileNotice: Decodable {
    let isDefault: Bool
    let appPath: String?
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
var panel: NSPanel?
var mode = "hide"
var noticeGeneration = 0
var activeList: ChatList?
var browserIndicatorOwner: String?
var profileNoticePanel: NSPanel?
var profileNoticeOwner: pid_t?
var profileNoticeGeneration = 0

let muted = NSColor.white.withAlphaComponent(0.68)

func isSupportedBrowser(_ bundleIdentifier: String?) -> Bool {
    bundleIdentifier == "com.google.Chrome" || bundleIdentifier == "com.apple.Safari"
}

func label(_ text: String, size: CGFloat, weight: NSFont.Weight, color: NSColor, frame: NSRect) -> NSTextField {
    let view = NSTextField(labelWithString: text)
    view.font = .systemFont(ofSize: size, weight: weight)
    view.textColor = color
    view.lineBreakMode = .byTruncatingTail
    view.frame = frame
    return view
}

func symbol(_ name: String, color: NSColor, frame: NSRect) -> NSImageView {
    let view = NSImageView(frame: frame)
    view.image = NSImage(systemSymbolName: name, accessibilityDescription: nil) ?? NSImage(systemSymbolName: "folder", accessibilityDescription: nil)
    view.contentTintColor = color
    return view
}

func present(_ content: NSView, in rect: NSRect, radius: CGFloat) {
    let size = content.frame.size
    let bounds = NSRect(origin: .zero, size: size)
    if panel == nil {
        let box = NSPanel(contentRect: bounds, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        box.level = .statusBar
        box.isOpaque = false
        box.backgroundColor = .clear
        box.hasShadow = true
        box.ignoresMouseEvents = true
        box.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        box.appearance = NSAppearance(named: .darkAqua)
        panel = box
    }
    guard let box = panel else { return }
    if #available(macOS 26.0, *), !NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency {
        let glass = (box.contentView as? NSGlassEffectView) ?? NSGlassEffectView(frame: bounds)
        glass.frame = bounds
        glass.style = .clear
        glass.cornerRadius = radius
        glass.tintColor = NSColor(calibratedWhite: 0.12, alpha: 0.38)
        glass.contentView = content
        if box.contentView !== glass { box.contentView = glass }
    } else {
        let glass = NSVisualEffectView(frame: bounds)
        glass.material = .hudWindow
        glass.blendingMode = .behindWindow
        glass.state = .active
        glass.wantsLayer = true
        glass.layer?.cornerRadius = radius
        glass.layer?.masksToBounds = true
        glass.addSubview(content)
        box.contentView = glass
    }
    box.setContentSize(size)
    box.setFrameOrigin(NSPoint(x: rect.maxX - size.width - 20, y: rect.maxY - size.height - 16))
    box.orderFrontRegardless()
}

func displayNotice(_ message: String) {
    guard let rect = NSScreen.main?.visibleFrame else { return }
    let width = min(rect.width - 40, max(190, CGFloat(message.count) * 9 + 40), 720)
    let body = NSView(frame: NSRect(x: 0, y: 0, width: width, height: 50))
    let text = label(message, size: 16, weight: .semibold, color: .white,
                     frame: NSRect(x: 16, y: 15, width: width - 32, height: 22))
    text.alignment = .center
    body.addSubview(text)
    present(body, in: rect, radius: 20)
}

// The helper is a standalone executable, not an app bundle. Resolve assets
// from its own directory so they work both in the source tree and in Ulanzi.
let browserAssetsDirectory = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
    .deletingLastPathComponent().appendingPathComponent("assets", isDirectory: true)
var browserImages: [String: NSImage] = [:]

func browserImage(_ filename: String) -> NSImage? {
    if let image = browserImages[filename] { return image }
    guard let image = NSImage(contentsOf: browserAssetsDirectory.appendingPathComponent(filename)) else { return nil }
    image.isTemplate = false
    browserImages[filename] = image
    return image
}

// Check the packaged files without showing a panel during installation.
if CommandLine.arguments.contains("--check-browser-assets") {
    let required = ["browser-tabs.png", "browser-page.png", "browser-adjust.png"]
    for filename in required {
        guard let image = browserImage(filename), image.representations.contains(where: {
            guard let bitmap = $0 as? NSBitmapImageRep else { return false }
            return bitmap.hasAlpha && bitmap.pixelsWide >= 52 && bitmap.pixelsHigh >= 52
        }) else {
            fputs("Missing or invalid browser indicator asset: \(filename)\n", stderr)
            exit(1)
        }
    }
    print("browser-assets-ok")
    exit(0)
}

// Compact status that never takes focus or intercepts the user's mouse.
func chromeModeView(_ selected: String) -> NSView? {
    let name: String
    let filename: String
    switch selected {
    case "chrome-tabs": name = "rectangle.on.rectangle"; filename = "browser-tabs.png"
    case "chrome-page": name = "cursorarrow"; filename = "browser-page.png"
    case "chrome-adjust": name = "slider.horizontal.3"; filename = "browser-adjust.png"
    default: return nil
    }
    let body = NSView(frame: NSRect(x: 0, y: 0, width: 32, height: 32))
    if let image = browserImage(filename) {
        let picture = NSImageView(frame: NSRect(x: 3, y: 3, width: 26, height: 26))
        picture.imageScaling = .scaleProportionallyUpOrDown
        picture.image = image
        body.addSubview(picture)
    } else {
        body.addSubview(symbol(name, color: .white, frame: NSRect(x: 8, y: 8, width: 16, height: 16)))
    }
    return body
}

func displayChromeMode(_ selected: String) {
    guard let rect = NSScreen.main?.visibleFrame, let body = chromeModeView(selected) else { return }
    present(body, in: rect, radius: 12)
}

private func projectSymbol(_ value: String?) -> String {
    switch value {
    case "currency-dollar": return "dollarsign.circle"
    case "book": return "book"
    case "graduation-cap": return "graduationcap"
    case "edit": return "square.and.pencil"
    case "function": return "function"
    case "terminal": return "terminal"
    case "bar-chart": return "chart.bar"
    case "globe": return "globe"
    case "heart": return "heart"
    case "music": return "music.note"
    case "popcorn": return "popcorn"
    case "customize": return "slider.horizontal.3"
    case "palette": return "paintpalette"
    case "stethoscope": return "stethoscope"
    case "health": return "cross.case"
    case "lotus", "plant": return "leaf"
    case "suitcase": return "suitcase"
    case "kettlebell": return "figure.strengthtraining.traditional"
    case "dumbbell": return "dumbbell"
    case "logs": return "list.bullet.rectangle"
    case "scale": return "scalemass"
    case "desk-globe": return "globe.americas"
    case "plane": return "airplane"
    case "writing": return "pencil"
    case "wrench": return "wrench"
    case "paw": return "pawprint"
    case "flask": return "flask"
    case "brain": return "brain"
    default: return "folder"
    }
}

private func projectColor(_ value: String?) -> NSColor {
    switch value {
    case "blue": return .systemBlue
    case "green": return .systemGreen
    case "orange": return .systemOrange
    case "pink": return .systemPink
    case "purple": return .systemPurple
    case "red": return .systemRed
    case "yellow": return .systemYellow
    case "black": return NSColor.white.withAlphaComponent(0.72)
    default: return NSColor.white.withAlphaComponent(0.68)
    }
}

// All rows use one grid: project arrow, project icon, then title. Chat rows
// start at the same title edge as their project; only headings are selectable
// as headings, so the panel never invents a separate row with a different id.
func chatListView(_ list: ChatList, in rect: NSRect) -> NSView? {
    guard list.rows.indices.contains(list.index), rect.width >= 180, rect.height >= 150 else { return nil }
    let width = min(rect.width - 40, 500)
    let rowHeight: CGFloat = rect.height < 650 ? 25 : 28
    let topInset: CGFloat = 47
    let bottomInset: CGFloat = 14
    let available = max(rowHeight, min(rect.height - 55, rect.height * 0.82, 660) - topInset - bottomInset)
    let capacity = max(1, Int(available / rowHeight))
    let count = min(capacity, list.rows.count)
    let low = max(0, min(list.index - count / 2, list.rows.count - count))
    let high = low + count - 1
    let height = topInset + bottomInset + CGFloat(count) * rowHeight
    let body = NSView(frame: NSRect(x: 0, y: 0, width: width, height: height))
    body.addSubview(label("Чаты Codex", size: 16, weight: .semibold, color: .white,
                          frame: NSRect(x: 20, y: height - 35, width: 135, height: 21)))
    let currentProject = list.rows[list.index].project
    if !currentProject.isEmpty {
        let context = label(currentProject, size: 12, weight: .medium, color: muted,
                            frame: NSRect(x: 162, y: height - 33, width: max(0, width - 182), height: 18))
        context.alignment = .right
        body.addSubview(context)
    }

    for i in low...high {
        let row = list.rows[i]
        let selected = i == list.index
        let y = height - topInset - CGFloat(i - low + 1) * rowHeight
        if selected {
            let highlight = NSView(frame: NSRect(x: 12, y: y + 1, width: width - 24, height: rowHeight - 2))
            highlight.wantsLayer = true
            highlight.layer?.cornerRadius = 7
            highlight.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.15).cgColor
            body.addSubview(highlight)
        }
        let isProject = row.kind == "project"
        let isNewStandalone = row.kind == "new-standalone-chat"
        let isAction = row.kind == "new-chat" || row.kind == "show-more"
        if isProject {
            body.addSubview(symbol(row.collapsed == true ? "chevron.right" : "chevron.down", color: muted,
                                   frame: NSRect(x: 21, y: y + (rowHeight - 10) / 2, width: 10, height: 10)))
            if let emoji = row.projectEmoji, !emoji.isEmpty, emoji.count <= 4 {
                let icon = label(emoji, size: 14, weight: .regular, color: .white,
                                 frame: NSRect(x: 37, y: y + (rowHeight - 19) / 2, width: 18, height: 19))
                icon.alignment = .center
                body.addSubview(icon)
            } else {
                let iconName = row.group == "projectless" ? "sparkles" : projectSymbol(row.projectIcon)
                body.addSubview(symbol(iconName, color: projectColor(row.projectColor),
                                       frame: NSRect(x: 38, y: y + (rowHeight - 14) / 2, width: 14, height: 14)))
            }
        } else if isNewStandalone {
            body.addSubview(symbol("plus", color: .systemTeal,
                                   frame: NSRect(x: 38, y: y + (rowHeight - 13) / 2, width: 13, height: 13)))
        }
        if row.kind == "chat" && row.isUnread == true {
            let dot = NSView(frame: NSRect(x: 61, y: y + (rowHeight - 6) / 2, width: 6, height: 6))
            dot.wantsLayer = true
            dot.layer?.cornerRadius = 3
            dot.layer?.backgroundColor = NSColor.systemBlue.withAlphaComponent(0.85).cgColor
            body.addSubview(dot)
        }
        let foreground = NSColor.white.withAlphaComponent(selected ? 1 : (isAction ? 0.58 : isProject ? 0.88 : 0.75))
        let titleX: CGFloat = (isProject || isNewStandalone) ? 61 : 73
        let title = label(row.title, size: selected ? 15 : 14, weight: (selected || isProject) ? .semibold : .regular,
                          color: foreground, frame: NSRect(x: titleX, y: y + (rowHeight - 19) / 2,
                                                           width: max(0, width - titleX - 18), height: 19))
        title.alignment = .left
        body.addSubview(title)
    }
    return body
}

func displayList(_ list: ChatList, in frame: NSRect? = NSScreen.main?.visibleFrame) {
    guard let rect = frame, let body = chatListView(list, in: rect) else { return }
    present(body, in: rect, radius: 20)
}

// Small, deliberately schematic Vibe Key: large wheel and three buttons.
// It remains recognisable at the actual 32 pt size without fine details.
final class VibeKeyBadge: NSView {
    override func draw(_ dirtyRect: NSRect) {
        let body = NSBezierPath(roundedRect: NSRect(x: 7, y: 1, width: 18, height: 30), xRadius: 4, yRadius: 4)
        NSColor(calibratedWhite: 0.82, alpha: 1).setFill()
        body.fill()
        NSColor(calibratedWhite: 0.24, alpha: 1).setStroke()
        body.lineWidth = 1
        body.stroke()
        let wheel = NSBezierPath(ovalIn: NSRect(x: 10, y: 17, width: 12, height: 12))
        NSColor(calibratedWhite: 0.38, alpha: 1).setFill()
        wheel.fill()
        for y in [12.0, 8.0, 4.0] {
            let button = NSBezierPath(roundedRect: NSRect(x: 11, y: y, width: 10, height: 2.5), xRadius: 1, yRadius: 1)
            NSColor(calibratedWhite: 0.38, alpha: 1).setFill()
            button.fill()
        }
    }
}

func profileNoticeView(icon: NSImage) -> NSView {
    let body = NSView(frame: NSRect(x: 0, y: 0, width: 84, height: 44))
    body.addSubview(VibeKeyBadge(frame: NSRect(x: 6, y: 6, width: 32, height: 32)))
    let appIcon = NSImageView(frame: NSRect(x: 46, y: 6, width: 32, height: 32))
    appIcon.imageScaling = .scaleProportionallyUpOrDown
    appIcon.imageFrameStyle = .none
    // NSWorkspace can supply lazy NSISIconImageRep images, which do not
    // always render in a freshly-created nonactivating panel. Resolve the
    // requested 32 pt representation before attaching it to the view.
    var target = NSRect(x: 0, y: 0, width: 32, height: 32)
    if let cg = icon.cgImage(forProposedRect: &target, context: nil, hints: nil) {
        let rep = NSBitmapImageRep(cgImage: cg)
        rep.size = target.size
        let rendered = NSImage(size: target.size)
        rendered.addRepresentation(rep)
        appIcon.image = rendered
    } else {
        appIcon.image = icon
    }
    body.addSubview(appIcon)
    return body
}

func profileNoticeTarget(_ notice: ProfileNotice, bundleID: String, appURL: URL) -> URL? {
    guard !bundleID.isEmpty, bundleID.lowercased() != "ulanzi.ulanzistudio" else { return nil }
    let current = appURL.standardizedFileURL.resolvingSymlinksInPath()
    guard current.pathExtension.lowercased() == "app" else { return nil }
    var directory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: current.path, isDirectory: &directory), directory.boolValue else { return nil }
    if !notice.isDefault {
        guard let path = notice.appPath, path.hasPrefix("/"), path.utf8.count <= 4096, !path.contains("\0"),
              URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path == current.path else { return nil }
    }
    return current
}

func showProfileNotice(_ notice: ProfileNotice) {
    guard let front = NSWorkspace.shared.frontmostApplication, !front.isTerminated, front.processIdentifier > 0,
          let bundleID = front.bundleIdentifier, let appURL = front.bundleURL,
          let current = profileNoticeTarget(notice, bundleID: bundleID, appURL: appURL),
          let screen = NSScreen.main?.visibleFrame else { return }
    let icon = NSWorkspace.shared.icon(forFile: current.path)
    let body = profileNoticeView(icon: icon)
    if profileNoticePanel == nil {
        let box = NSPanel(contentRect: body.bounds, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        box.level = .statusBar
        box.isOpaque = false
        box.backgroundColor = .clear
        box.hasShadow = true
        box.ignoresMouseEvents = true
        box.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        box.appearance = NSAppearance(named: .darkAqua)
        profileNoticePanel = box
    }
    guard let box = profileNoticePanel else { return }
    let glass = NSVisualEffectView(frame: body.bounds)
    glass.material = .hudWindow
    glass.blendingMode = .behindWindow
    glass.state = .active
    glass.wantsLayer = true
    glass.layer?.cornerRadius = 13
    glass.layer?.masksToBounds = true
    glass.addSubview(body)
    box.contentView = glass
    box.setContentSize(body.bounds.size)
    box.setFrameOrigin(NSPoint(x: screen.midX - body.bounds.width / 2, y: screen.minY + 32))
    profileNoticeOwner = front.processIdentifier
    profileNoticeGeneration += 1
    let generation = profileNoticeGeneration
    box.orderFrontRegardless()
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
        if generation == profileNoticeGeneration {
            box.orderOut(nil)
            profileNoticeOwner = nil
        }
    }
}

// Test the path identity logic with isolated fixture paths, not live apps.
if let option = CommandLine.arguments.firstIndex(of: "--check-profile-target"), CommandLine.arguments.indices.contains(option + 3),
   let data = Data(base64Encoded: CommandLine.arguments[option + 1]),
   let notice = try? JSONDecoder().decode(ProfileNotice.self, from: data) {
    let bundle = CommandLine.arguments[option + 2]
    let url = URL(fileURLWithPath: CommandLine.arguments[option + 3])
    print(profileNoticeTarget(notice, bundleID: bundle, appURL: url) != nil ? "matched" : "skipped")
    exit(0)
}

// Render only synthetic sample data to a temporary PNG for layout checks.
// This path never queries or activates Codex and does not show a window.
final class PreviewCanvas: NSView {
    override func draw(_ dirtyRect: NSRect) {
        NSColor(calibratedWhite: 0.16, alpha: 1).setFill()
        bounds.fill()
    }
}

if let option = CommandLine.arguments.firstIndex(of: "--render-preview"), CommandLine.arguments.indices.contains(option + 2) {
    let kind = CommandLine.arguments[option + 1]
    let output = URL(fileURLWithPath: CommandLine.arguments[option + 2])
    let canvas: PreviewCanvas
    if kind == "profile" {
        let safari = URL(fileURLWithPath: "/Applications/Safari.app").resolvingSymlinksInPath().path
        let body = profileNoticeView(icon: NSWorkspace.shared.icon(forFile: safari))
        canvas = PreviewCanvas(frame: body.bounds)
        canvas.addSubview(body)
    } else if kind == "icons" {
        canvas = PreviewCanvas(frame: NSRect(x: 0, y: 0, width: 180, height: 60))
        for (index, name) in ["chrome-tabs", "chrome-page", "chrome-adjust"].enumerated() {
            if let icon = chromeModeView(name) {
                icon.frame.origin = NSPoint(x: 14 + index * 54, y: 14)
                canvas.addSubview(icon)
            }
        }
    } else {
        let json = #"{"rows":[{"title":"Новая задача","project":"","group":"","kind":"new-standalone-chat"},{"title":"Работа и длинное название проекта, которое должно корректно обрезаться","project":"Работа и длинное название проекта, которое должно корректно обрезаться","group":"p1","kind":"project","collapsed":false,"projectColor":"green","projectIcon":"heart"},{"title":"Очень длинное название чата, которое не должно перекрывать края панели и соседние элементы","project":"Работа и длинное название проекта, которое должно корректно обрезаться","group":"p1","kind":"chat","isUnread":true},{"title":"Новый чат","project":"Работа и длинное название проекта, которое должно корректно обрезаться","group":"p1","kind":"new-chat"},{"title":"Вьетнам","project":"Вьетнам","group":"p2","kind":"project","collapsed":true,"projectColor":"yellow","projectIcon":"plane"},{"title":"Codex","project":"Codex","group":"projectless","kind":"project","collapsed":false},{"title":"Следующая задача","project":"Codex","group":"projectless","kind":"chat","isUnread":true}],"index":2,"offset":0,"total":7}"#
        guard let data = json.data(using: .utf8), var list = try? JSONDecoder().decode(ChatList.self, from: data) else { exit(1) }
        if kind == "collapsed" { list = ChatList(rows: list.rows, index: 4, offset: 0, total: list.total, tick: false) }
        let screen = kind == "narrow" ? NSRect(x: 0, y: 0, width: 300, height: 400) : NSRect(x: 0, y: 0, width: 900, height: 650)
        guard let body = chatListView(list, in: screen) else { exit(1) }
        canvas = PreviewCanvas(frame: body.bounds)
        canvas.addSubview(body)
    }
    canvas.layoutSubtreeIfNeeded()
    guard let bitmap = canvas.bitmapImageRepForCachingDisplay(in: canvas.bounds) else { exit(1) }
    canvas.cacheDisplay(in: canvas.bounds, to: bitmap)
    guard let data = bitmap.representation(using: .png, properties: [:]) else { exit(1) }
    do { try data.write(to: output, options: .atomic) } catch { exit(1) }
    exit(0)
}

func renderMode() {
    if let activeList { displayList(activeList) }
    else if mode == "navigation" { displayNotice("Навигация") }
    else if mode.hasPrefix("chrome-") { displayChromeMode(mode) }
    else { panel?.orderOut(nil) }
}

let observer = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { _ in
    if let owner = profileNoticeOwner, NSWorkspace.shared.frontmostApplication?.processIdentifier != owner {
        profileNoticeGeneration += 1
        profileNoticePanel?.orderOut(nil)
        profileNoticeOwner = nil
    }
    if mode.hasPrefix("chrome-") && NSWorkspace.shared.frontmostApplication?.bundleIdentifier != browserIndicatorOwner {
        mode = "hide"
        browserIndicatorOwner = nil
        noticeGeneration += 1
        renderMode()
    }
    if activeList != nil && NSWorkspace.shared.frontmostApplication?.bundleIdentifier != "com.openai.codex" {
        noticeGeneration += 1
        activeList = nil
        renderMode()
    }
}

DispatchQueue.global(qos: .utility).async {
    while let line = readLine() {
        if line.hasPrefix("profile:"), let data = Data(base64Encoded: String(line.dropFirst(8))), data.count <= 8192,
           let notice = try? JSONDecoder().decode(ProfileNotice.self, from: data) {
            DispatchQueue.main.async { showProfileNotice(notice) }
        } else if line.hasPrefix("chat:"), let data = Data(base64Encoded: String(line.dropFirst(5))),
           let list = try? JSONDecoder().decode(ChatList.self, from: data),
           list.rows.count <= 21, list.rows.indices.contains(list.index),
           list.offset >= 0, list.total >= list.rows.count, list.offset <= list.total - list.rows.count {
            DispatchQueue.main.async {
                guard NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.openai.codex" else { return }
                if list.tick == true, activeList != nil {
                    chatTick?.stop()
                    chatTick?.play()
                }
                noticeGeneration += 1
                activeList = list
                displayList(list)
            }
        } else if line.hasPrefix("notice:"), let data = Data(base64Encoded: String(line.dropFirst(7))), let message = String(data: data, encoding: .utf8) {
            DispatchQueue.main.async {
                noticeGeneration += 1
                let generation = noticeGeneration
                displayNotice(message)
                DispatchQueue.main.asyncAfter(deadline: .now() + 4) { if generation == noticeGeneration { renderMode() } }
            }
        } else {
            DispatchQueue.main.async {
                let chromeModes = ["chrome-tabs", "chrome-page", "chrome-adjust"]
                mode = line == "navigation" || (chromeModes.contains(line) && isSupportedBrowser(NSWorkspace.shared.frontmostApplication?.bundleIdentifier)) ? line : "hide"
                browserIndicatorOwner = chromeModes.contains(mode) ? NSWorkspace.shared.frontmostApplication?.bundleIdentifier : nil
                noticeGeneration += 1
                activeList = nil
                renderMode()
            }
        }
    }
    DispatchQueue.main.async { panel?.orderOut(nil); profileNoticePanel?.orderOut(nil); exit(0) }
}
app.run()
