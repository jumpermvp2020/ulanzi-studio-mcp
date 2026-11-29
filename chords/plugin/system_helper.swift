import AppKit
import ApplicationServices
import Foundation
import CoreAudio
import AudioToolbox
import CryptoKit

// This process acts only on explicit commands from the local Ulanzi plugin.
// The command key is released on EOF, termination, or switcher timeout.
var switcherOpen = false
var switcherTimer: DispatchSourceTimer?
let eventLock = NSLock()
var commandDeadline = TimeInterval.infinity
private struct EnhancedAccessibilityAttempt {
    let launchDate: Date?
    let status: String
    let requestedAt: TimeInterval
}
private var enhancedAccessibilityAttempts: [pid_t: EnhancedAccessibilityAttempt] = [:]

func key(_ code: CGKeyCode, down: Bool, flags: CGEventFlags = [], characters: String? = nil) {
    guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { return }
    event.flags = flags
    if modifierFlag(code) != nil { event.type = .flagsChanged }
    if let characters {
        let units = Array(characters.utf16)
        units.withUnsafeBufferPointer { buffer in
            if let base = buffer.baseAddress { event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: base) }
        }
    }
    event.post(tap: .cghidEventTap)
}

func modifierFlag(_ code: CGKeyCode) -> CGEventFlags? {
    switch code {
    case 54, 55: return .maskCommand
    case 56, 60: return .maskShift
    case 58, 61: return .maskAlternate
    case 59, 62: return .maskControl
    case 63: return .maskSecondaryFn
    default: return nil
    }
}

func tap(_ code: CGKeyCode, flags: CGEventFlags = []) {
    key(code, down: true, flags: flags)
    key(code, down: false, flags: flags)
}

func axValue(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
}

// AppKit focus must be read on the main thread; reading it on this helper's
// worker thread can return a stale app. Refuse inconsistent focus snapshots.
func liveFrontmost() -> NSRunningApplication? {
    guard AXIsProcessTrusted() else { return nil }
    let workspaceApp = DispatchQueue.main.sync { () -> NSRunningApplication? in
        guard let app = NSWorkspace.shared.frontmostApplication, app.isActive, !app.isTerminated else { return nil }
        return app
    }
    let system = AXUIElementCreateSystemWide()
    guard let raw = axValue(system, kAXFocusedApplicationAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return workspaceApp }
    var pid: pid_t = 0
    guard AXUIElementGetPid(unsafeDowncast(raw, to: AXUIElement.self), &pid) == .success, pid > 0,
          let axApp = NSRunningApplication(processIdentifier: pid), !axApp.isTerminated else { return workspaceApp }
    if let workspaceApp, workspaceApp.processIdentifier != pid { return nil }
    return axApp
}

// macOS media keys are auxiliary system-defined events, not ordinary
// keyboard virtual key codes. Construct both halves before posting either.
// The current Now Playing app receives the event; the OS does not guarantee
// that it is the foreground app, so callers must not retry with AX after it.
func yandexMediaKeyPlan(_ action: String) -> [Int]? {
    let code: Int
    switch action {
    case "previous": code = 18 // NX_KEYTYPE_PREVIOUS
    case "toggle": code = 16 // NX_KEYTYPE_PLAY
    case "next": code = 17 // NX_KEYTYPE_NEXT
    default: return nil
    }
    return [(code << 16) | (0xA << 8), (code << 16) | (0xB << 8)]
}

func yandexMediaKey(pid: pid_t, action: String) -> [String: Any] {
    guard let plan = yandexMediaKeyPlan(action) else { return ["ok": false, "error": "invalid-music-action"] }
    func allowedTarget() -> Bool {
        guard let current = liveFrontmost() else { return false }
        return current.processIdentifier == pid && current.bundleIdentifier == "ru.yandex.desktop.music"
    }
    guard pid > 0, allowedTarget() else { return ["ok": false, "error": "music-window-unavailable"] }
    let events = plan.compactMap { data in
        NSEvent.otherEvent(with: .systemDefined, location: .zero,
            modifierFlags: NSEvent.ModifierFlags(rawValue: 0xA00), timestamp: 0,
            windowNumber: 0, context: nil, subtype: 8, data1: data, data2: -1)?.cgEvent
    }
    guard events.count == 2 else { return ["ok": false, "error": "music-media-key-unavailable"] }
    guard ProcessInfo.processInfo.systemUptime < commandDeadline, allowedTarget() else {
        return ["ok": false, "error": "music-window-changed"]
    }
    for event in events { event.post(tap: .cghidEventTap) }
    return ["ok": true]
}

func mediaKind(_ text: String) -> String? {
    let clean = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let prefixes: [(String, String)] = [("play", "play"), ("pause", "pause"), ("воспроизвести", "play"), ("начать воспроизведение", "play"), ("пауза", "pause"), ("приостановить", "pause")]
    for (prefix, kind) in prefixes where clean == prefix || clean.hasPrefix(prefix + " (") || clean.hasPrefix(prefix + " [") { return kind }
    return nil
}

func mediaControl(pid: pid_t, action: String) -> [String: Any] {
    guard let current = liveFrontmost(), current.processIdentifier == pid,
          ["com.google.Chrome", "com.apple.Safari"].contains(current.bundleIdentifier ?? "") else {
        return ["ok": false, "error": "browser-changed-or-accessibility-required"]
    }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.2)
    guard let rawWindow = axValue(app, kAXFocusedWindowAttribute), CFGetTypeID(rawWindow) == AXUIElementGetTypeID() else {
        return ["ok": false, "error": "browser-window-unavailable"]
    }
    var queue = [unsafeDowncast(rawWindow, to: AXUIElement.self)]
    var index = 0
    var matches: [AXUIElement] = []
    let deadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + 1.5)
    while index < queue.count && index < 3000 {
        guard ProcessInfo.processInfo.systemUptime < deadline else { return ["ok": false, "error": "media-search-timeout"] }
        let element = queue[index]
        index += 1
        if let hidden = axValue(element, "AXHidden") as? Bool, hidden { continue }
        let role = axValue(element, kAXRoleAttribute) as? String ?? ""
        if role == kAXButtonRole as String && (axValue(element, kAXEnabledAttribute) as? Bool ?? true) {
            let labels = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute].compactMap { axValue(element, $0) as? String }
            if labels.contains(where: { mediaKind($0) == action }) { matches.append(element) }
        }
        if let children = axValue(element, kAXChildrenAttribute) as? [AXUIElement] { queue.append(contentsOf: children) }
    }
    guard matches.count == 1 else { return ["ok": false, "error": matches.isEmpty ? "media-control-not-found" : "media-control-ambiguous"] }
    guard ProcessInfo.processInfo.systemUptime < deadline, liveFrontmost()?.processIdentifier == pid else {
        return ["ok": false, "error": "browser-changed-or-search-expired"]
    }
    return AXUIElementPerformAction(matches[0], kAXPressAction as CFString) == .success ? ["ok": true] : ["ok": false, "error": "media-control-failed"]
}

// Browser controls act only in the active window. Avoid using media
// keys: they can target another browser tab or a different application.
func chromeWindow(pid: pid_t) -> AXUIElement? {
    guard let current = liveFrontmost(), current.processIdentifier == pid,
          ["com.google.Chrome", "com.apple.Safari"].contains(current.bundleIdentifier ?? "") else { return nil }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.15)
    guard let raw = axValue(app, kAXFocusedWindowAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return unsafeDowncast(raw, to: AXUIElement.self)
}

// An AX timeout is not evidence that an element has no children. Refuse a
// partial scan, otherwise a second player could be silently overlooked.
func chromeChildren(_ node: AXUIElement) -> [AXUIElement]? {
    var raw: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &raw)
    if status == .noValue || status == .attributeUnsupported { return [] }
    guard status == .success, let raw, let children = raw as? [AXUIElement] else { return nil }
    return children
}

// Change the default output's main volume, not another application's player.
// Devices without a writable main volume are left untouched.
func yandexSystemVolume(direction: String, validate: () -> Bool) -> [String: Any] {
    guard direction == "left" || direction == "right" else { return ["ok": false, "error": "invalid-music-action"] }
    var device = AudioDeviceID(0)
    var deviceSize = UInt32(MemoryLayout<AudioDeviceID>.size)
    var defaultAddress = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &defaultAddress, 0, nil, &deviceSize, &device) == noErr,
          device != AudioDeviceID(kAudioObjectUnknown) else { return ["ok": false, "error": "audio-output-unavailable"] }
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwareServiceDeviceProperty_VirtualMainVolume, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
    var settable: DarwinBoolean = false
    guard AudioObjectHasProperty(device, &address), AudioObjectIsPropertySettable(device, &address, &settable) == noErr,
          settable.boolValue else { return ["ok": false, "error": "audio-volume-unavailable"] }
    var value: Float32 = 0
    var size = UInt32(MemoryLayout<Float32>.size)
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr,
          value.isFinite, (0...1).contains(value) else { return ["ok": false, "error": "audio-volume-unavailable"] }
    var next = max(0, min(1, value + (direction == "right" ? 0.05 : -0.05)))
    guard validate() else { return ["ok": false, "error": "music-window-changed"] }
    var currentDevice = AudioDeviceID(0)
    deviceSize = UInt32(MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &defaultAddress, 0, nil, &deviceSize, &currentDevice) == noErr,
          currentDevice == device else { return ["ok": false, "error": "audio-output-changed"] }
    if next == value { return ["ok": true] }
    guard AudioObjectSetPropertyData(device, &address, 0, nil, size, &next) == noErr else { return ["ok": false, "error": "audio-volume-failed"] }
    return ["ok": true]
}

// Volume remains scoped to the same focused Yandex Music window.
func yandexMusicAction(pid: pid_t, action: String, direction: String?) -> [String: Any] {
    guard action == "volume", let direction, direction == "left" || direction == "right" else {
        return ["ok": false, "error": "invalid-music-action"]
    }
    func currentWindow() -> AXUIElement? {
        guard let current = liveFrontmost(), current.processIdentifier == pid,
              current.bundleIdentifier == "ru.yandex.desktop.music" else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.15)
        guard let raw = axValue(app, kAXFocusedWindowAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return unsafeDowncast(raw, to: AXUIElement.self)
    }
    guard let window = currentWindow() else { return ["ok": false, "error": "music-window-unavailable"] }
    return yandexSystemVolume(direction: direction) {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline, let focusedWindow = currentWindow() else { return false }
        return CFEqual(window, focusedWindow)
    }
}

func chromeActiveWebArea(window: AXUIElement, deadline: TimeInterval) -> AXUIElement? {
    var queue = [window], candidates: [AXUIElement] = []
    var index = 0
    while index < queue.count && index < 3000 && ProcessInfo.processInfo.systemUptime < deadline {
        let node = queue[index]
        index += 1
        if (axValue(node, "AXHidden") as? Bool) == true { continue }
        guard let role = axValue(node, kAXRoleAttribute) as? String else { return nil }
        if role == "AXWebArea" {
            candidates.append(node)
            // Child frames belong to this page; don't mistake them for tabs.
            continue
        }
        guard let children = chromeChildren(node) else { return nil }
        queue.append(contentsOf: children)
    }
    guard index == queue.count, candidates.count == 1, ProcessInfo.processInfo.systemUptime < deadline else { return nil }
    return candidates[0]
}

func chromeHasAncestor(_ element: AXUIElement, _ ancestor: AXUIElement) -> Bool {
    var node = element
    for _ in 0..<48 {
        if CFEqual(node, ancestor) { return true }
        guard let raw = axValue(node, kAXParentAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return false }
        let parent = unsafeDowncast(raw, to: AXUIElement.self)
        if CFEqual(parent, node) { return false }
        node = parent
    }
    return false
}

// A focused page element can identify the active web area without a complete
// traversal of unrelated browser controls. Require its parent chain to reach
// the same focused window, and recheck both window and focus before using it.
private func browserAreaOnFocusedPath<Node>(focused: Node, window: Node,
                                            allowed: () -> Bool,
                                            equal: (Node, Node) -> Bool,
                                            hidden: (Node) -> Bool,
                                            role: (Node) -> String?,
                                            parent: (Node) -> Node?) -> Node? {
    var node = focused
    var area: Node?
    for _ in 0..<48 {
        guard allowed(), !hidden(node) else { return nil }
        if equal(node, window) { return area }
        guard let nodeRole = role(node), nodeRole != kAXWindowRole as String else { return nil }
        if nodeRole == "AXWebArea" { area = node }
        guard let next = parent(node), !equal(next, node) else { return nil }
        node = next
    }
    return nil
}

private func browserURLAllowsFocusedPage(_ url: URL?) -> Bool {
    guard let scheme = url?.scheme?.lowercased() else { return false }
    return ["http", "https", "file"].contains(scheme)
}

private func browserFocusedPageArea(pid: pid_t, window: AXUIElement, deadline: TimeInterval) -> AXUIElement? {
    guard let focused = codexFocusedElement(pid: pid) else { return nil }
    guard let area = browserAreaOnFocusedPath(focused: focused, window: window,
        allowed: { ProcessInfo.processInfo.systemUptime < deadline },
        equal: { CFEqual($0, $1) },
        hidden: { (axValue($0, "AXHidden") as? Bool) == true },
        role: { axValue($0, kAXRoleAttribute) as? String },
        parent: { element in
            guard let raw = axValue(element, kAXParentAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
            return unsafeDowncast(raw, to: AXUIElement.self)
        }), browserURLAllowsFocusedPage(axValue(area, kAXURLAttribute) as? URL),
          let current = chromeWindow(pid: pid), CFEqual(current, window),
          let currentFocus = codexFocusedElement(pid: pid), CFEqual(currentFocus, focused) else { return nil }
    return area
}

func chromeFocusPage(pid: pid_t) -> [String: Any] {
    guard let window = chromeWindow(pid: pid) else { return ["ok": false, "error": "browser-changed-or-accessibility-required"] }
    let deadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + 1.5)
    if browserFocusedPageArea(pid: pid, window: window, deadline: deadline) != nil { return ["ok": true] }
    guard let area = chromeActiveWebArea(window: window, deadline: deadline) else { return ["ok": false, "error": "chrome-page-focus-unavailable"] }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.15)
    func hasPageFocus() -> Bool {
        guard let raw = axValue(app, kAXFocusedUIElementAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return false }
        return chromeHasAncestor(unsafeDowncast(raw, to: AXUIElement.self), area)
    }
    if hasPageFocus() { return ["ok": true] }
    var settable: DarwinBoolean = false
    guard AXUIElementIsAttributeSettable(area, kAXFocusedAttribute as CFString, &settable) == .success, settable.boolValue,
          ProcessInfo.processInfo.systemUptime < deadline,
          let currentWindow = chromeWindow(pid: pid), CFEqual(window, currentWindow),
          AXUIElementSetAttributeValue(area, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success,
          let finalWindow = chromeWindow(pid: pid), CFEqual(window, finalWindow), hasPageFocus() else {
        return ["ok": false, "error": "chrome-page-focus-unavailable"]
    }
    return ["ok": true]
}

// An ordinary button named Play can launch a game or another action. A
// matching button is eligible only inside a recognisable media container.
func browserMediaEvidence(role: String, identifier: String, label: String, youtubeHost: Bool) -> Bool {
    if role == "AXVideo" || role == "AXAudio" { return true }
    guard ["AXGroup", "AXRegion", "AXWebArea"].contains(role) else { return false }
    if identifier == "movie_player" && youtubeHost { return true }
    let exact = ["video player", "audio player", "youtube video player", "видеоплеер",
                 "аудиоплеер", "видеоплеер youtube", "видеопроигрыватель", "аудиопроигрыватель",
                 "проигрыватель видео", "проигрыватель аудио"]
    return exact.contains(label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
}

func browserMediaContainer(for element: AXUIElement, within area: AXUIElement, deadline: TimeInterval) -> Bool {
    var node = element, chain: [(role: String, identifier: String, labels: [String])] = []
    var youtubeHost = false, reachedArea = false
    for _ in 0..<48 {
        guard ProcessInfo.processInfo.systemUptime < deadline,
              let role = axValue(node, kAXRoleAttribute) as? String else { return false }
        if role == "AXWebArea", let url = axValue(node, kAXURLAttribute) as? URL,
           let host = url.host?.lowercased(),
           host == "youtube.com" || host.hasSuffix(".youtube.com") || host == "youtube-nocookie.com" || host.hasSuffix(".youtube-nocookie.com") {
            youtubeHost = true
        }
        let identifier = axValue(node, "AXDOMIdentifier") as? String ?? ""
        let labels = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute].compactMap { axValue(node, $0) as? String }
        chain.append((role, identifier, labels))
        if CFEqual(node, area) { reachedArea = true; break }
        guard let raw = axValue(node, kAXParentAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
        let parent = unsafeDowncast(raw, to: AXUIElement.self)
        if CFEqual(parent, node) { break }
        node = parent
    }
    guard reachedArea else { return false }
    return chain.contains { item in
        browserMediaEvidence(role: item.role, identifier: item.identifier, label: "", youtubeHost: youtubeHost) ||
        item.labels.contains { browserMediaEvidence(role: item.role, identifier: item.identifier, label: $0, youtubeHost: youtubeHost) }
    }
}

// Keep keyboard navigation within the page even if the user changes focus
// with a mouse while the physical remote is in page-navigation mode.
func browserPageAction(pid: pid_t, action: String, direction: String?) -> [String: Any] {
    guard action == "activate" || (action == "move" && (direction == "left" || direction == "right")),
          let currentApp = liveFrontmost(), currentApp.processIdentifier == pid,
          let bundle = currentApp.bundleIdentifier,
          ["com.google.Chrome", "com.apple.Safari"].contains(bundle),
          let window = chromeWindow(pid: pid) else {
        return ["ok": false, "error": "browser-changed-or-accessibility-required"]
    }
    let deadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + 1.5)
    let focusedArea = browserFocusedPageArea(pid: pid, window: window, deadline: deadline)
    guard let area = focusedArea ?? chromeActiveWebArea(window: window, deadline: deadline) else {
        return ["ok": false, "error": "chrome-page-focus-unavailable"]
    }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.15)
    func pageFocusedElement() -> AXUIElement? {
        guard let raw = axValue(app, kAXFocusedUIElementAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        let element = unsafeDowncast(raw, to: AXUIElement.self)
        return chromeHasAncestor(element, area) ? element : nil
    }
    var focused = pageFocusedElement()
    var recoveredFocus = false
    if focused == nil && action == "move" {
        // A Tab at the page boundary may focus browser chrome. A deliberate
        // dial turn can return focus to the same page, but it must never
        // send a key to the toolbar or to a newly selected window/tab.
        var settable: DarwinBoolean = false
        guard ProcessInfo.processInfo.systemUptime < deadline,
              let currentWindow = chromeWindow(pid: pid), CFEqual(window, currentWindow),
              let currentArea = chromeActiveWebArea(window: currentWindow, deadline: deadline), CFEqual(area, currentArea),
              AXUIElementIsAttributeSettable(area, kAXFocusedAttribute as CFString, &settable) == .success, settable.boolValue,
              AXUIElementSetAttributeValue(area, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else {
            return ["ok": false, "error": "chrome-page-focus-unavailable", "pageFocusRecovery": "failed"]
        }
        focused = pageFocusedElement()
        recoveredFocus = true
    }
    // Never recover before Return: a click must only activate the element
    // the user actually focused, not a newly focused document root.
    guard let focused, ProcessInfo.processInfo.systemUptime < deadline,
          let finalWindow = chromeWindow(pid: pid), CFEqual(window, finalWindow),
          let finalArea = focusedArea == nil ? chromeActiveWebArea(window: finalWindow, deadline: deadline) : browserFocusedPageArea(pid: pid, window: finalWindow, deadline: deadline), CFEqual(area, finalArea),
          let rawFinalFocus = axValue(app, kAXFocusedUIElementAttribute), CFGetTypeID(rawFinalFocus) == AXUIElementGetTypeID(),
          CFEqual(focused, unsafeDowncast(rawFinalFocus, to: AXUIElement.self)),
          let finalApp = liveFrontmost(), finalApp.processIdentifier == pid, finalApp.bundleIdentifier == bundle,
          ProcessInfo.processInfo.systemUptime < deadline else {
        return recoveredFocus
            ? ["ok": false, "error": "chrome-page-focus-unavailable", "pageFocusRecovery": "failed"]
            : ["ok": false, "error": "chrome-page-focus-unavailable"]
    }
    if action == "activate" {
        tap(36) // Return
    } else {
        var codes: [Int] = []
        if bundle == "com.apple.Safari" { codes.append(58) } // Option
        if direction == "left" { codes.append(56) } // Shift
        codes.append(48) // Tab
        var result = browserHotkeySequence(pid: pid, codes: codes)
        if recoveredFocus { result["pageFocusRecovery"] = "succeeded" }
        return result
    }
    return ["ok": true]
}

func chromeMediaToggle(pid: pid_t) -> [String: Any] {
    guard let window = chromeWindow(pid: pid) else { return ["ok": false, "error": "browser-changed-or-accessibility-required"] }
    let deadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + 1.5)
    guard let area = chromeActiveWebArea(window: window, deadline: deadline) else {
        return ["ok": false, "error": "media-control-not-found"]
    }
    var queue = [area], matches: [AXUIElement] = []
    var unproven = false
    var index = 0
    while index < queue.count && index < 3000 {
        guard ProcessInfo.processInfo.systemUptime < deadline else { return ["ok": false, "error": "media-search-timeout"] }
        let node = queue[index]
        index += 1
        if (axValue(node, "AXHidden") as? Bool) == true { continue }
        guard let role = axValue(node, kAXRoleAttribute) as? String else { return ["ok": false, "error": "media-search-timeout"] }
        if role == kAXButtonRole as String &&
            (axValue(node, kAXEnabledAttribute) as? Bool ?? true) {
            let labels = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute].compactMap { axValue(node, $0) as? String }
            if labels.contains(where: { mediaKind($0) != nil }) {
                if browserMediaContainer(for: node, within: area, deadline: deadline) { matches.append(node) }
                else { unproven = true }
            }
        }
        guard let children = chromeChildren(node) else { return ["ok": false, "error": "media-search-timeout"] }
        queue.append(contentsOf: children)
    }
    guard index == queue.count else { return ["ok": false, "error": "media-search-timeout"] }
    guard matches.count == 1 else { return ["ok": false, "error": matches.isEmpty ? (unproven ? "media-player-unproven" : "media-control-not-found") : "media-control-ambiguous"] }
    guard ProcessInfo.processInfo.systemUptime < deadline,
          let currentWindow = chromeWindow(pid: pid), CFEqual(window, currentWindow),
          let currentArea = chromeActiveWebArea(window: currentWindow, deadline: deadline), CFEqual(area, currentArea) else {
        return ["ok": false, "error": "browser-changed-or-search-expired"]
    }
    return AXUIElementPerformAction(matches[0], kAXPressAction as CFString) == .success ? ["ok": true] : ["ok": false, "error": "media-control-failed"]
}

func chromeAdjustKind(_ role: String) -> String? {
    switch role {
    case "AXSlider", "AXIncrementor": return "slider"
    case "AXComboBox", "AXPopUpButton", "AXMenu", "AXMenuItem", "AXListBox": return "list"
    default: return nil
    }
}

func chromeAdjust(pid: pid_t, direction: String) -> [String: Any] {
    guard direction == "left" || direction == "right", let window = chromeWindow(pid: pid) else {
        return ["ok": false, "error": "browser-changed-or-accessibility-required"]
    }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.15)
    guard let rawFocus = axValue(app, kAXFocusedUIElementAttribute), CFGetTypeID(rawFocus) == AXUIElementGetTypeID() else {
        return ["ok": false, "error": "chrome-focus-unavailable"]
    }
    let focused = unsafeDowncast(rawFocus, to: AXUIElement.self)
    // Only operate on page controls, never the address bar or browser menus.
    var node = focused, insidePage = false
    for _ in 0..<48 {
        if (axValue(node, kAXRoleAttribute) as? String) == "AXWebArea" { insidePage = true; break }
        guard let raw = axValue(node, kAXParentAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
        let parent = unsafeDowncast(raw, to: AXUIElement.self)
        if CFEqual(parent, node) { break }
        node = parent
    }
    guard insidePage, ProcessInfo.processInfo.systemUptime < commandDeadline,
          let currentWindow = chromeWindow(pid: pid), CFEqual(window, currentWindow),
          let rawCurrent = axValue(app, kAXFocusedUIElementAttribute), CFGetTypeID(rawCurrent) == AXUIElementGetTypeID(),
          CFEqual(focused, unsafeDowncast(rawCurrent, to: AXUIElement.self)) else {
        return ["ok": false, "error": "chrome-focus-unavailable"]
    }
    guard let role = axValue(focused, kAXRoleAttribute) as? String, let kind = chromeAdjustKind(role),
          (axValue(focused, kAXEnabledAttribute) as? Bool ?? true) else {
        return ["ok": false, "error": "chrome-control-not-adjustable"]
    }
    guard ProcessInfo.processInfo.systemUptime < commandDeadline,
          let finalWindow = chromeWindow(pid: pid), CFEqual(window, finalWindow),
          let finalFocus = axValue(app, kAXFocusedUIElementAttribute), CFGetTypeID(finalFocus) == AXUIElementGetTypeID(),
          CFEqual(focused, unsafeDowncast(finalFocus, to: AXUIElement.self)) else {
        return ["ok": false, "error": "chrome-focus-unavailable"]
    }
    let code: CGKeyCode = kind == "slider" ? (direction == "left" ? 123 : 124) : (direction == "left" ? 126 : 125)
    tap(code)
    return ["ok": true, "kind": kind]
}

let codexBundle = "com.openai.codex"
let finishDictation = ["stop dictation", "stop recording", "finish recording", "остановить диктовку", "закончить запись", "остановить запись"]
let cancelDictation = ["cancel dictation", "cancel transcription", "cancel recording", "discard recording", "отменить диктовку", "отменить расшифровку", "отменить запись"]
let submitDictation = ["transcribe and send", "расшифровать и отправить", "finish dictation and submit", "завершить диктовку и отправить"]
let dictationProgress = ["starting dictation; press to cancel", "starting dictation; click to cancel", "finishing dictation", "transcribing", "запуск диктовки; нажмите, чтобы отменить", "завершение диктовки", "расшифровка"] + submitDictation
let submitLabels = ["send", "queue", "steer", "send message", "send prompt", "submit prompt", "отправить", "поставить в очередь", "скорректировать", "отправить сообщение", "отправить запрос"]
func codexWindow(pid: pid_t) -> AXUIElement? {
    guard let front = liveFrontmost(),
          front.processIdentifier == pid, front.bundleIdentifier == codexBundle else { return nil }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.2)
    guard let raw = axValue(app, kAXFocusedWindowAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return unsafeDowncast(raw, to: AXUIElement.self)
}

// Enable Chromium's accessibility tree only for an explicitly requested
// action in the currently focused Codex window. Unsupported attributes are
// harmless; callers still perform their normal focus and target checks.
func prepareCodexAccessibility(pid: pid_t, window: AXUIElement, manualResult: ((String) -> Void)? = nil, enhancedResult: ((String) -> Void)? = nil) -> Bool {
    guard let current = codexWindow(pid: pid), CFEqual(window, current) else { return false }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.2)
    let status = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    switch status {
    case .success: manualResult?("success")
    case .attributeUnsupported, .notImplemented: manualResult?("unsupported")
    case .cannotComplete: manualResult?("cannot_complete")
    default: manualResult?("other_error")
    }
    if status == .attributeUnsupported || status == .notImplemented {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              let current = codexWindow(pid: pid), CFEqual(window, current) else { return false }
        let launchDate = NSRunningApplication(processIdentifier: pid)?.launchDate
        if let previous = enhancedAccessibilityAttempts[pid],
           let previousDate = previous.launchDate, let launchDate, previousDate != launchDate {
            enhancedAccessibilityAttempts.removeValue(forKey: pid)
        }
        if let previous = enhancedAccessibilityAttempts[pid] {
            enhancedResult?("cached_" + previous.status)
        } else {
            var raw: CFTypeRef?
            let readStatus = AXUIElementCopyAttributeValue(app, "AXEnhancedUserInterface" as CFString, &raw)
            let result: String
            if readStatus == .success, (raw as? Bool) == true {
                result = "already_enabled"
            } else {
                guard ProcessInfo.processInfo.systemUptime < commandDeadline,
                      let current = codexWindow(pid: pid), CFEqual(window, current) else { return false }
                let setStatus = AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
                switch setStatus {
                case .success: result = "success"
                case .attributeUnsupported, .notImplemented: result = "unsupported"
                case .cannotComplete: result = "cannot_complete"
                default: result = "other_error"
                }
            }
            enhancedAccessibilityAttempts[pid] = EnhancedAccessibilityAttempt(launchDate: launchDate, status: result, requestedAt: ProcessInfo.processInfo.systemUptime)
            enhancedResult?(result)
        }
        // Chromium may enable renderer accessibility two seconds after the
        // request. Never repeat the request while it is settling.
        if let attempt = enhancedAccessibilityAttempts[pid], attempt.status == "success" {
            let remaining = attempt.requestedAt + 2.3 - ProcessInfo.processInfo.systemUptime
            if remaining > 0 {
                guard ProcessInfo.processInfo.systemUptime + remaining < commandDeadline else { return false }
                Thread.sleep(forTimeInterval: remaining)
            }
        }
    } else {
        enhancedResult?("not_attempted")
    }
    guard ProcessInfo.processInfo.systemUptime < commandDeadline,
          let finalWindow = codexWindow(pid: pid), CFEqual(window, finalWindow) else { return false }
    return true
}

func withAccessibilityDiagnostic(_ value: [String: Any], manual: String, enhanced: String) -> [String: Any] {
    var value = value
    var diagnostic = value["diagnostic"] as? [String: String] ?? [:]
    diagnostic["manual_set"] = manual
    diagnostic["enhanced_set"] = enhanced
    value["diagnostic"] = diagnostic
    return value
}

func codexFocusedElement(pid: pid_t) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.2)
    guard let raw = axValue(app, kAXFocusedUIElementAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return unsafeDowncast(raw, to: AXUIElement.self)
}

func axFrame(_ element: AXUIElement) -> CGRect? {
    guard let rawPosition = axValue(element, kAXPositionAttribute), CFGetTypeID(rawPosition) == AXValueGetTypeID(),
          let rawSize = axValue(element, kAXSizeAttribute), CFGetTypeID(rawSize) == AXValueGetTypeID() else { return nil }
    var position = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(unsafeDowncast(rawPosition, to: AXValue.self), .cgPoint, &position),
          AXValueGetValue(unsafeDowncast(rawSize, to: AXValue.self), .cgSize, &size),
          position.x.isFinite, position.y.isFinite,
          size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 else { return nil }
    return CGRect(origin: position, size: size)
}

// Telegram's chat and composer share one native window. Never act on a
// different application/window, or on a partial/ambiguous accessibility tree.
private func telegramWindow(pid: pid_t) -> AXUIElement? {
    guard pid > 0, let app = liveFrontmost(), app.processIdentifier == pid,
          app.bundleIdentifier == "ru.keepcoder.Telegram" else { return nil }
    let element = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(element, 0.2)
    guard let raw = axValue(element, kAXFocusedWindowAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return unsafeDowncast(raw, to: AXUIElement.self)
}

// Fixed diagnostic codes only: never include message text, titles, or IDs.
private var telegramSnapshotFailure = "snapshot-unknown"
private var telegramComposerFailure = "composer-unknown"
private func telegramSnapshot(window: AXUIElement) -> (editors: [AXUIElement], scrollbars: [AXUIElement], sendButtons: [AXUIElement])? {
    var queue = [window], editors: [AXUIElement] = [], scrollbars: [AXUIElement] = [], sendButtons: [AXUIElement] = []
    var index = 0
    let deadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + 1.2)
    while index < queue.count && index < 1000 && ProcessInfo.processInfo.systemUptime < deadline {
        let element = queue[index]; index += 1
        if (axValue(element, "AXHidden") as? Bool) == true { continue }
        guard let role = axValue(element, kAXRoleAttribute) as? String else { telegramSnapshotFailure = "snapshot-role"; return nil }
        if role == kAXTextAreaRole as String, (axValue(element, kAXEnabledAttribute) as? Bool) != false {
            var settable: DarwinBoolean = false
            if AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue,
               axFrame(element) != nil { editors.append(element) }
        }
        if role == kAXScrollBarRole as String, axFrame(element) != nil { scrollbars.append(element) }
        if role == kAXButtonRole as String, (axValue(element, kAXEnabledAttribute) as? Bool) != false {
            let labels = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute].compactMap { axValue(element, $0) as? String }
            let exact = Set(["send", "send message", "отправить", "отправить сообщение"])
            if labels.contains(where: { exact.contains($0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) }) {
                sendButtons.append(element)
            }
        }
        guard let children = chromeChildren(element) else { telegramSnapshotFailure = "snapshot-children"; return nil }
        queue.append(contentsOf: children)
    }
    guard index == queue.count, ProcessInfo.processInfo.systemUptime < deadline else { telegramSnapshotFailure = index < queue.count ? "snapshot-incomplete" : "snapshot-timeout"; return nil }
    return (editors, scrollbars, sendButtons)
}

// Scrolling needs only the geometry of visible editors and scrollbars. These
// leaf controls cannot contain another conversation scrollbar; don't ask them
// for AXChildren, because Telegram may fail that request for individual rows.
// Keep this traversal separate from the strict composer/send traversal.
private func telegramScrollLeafRole(_ role: String) -> Bool {
    return [kAXScrollBarRole as String, kAXTextAreaRole as String,
            kAXTextFieldRole as String, kAXButtonRole as String,
            kAXStaticTextRole as String, kAXImageRole as String,
            kAXSliderRole as String, kAXCheckBoxRole as String,
            kAXMenuItemRole as String].contains(role)
}

private func telegramScrollWalk<Node>(root: Node, maximum: Int, allowed: () -> Bool,
                                     hidden: (Node) -> Bool, role: (Node) -> String?,
                                     children: (Node) -> [Node]?,
                                     skipUnreadable: (Node) -> Bool = { _ in false },
                                     visit: (Node, String) -> Void) -> Bool {
    var queue = [root], index = 0
    while index < queue.count && index < maximum && allowed() {
        let element = queue[index]; index += 1
        if hidden(element) { continue }
        guard let elementRole = role(element) else {
            if index > 1 && skipUnreadable(element) { continue }
            return false
        }
        visit(element, elementRole)
        if telegramScrollLeafRole(elementRole) { continue }
        guard let descendants = children(element) else {
            if index > 1 && skipUnreadable(element) { continue }
            return false
        }
        queue.append(contentsOf: descendants)
    }
    return index == queue.count && allowed()
}

private var telegramScrollSnapshotFailure = "scroll-snapshot-incomplete"
// An unreadable branch is irrelevant only when its known frame cannot reach
// the narrow right-edge strip where the message scrollbar must be located.
private func telegramScrollBranchOutsideRightEdge(window: CGRect, branch: CGRect) -> Bool {
    guard window.minX.isFinite, window.maxX.isFinite, window.minY.isFinite, window.maxY.isFinite,
          branch.minX.isFinite, branch.maxX.isFinite, branch.minY.isFinite, branch.maxY.isFinite,
          window.width >= 300, window.height >= 100, branch.width > 0, branch.height > 0 else { return false }
    return branch.maxX < window.maxX - 32 || branch.minX > window.maxX ||
           branch.maxY <= window.minY || branch.minY >= window.maxY
}

private func telegramDirectScrollbars<Node>(children: [Node], allowed: () -> Bool,
                                            hidden: (Node) -> Bool, role: (Node) -> String?,
                                            frame: (Node) -> CGRect?) -> [(Node, CGRect)]? {
    guard children.count <= 1000 else { return nil }
    var bars: [(Node, CGRect)] = []
    for element in children {
        guard allowed() else { return nil }
        let isHidden = hidden(element)
        guard let elementRole = role(element) else {
            if isHidden { continue }
            return nil
        }
        // Telegram marks automatically hidden scroll indicators AXHidden even
        // while their values remain writable and control the visible history.
        if isHidden && elementRole != kAXScrollBarRole as String { continue }
        if elementRole == kAXScrollBarRole as String {
            guard let rect = frame(element) else { return nil }
            bars.append((element, rect))
        }
    }
    return bars
}

private func telegramScrollSnapshot(window: AXUIElement) -> (editors: [AXUIElement], scrollbars: [AXUIElement], partial: Bool)? {
    var editors: [AXUIElement] = [], scrollbars: [AXUIElement] = []
    var partial = false
    let windowFrame = axFrame(window)
    let deadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + 1.2)
    telegramScrollSnapshotFailure = "scroll-snapshot-incomplete"
    // Telegram can expose the two scrollbars as direct window children while
    // an unrelated descendant refuses AXChildren. Prefer an unambiguous
    // direct bar at the window's right edge, without walking those branches.
    // An unreadable direct role/frame prevents this fast path; the bounded
    // traversal below then applies its normal strict/geometry checks.
    if let windowFrame, let direct = chromeChildren(window),
       let directBars = telegramDirectScrollbars(children: direct,
            allowed: { ProcessInfo.processInfo.systemUptime < deadline },
            hidden: { (axValue($0, "AXHidden") as? Bool) == true },
            role: { axValue($0, kAXRoleAttribute) as? String }, frame: { axFrame($0) }) {
        let matches = telegramMessageScrollbarMatches(window: windowFrame, editor: nil, bars: directBars.map(\.1))
        if matches.count == 1, let index = matches.first {
            return ([], [directBars[index].0], true)
        }
        if matches.count > 1 { telegramScrollSnapshotFailure = "scroll-bar-ambiguous"; return nil }
    }
    let complete = telegramScrollWalk(root: window, maximum: 1000,
        allowed: { ProcessInfo.processInfo.systemUptime < deadline },
        hidden: { (axValue($0, "AXHidden") as? Bool) == true },
        role: { element in
            guard let role = axValue(element, kAXRoleAttribute) as? String else { telegramScrollSnapshotFailure = "scroll-snapshot-role"; return nil }
            return role
        },
        children: { element in
            guard let children = chromeChildren(element) else { telegramScrollSnapshotFailure = "scroll-snapshot-children"; return nil }
            return children
        },
        skipUnreadable: { element in
            guard let windowFrame, let frame = axFrame(element),
                  telegramScrollBranchOutsideRightEdge(window: windowFrame, branch: frame) else { return false }
            partial = true
            return true
        },
        visit: { element, role in
        if role == kAXTextAreaRole as String, (axValue(element, kAXEnabledAttribute) as? Bool) != false,
           axFrame(element) != nil { editors.append(element) }
        if role == kAXScrollBarRole as String, axFrame(element) != nil { scrollbars.append(element) }
    })
    guard complete else { return nil }
    return (editors, scrollbars, partial)
}

// A successful AXSetAttribute call means only that Telegram accepted a request.
// It is successful scrolling only after the value actually changes, or if the
// original value already lies at the requested edge.
private func telegramScrollConfirmed(before: Double, target: Double, after: Double?) -> Bool {
    guard before.isFinite, target.isFinite, (0...1).contains(before), (0...1).contains(target) else { return false }
    if before == target { return before == 0 || before == 1 }
    guard let after, after.isFinite, (0...1).contains(after) else { return false }
    return target < before ? after < before - 0.000001 : after > before + 0.000001
}

// Only select a single direct, visible, enabled and editable text area. Search
// fields are AXTextField and must never become a dictation target.
private func telegramDirectComposer<Node>(children: [Node], allowed: () -> Bool,
                                           role: (Node) -> String?, hidden: (Node) -> Bool?,
                                           eligible: (Node) -> Bool?) -> Node? {
    guard children.count <= 1000 else { return nil }
    var match: Node?
    for node in children {
        guard allowed(), let nodeRole = role(node) else { return nil }
        guard nodeRole == kAXTextAreaRole as String else { continue }
        guard let isHidden = hidden(node) else { return nil }
        if isHidden { continue }
        guard let canUse = eligible(node) else { return nil }
        guard canUse else { continue }
        if match != nil { return nil }
        match = node
    }
    return allowed() ? match : nil
}

private func telegramEnabledState(_ result: AXError, value: Bool?) -> Bool? {
    // Telegram's editable input does not expose AXEnabled on some versions.
    // Unsupported is not a disabled state; other AX failures remain unknown.
    if result == .noValue || result == .attributeUnsupported { return true }
    guard result == .success else { return nil }
    return value
}

private func telegramDirectComposer(window: AXUIElement, pid: pid_t) -> AXUIElement? {
    guard telegramNoModalOrSheet(window: window), let bounds = axFrame(window),
          let children = chromeChildren(window) else { return nil }
    return telegramDirectComposer(children: children,
        allowed: { ProcessInfo.processInfo.systemUptime < commandDeadline },
        role: { axValue($0, kAXRoleAttribute) as? String },
        hidden: { element in
            var value: CFTypeRef?
            let result = AXUIElementCopyAttributeValue(element, "AXHidden" as CFString, &value)
            if result == .noValue || result == .attributeUnsupported { return false }
            guard result == .success, let hidden = value as? Bool else { return nil }
            return hidden
        }, eligible: { element in
            var elementPid: pid_t = 0
            guard AXUIElementGetPid(element, &elementPid) == .success, elementPid == pid,
                  let parentRaw = axValue(element, kAXParentAttribute), CFGetTypeID(parentRaw) == AXUIElementGetTypeID(),
                  CFEqual(unsafeDowncast(parentRaw, to: AXUIElement.self), window),
                  let windowRaw = axValue(element, kAXWindowAttribute), CFGetTypeID(windowRaw) == AXUIElementGetTypeID(),
                  CFEqual(unsafeDowncast(windowRaw, to: AXUIElement.self), window),
                  let frame = axFrame(element), frame.width > 0, frame.height > 0,
                  bounds.contains(frame) else { return nil }
            var enabledValue: CFTypeRef?
            let enabledStatus = AXUIElementCopyAttributeValue(element, kAXEnabledAttribute as CFString, &enabledValue)
            guard let enabled = telegramEnabledState(enabledStatus, value: enabledValue as? Bool) else { return nil }
            guard enabled else { return false }
            var settable: DarwinBoolean = false
            guard AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success else { return nil }
            return settable.boolValue
        })
}

private func telegramComposer(pid: pid_t, focus: Bool, requireFocus: Bool, allowDirect: Bool = false) -> (window: AXUIElement, editor: AXUIElement)? {
    telegramComposerFailure = "composer-window"
    guard let window = telegramWindow(pid: pid) else { return nil }
    if allowDirect && !telegramNoModalOrSheet(window: window) { telegramComposerFailure = "composer-window"; return nil }
    let direct = allowDirect ? telegramDirectComposer(window: window, pid: pid) : nil
    let editor: AXUIElement
    if let direct { editor = direct }
    else {
        guard let snapshot = telegramSnapshot(window: window) else { telegramComposerFailure = telegramSnapshotFailure; return nil }
        guard snapshot.editors.count == 1 else { telegramComposerFailure = snapshot.editors.isEmpty ? "composer-none" : "composer-ambiguous"; return nil }
        editor = snapshot.editors[0]
    }
    telegramComposerFailure = "composer-window-changed"
    guard let current = telegramWindow(pid: pid), CFEqual(window, current), ProcessInfo.processInfo.systemUptime < commandDeadline else { return nil }
    if focus {
        let alreadyFocused = codexFocusedElement(pid: pid).map { CFEqual($0, editor) } ?? false
        if !alreadyFocused {
            telegramComposerFailure = "composer-focus-set"
            guard AXUIElementSetAttributeValue(editor, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else { return nil }
        }
    }
    if requireFocus || focus {
        telegramComposerFailure = "composer-focus-verify"
        guard let focused = codexFocusedElement(pid: pid), CFEqual(focused, editor),
              (axValue(editor, kAXFocusedAttribute) as? Bool) == true,
              let current = telegramWindow(pid: pid), CFEqual(window, current) else { return nil }
    }
    if direct != nil {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              let current = telegramWindow(pid: pid), CFEqual(window, current), telegramNoModalOrSheet(window: current),
              let verified = telegramDirectComposer(window: current, pid: pid), CFEqual(editor, verified),
              let finalWindow = telegramWindow(pid: pid), CFEqual(window, finalWindow),
              (!(requireFocus || focus) || ((codexFocusedElement(pid: pid).map { CFEqual($0, editor) } ?? false) &&
                  (axValue(editor, kAXFocusedAttribute) as? Bool) == true)),
              ProcessInfo.processInfo.systemUptime < commandDeadline else {
            telegramComposerFailure = "composer-window-changed"; return nil
        }
    }
    return (window, editor)
}

// With an editor, its left edge separates the message pane from the chat
// list. Read-only channels can have no editor, so accept only an unambiguous
// vertical scrollbar at the far right of the window in that case.
private func telegramMessageScrollbarMatches(window: CGRect, editor: CGRect?, bars: [CGRect]) -> [Int] {
    guard window.minX.isFinite, window.maxX.isFinite, window.minY.isFinite, window.maxY.isFinite,
          window.width >= 300, window.height >= 100 else { return [] }
    if let editor {
        guard editor.minX.isFinite, editor.minY.isFinite else { return [] }
    }
    let candidates = bars.indices.filter { index in
        let frame = bars[index]
        guard frame.minX.isFinite, frame.maxX.isFinite, frame.minY.isFinite, frame.maxY.isFinite,
              frame.width > 0, frame.height >= 50, frame.height > frame.width,
              frame.midX >= window.minX, frame.midX <= window.maxX,
              frame.maxY > window.minY, frame.minY < window.maxY else { return false }
        if let editor { return frame.midX > editor.minX && frame.minY < editor.minY }
        return frame.midX >= window.minX + window.width * 0.6 && frame.maxX >= window.maxX - 32
    }
    return candidates
}
private func telegramMessageScrollbar(window: CGRect, editor: CGRect?, bars: [CGRect]) -> Int? {
    let matches = telegramMessageScrollbarMatches(window: window, editor: editor, bars: bars)
    return matches.count == 1 ? matches[0] : nil
}

// Telegram switches chats with Command-Option-Up/Down. Release the arrow
// with the original physical flags, just as for browser shortcuts: keeping
// Command/Option on key-up leaves macOS believing they are still held.
private func telegramChatShortcutPlan(direction: String, hardwareBefore: Set<CGKeyCode>) -> (code: CGKeyCode, events: [(down: Bool, flags: CGEventFlags)])? {
    guard direction == "up" || direction == "down",
          !browserHasHeldModifiers({ hardwareBefore.contains($0) }) else { return nil }
    return (direction == "up" ? 126 : 125,
            [(true, [.maskCommand, .maskAlternate]),
             (false, browserHardwareModifierFlags({ hardwareBefore.contains($0) }))])
}

// Chromium needs the Option flagsChanged events as well as the flags on the
// arrow key events. Release the arrow before releasing our synthetic Option.
private func mattermostChannelShortcutPlan(direction: String, hardwareBefore: Set<CGKeyCode>) -> [(code: CGKeyCode, down: Bool, flags: CGEventFlags)]? {
    guard direction == "up" || direction == "down",
          !browserHasHeldModifiers({ hardwareBefore.contains($0) }) else { return nil }
    let arrow: CGKeyCode = direction == "up" ? 126 : 125
    return [(58, true, .maskAlternate), (arrow, true, .maskAlternate),
            (arrow, false, .maskAlternate), (58, false, [])]
}

private func mattermostWindow(pid: pid_t) -> AXUIElement? {
    guard pid > 0, let app = liveFrontmost(), app.processIdentifier == pid,
          app.bundleIdentifier == "Mattermost.Desktop" else { return nil }
    let element = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(element, 0.2)
    guard let raw = axValue(element, kAXFocusedWindowAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return unsafeDowncast(raw, to: AXUIElement.self)
}

private func mattermostChannelNavigate(pid: pid_t, direction: String) -> [String: Any] {
    guard direction == "up" || direction == "down" else {
        return ["ok": false, "error": "mattermost-invalid-direction"]
    }
    guard let window = mattermostWindow(pid: pid), telegramNoModalOrSheet(window: window),
          var initialPath = mattermostFocusPath(pid: pid, window: window),
          let initialURL = initialPath.webURL else {
        return ["ok": false, "error": "mattermost-window-unavailable"]
    }
    // A closed Search pop-up consumes Option+Down by opening itself instead
    // of navigating. Move focus only from that exact, collapsed control to
    // the uniquely identified current sidebar link. Never move focus away
    // from an active search field, where an in-progress query may exist.
    if (axValue(initialPath.focused, "AXDOMIdentifier") as? String) == "searchFormContainer" {
        guard (axValue(initialPath.focused, "AXExpanded") as? Bool) == false,
              let link = mattermostNavigationSidebarLink(in: initialPath.webArea, url: initialURL),
              chromeHasAncestor(link, initialPath.webArea),
              let current = mattermostWindow(pid: pid), CFEqual(window, current),
              telegramNoModalOrSheet(window: current),
              let verified = mattermostFocusPath(pid: pid, window: current),
              verified.webURL == initialURL, CFEqual(verified.webArea, initialPath.webArea),
              CFEqual(verified.focused, initialPath.focused),
              ProcessInfo.processInfo.systemUptime < commandDeadline else {
            return ["ok": false, "error": "mattermost-focus-unavailable"]
        }
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(link, kAXFocusedAttribute as CFString, &settable) == .success,
              settable.boolValue,
              AXUIElementSetAttributeValue(link, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success,
              let focused = mattermostFocusPath(pid: pid, window: current),
              focused.webURL == initialURL, CFEqual(focused.webArea, initialPath.webArea),
              CFEqual(focused.focused, link) else {
            return ["ok": false, "error": "mattermost-focus-unavailable"]
        }
        initialPath = focused
    }
    if (axValue(initialPath.focused, kAXSubroleAttribute) as? String) == "AXSearchField" {
        return ["ok": false, "error": "mattermost-focus-unavailable"]
    }
    let held = Set(browserModifierKeys.filter { CGEventSource.keyState(.combinedSessionState, key: $0) })
    guard let plan = mattermostChannelShortcutPlan(direction: direction, hardwareBefore: held) else {
        return ["ok": false, "error": "mattermost-modifier-held"]
    }
    let events: [CGEvent] = plan.compactMap { item in
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: item.code, keyDown: item.down) else { return nil }
        event.flags = item.flags
        if modifierFlag(item.code) != nil { event.type = .flagsChanged }
        return event
    }
    guard events.count == plan.count,
          let optionKeyUp = CGEvent(keyboardEventSource: nil, virtualKey: 58, keyDown: false) else {
        return ["ok": false, "error": "mattermost-event-unavailable"]
    }
    // A flagsChanged event with zero flags clears the modifier flags but may
    // leave the synthetic key marked down in the event state table on macOS.
    // A raw keyUp is also required. Both releases are constructed before
    // posting the first event, and are sent on every exit after Option down.
    optionKeyUp.flags = []
    // AXModal/AXSheets exclude native dialogs only; Mattermost's web dialogs
    // may not expose those attributes. Do not assume otherwise.
    guard !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }) else {
        return ["ok": false, "error": "mattermost-modifier-held"]
    }
    guard ProcessInfo.processInfo.systemUptime < commandDeadline,
          let current = mattermostWindow(pid: pid), CFEqual(window, current),
          telegramNoModalOrSheet(window: current) else {
        return ["ok": false, "error": "mattermost-focus-changed"]
    }
    events[0].post(tap: .cghidEventTap)
    var releasedOption = false
    func releaseOption() {
        guard !releasedOption else { return }
        events[3].post(tap: .cghidEventTap)
        optionKeyUp.post(tap: .cghidEventTap)
        releasedOption = true
    }
    defer {
        releaseOption()
    }
    Thread.sleep(forTimeInterval: 0.03)
    // Once Option is down we must release it even if focus changes. Do not
    // send the arrow to a different application or a newly opened window.
    guard ProcessInfo.processInfo.systemUptime < commandDeadline,
          let finalWindow = mattermostWindow(pid: pid), CFEqual(window, finalWindow),
          telegramNoModalOrSheet(window: finalWindow),
          let finalPath = mattermostFocusPath(pid: pid, window: finalWindow),
          finalPath.webURL == initialURL, CFEqual(initialPath.webArea, finalPath.webArea),
          CFEqual(initialPath.focused, finalPath.focused) else {
        return ["ok": false, "error": "mattermost-focus-changed"]
    }
    events[1].post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.02)
    events[2].post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.02)
    releaseOption()
    // URL is used only in memory to confirm the channel really changed.
    // Never expose it through logs or the helper response.
    for _ in 0..<12 {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              let current = mattermostWindow(pid: pid), CFEqual(window, current),
              telegramNoModalOrSheet(window: current) else {
            return ["ok": false, "error": "mattermost-focus-changed"]
        }
        if let observed = mattermostFocusPath(pid: pid, window: current),
           let url = observed.webURL, url != initialURL { return ["ok": true] }
        Thread.sleep(forTimeInterval: 0.04)
    }
    return ["ok": false, "error": "mattermost-channel-unchanged"]
}

// Never log or return the post identifier: it is used only to bind the
// selected post to its own reply button during this one operation.
private func mattermostPostSuffix(_ identifier: String) -> String? {
    guard identifier.hasPrefix("post_") else { return nil }
    let suffix = String(identifier.dropFirst(5))
    guard suffix.utf8.count == 26, suffix.utf8.allSatisfy({
        ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122)
    }) else { return nil }
    return suffix
}

// Activity groups are keyboard-navigation targets but are not replyable
// posts. Keep their identifier separate from the strict reply-post ID above.
private func mattermostNavigationPostIdentifier(_ identifier: String) -> String? {
    if mattermostPostSuffix(identifier) != nil { return identifier }
    let prefix = "post_user-activity-"
    guard identifier.hasPrefix(prefix) else { return nil }
    let suffix = String(identifier.dropFirst(prefix.count))
    // Combined activity items can contain several post IDs, separated by
    // underscores. This identifier remains navigation-only, never a reply ID.
    let ids = suffix.split(separator: "_", omittingEmptySubsequences: false)
    guard !ids.isEmpty, ids.count <= 100,
          ids.allSatisfy({ mattermostPostSuffix("post_" + $0) != nil }) else { return nil }
    return identifier
}

private struct MattermostFocusPath {
    let focused: AXUIElement
    let post: AXUIElement?
    let suffix: String?
    let navigationIdentifier: String?
    let central: Bool
    let webURL: URL?
    let webArea: AXUIElement
}

private func mattermostIsFocusedPost<Node>(_ focused: Node, _ post: Node?, equals: (Node, Node) -> Bool) -> Bool {
    guard let post else { return false }
    return equals(focused, post)
}

// The full parent path must remain in the focused window, pass through the
// web view, and not pass through a dialog, sheet, menu or a11y modal/popup.
// Message operations additionally require both central list identifiers.
private func mattermostFocusPath(pid: pid_t, window: AXUIElement) -> MattermostFocusPath? {
    guard let focused = codexFocusedElement(pid: pid) else { return nil }
    var node = focused, seen: [AXUIElement] = []
    var webArea = false, postList = false, scrollContainer = false, centralEditor = false
    var webURL: URL?, webElement: AXUIElement?
    var post: AXUIElement?, suffix: String?, navigationIdentifier: String?
    for _ in 0..<48 {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              !seen.contains(where: { CFEqual($0, node) }) else { return nil }
        seen.append(node)
        if CFEqual(node, window) {
            guard webArea, let webElement else { return nil }
            return MattermostFocusPath(focused: focused,
                post: postList && scrollContainer ? post : nil,
                suffix: postList && scrollContainer ? suffix : nil,
                navigationIdentifier: postList && scrollContainer ? navigationIdentifier : nil,
                central: centralEditor || (postList && scrollContainer && mattermostIsFocusedPost(focused, post, equals: { CFEqual($0, $1) })), webURL: webURL, webArea: webElement)
        }
        guard let role = axValue(node, kAXRoleAttribute) as? String,
              !["AXDialog", "AXSheet", "AXMenu", "AXMenuItem", "AXPopover"].contains(role),
              (axValue(node, "AXModal") as? Bool) != true else { return nil }
        if let classes = axValue(node, "AXDOMClassList") as? [String],
           classes.contains(where: { $0 == "a11y__modal" || $0 == "a11y__popup" }) { return nil }
        if role == "AXWebArea" {
            guard !webArea else { return nil }
            webArea = true
            webElement = node
            webURL = axValue(node, kAXURLAttribute) as? URL
        }
        if let identifier = axValue(node, "AXDOMIdentifier") as? String {
            if identifier == "post-list" { postList = true }
            if identifier == "postListScrollContainer" { scrollContainer = true }
            if identifier == "post_textbox" && role == "AXTextArea" { centralEditor = true }
            if let value = mattermostNavigationPostIdentifier(identifier) {
                guard role == "AXGroup", post == nil else { return nil }
                post = node; suffix = mattermostPostSuffix(identifier); navigationIdentifier = value
            }
        }
        guard let raw = axValue(node, kAXParentAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        node = unsafeDowncast(raw, to: AXUIElement.self)
    }
    return nil
}

// F6 and arrow events carry no modifiers; constructing both halves before
// posting avoids leaving a synthetic key down if event creation fails.
private func mattermostPlainKey(pid: pid_t, window: AXUIElement, focus: AXUIElement, code: CGKeyCode) -> Bool {
    guard [97, 125, 126].contains(code),
          !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }),
          let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false),
          ProcessInfo.processInfo.systemUptime < commandDeadline,
          let current = mattermostWindow(pid: pid), CFEqual(window, current), telegramNoModalOrSheet(window: current),
          let currentFocus = codexFocusedElement(pid: pid), CFEqual(focus, currentFocus) else { return false }
    down.flags = []; up.flags = []
    down.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.02)
    up.post(tap: .cghidEventTap)
    return true
}

private func mattermostMessageFocus(pid: pid_t) -> [String: Any] {
    guard let window = mattermostWindow(pid: pid), telegramNoModalOrSheet(window: window),
          let initial = mattermostFocusPath(pid: pid, window: window), let url = initial.webURL else {
        return ["ok": false, "error": "mattermost-window-unavailable"]
    }
    // F6 cycles through global search. These two known system views have no
    // channel message list, so attempting to find one would open search.
    guard !["drafts", "threads"].contains(url.lastPathComponent) else {
        return ["ok": false, "error": "mattermost-message-region-unavailable"]
    }
    for _ in 0..<8 {
        guard let current = mattermostWindow(pid: pid), CFEqual(current, window),
              telegramNoModalOrSheet(window: current),
              let focus = mattermostFocusPath(pid: pid, window: current), focus.webURL == url else {
            return ["ok": false, "error": "mattermost-focus-unavailable"]
        }
        if focus.navigationIdentifier != nil, mattermostIsFocusedPost(focus.focused, focus.post, equals: { CFEqual($0, $1) }) { return ["ok": true] }
        guard mattermostPlainKey(pid: pid, window: current, focus: focus.focused, code: 97) else {
            return ["ok": false, "error": "mattermost-focus-changed"]
        }
        // F6 is processed asynchronously in Electron. Do not send the next
        // F6 until the new focused element was observed and validated.
        var changed = false
        for _ in 0..<15 {
            Thread.sleep(forTimeInterval: 0.04)
            guard ProcessInfo.processInfo.systemUptime < commandDeadline,
                  let currentWindow = mattermostWindow(pid: pid), CFEqual(window, currentWindow),
                  telegramNoModalOrSheet(window: currentWindow),
                  let next = mattermostFocusPath(pid: pid, window: currentWindow), next.webURL == url else {
                return ["ok": false, "error": "mattermost-focus-changed"]
            }
            if !CFEqual(focus.focused, next.focused) { changed = true; break }
        }
        guard changed else { return ["ok": false, "error": "mattermost-focus-unchanged"] }
    }
    return ["ok": false, "error": "mattermost-message-region-unavailable"]
}

private func mattermostMessageNavigate(pid: pid_t, direction: String) -> [String: Any] {
    guard direction == "up" || direction == "down", let window = mattermostWindow(pid: pid),
          telegramNoModalOrSheet(window: window), let before = mattermostFocusPath(pid: pid, window: window),
          mattermostIsFocusedPost(before.focused, before.post, equals: { CFEqual($0, $1) }), before.navigationIdentifier != nil,
          let url = before.webURL else { return ["ok": false, "error": "mattermost-message-focus-unavailable"] }
    guard mattermostPlainKey(pid: pid, window: window, focus: before.focused, code: direction == "up" ? 126 : 125) else {
        return ["ok": false, "error": "mattermost-focus-changed"]
    }
    Thread.sleep(forTimeInterval: 0.035)
    guard let current = mattermostWindow(pid: pid), CFEqual(window, current),
          let after = mattermostFocusPath(pid: pid, window: current),
          mattermostIsFocusedPost(after.focused, after.post, equals: { CFEqual($0, $1) }),
          after.navigationIdentifier != nil, after.webURL == url else {
        return ["ok": false, "error": "mattermost-message-focus-unavailable"]
    }
    return ["ok": true, "moved": before.navigationIdentifier != after.navigationIdentifier]
}

private func mattermostOpenThread(pid: pid_t) -> [String: Any] {
    guard let window = mattermostWindow(pid: pid), telegramNoModalOrSheet(window: window),
          let path = mattermostFocusPath(pid: pid, window: window), let post = path.post, let suffix = path.suffix,
          mattermostIsFocusedPost(path.focused, post, equals: { CFEqual($0, $1) }), let url = path.webURL else {
        return ["ok": false, "error": "mattermost-message-focus-unavailable"]
    }
    let targetIdentifier = "CENTER_commentIcon_" + suffix
    var queue = [post], index = 0, matches: [AXUIElement] = []
    while index < queue.count && index < 600 && ProcessInfo.processInfo.systemUptime < commandDeadline {
        let node = queue[index]; index += 1
        guard let role = axValue(node, kAXRoleAttribute) as? String else { return ["ok": false, "error": "mattermost-reply-unavailable"] }
        if role == "AXButton", (axValue(node, "AXDOMIdentifier") as? String) == targetIdentifier {
            if (axValue(node, "AXHidden") as? Bool) != true && (axValue(node, kAXEnabledAttribute) as? Bool) != false { matches.append(node) }
        }
        guard let children = chromeChildren(node) else { return ["ok": false, "error": "mattermost-reply-unavailable"] }
        queue.append(contentsOf: children)
    }
    guard index == queue.count, matches.count == 1, let button = matches.first,
          let current = mattermostWindow(pid: pid), CFEqual(window, current), telegramNoModalOrSheet(window: current),
          let verified = mattermostFocusPath(pid: pid, window: current), let selected = verified.post,
          verified.suffix == suffix, verified.webURL == url, CFEqual(post, selected), CFEqual(path.focused, verified.focused),
          chromeHasAncestor(button, post), !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }),
          ProcessInfo.processInfo.systemUptime < commandDeadline else { return ["ok": false, "error": "mattermost-reply-unavailable"] }
    // Chromium can report AXPress success without activating the web button,
    // and synthetic Return is likewise not reliable here. Use the verified
    // button's hit-tested screen point, independently of the pointer's prior
    // position. Restore the pointer only if it still sits at our click point.
    guard mattermostClickReply(pid: pid, window: window, webURL: url, post: post,
                               focused: path.focused, button: button, identifier: targetIdentifier) else {
        return ["ok": false, "error": "mattermost-reply-unavailable"]
    }
    // AXPress can report success without opening the requested thread. Verify
    // the matching root timestamp inside the visible right-hand container.
    // This search uses identifiers internally and never returns their value.
    while ProcessInfo.processInfo.systemUptime < commandDeadline {
        guard let active = mattermostWindow(pid: pid), CFEqual(active, window), telegramNoModalOrSheet(window: active),
              let focus = mattermostFocusPath(pid: pid, window: active), focus.webURL == url,
              CFEqual(focus.webArea, path.webArea) else { return ["ok": false, "error": "mattermost-focus-changed"] }
        if mattermostThreadRootVisible(in: path.webArea, suffix: suffix) {
            guard let finalWindow = mattermostWindow(pid: pid), CFEqual(window, finalWindow),
                  let finalFocus = mattermostFocusPath(pid: pid, window: finalWindow), finalFocus.webURL == url,
                  CFEqual(finalFocus.webArea, path.webArea) else { return ["ok": false, "error": "mattermost-focus-changed"] }
            return ["ok": true, "via": "selected-reply"]
        }
        Thread.sleep(forTimeInterval: 0.06)
    }
    return ["ok": false, "error": "mattermost-thread-unconfirmed"]
}

private func mattermostMouseButtonsDown() -> Bool {
    [CGMouseButton.left, .right, .center].contains { CGEventSource.buttonState(.combinedSessionState, button: $0) }
}

private func mattermostShouldRestoreMouse(original: CGPoint, current: CGPoint, target: CGPoint, buttonsDown: Bool) -> Bool {
    guard !buttonsDown, original.x.isFinite, original.y.isFinite,
          current.x.isFinite, current.y.isFinite, target.x.isFinite, target.y.isFinite else { return false }
    return abs(current.x - target.x) <= 1 && abs(current.y - target.y) <= 1 && original != target
}

private func mattermostClickReply(pid: pid_t, window: AXUIElement, webURL: URL, post: AXUIElement,
                                  focused: AXUIElement, button: AXUIElement, identifier: String) -> Bool {
    guard let rect = axFrame(button), rect.width > 0, rect.height > 0,
          rect.minX.isFinite, rect.midX.isFinite, rect.minY.isFinite, rect.midY.isFinite,
          let windowRect = axFrame(window), windowRect.contains(rect),
          let original = CGEvent(source: nil)?.location, original.x.isFinite, original.y.isFinite,
          !mattermostMouseButtonsDown(),
          !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }) else { return false }
    let target = CGPoint(x: rect.midX, y: rect.midY)
    let system = AXUIElementCreateSystemWide()
    var hit: AXUIElement?
    var hitPid: pid_t = 0
    guard AXUIElementCopyElementAtPosition(system, Float(target.x), Float(target.y), &hit) == .success,
          let hit, AXUIElementGetPid(hit, &hitPid) == .success, hitPid == pid,
          chromeHasAncestor(hit, button),
          let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: target, mouseButton: .left),
          let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: target, mouseButton: .left) else { return false }
    down.flags = []; up.flags = []
    down.setIntegerValueField(.mouseEventClickState, value: 1)
    up.setIntegerValueField(.mouseEventClickState, value: 1)
    guard ProcessInfo.processInfo.systemUptime < commandDeadline,
          !mattermostMouseButtonsDown(),
          !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }),
          let current = mattermostWindow(pid: pid), CFEqual(window, current), telegramNoModalOrSheet(window: current),
          let path = mattermostFocusPath(pid: pid, window: current), path.webURL == webURL,
          CFEqual(path.focused, focused), let selected = path.post, CFEqual(selected, post),
          (axValue(button, "AXDOMIdentifier") as? String) == identifier,
          let finalRect = axFrame(button), finalRect == rect else { return false }
    var finalHit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(target.x), Float(target.y), &finalHit) == .success,
          let finalHit, chromeHasAncestor(finalHit, button) else { return false }
    var downSent = false
    func releaseAndRestore() {
        guard downSent else { return }
        up.post(tap: .cghidEventTap)
        downSent = false
        Thread.sleep(forTimeInterval: 0.02)
        if let current = CGEvent(source: nil)?.location,
           mattermostShouldRestoreMouse(original: original, current: current, target: target, buttonsDown: mattermostMouseButtonsDown()) {
            _ = CGWarpMouseCursorPosition(original)
        }
    }
    defer { releaseAndRestore() }
    down.post(tap: .cghidEventTap); downSent = true
    Thread.sleep(forTimeInterval: 0.02)
    releaseAndRestore()
    return true
}

private func mattermostThreadRootVisible(in webArea: AXUIElement, suffix: String) -> Bool {
    let identifier = "RHS_ROOT_time_" + suffix
    var queue = [webArea], index = 0
    while index < queue.count && index < 3500 && ProcessInfo.processInfo.systemUptime < commandDeadline {
        let node = queue[index]; index += 1
        if (axValue(node, "AXHidden") as? Bool) == true { continue }
        if (axValue(node, "AXDOMIdentifier") as? String) == identifier {
            var ancestor = node, foundContainer = false
            for _ in 0..<48 {
                if CFEqual(ancestor, webArea) { return foundContainer }
                if (axValue(ancestor, "AXDOMIdentifier") as? String) == "rhsContainer" { foundContainer = true }
                guard let raw = axValue(ancestor, kAXParentAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
                let next = unsafeDowncast(raw, to: AXUIElement.self)
                if CFEqual(ancestor, next) { break }
                ancestor = next
            }
        }
        // An unreadable unrelated branch is not proof of absence, but cannot
        // create a false positive: only the exact matching visible RHS root
        // with the right ancestor can confirm success.
        if let children = chromeChildren(node) { queue.append(contentsOf: children) }
    }
    return false
}

private func mattermostThreadSuffix(_ identifier: String, prefix: String) -> String? {
    guard identifier.hasPrefix(prefix) else { return nil }
    return mattermostPostSuffix("post_" + identifier.dropFirst(prefix.count))
}

// A bounded AX search returns no partial results: deciding that a container
// or root is unique requires the whole relevant tree to be readable.
private var mattermostFindFailure = "mattermost-thread-tree-incomplete"
private func mattermostFindByIdentifier(in root: AXUIElement, identifier: String, limit: Int = 12000) -> [AXUIElement]? {
    var queue = [root], index = 0, found: [AXUIElement] = []
    mattermostFindFailure = "mattermost-thread-tree-incomplete"
    while index < queue.count && index < limit && ProcessInfo.processInfo.systemUptime < commandDeadline {
        let node = queue[index]; index += 1
        if (axValue(node, "AXHidden") as? Bool) == true { continue }
        if (axValue(node, "AXDOMIdentifier") as? String) == identifier { found.append(node) }
        var raw: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &raw)
        if status == .noValue || status == .attributeUnsupported { continue }
        guard status == .success, let raw, let children = raw as? [AXUIElement] else {
            let supported = Set(["AXWebArea", "AXGroup", "AXList", "AXTextArea", "AXTextField", "AXStaticText", "AXButton", "AXLink", "AXImage", "AXScrollArea", "AXScrollBar"])
            let role = (axValue(node, kAXRoleAttribute) as? String).flatMap { supported.contains($0) ? $0 : nil } ?? "other"
            mattermostFindFailure = "mattermost-thread-tree-\(role)-\(status.rawValue)"
            return nil
        }
        queue.append(contentsOf: children)
    }
    if index >= limit && index < queue.count { mattermostFindFailure = "mattermost-thread-tree-limit" }
    if ProcessInfo.processInfo.systemUptime >= commandDeadline { mattermostFindFailure = "mattermost-thread-tree-timeout" }
    return index == queue.count && ProcessInfo.processInfo.systemUptime < commandDeadline ? found : nil
}

private struct MattermostThreadAnchor {
    let identifier: String
    let frame: CGRect
}

private func mattermostThreadScope(in rhs: AXUIElement, window: AXUIElement) -> (scroll: AXUIElement, rect: CGRect, root: AXUIElement, rootIdentifier: String, nodes: [AXUIElement])? {
    var queue = [rhs], index = 0, scrolls: [AXUIElement] = [], roots: [(AXUIElement, String)] = []
    while index < queue.count && index < 12000 && ProcessInfo.processInfo.systemUptime < commandDeadline {
        let node = queue[index]; index += 1
        if (axValue(node, "AXHidden") as? Bool) == true { continue }
        if let identifier = axValue(node, "AXDOMIdentifier") as? String {
            if identifier == "threadViewerScrollContainer" { scrolls.append(node) }
            if mattermostThreadSuffix(identifier, prefix: "RHS_ROOT_time_") != nil { roots.append((node, identifier)) }
        }
        guard let children = chromeChildren(node) else { return nil }
        queue.append(contentsOf: children)
    }
    guard index == queue.count, scrolls.count == 1, roots.count == 1,
          let windowRect = axFrame(window), let scrollFrame = axFrame(scrolls[0]) else { return nil }
    let viewport = scrollFrame.intersection(windowRect)
    guard !viewport.isNull, viewport.width >= 120, viewport.height >= 100 else { return nil }
    return (scrolls[0], viewport, roots[0].0, roots[0].1, queue)
}

private func mattermostThreadContent(in rhs: AXUIElement, window: AXUIElement) -> (scroll: AXUIElement, rect: CGRect, root: AXUIElement, rootIdentifier: String, anchor: MattermostThreadAnchor)? {
    guard let scope = mattermostThreadScope(in: rhs, window: window),
          let rootSuffix = mattermostThreadSuffix(scope.rootIdentifier, prefix: "RHS_ROOT_time_") else { return nil }
    var anchors: [MattermostThreadAnchor] = []
    for node in scope.nodes {
        guard let identifier = axValue(node, "AXDOMIdentifier") as? String,
              let suffix = mattermostThreadSuffix(identifier, prefix: "rhsPost_"), suffix != rootSuffix,
              chromeHasAncestor(node, scope.scroll), let frame = axFrame(node), frame.intersects(scope.rect),
              frame.minY.isFinite, frame.midY.isFinite, frame.height > 0 else { continue }
        anchors.append(MattermostThreadAnchor(identifier: identifier, frame: frame))
    }
    guard let anchor = anchors.min(by: { abs($0.frame.midY - scope.rect.midY) < abs($1.frame.midY - scope.rect.midY) }) else { return nil }
    return (scope.scroll, scope.rect, scope.root, scope.rootIdentifier, anchor)
}

private func mattermostThreadContainerCountState(_ count: Int?) -> String {
    guard let count, count >= 0 else { return "unavailable" }
    return count == 0 ? "absent" : (count == 1 ? "present" : "unavailable")
}

private func mattermostThreadValidate(pid: pid_t) -> [String: Any] {
    guard let window = mattermostWindow(pid: pid), telegramNoModalOrSheet(window: window),
          let path = mattermostFocusPath(pid: pid, window: window), let url = path.webURL,
          let containers = mattermostFindByIdentifier(in: path.webArea, identifier: "rhsContainer") else {
        return ["ok": false, "error": "mattermost-thread-unavailable"]
    }
    guard let current = mattermostWindow(pid: pid), CFEqual(window, current),
          let verified = mattermostFocusPath(pid: pid, window: current), verified.webURL == url,
          CFEqual(path.webArea, verified.webArea), ProcessInfo.processInfo.systemUptime < commandDeadline else {
        return ["ok": false, "error": "mattermost-thread-unavailable"]
    }
    if mattermostThreadContainerCountState(containers.count) == "absent" { return ["ok": false, "error": "mattermost-thread-absent"] }
    guard mattermostThreadContainerCountState(containers.count) == "present", let rhs = containers.first, let scope = mattermostThreadScope(in: rhs, window: window),
          let current = mattermostWindow(pid: pid), CFEqual(window, current),
          let verified = mattermostFocusPath(pid: pid, window: current), verified.webURL == url,
          CFEqual(path.webArea, verified.webArea),
          (axValue(scope.root, "AXDOMIdentifier") as? String) == scope.rootIdentifier,
          chromeHasAncestor(scope.root, rhs), chromeHasAncestor(scope.scroll, rhs),
          ProcessInfo.processInfo.systemUptime < commandDeadline else {
        return ["ok": false, "error": "mattermost-thread-unavailable"]
    }
    return ["ok": true]
}

// The token is process-local and random. Private identifiers and draft text
// never leave the helper; they only bind later actions to the same editor.
private struct MattermostComposerTarget {
    let token: String
    let pid: pid_t
    let zone: String
    let window: AXUIElement
    let webArea: AXUIElement
    let url: URL
    let editor: AXUIElement
    let rhs: AXUIElement?
    let root: AXUIElement?
    let rootIdentifier: String?
}
private var mattermostComposerTarget: MattermostComposerTarget?

private func mattermostComposerContext(pid: pid_t, zone: String) -> MattermostComposerTarget? {
    guard zone == "messages" || zone == "thread", let window = mattermostWindow(pid: pid),
          telegramNoModalOrSheet(window: window),
          let path = mattermostFocusPath(pid: pid, window: window), let url = path.webURL else { return nil }
    let rhs: AXUIElement?, root: AXUIElement?, rootIdentifier: String?, searchRoot: AXUIElement
    if zone == "thread" {
        guard let matches = mattermostFindByIdentifier(in: path.webArea, identifier: "rhsContainer"),
              matches.count == 1, let found = matches.first,
              let scope = mattermostThreadScope(in: found, window: window) else { return nil }
        rhs = found; root = scope.root; rootIdentifier = scope.rootIdentifier; searchRoot = found
    } else {
        guard let matches = mattermostFindByIdentifier(in: path.webArea, identifier: "post-create"),
              matches.count == 1, let found = matches.first else { return nil }
        rhs = nil; root = nil; rootIdentifier = nil; searchRoot = found
    }
    let identifier = zone == "thread" ? "reply_textbox" : "post_textbox"
    guard let editors = mattermostFindByIdentifier(in: searchRoot, identifier: identifier),
          editors.count == 1, let editor = editors.first,
          (axValue(editor, kAXRoleAttribute) as? String) == "AXTextArea",
          (axValue(editor, "AXHidden") as? Bool) != true,
          chromeHasAncestor(editor, searchRoot), chromeHasAncestor(searchRoot, path.webArea),
          let rect = axFrame(editor), let bounds = axFrame(window), rect.width > 0, rect.height > 0,
          bounds.contains(rect), axValue(editor, kAXValueAttribute) as? String != nil,
          let current = mattermostWindow(pid: pid), CFEqual(current, window),
          let verified = mattermostFocusPath(pid: pid, window: current), verified.webURL == url,
          CFEqual(verified.webArea, path.webArea), ProcessInfo.processInfo.systemUptime < commandDeadline else { return nil }
    return MattermostComposerTarget(token: UUID().uuidString, pid: pid, zone: zone, window: window,
        webArea: path.webArea, url: url, editor: editor, rhs: rhs, root: root, rootIdentifier: rootIdentifier)
}

private func mattermostComposerValid(_ target: MattermostComposerTarget, requireFocus: Bool) -> Bool {
    guard ProcessInfo.processInfo.systemUptime < commandDeadline,
          let current = mattermostWindow(pid: target.pid), CFEqual(target.window, current),
          telegramNoModalOrSheet(window: current),
          let path = mattermostFocusPath(pid: target.pid, window: current), path.webURL == target.url,
          CFEqual(path.webArea, target.webArea), chromeHasAncestor(target.editor, target.webArea),
          (axValue(target.editor, kAXRoleAttribute) as? String) == "AXTextArea",
          (axValue(target.editor, "AXDOMIdentifier") as? String) == (target.zone == "thread" ? "reply_textbox" : "post_textbox"),
          (axValue(target.editor, "AXHidden") as? Bool) != true,
          !requireFocus || CFEqual(path.focused, target.editor) else { return false }
    if target.zone == "thread" {
        guard let rhs = target.rhs, let root = target.root, let id = target.rootIdentifier,
              (axValue(root, "AXDOMIdentifier") as? String) == id,
              chromeHasAncestor(root, rhs), chromeHasAncestor(target.editor, rhs),
              chromeHasAncestor(rhs, target.webArea) else { return false }
    }
    return true
}

private func mattermostComposerFocus(pid: pid_t, zone: String) -> [String: Any] {
    mattermostComposerTarget = nil
    guard let target = mattermostComposerContext(pid: pid, zone: zone),
          mattermostComposerValid(target, requireFocus: false) else { return ["ok": false, "error": "mattermost-composer-unavailable"] }
    if !(codexFocusedElement(pid: pid).map { CFEqual($0, target.editor) } ?? false) {
        guard AXUIElementSetAttributeValue(target.editor, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else {
            return ["ok": false, "error": "mattermost-composer-focus"]
        }
    }
    for _ in 0..<15 {
        if mattermostComposerValid(target, requireFocus: true), let text = axValue(target.editor, kAXValueAttribute) as? String {
            mattermostComposerTarget = target
            let digest = SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
            return ["ok": true, "token": target.token, "digest": digest, "empty": text.isEmpty]
        }
        if ProcessInfo.processInfo.systemUptime >= commandDeadline { break }
        Thread.sleep(forTimeInterval: 0.04)
    }
    return ["ok": false, "error": "mattermost-composer-focus"]
}

private func mattermostComposerState(pid: pid_t, token: String, clear: Bool) -> [String: Any] {
    guard let target = mattermostComposerTarget, target.pid == pid, target.token == token,
          mattermostComposerValid(target, requireFocus: true),
          let refreshed = mattermostComposerContext(pid: pid, zone: target.zone),
          CFEqual(refreshed.window, target.window), CFEqual(refreshed.webArea, target.webArea),
          refreshed.url == target.url, CFEqual(refreshed.editor, target.editor),
          refreshed.rootIdentifier == target.rootIdentifier,
          mattermostComposerValid(target, requireFocus: true),
          let text = axValue(target.editor, kAXValueAttribute) as? String else {
        mattermostComposerTarget = nil
        return ["ok": false, "error": "mattermost-composer-changed"]
    }
    if clear && !text.isEmpty {
        var settable: DarwinBoolean = false
        guard AXUIElementIsAttributeSettable(target.editor, kAXValueAttribute as CFString, &settable) == .success,
              settable.boolValue, mattermostComposerValid(target, requireFocus: true),
              (axValue(target.editor, kAXValueAttribute) as? String) == text else {
            mattermostComposerTarget = nil
            return ["ok": false, "error": "mattermost-composer-clear-precondition"]
        }
        // An AX setter can report an error after React has already applied it.
        // Always inspect the outcome, never repeat the mutation.
        let status = AXUIElementSetAttributeValue(target.editor, kAXValueAttribute as CFString, "" as CFString)
        var valid = false, after: String?
        for _ in 0..<20 {
            guard ProcessInfo.processInfo.systemUptime < commandDeadline else { break }
            valid = mattermostComposerValid(target, requireFocus: true)
            guard valid else { break }
            after = axValue(target.editor, kAXValueAttribute) as? String
            if after == "" { break }
            Thread.sleep(forTimeInterval: 0.04)
        }
        guard status == .success, valid, after == "" else {
            mattermostComposerTarget = nil
            return ["ok": false, "error": "mattermost-composer-clear-unconfirmed",
                    "diagnosticSetStatus": status.rawValue, "diagnosticSameTarget": valid,
                    "diagnosticValue": after == nil ? "unreadable" : (after!.isEmpty ? "empty" : "nonempty")]
        }
    }
    let value = clear ? "" : text
    let digest = SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    return ["ok": true, "digest": digest, "empty": value.isEmpty]
}

private func mattermostShortcutShape(_ codes: [Int], presses: Int, purpose: String) -> Bool {
    guard (1...2).contains(presses), !codes.isEmpty, codes.count <= 5,
          codes.allSatisfy({ (0..<128).contains($0) && $0 != 36 && $0 != 76 }), Set(codes).count == codes.count,
          codes.dropLast().allSatisfy({ modifierFlag(CGKeyCode($0)) != nil }) else { return false }
    if purpose == "cancel" { return codes == [53] && presses == 1 }
    guard purpose == "start" || purpose == "finish", !codes.contains(53) else { return false }
    // An unmodified text key (especially Return) must never be accepted.
    return codes.count > 1 || modifierFlag(CGKeyCode(codes[0])) != nil
}

private func mattermostComposerShortcut(pid: pid_t, token: String, codes: [Int], presses: Int, purpose: String) -> [String: Any] {
    guard mattermostShortcutShape(codes, presses: presses, purpose: purpose),
          let target = mattermostComposerTarget, target.pid == pid, target.token == token,
          mattermostComposerValid(target, requireFocus: true),
          let refreshed = mattermostComposerContext(pid: pid, zone: target.zone),
          CFEqual(refreshed.window, target.window), CFEqual(refreshed.webArea, target.webArea),
          refreshed.url == target.url, CFEqual(refreshed.editor, target.editor),
          refreshed.rootIdentifier == target.rootIdentifier,
          !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }) else {
        return ["ok": false, "error": "mattermost-composer-changed"]
    }
    for press in 0..<presses {
        if press > 0 { Thread.sleep(forTimeInterval: 0.08) }
        let pairs: [(code: CGKeyCode, down: CGEvent, up: CGEvent, rawUp: CGEvent?)] = codes.compactMap { value in
            let code = CGKeyCode(value)
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { return nil }
            let rawUp = modifierFlag(code) == nil ? nil : CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
            if modifierFlag(code) != nil && rawUp == nil { return nil }
            return (code, down, up, rawUp)
        }
        guard pairs.count == codes.count else { return ["ok": false, "error": "mattermost-shortcut-unavailable"] }
        var downEvents: [(code: CGKeyCode, up: CGEvent, rawUp: CGEvent?)] = [], flags: CGEventFlags = []
        func release() {
            for item in downEvents.reversed() {
                if let flag = modifierFlag(item.code) { flags.remove(flag); item.up.type = .flagsChanged }
                item.up.flags = flags; item.up.post(tap: .cghidEventTap)
                if let raw = item.rawUp { raw.flags = flags; raw.post(tap: .cghidEventTap) }
            }
            downEvents.removeAll()
        }
        for item in pairs {
            guard ProcessInfo.processInfo.systemUptime < commandDeadline,
                  mattermostComposerValid(target, requireFocus: true) else {
                release()
                return ["ok": false, "error": "mattermost-composer-changed"]
            }
            if let flag = modifierFlag(item.code) { flags.insert(flag); item.down.type = .flagsChanged }
            item.down.flags = flags
            item.down.post(tap: .cghidEventTap); downEvents.append((item.code, item.up, item.rawUp))
        }
        release()
    }
    return ["ok": true]
}

// Submission is wired to the user's button but has not been validated with a
// real message. Make only one click and never retry an unconfirmed send.
private func mattermostSubmitAuthorized(expectedPid: pid_t, expectedZone: String, expectedToken: String,
                                       pid: pid_t, zone: String, token: String) -> Bool {
    expectedPid > 0 && expectedPid == pid && (zone == "messages" || zone == "thread") &&
        expectedZone == zone && !expectedToken.isEmpty && expectedToken == token
}
private func mattermostSubmitAccepted(value: String?, enabled: Bool?) -> Bool {
    value == "" && enabled == false
}
private func mattermostComposerSubmit(pid: pid_t, zone: String, token: String) -> [String: Any] {
    guard let target = mattermostComposerTarget,
          mattermostSubmitAuthorized(expectedPid: target.pid, expectedZone: target.zone, expectedToken: target.token,
                                     pid: pid, zone: zone, token: token),
          mattermostComposerValid(target, requireFocus: true),
          let refreshed = mattermostComposerContext(pid: pid, zone: zone),
          CFEqual(refreshed.window, target.window), CFEqual(refreshed.webArea, target.webArea),
          refreshed.url == target.url, CFEqual(refreshed.editor, target.editor),
          refreshed.rootIdentifier == target.rootIdentifier,
          mattermostComposerValid(target, requireFocus: true),
          let value = axValue(target.editor, kAXValueAttribute) as? String, !value.isEmpty else {
        return ["ok": false, "error": "mattermost-composer-unavailable"]
    }
    var cursor = target.editor, cell: AXUIElement?
    for _ in 0..<32 {
        if (axValue(cursor, "AXDOMIdentifier") as? String) == "advancedTextEditorCell" { cell = cursor; break }
        guard let parent = axValue(cursor, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        cursor = unsafeDowncast(parent, to: AXUIElement.self)
    }
    guard let cell, chromeHasAncestor(cell, target.webArea) else { return ["ok": false, "error": "mattermost-submit-unavailable"] }
    var queue = [cell], index = 0, matches: [AXUIElement] = []
    while index < queue.count && index < 1200 && ProcessInfo.processInfo.systemUptime < commandDeadline {
        let node = queue[index]; index += 1
        if (axValue(node, kAXRoleAttribute) as? String) == "AXButton",
           (axValue(node, kAXDescriptionAttribute) as? String) == "Send Now",
           (axValue(node, "AXHidden") as? Bool) != true { matches.append(node) }
        guard let children = chromeChildren(node) else { return ["ok": false, "error": "mattermost-submit-unavailable"] }
        queue.append(contentsOf: children)
    }
    guard index == queue.count, matches.count == 1, let button = matches.first,
          (axValue(button, kAXEnabledAttribute) as? Bool) == true,
          let rect = axFrame(button), rect.width > 0, rect.height > 0,
          let bounds = axFrame(target.window), bounds.contains(rect),
          let original = CGEvent(source: nil)?.location, original.x.isFinite, original.y.isFinite,
          !mattermostMouseButtonsDown(), !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }) else {
        return ["ok": false, "error": "mattermost-submit-unavailable"]
    }
    let point = CGPoint(x: rect.midX, y: rect.midY), system = AXUIElementCreateSystemWide()
    var hit: AXUIElement?, hitPid: pid_t = 0
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success,
          let hit, AXUIElementGetPid(hit, &hitPid) == .success, hitPid == pid, chromeHasAncestor(hit, button),
          let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
          let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left),
          mattermostComposerValid(target, requireFocus: true),
          (axValue(target.editor, kAXValueAttribute) as? String) == value,
          (axValue(button, kAXEnabledAttribute) as? Bool) == true,
          (axValue(button, kAXDescriptionAttribute) as? String) == "Send Now",
          chromeHasAncestor(button, cell), let afterRect = axFrame(button), afterRect == rect,
          !mattermostMouseButtonsDown(), !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }),
          ProcessInfo.processInfo.systemUptime < commandDeadline else { return ["ok": false, "error": "mattermost-submit-unavailable"] }
    var finalHit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &finalHit) == .success,
          let finalHit, chromeHasAncestor(finalHit, button) else { return ["ok": false, "error": "mattermost-submit-unavailable"] }
    down.flags = []; up.flags = []
    down.setIntegerValueField(.mouseEventClickState, value: 1); up.setIntegerValueField(.mouseEventClickState, value: 1)
    // Once an attempt begins, the same token can never initiate another one.
    mattermostComposerTarget = nil
    down.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.02)
    up.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.02)
    if let now = CGEvent(source: nil)?.location,
       mattermostShouldRestoreMouse(original: original, current: now, target: point, buttonsDown: mattermostMouseButtonsDown()) {
        _ = CGWarpMouseCursorPosition(original)
    }
    // This confirms only UI acceptance, not server delivery. Never retry.
    for _ in 0..<20 {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              mattermostComposerValid(target, requireFocus: false),
              chromeHasAncestor(button, cell), chromeHasAncestor(cell, target.webArea) else { break }
        let after = axValue(target.editor, kAXValueAttribute) as? String
        let enabled = axValue(button, kAXEnabledAttribute) as? Bool
        if mattermostSubmitAccepted(value: after, enabled: enabled) {
            guard let refreshed = mattermostComposerContext(pid: pid, zone: zone),
                  CFEqual(refreshed.window, target.window), CFEqual(refreshed.webArea, target.webArea),
                  refreshed.url == target.url, CFEqual(refreshed.editor, target.editor),
                  refreshed.rootIdentifier == target.rootIdentifier,
                  mattermostComposerValid(target, requireFocus: false),
                  mattermostSubmitAccepted(value: axValue(target.editor, kAXValueAttribute) as? String,
                                           enabled: axValue(button, kAXEnabledAttribute) as? Bool) else { break }
            return ["ok": true, "via": "composer-cleared"]
        }
        Thread.sleep(forTimeInterval: 0.04)
    }
    return ["ok": false, "error": "mattermost-submit-unconfirmed"]
}

private struct MattermostThreadsReturnTarget {
    let pid: pid_t
    let window: AXUIElement
    let webArea: AXUIElement
    let originalURL: URL
    let threadsURL: URL
}
private var mattermostThreadsReturnTarget: MattermostThreadsReturnTarget?

private func mattermostClassifyArea(globalCount: Int, postCount: Int) -> String? {
    if globalCount == 1 && postCount == 0 { return "globalThreads" }
    if globalCount == 0 && postCount == 1 { return "chats" }
    return nil
}

private func mattermostAreaState(pid: pid_t) -> [String: Any] {
    guard let window = mattermostWindow(pid: pid), telegramNoModalOrSheet(window: window),
          let path = mattermostFocusPath(pid: pid, window: window), let url = path.webURL,
          let globalLists = mattermostFindByIdentifier(in: path.webArea, identifier: "threads-list"),
          let posts = mattermostFindByIdentifier(in: path.webArea, identifier: "post-list"),
          let current = mattermostWindow(pid: pid), CFEqual(current, window),
          let verified = mattermostFocusPath(pid: pid, window: current), verified.webURL == url,
          CFEqual(verified.webArea, path.webArea), ProcessInfo.processInfo.systemUptime < commandDeadline else {
        return ["ok": false, "error": "mattermost-area-unknown"]
    }
    if let zone = mattermostClassifyArea(globalCount: globalLists.count, postCount: posts.count) {
        return ["ok": true, "zone": zone]
    }
    return ["ok": false, "error": "mattermost-area-unknown"]
}

private func mattermostSidebarLink(in webArea: AXUIElement, url: URL) -> AXUIElement? {
    guard let roots = mattermostFindByIdentifier(in: webArea, identifier: "SidebarContainer"),
          roots.count == 1, let root = roots.first else { return nil }
    var queue = [root], index = 0, found: [AXUIElement] = []
    while index < queue.count && index < 12000 && ProcessInfo.processInfo.systemUptime < commandDeadline {
        let node = queue[index]; index += 1
        if (axValue(node, "AXHidden") as? Bool) == true { continue }
        if (axValue(node, kAXRoleAttribute) as? String) == "AXLink", (axValue(node, kAXURLAttribute) as? URL) == url {
            found.append(node)
        }
        guard let children = chromeChildren(node) else { return nil }
        queue.append(contentsOf: children)
    }
    return index == queue.count && found.count == 1 ? found[0] : nil
}

private func mattermostNavigationSidebarLink(in webArea: AXUIElement, url: URL) -> AXUIElement? {
    let special = ["drafts": "sidebarItem_drafts", "threads": "sidebarItem_threads"]
    guard let identifier = special[url.lastPathComponent] else {
        return mattermostSidebarLink(in: webArea, url: url)
    }
    guard let links = mattermostFindByIdentifier(in: webArea, identifier: identifier),
          links.count == 1, let link = links.first,
          (axValue(link, kAXRoleAttribute) as? String) == "AXLink",
          (axValue(link, kAXURLAttribute) as? URL) == url else { return nil }
    return link
}

private func mattermostThreadsOpen(pid: pid_t) -> [String: Any] {
    mattermostThreadsReturnTarget = nil
    guard let window = mattermostWindow(pid: pid), telegramNoModalOrSheet(window: window),
          let path = mattermostFocusPath(pid: pid, window: window), let url = path.webURL,
          let originalLink = mattermostSidebarLink(in: path.webArea, url: url),
          chromeHasAncestor(originalLink, path.webArea),
          let matches = mattermostFindByIdentifier(in: path.webArea, identifier: "sidebarItem_threads"),
          matches.count == 1, let link = matches.first,
          (axValue(link, kAXRoleAttribute) as? String) == "AXLink",
          (axValue(link, "AXHidden") as? Bool) != true,
          let rect = axFrame(link), rect.width > 0, rect.height > 0,
          let bounds = axFrame(window), bounds.contains(rect),
          let original = CGEvent(source: nil)?.location, original.x.isFinite, original.y.isFinite,
          !mattermostMouseButtonsDown(), !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }) else {
        return ["ok": false, "error": "mattermost-threads-unavailable"]
    }
    let point = CGPoint(x: rect.midX, y: rect.midY), system = AXUIElementCreateSystemWide()
    var hit: AXUIElement?, hitPid: pid_t = 0
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success,
          let hit, AXUIElementGetPid(hit, &hitPid) == .success, hitPid == pid, chromeHasAncestor(hit, link),
          let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
          let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left),
          let current = mattermostWindow(pid: pid), CFEqual(window, current), telegramNoModalOrSheet(window: current),
          let verified = mattermostFocusPath(pid: pid, window: current), verified.webURL == url,
          CFEqual(path.webArea, verified.webArea), CFEqual(path.focused, verified.focused),
          (axValue(link, "AXDOMIdentifier") as? String) == "sidebarItem_threads",
          chromeHasAncestor(link, path.webArea), let currentRect = axFrame(link), currentRect == rect,
          !mattermostMouseButtonsDown(), !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }),
          ProcessInfo.processInfo.systemUptime < commandDeadline else { return ["ok": false, "error": "mattermost-threads-unavailable"] }
    var finalHit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &finalHit) == .success,
          let finalHit, chromeHasAncestor(finalHit, link) else { return ["ok": false, "error": "mattermost-threads-unavailable"] }
    down.flags = []; up.flags = []
    down.setIntegerValueField(.mouseEventClickState, value: 1); up.setIntegerValueField(.mouseEventClickState, value: 1)
    down.post(tap: .cghidEventTap); Thread.sleep(forTimeInterval: 0.02); up.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.02)
    if let now = CGEvent(source: nil)?.location,
       mattermostShouldRestoreMouse(original: original, current: now, target: point, buttonsDown: mattermostMouseButtonsDown()) {
        _ = CGWarpMouseCursorPosition(original)
    }
    // Confirm the actual target view, never infer success from a posted click.
    for _ in 0..<10 {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              let current = mattermostWindow(pid: pid), CFEqual(window, current),
              telegramNoModalOrSheet(window: current),
              let now = mattermostFocusPath(pid: pid, window: current), CFEqual(path.webArea, now.webArea) else { break }
        if let lists = mattermostFindByIdentifier(in: now.webArea, identifier: "threads-list"), lists.count == 1,
           let threadsURL = now.webURL, threadsURL != url,
           mattermostSidebarLink(in: now.webArea, url: url) != nil {
            mattermostThreadsReturnTarget = MattermostThreadsReturnTarget(pid: pid, window: window,
                webArea: now.webArea, originalURL: url, threadsURL: threadsURL)
            return ["ok": true]
        }
        Thread.sleep(forTimeInterval: 0.04)
    }
    return ["ok": false, "error": "mattermost-threads-unconfirmed"]
}

private func mattermostThreadsBack(pid: pid_t) -> [String: Any] {
    guard let target = mattermostThreadsReturnTarget, target.pid == pid,
          let window = mattermostWindow(pid: pid), CFEqual(window, target.window), telegramNoModalOrSheet(window: window),
          let path = mattermostFocusPath(pid: pid, window: window), path.webURL == target.threadsURL,
          CFEqual(path.webArea, target.webArea),
          let link = mattermostSidebarLink(in: path.webArea, url: target.originalURL),
          let rect = axFrame(link), rect.width > 0, rect.height > 0,
          let bounds = axFrame(window), bounds.contains(rect),
          let original = CGEvent(source: nil)?.location, original.x.isFinite, original.y.isFinite,
          !mattermostMouseButtonsDown(), !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }) else {
        mattermostThreadsReturnTarget = nil
        return ["ok": false, "error": "mattermost-threads-return-unavailable"]
    }
    let point = CGPoint(x: rect.midX, y: rect.midY), system = AXUIElementCreateSystemWide()
    var hit: AXUIElement?, hitPid: pid_t = 0
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success,
          let hit, AXUIElementGetPid(hit, &hitPid) == .success, hitPid == pid, chromeHasAncestor(hit, link),
          let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
          let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left),
          let current = mattermostWindow(pid: pid), CFEqual(window, current), telegramNoModalOrSheet(window: current),
          let verified = mattermostFocusPath(pid: pid, window: current), verified.webURL == target.threadsURL,
          CFEqual(path.webArea, verified.webArea), CFEqual(path.focused, verified.focused),
          (axValue(link, kAXURLAttribute) as? URL) == target.originalURL, chromeHasAncestor(link, path.webArea),
          let currentRect = axFrame(link), currentRect == rect,
          !mattermostMouseButtonsDown(), !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }),
          ProcessInfo.processInfo.systemUptime < commandDeadline else {
        mattermostThreadsReturnTarget = nil
        return ["ok": false, "error": "mattermost-threads-return-unavailable"]
    }
    var finalHit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &finalHit) == .success,
          let finalHit, chromeHasAncestor(finalHit, link) else {
        mattermostThreadsReturnTarget = nil
        return ["ok": false, "error": "mattermost-threads-return-unavailable"]
    }
    down.flags = []; up.flags = []
    down.setIntegerValueField(.mouseEventClickState, value: 1); up.setIntegerValueField(.mouseEventClickState, value: 1)
    mattermostThreadsReturnTarget = nil
    down.post(tap: .cghidEventTap); Thread.sleep(forTimeInterval: 0.02); up.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.02)
    if let now = CGEvent(source: nil)?.location,
       mattermostShouldRestoreMouse(original: original, current: now, target: point, buttonsDown: mattermostMouseButtonsDown()) {
        _ = CGWarpMouseCursorPosition(original)
    }
    for _ in 0..<20 {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              let active = mattermostWindow(pid: pid), CFEqual(window, active), telegramNoModalOrSheet(window: active),
              let observed = mattermostFocusPath(pid: pid, window: active), CFEqual(path.webArea, observed.webArea) else { break }
        if observed.webURL == target.originalURL {
            // Electron reports the URL before the center region settles.
            // Wait without sending keys so a following F6 cannot target an
            // intermediate popup or stale screen.
            let readyAt = ProcessInfo.processInfo.systemUptime + 0.6
            while ProcessInfo.processInfo.systemUptime < readyAt {
                guard ProcessInfo.processInfo.systemUptime < commandDeadline,
                      let still = mattermostWindow(pid: pid), CFEqual(window, still),
                      let checked = mattermostFocusPath(pid: pid, window: still),
                      checked.webURL == target.originalURL, CFEqual(checked.webArea, target.webArea) else {
                    return ["ok": false, "error": "mattermost-threads-return-unconfirmed"]
                }
                Thread.sleep(forTimeInterval: 0.04)
            }
            guard let lists = mattermostFindByIdentifier(in: target.webArea, identifier: "post-list"), lists.count == 1,
                  ProcessInfo.processInfo.systemUptime < commandDeadline else {
                return ["ok": false, "error": "mattermost-threads-return-unconfirmed"]
            }
            return ["ok": true]
        }
        Thread.sleep(forTimeInterval: 0.04)
    }
    return ["ok": false, "error": "mattermost-threads-return-unconfirmed"]
}

private func mattermostScrollDelta(direction: String, steps: Int) -> Int32? {
    guard (1...3).contains(steps), direction == "up" || direction == "down" else { return nil }
    return Int32((direction == "up" ? 150 : -150) * steps)
}

private func mattermostScrollSteps(_ raw: Any?) -> Int? {
    guard let raw else { return 1 }
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          let steps = raw as? Int, (1...3).contains(steps) else { return nil }
    return steps
}

// Retry only a stale AX search made before an input event. The caller must
// revalidate the original target before the second, complete search.
private func mattermostRetryStaleSearch<T>(search: () -> T?, failure: () -> String, retryAllowed: () -> Bool) -> T? {
    if let result = search() { return result }
    guard failure().hasSuffix("-\(AXError.invalidUIElement.rawValue)"), retryAllowed() else { return nil }
    return search()
}

private func mattermostThreadsScroll(pid: pid_t, direction: String, steps: Int = 1) -> [String: Any] {
    guard let delta = mattermostScrollDelta(direction: direction, steps: steps) else { return ["ok": false, "error": "mattermost-invalid-direction"] }
    guard direction == "up" || direction == "down", let window = mattermostWindow(pid: pid),
          telegramNoModalOrSheet(window: window),
          let path = mattermostFocusPath(pid: pid, window: window), let url = path.webURL,
          let matches = mattermostFindByIdentifier(in: path.webArea, identifier: "threads-list"),
          matches.count == 1, let list = matches.first,
          let bounds = axFrame(window), let frame = axFrame(list) else { return ["ok": false, "error": "mattermost-threads-unavailable"] }
    let viewport = bounds.intersection(frame)
    guard !viewport.isNull, viewport.width >= 120, viewport.height >= 100,
          let original = CGEvent(source: nil)?.location, original.x.isFinite, original.y.isFinite,
          !mattermostMouseButtonsDown(), !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }) else {
        return ["ok": false, "error": "mattermost-threads-unavailable"]
    }
    var queue = [list], index = 0, anchors: [(AXUIElement, CGRect)] = []
    while index < queue.count && index < 12000 && ProcessInfo.processInfo.systemUptime < commandDeadline {
        let node = queue[index]; index += 1
        if (axValue(node, "AXHidden") as? Bool) == true { continue }
        if (axValue(node, kAXRoleAttribute) as? String) == "AXLink",
           (axValue(node, kAXDescriptionAttribute) as? String)?.hasPrefix("Thread by ") == true,
           (axValue(node, "AXDOMIdentifier") as? String) != "tutorial-threads-mobile-list",
           let candidate = axFrame(node), candidate.intersects(viewport),
           candidate.height > 0, candidate.midY.isFinite { anchors.append((node, candidate)) }
        guard let children = chromeChildren(node) else { return ["ok": false, "error": "mattermost-threads-unavailable"] }
        queue.append(contentsOf: children)
    }
    guard index == queue.count, let anchor = anchors.min(by: { abs($0.1.midY - viewport.midY) < abs($1.1.midY - viewport.midY) }) else {
        return ["ok": false, "error": "mattermost-threads-unavailable"]
    }
    let point = CGPoint(x: viewport.midX, y: viewport.midY), system = AXUIElementCreateSystemWide()
    var hit: AXUIElement?, hitPid: pid_t = 0
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success,
          let hit, AXUIElementGetPid(hit, &hitPid) == .success, hitPid == pid, chromeHasAncestor(hit, list),
          let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1,
                              wheel1: delta, wheel2: 0, wheel3: 0),
          let current = mattermostWindow(pid: pid), CFEqual(window, current), telegramNoModalOrSheet(window: current),
          let verified = mattermostFocusPath(pid: pid, window: current), verified.webURL == url,
          CFEqual(path.webArea, verified.webArea), CFEqual(path.focused, verified.focused),
          chromeHasAncestor(list, path.webArea), chromeHasAncestor(anchor.0, list),
          (axValue(list, "AXDOMIdentifier") as? String) == "threads-list",
          let currentFrame = axFrame(list), currentFrame == frame,
          !mattermostMouseButtonsDown(), !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }),
          ProcessInfo.processInfo.systemUptime < commandDeadline else { return ["ok": false, "error": "mattermost-threads-unavailable"] }
    var finalHit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &finalHit) == .success,
          let finalHit, chromeHasAncestor(finalHit, list) else { return ["ok": false, "error": "mattermost-threads-unavailable"] }
    wheel.location = point; wheel.flags = []; wheel.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.04)
    if let now = CGEvent(source: nil)?.location,
       mattermostShouldRestoreMouse(original: original, current: now, target: point, buttonsDown: mattermostMouseButtonsDown()) {
        _ = CGWarpMouseCursorPosition(original)
    }
    for _ in 0..<12 {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              let active = mattermostWindow(pid: pid), CFEqual(window, active),
              let afterPath = mattermostFocusPath(pid: pid, window: active), afterPath.webURL == url,
              CFEqual(path.webArea, afterPath.webArea), chromeHasAncestor(anchor.0, list),
              chromeHasAncestor(list, path.webArea), let after = axFrame(anchor.0) else {
            return ["ok": false, "error": "mattermost-threads-scroll-unconfirmed"]
        }
        let delta = after.minY - anchor.1.minY
        if delta.isFinite, direction == "up" ? delta > 1 : delta < -1 { return ["ok": true] }
        Thread.sleep(forTimeInterval: 0.04)
    }
    return ["ok": false, "error": "mattermost-threads-scroll-unchanged"]
}

private func mattermostThreadScroll(pid: pid_t, direction: String, steps: Int = 1) -> [String: Any] {
    guard let delta = mattermostScrollDelta(direction: direction, steps: steps) else { return ["ok": false, "error": "mattermost-invalid-direction"] }
    guard direction == "up" || direction == "down", let window = mattermostWindow(pid: pid),
          telegramNoModalOrSheet(window: window) else { return ["ok": false, "error": "mattermost-thread-window"] }
    guard let initial = mattermostFocusPath(pid: pid, window: window), let url = initial.webURL else {
        return ["ok": false, "error": "mattermost-thread-focus"]
    }
    guard !mattermostMouseButtonsDown(),
          !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }) else {
        return ["ok": false, "error": "mattermost-modifier-held"]
    }
    let searchStart = ProcessInfo.processInfo.systemUptime
    let found = mattermostRetryStaleSearch(search: {
        mattermostFindByIdentifier(in: initial.webArea, identifier: "rhsContainer")
    }, failure: { mattermostFindFailure }, retryAllowed: {
        guard ProcessInfo.processInfo.systemUptime + 0.04 < commandDeadline else { return false }
        Thread.sleep(forTimeInterval: 0.04)
        guard let current = mattermostWindow(pid: pid), CFEqual(window, current),
              telegramNoModalOrSheet(window: current),
              let refreshed = mattermostFocusPath(pid: pid, window: current), refreshed.webURL == url,
              CFEqual(initial.webArea, refreshed.webArea), CFEqual(initial.focused, refreshed.focused),
              !mattermostMouseButtonsDown(),
              !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }),
              ProcessInfo.processInfo.systemUptime < commandDeadline else { return false }
        return true
    })
    guard let rhsMatches = found else {
        return ["ok": false, "error": mattermostFindFailure,
                "diagnosticElapsedMs": Int((ProcessInfo.processInfo.systemUptime - searchStart) * 1000)]
    }
    guard rhsMatches.count == 1, let rhs = rhsMatches.first else { return ["ok": false, "error": "mattermost-thread-container"] }
    guard let thread = mattermostThreadContent(in: rhs, window: window) else {
        return ["ok": false, "error": "mattermost-thread-content"]
    }
    guard let original = CGEvent(source: nil)?.location, original.x.isFinite, original.y.isFinite else {
        return ["ok": false, "error": "mattermost-thread-pointer"]
    }
    let target = CGPoint(x: thread.rect.midX, y: thread.rect.midY)
    let system = AXUIElementCreateSystemWide()
    var hit: AXUIElement?, hitPid: pid_t = 0
    guard AXUIElementCopyElementAtPosition(system, Float(target.x), Float(target.y), &hit) == .success,
          let hit, AXUIElementGetPid(hit, &hitPid) == .success, hitPid == pid,
          chromeHasAncestor(hit, thread.scroll),
          let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1,
                              wheel1: delta, wheel2: 0, wheel3: 0) else {
        return ["ok": false, "error": "mattermost-thread-scroll-target"]
    }
    wheel.location = target; wheel.flags = []
    guard ProcessInfo.processInfo.systemUptime < commandDeadline,
          !mattermostMouseButtonsDown(), !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }),
          let current = mattermostWindow(pid: pid), CFEqual(window, current), telegramNoModalOrSheet(window: current),
          let path = mattermostFocusPath(pid: pid, window: current), path.webURL == url,
          CFEqual(path.webArea, initial.webArea), CFEqual(path.focused, initial.focused),
          (axValue(thread.root, "AXDOMIdentifier") as? String) == thread.rootIdentifier,
          chromeHasAncestor(thread.root, rhs), chromeHasAncestor(thread.scroll, rhs), chromeHasAncestor(rhs, initial.webArea) else {
        return ["ok": false, "error": "mattermost-focus-changed"]
    }
    var finalHit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(target.x), Float(target.y), &finalHit) == .success,
          let finalHit, chromeHasAncestor(finalHit, thread.scroll) else { return ["ok": false, "error": "mattermost-thread-scroll-target"] }
    wheel.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.04)
    if let now = CGEvent(source: nil)?.location,
       mattermostShouldRestoreMouse(original: original, current: now, target: target, buttonsDown: mattermostMouseButtonsDown()) {
        _ = CGWarpMouseCursorPosition(original)
    }
    // The same visible, non-sticky post must actually move in the intended
    // direction. A missing anchor or edge is explicitly unconfirmed.
    guard let active = mattermostWindow(pid: pid), CFEqual(window, active),
          let path = mattermostFocusPath(pid: pid, window: active), path.webURL == url,
          CFEqual(path.webArea, initial.webArea) else { return ["ok": false, "error": "mattermost-thread-after-focus"] }
    guard (axValue(thread.root, "AXDOMIdentifier") as? String) == thread.rootIdentifier,
          chromeHasAncestor(thread.root, rhs), chromeHasAncestor(thread.scroll, rhs) else {
        return ["ok": false, "error": "mattermost-thread-after-root"]
    }
    guard let anchors = mattermostFindByIdentifier(in: thread.scroll, identifier: thread.anchor.identifier), anchors.count == 1,
          let anchor = anchors.first, let after = axFrame(anchor) else { return ["ok": false, "error": "mattermost-thread-after-anchor"] }
    let change = after.minY - thread.anchor.frame.minY
    guard change.isFinite else { return ["ok": false, "error": "mattermost-thread-after-anchor"] }
    guard abs(change) > 1 else { return ["ok": false, "error": "mattermost-thread-unchanged"] }
    guard direction == "up" ? change > 1 : change < -1 else { return ["ok": false, "error": "mattermost-thread-direction"] }
    return ["ok": true]
}

// Treat an inaccessible modal/sheet attribute as unknown and refuse rather
// than accidentally scrolling through a modal. Unsupported attributes mean
// this window exposes no such state.
private func telegramNoModalOrSheet(window: AXUIElement) -> Bool {
    for name in ["AXModal", "AXSheets"] {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(window, name as CFString, &value)
        if result == .attributeUnsupported || result == .noValue { continue }
        guard result == .success else { return false }
        if name == "AXModal" {
            guard let modal = value as? Bool, !modal else { return false }
        } else {
            guard let sheets = value as? [AXUIElement], sheets.isEmpty else { return false }
        }
    }
    return true
}

private func telegramScroll(pid: pid_t, zone: String, direction: String) -> [String: Any] {
    guard ["up", "down"].contains(direction), let window = telegramWindow(pid: pid) else { return ["ok": false, "error": "telegram-window-unavailable"] }
    if zone == "chats" {
        let hardwareBefore = Set(browserModifierKeys.filter { CGEventSource.keyState(.hidSystemState, key: $0) })
        guard let shortcut = telegramChatShortcutPlan(direction: direction, hardwareBefore: hardwareBefore) else {
            return ["ok": false, "error": "telegram-modifier-held"]
        }
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              let current = telegramWindow(pid: pid), CFEqual(window, current) else { return ["ok": false, "error": "telegram-focus-changed"] }
        for event in shortcut.events { key(shortcut.code, down: event.down, flags: event.flags) }
        return ["ok": true]
    }
    func scrollFailure(_ reason: String) -> [String: Any] { ["ok": false, "error": "telegram-scroll-unavailable", "reason": reason] }
    guard zone == "messages", telegramNoModalOrSheet(window: window) else { return scrollFailure("scroll-modal") }
    guard let snapshot = telegramScrollSnapshot(window: window) else { return scrollFailure(telegramScrollSnapshotFailure) }
    guard snapshot.editors.count <= 1 else { return scrollFailure("scroll-editor-ambiguous") }
    guard let windowFrame = axFrame(window) else { return scrollFailure("scroll-window-frame") }
    let editorFrame = snapshot.editors.first.flatMap(axFrame)
    if !snapshot.editors.isEmpty && editorFrame == nil { return scrollFailure("scroll-editor-frame") }
    let bars = snapshot.scrollbars.compactMap { element -> (AXUIElement, CGRect)? in
        guard let frame = axFrame(element) else { return nil }
        return (element, frame)
    }
    // If a spatially irrelevant branch was unreadable, only the unique bar
    // at the right edge is safe; an editor may have been inside that branch.
    let matches = telegramMessageScrollbarMatches(window: windowFrame, editor: snapshot.partial ? nil : editorFrame, bars: bars.map(\.1))
    guard matches.count == 1, let selected = matches.first else { return scrollFailure(matches.isEmpty ? "scroll-bar-missing" : "scroll-bar-ambiguous") }
    let bar = bars[selected].0
    var settable: DarwinBoolean = false
    guard AXUIElementIsAttributeSettable(bar, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else { return scrollFailure("scroll-bar-settable") }
    guard let value = (axValue(bar, kAXValueAttribute) as? NSNumber)?.doubleValue, value.isFinite, (0...1).contains(value) else { return scrollFailure("scroll-bar-value") }
    guard let current = telegramWindow(pid: pid), CFEqual(window, current), telegramNoModalOrSheet(window: current), ProcessInfo.processInfo.systemUptime < commandDeadline else { return scrollFailure("scroll-window-changed") }
    let next = min(1, max(0, value + (direction == "up" ? -0.03 : 0.03)))
    if next == value { return ["ok": true, "via": "telegram-scrollbar-edge"] }
    guard AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, NSNumber(value: next)) == .success else { return scrollFailure("scroll-write") }
    for attempt in 0..<3 {
        if attempt > 0 { Thread.sleep(forTimeInterval: 0.02) }
        guard let current = telegramWindow(pid: pid), CFEqual(window, current), ProcessInfo.processInfo.systemUptime < commandDeadline else { return scrollFailure("scroll-window-changed") }
        let observed = (axValue(bar, kAXValueAttribute) as? NSNumber)?.doubleValue
        if telegramScrollConfirmed(before: value, target: next, after: observed) { return ["ok": true, "via": "telegram-scrollbar"] }
    }
    return scrollFailure("scroll-no-change")
}

private func telegramSendFrameMatches(window: CGRect, editor: CGRect, button: CGRect) -> Bool {
    guard window.width > 0, window.height > 0, editor.width > 0, editor.height > 0,
          button.width > 0, button.width <= 128, button.height > 0, button.height <= 100,
          window.contains(button) else { return false }
    return button.minX >= editor.maxX && button.midY >= editor.minY - 30 && button.midY <= editor.maxY + 30
}

private func telegramDirectSendButton(window: AXUIElement, pid: pid_t, editor: AXUIElement) -> AXUIElement? {
    guard telegramNoModalOrSheet(window: window), let editorFrame = axFrame(editor), let windowFrame = axFrame(window),
          let children = chromeChildren(window), children.count <= 1000 else { return nil }
    let labels = Set(["send", "send message", "отправить", "отправить сообщение"])
    var matches: [AXUIElement] = []
    for button in children {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              let role = axValue(button, kAXRoleAttribute) as? String else { return nil }
        guard role == kAXButtonRole as String else { continue }
        let names = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute].compactMap { axValue(button, $0) as? String }
        guard names.contains(where: { labels.contains($0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) }) else { continue }
        var buttonPid: pid_t = 0
        guard AXUIElementGetPid(button, &buttonPid) == .success, buttonPid == pid,
              let parent = axValue(button, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID(), CFEqual(parent, window),
              let owner = axValue(button, kAXWindowAttribute), CFGetTypeID(owner) == AXUIElementGetTypeID(), CFEqual(owner, window),
              let frame = axFrame(button), telegramSendFrameMatches(window: windowFrame, editor: editorFrame, button: frame) else { return nil }
        if (axValue(button, "AXHidden") as? Bool) == true || (axValue(button, kAXEnabledAttribute) as? Bool) == false { continue }
        matches.append(button)
    }
    return matches.count == 1 ? matches[0] : nil
}

private func telegramClear(pid: pid_t) -> [String: Any] {
    guard let target = telegramComposer(pid: pid, focus: true, requireFocus: true, allowDirect: true),
          let before = axValue(target.editor, kAXValueAttribute) as? String,
          let current = telegramWindow(pid: pid), CFEqual(target.window, current),
          telegramNoModalOrSheet(window: current),
          let focused = codexFocusedElement(pid: pid), CFEqual(target.editor, focused),
          ProcessInfo.processInfo.systemUptime < commandDeadline else { return ["ok": false, "error": "telegram-composer-unavailable"] }
    if before.isEmpty { return ["ok": true] }
    // Telegram may report AX failure even after applying the change. Read
    // the actual value before reporting the result; never retry blindly.
    _ = AXUIElementSetAttributeValue(target.editor, kAXValueAttribute as CFString, "" as CFString)
    guard let current = telegramWindow(pid: pid), CFEqual(target.window, current),
          let after = axValue(target.editor, kAXValueAttribute) as? String, after.isEmpty,
          ProcessInfo.processInfo.systemUptime < commandDeadline else { return ["ok": false, "error": "telegram-clear-unconfirmed"] }
    return ["ok": true]
}

private func telegramSubmit(pid: pid_t) -> [String: Any] {
    guard let target = telegramComposer(pid: pid, focus: false, requireFocus: true, allowDirect: true),
          let text = axValue(target.editor, kAXValueAttribute) as? String,
          !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          let button = telegramDirectSendButton(window: target.window, pid: pid, editor: target.editor),
          !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }),
          let current = telegramWindow(pid: pid), CFEqual(target.window, current),
          let focused = codexFocusedElement(pid: pid), CFEqual(target.editor, focused),
          ProcessInfo.processInfo.systemUptime < commandDeadline else { return ["ok": false, "error": "telegram-composer-unavailable"] }
    // Do not guess whether Return sends or inserts a newline: Telegram makes
    // that configurable. Press only an explicitly labeled button next to the
    // current composer, never a similarly named button elsewhere in the chat.
    guard let rechecked = telegramWindow(pid: pid), CFEqual(rechecked, target.window),
          let directEditor = telegramDirectComposer(window: rechecked, pid: pid), CFEqual(directEditor, target.editor),
          let directButton = telegramDirectSendButton(window: rechecked, pid: pid, editor: target.editor), CFEqual(button, directButton),
          let currentText = axValue(target.editor, kAXValueAttribute) as? String, currentText == text,
          let stillFocused = codexFocusedElement(pid: pid), CFEqual(stillFocused, target.editor),
          ProcessInfo.processInfo.systemUptime < commandDeadline else { return ["ok": false, "error": "telegram-send-button-unavailable"] }
    return AXUIElementPerformAction(button, kAXPressAction as CFString) == .success
        ? ["ok": true] : ["ok": false, "error": "telegram-send-button-unavailable"]
}

// The renderer marks the transcript as a region named Conversation (Разговор).
// Only a short-lived result is cached, since changing chats can replace the region.
var transcriptCache: (window: AXUIElement, transcript: AXUIElement?, expires: TimeInterval)?

func findCodexTranscript(in window: AXUIElement) -> AXUIElement? {
    let now = ProcessInfo.processInfo.systemUptime
    if let cache = transcriptCache, now < cache.expires, CFEqual(cache.window, window) {
        return cache.transcript
    }
    let deadline = min(commandDeadline, now + 0.25)
    let attributes = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, "AXDOMClassList", kAXChildrenAttribute]
    let labels = Set(["conversation", "разговор"])
    var queue = [window]
    var index = 0
    var transcript: AXUIElement?
    while index < queue.count && index < 180 && ProcessInfo.processInfo.systemUptime < deadline {
        let item = queue[index]
        index += 1
        var result: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(item, attributes as CFArray,
                    AXCopyMultipleAttributeOptions(rawValue: 0), &result) == .success,
              let values = result as? [Any], values.count == attributes.count else { continue }
        let role = values[0] as? String
        let namedTranscript = ["AXGroup", "AXLandmarkRegion"].contains(role ?? "") &&
            values[1...2].contains { value in
                (value as? String).map { labels.contains($0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) } ?? false
            }
        let classes = (values[3] as? [String]) ?? (values[3] as? String)?.components(separatedBy: .whitespacesAndNewlines) ?? []
        if namedTranscript || classes.contains("thread-scroll-container") {
            if let frame = axFrame(item), frame.width >= 120, frame.height >= 80 {
                transcript = item
                break
            }
        }
        if let children = values[4] as? [AXUIElement] {
            queue.append(contentsOf: children.prefix(max(0, 180 - queue.count)))
        }
    }
    transcriptCache = (window, transcript, ProcessInfo.processInfo.systemUptime + 1.5)
    return transcript
}

func scrollCodex(pid: pid_t, amount: Int32) -> [String: Any] {
    guard let window = codexWindow(pid: pid), let windowFrame = axFrame(window) else {
        return ["ok": false, "error": "active-window-unavailable"]
    }
    let transcript = findCodexTranscript(in: window)
    if let transcript, let raw = axValue(transcript, kAXVerticalScrollBarAttribute),
       CFGetTypeID(raw) == AXUIElementGetTypeID() {
        let scrollbar = unsafeDowncast(raw, to: AXUIElement.self)
        var settable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(scrollbar, kAXValueAttribute as CFString, &settable) == .success,
           settable.boolValue,
           let value = (axValue(scrollbar, kAXValueAttribute) as? NSNumber)?.doubleValue, (0...1).contains(value),
           liveFrontmost()?.processIdentifier == pid {
            let next = min(1, max(0, value - Double(amount) * 0.005))
            if next == value || AXUIElementSetAttributeValue(scrollbar, kAXValueAttribute as CFString, NSNumber(value: next)) == .success {
                return ["ok": true, "via": "codex-scrollbar"]
            }
        }
    }
    let transcriptFrame = transcript.flatMap(axFrame)?.intersection(windowFrame)
    let location: CGPoint
    let route: String
    if let transcriptFrame, !transcriptFrame.isNull, transcriptFrame.height >= 80, transcriptFrame.width >= 120 {
        location = CGPoint(x: transcriptFrame.midX, y: transcriptFrame.midY)
        route = "codex-transcript-wheel"
    } else {
        location = CGPoint(x: windowFrame.minX + windowFrame.width * 0.7, y: windowFrame.midY)
        route = "codex-window-wheel"
    }
    // WindowServer routes a wheel event by its screen location. The app is not
    // clicked or focused and the user's pointer is not moved.
    let system = AXUIElementCreateSystemWide()
    var hit: AXUIElement?
    var hitPid: pid_t = 0
    guard AXUIElementCopyElementAtPosition(system, Float(location.x), Float(location.y), &hit) == .success,
          let hit, AXUIElementGetPid(hit, &hitPid) == .success, hitPid == pid,
          liveFrontmost()?.processIdentifier == pid,
          let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: amount * 24, wheel2: 0, wheel3: 0) else {
        return ["ok": false, "error": "codex-scroll-target-unavailable"]
    }
    wheel.location = location
    wheel.flags = []
    wheel.post(tap: .cghidEventTap)
    return ["ok": true, "via": route]
}

func codexElements(pid: pid_t) -> [AXUIElement]? {
    guard let window = codexWindow(pid: pid) else { return nil }
    var elements = [window]
    var visible: [AXUIElement] = []
    var index = 0
    let deadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + 1.4)
    while index < elements.count && index < 2500 {
        guard ProcessInfo.processInfo.systemUptime < deadline else { return nil }
        let item = elements[index]
        index += 1
        if axValue(item, "AXHidden") as? Bool == true { continue }
        visible.append(item)
        if let children = axValue(item, kAXChildrenAttribute) as? [AXUIElement] { elements.append(contentsOf: children) }
    }
    guard index == elements.count else { return nil }
    return visible
}

func elementLabels(_ element: AXUIElement) -> [String] {
    [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXIdentifierAttribute, "AXPlaceholderValue"]
        .compactMap { axValue(element, $0) as? String }
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
}

func codexButtons(_ elements: [AXUIElement], labels: [String]) -> [AXUIElement] {
    let wanted = Set(labels.map { $0.lowercased() })
    var matches: [AXUIElement] = []
    for element in elements {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return [] }
        let role = axValue(element, kAXRoleAttribute) as? String ?? ""
        if [kAXButtonRole as String, "AXLink", kAXRowRole as String].contains(role)
            && (axValue(element, kAXEnabledAttribute) as? Bool ?? true)
            && !matches.contains(where: { CFEqual($0, element) })
            && !wanted.isDisjoint(with: elementLabels(element)) { matches.append(element) }
    }
    return ProcessInfo.processInfo.systemUptime < commandDeadline ? matches : []
}

func pressCodex(_ element: AXUIElement, pid: pid_t) -> Bool {
    guard ProcessInfo.processInfo.systemUptime < commandDeadline,
          liveFrontmost()?.processIdentifier == pid else { return false }
    return AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
}

func codexComposerEditors(_ elements: [AXUIElement]) -> [AXUIElement] {
    var editors: [AXUIElement] = []
    for element in elements {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return [] }
        let role = axValue(element, kAXRoleAttribute) as? String ?? ""
        let labels = elementLabels(element)
        if role == kAXTextAreaRole as String && (isCodexComposerLabel(Set(labels)) || labels.contains(where: { label in ["message", "сообщение", "спрос", "запрос", "composer", "codex", "chatgpt", "ask"].contains { label.contains($0) } })) { editors.append(element) }
    }
    return ProcessInfo.processInfo.systemUptime < commandDeadline ? editors : []
}

// The active Codex recording bar has a Cancel button at the left and a
// compact Stop/Send pair at the right. AX can flatten their DOM containers.
// Return a pair only when both the row anchor and pair are unambiguous.
func selectDictationGeometry(window: CGRect, cancel: CGRect, buttons: [CGRect]) -> (Int, Int)? {
    guard window.width > 0, window.height > 0, window.contains(cancel),
          cancel.width > 0, cancel.height > 0 else { return nil }
    let lower = window.minY + window.height * 0.60
    let right = window.minX + window.width * 0.45
    func compact(_ frame: CGRect) -> Bool {
        window.contains(frame) && frame.width >= 26 && frame.width <= 32 &&
            frame.height >= 26 && frame.height <= 32 && frame.minY >= lower && frame.minX >= right
    }
    var result: (Int, Int)?
    for (leftIndex, left) in buttons.enumerated() where compact(left) {
        for (rightIndex, send) in buttons.enumerated() where leftIndex != rightIndex && compact(send) {
            let gap = send.minX - left.maxX
            guard abs(left.minY - send.minY) <= 3, gap >= 4, gap <= 18,
                  abs(cancel.midY - left.midY) <= 3, cancel.maxX < left.minX,
                  send.maxX - cancel.minX <= window.width * 0.9 else { continue }
            if result != nil { return nil }
            result = (leftIndex, rightIndex)
        }
    }
    return result
}

// Return no data for an interrupted, failed, or bounded-out tree scan.
func scanCompleteVisibleTree<T>(root: T, limit: Int, shouldContinue: () -> Bool,
                                isHidden: (T) -> Bool?, children: (T) -> [T]?) -> [T]? {
    var queue = [root], visible: [T] = [], index = 0
    while index < queue.count && index < limit {
        guard shouldContinue() else { return nil }
        let item = queue[index]; index += 1
        guard let hidden = isHidden(item) else { return nil }
        if hidden { continue }
        visible.append(item)
        guard let next = children(item) else { return nil }
        queue.append(contentsOf: next)
    }
    return index == queue.count ? visible : nil
}

private enum GeometryAXField {
    case value(CFTypeRef)
    case absent
    case failed
}

// Missing optional attributes are distinct from IPC and other AX failures.
private func geometryAXField(_ element: AXUIElement, _ attribute: String) -> GeometryAXField {
    var raw: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(element, attribute as CFString, &raw)
    if status == .success, let raw { return .value(raw) }
    if status == .noValue || status == .attributeUnsupported { return .absent }
    return .failed
}

// A missing or ambiguous batch result is re-read individually so it keeps the
// same semantics as geometryAXField rather than guessing it is absent.
private func geometryBatchValue(_ raw: CFTypeRef?, fallback: () -> GeometryAXField) -> GeometryAXField {
    guard let raw, !(raw is NSNull) else { return fallback() }
    if CFGetTypeID(raw) == AXValueGetTypeID() {
        let value = unsafeDowncast(raw, to: AXValue.self)
        if AXValueGetType(value) == .axError {
            var error = AXError.success
            guard AXValueGetValue(value, .axError, &error) else { return fallback() }
            if error == .noValue || error == .attributeUnsupported { return .absent }
            return .failed
        }
    }
    return .value(raw)
}

private func geometryHidden(_ element: AXUIElement) -> Bool? {
    switch geometryAXField(element, "AXHidden") {
    case .absent: return false
    case .failed: return nil
    case .value(let raw): return raw as? Bool
    }
}

// The state probe returns only a classification, never composer text or labels.
struct ComposerStateObservation {
    let role: String
    let labels: Set<String>
    let enabled: Bool?
}

// Match complete, known composer labels only; an unrelated input must never
// become a target merely because its label mentions Codex.
private let codexComposerLabels: Set<String> = [
    "work with codex",
    "работайте с codex",
    "поручите что угодно",
    "do anything",
    "спросите codex о чём угодно. используйте @, чтобы выбрать плагины или упомянуть файлы",
]

private func isCodexComposerLabel(_ labels: Set<String>) -> Bool {
    labels.contains { codexComposerLabels.contains($0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) }
}

// Only the known Codex composer, not an arbitrary focused text field, may
// establish idle. Explicit evidence of a recorder always takes precedence.
func focusedComposerFallback(_ items: [ComposerStateObservation], focusedIndex: Int?, editable: Bool, sameWindow: Bool) -> String {
    return focusedComposerFallbackReason(items, focusedIndex: focusedIndex, editable: editable, sameWindow: sameWindow) == nil ? "idle" : "unknown"
}

// Reasons are fixed codes, not AX labels, values, or other user content.
func focusedComposerFallbackReason(_ items: [ComposerStateObservation], focusedIndex: Int?, editable: Bool, sameWindow: Bool) -> String? {
    guard editable else { return "not_editable" }
    guard sameWindow else { return "window_changed" }
    guard let focusedIndex, items.indices.contains(focusedIndex) else { return "focus_not_in_tree" }
    let markers = Set(finishDictation + cancelDictation + dictationProgress)
    guard !items.contains(where: { !markers.isDisjoint(with: $0.labels) }) else { return "recording_marker_present" }
    let candidates = items.enumerated().filter { _, item in
        [kAXTextAreaRole as String, kAXTextFieldRole as String].contains(item.role) &&
        isCodexComposerLabel(item.labels)
    }
    guard !candidates.isEmpty else { return "composer_not_found" }
    guard candidates.count == 1 else { return "multiple_composers" }
    guard candidates[0].offset == focusedIndex else { return "composer_not_focused" }
    guard candidates[0].element.enabled != false else { return "composer_disabled" }
    return nil
}

func classifyComposerState(_ items: [ComposerStateObservation]) -> String {
    let editorHints = ["message", "сообщение", "спрос", "запрос", "composer", "codex", "chatgpt", "ask"]
    let editors = items.filter { item in
        item.role == kAXTextAreaRole as String && (isCodexComposerLabel(item.labels) || item.labels.contains { label in
            editorHints.contains { label.contains($0) }
        })
    }
    guard editors.count <= 1 else { return "unknown" }
    let buttons = items.filter { $0.role == kAXButtonRole as String }
    func count(_ candidates: [ComposerStateObservation], _ labels: [String]) -> Int {
        let wanted = Set(labels)
        return candidates.filter { !wanted.isDisjoint(with: $0.labels) }.count
    }
    let stops = count(buttons, finishDictation)
    let cancels = count(buttons, cancelDictation)
    let submits = count(buttons, submitDictation)
    let progressLabels = ["starting dictation; press to cancel", "starting dictation; click to cancel", "finishing dictation", "transcribing",
                          "запуск диктовки; нажмите, чтобы отменить", "завершение диктовки", "расшифровка"]
    let progress = count(items, progressLabels)
    let transcribeCancel = count(buttons, ["cancel transcription", "отменить расшифровку"])
    guard stops <= 1, cancels <= 1, submits <= 1, progress <= 1 else { return "unknown" }
    if (stops == 1 && cancels == 1) || submits == 1 || progress == 1 || transcribeCancel == 1 {
        return "recording"
    }
    if editors.count == 1, editors[0].enabled == true, stops == 0, cancels == 0 { return "idle" }
    return "unknown"
}

// A separate phase is intentionally stricter than the legacy state: the
// latter groups startup and transcription under "recording". Do not infer
// active recording from an unscoped generic Send button.
func classifyDictationPhase(_ items: [ComposerStateObservation]) -> String {
    func count(_ candidates: [ComposerStateObservation], _ labels: [String]) -> Int {
        let wanted = Set(labels)
        return candidates.filter { !wanted.isDisjoint(with: $0.labels) }.count
    }
    let buttons = items.filter { $0.role == kAXButtonRole as String && $0.enabled == true }
    let start = count(items, ["starting dictation; press to cancel", "starting dictation; click to cancel", "запуск диктовки; нажмите, чтобы отменить"])
    let finish = count(items, ["finishing dictation", "transcribing", "завершение диктовки", "расшифровка"])
    let transcribeCancel = count(buttons, ["cancel transcription", "отменить расшифровку"])
    let stops = count(buttons, finishDictation)
    let cancels = count(buttons, cancelDictation.filter { !["cancel transcription", "отменить расшифровку"].contains($0) })
    guard start <= 1, finish <= 1, transcribeCancel <= 1, stops <= 1, cancels <= 1 else { return "unknown" }
    if start == 1 && finish == 0 && transcribeCancel == 0 && stops == 0 { return "starting" }
    if start == 0 && (finish == 1 || transcribeCancel == 1) && stops == 0 { return "transcribing" }
    if start == 0 && finish == 0 && transcribeCancel == 0 && stops == 1 && cancels == 1 { return "recording" }
    return "unknown"
}

private func composerObservationEnabled(role: String, query: () -> GeometryAXField) -> (valid: Bool, enabled: Bool?) {
    guard [kAXTextAreaRole as String, kAXTextFieldRole as String, kAXButtonRole as String].contains(role) else { return (true, nil) }
    switch query() {
    case .absent: return (true, nil)
    case .failed: return (false, nil)
    case .value(let raw):
        guard let value = raw as? Bool else { return (false, nil) }
        return (true, value)
    }
}

private func composerObservation(_ element: AXUIElement) -> ComposerStateObservation? {
    let attributes = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                      kAXHelpAttribute, kAXIdentifierAttribute, "AXPlaceholderValue"]
    var rawValues: CFArray?
    let status = AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray,
                                                        AXCopyMultipleAttributeOptions(rawValue: 0), &rawValues)
    let values = status == .success ? rawValues as? [AnyObject] : nil
    func field(_ index: Int) -> GeometryAXField {
        guard let values, values.count == attributes.count else { return geometryAXField(element, attributes[index]) }
        return geometryBatchValue(values[index] as CFTypeRef) { geometryAXField(element, attributes[index]) }
    }
    guard case .value(let roleRaw) = field(0),
          let role = roleRaw as? String else { return nil }
    var labels = Set<String>()
    for index in 1..<attributes.count {
        switch field(index) {
        case .absent: continue
        case .failed: return nil
        case .value(let raw):
            guard let label = raw as? String else { return nil }
            labels.insert(label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
        }
    }
    let enabled = composerObservationEnabled(role: role, query: { geometryAXField(element, kAXEnabledAttribute) })
    guard enabled.valid else { return nil }
    return ComposerStateObservation(role: role, labels: labels, enabled: enabled.enabled)
}

// The submit shortcut only reads the editor; clearing still requires the
// stronger AXValue-settable check. Never query it for the read-only route.
private func composerSettableFailure(required: Bool, check: () -> (Bool, Bool)) -> String? {
    guard required else { return nil }
    let (succeeded, settable) = check()
    if !succeeded { return "settable_query_failed" }
    return settable ? nil : "value_not_settable"
}

// The renderer can expose focus on a descendant of the accessible composer.
// Do not treat a sibling, another field, an interactive control, or an
// incomplete/cyclic ancestor chain as equivalent to that composer.
private func composerFocusAncestryReason<T>(focused: T, composer: T, same: (T, T) -> Bool,
                                            role: (T) -> String?, hidden: (T) -> Bool?,
                                            parent: (T) -> T?, shouldContinue: () -> Bool,
                                            limit: Int) -> String? {
    let interactive = Set(["AXButton", "AXCheckBox", "AXRadioButton", "AXSlider", "AXComboBox",
                           "AXMenuItem", "AXPopUpButton", "AXLink", "AXMenu", "AXListBox"])
    let fields = Set(["AXTextArea", "AXTextField"])
    var item = focused, seen: [T] = []
    for _ in 0..<limit {
        guard shouldContinue() else { return "composer_focus_deadline" }
        if same(item, composer) { return nil }
        guard !seen.contains(where: { same($0, item) }) else { return "composer_focus_cycle" }
        seen.append(item)
        guard let itemRole = role(item) else { return "composer_focus_role_unknown" }
        if ["AXWindow", "AXWebArea"].contains(itemRole) { return "composer_focus_unrelated" }
        if interactive.contains(itemRole) { return "composer_focus_interactive" }
        // Another text control is not the labeled composer, including when
        // that different control itself holds focus.
        if fields.contains(itemRole) { return "composer_focus_other_field" }
        guard let itemHidden = hidden(item) else { return "composer_focus_hidden_unknown" }
        if itemHidden { return "composer_focus_hidden" }
        guard let next = parent(item) else { return "composer_focus_parent_missing" }
        item = next
    }
    return "composer_focus_depth"
}

// Diagnostics describe relationship only; they never include labels or text.
private func composerFocusRelation<T>(focused: T, composer: T, same: (T, T) -> Bool,
                                      role: (T) -> String?, parent: (T) -> T?,
                                      shouldContinue: () -> Bool, limit: Int = 16) -> String {
    func search(_ start: T, _ target: T) -> String {
        var item = start, seen: [T] = []
        for _ in 0..<limit {
            guard shouldContinue() else { return "unknown" }
            if same(item, target) { return "found" }
            guard !seen.contains(where: { same($0, item) }) else { return "unknown" }
            seen.append(item)
            guard let itemRole = role(item) else { return "unknown" }
            if ["AXWindow", "AXWebArea"].contains(itemRole) { return "boundary" }
            guard let next = parent(item) else { return "unknown" }
            item = next
        }
        return "unknown"
    }
    let down = search(focused, composer)
    if down == "found" { return "descendant" }
    let up = search(composer, focused)
    if up == "found" { return "ancestor" }
    return down == "boundary" && up == "boundary" ? "unrelated" : "unknown"
}

func codexComposerState(pid: pid_t, requireValueSettable: Bool = true, allowFocusedDescendant: Bool = false, visibleSnapshot: [AXUIElement]? = nil) -> [String: Any] {
    func failure(_ reason: String) -> [String: Any] { ["ok": false, "error": "Не удалось определить состояние поля Codex", "reason": reason] }
    func unknown(_ reason: String) -> [String: Any] { ["ok": true, "state": "unknown", "phase": "unknown", "reason": reason] }
    guard let window = codexWindow(pid: pid) else { return failure("window_unavailable") }
    guard let visible = visibleSnapshot ?? scanCompleteVisibleTree(root: window, limit: 2500,
            shouldContinue: { ProcessInfo.processInfo.systemUptime < commandDeadline },
            isHidden: { geometryHidden($0) },
            children: { item -> [AXUIElement]? in
        switch geometryAXField(item, kAXChildrenAttribute) {
        case .absent: return []
        case .failed: return nil
        case .value(let raw): return raw as? [AXUIElement]
        }
    }) else { return failure("scan_incomplete") }
    var seen: [CFHashCode: [AXUIElement]] = [:], items: [ComposerStateObservation] = [], itemElements: [AXUIElement] = []
    for element in visible {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return failure("deadline") }
        let hash = CFHash(element)
        if seen[hash]?.contains(where: { CFEqual($0, element) }) == true { continue }
        seen[hash, default: []].append(element)
        guard let observation = composerObservation(element) else { return failure("observation_failed") }
        items.append(observation)
        itemElements.append(element)
    }
    guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return failure("deadline") }
    guard let current = codexWindow(pid: pid), CFEqual(window, current) else { return failure("window_changed") }
    let state = classifyComposerState(items)
    // Idle must always be tied to the unique, currently focused composer.
    if state == "recording" { return ["ok": true, "state": state, "phase": classifyDictationPhase(items)] }
    let app = AXUIElementCreateApplication(pid)
    guard case .value(let raw) = geometryAXField(app, kAXFocusedUIElementAttribute),
          CFGetTypeID(raw) == AXUIElementGetTypeID() else { return unknown("focus_unavailable") }
    let focused = unsafeDowncast(raw, to: AXUIElement.self)
    let indices = itemElements.indices.filter { CFEqual(itemElements[$0], focused) }
    guard indices.count == 1 else { return unknown("focus_not_unique_in_tree") }
    guard case .value(let focusedRaw) = geometryAXField(focused, kAXFocusedAttribute),
          (focusedRaw as? Bool) == true else { return unknown("focus_not_confirmed") }
    if let reason = composerSettableFailure(required: requireValueSettable, check: {
        var settable = DarwinBoolean(false)
        let status = AXUIElementIsAttributeSettable(focused, kAXValueAttribute as CFString, &settable)
        return (status == .success, settable.boolValue)
    }) { return unknown(reason) }
    guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return unknown("deadline") }
    guard let finalWindow = codexWindow(pid: pid), CFEqual(window, finalWindow) else { return unknown("window_changed") }
    guard case .value(let finalFocusRaw) = geometryAXField(app, kAXFocusedUIElementAttribute),
          CFGetTypeID(finalFocusRaw) == AXUIElementGetTypeID(),
          CFEqual(focused, unsafeDowncast(finalFocusRaw, to: AXUIElement.self)) else { return unknown("focus_changed") }
    if let reason = focusedComposerFallbackReason(items, focusedIndex: indices[0], editable: true, sameWindow: true) {
        guard allowFocusedDescendant, reason == "composer_not_focused" else { return unknown(reason) }
        // The fallback established a unique labeled composer and no dictation
        // markers in the complete tree; verify that composer is enabled too.
        let candidates = items.indices.filter { index in
            [kAXTextAreaRole as String, kAXTextFieldRole as String].contains(items[index].role) &&
            isCodexComposerLabel(items[index].labels)
        }
        guard candidates.count == 1, items[candidates[0]].enabled != false else { return unknown("composer_not_focused") }
        let roleOf: (AXUIElement) -> String? = { element in
            guard case .value(let raw) = geometryAXField(element, kAXRoleAttribute) else { return nil }
            return raw as? String
        }
        let parentOf: (AXUIElement) -> AXUIElement? = { element in
            guard case .value(let raw) = geometryAXField(element, kAXParentAttribute),
                  CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
            return unsafeDowncast(raw, to: AXUIElement.self)
        }
        if let ancestry = composerFocusAncestryReason(focused: focused, composer: itemElements[candidates[0]],
                same: { CFEqual($0, $1) },
                role: roleOf, hidden: { geometryHidden($0) }, parent: parentOf,
                shouldContinue: { ProcessInfo.processInfo.systemUptime < commandDeadline }, limit: itemElements.count) {
            let focusRole = items[indices[0]].role
            let category = focusRole == kAXTextAreaRole as String ? "text_area" :
                focusRole == kAXTextFieldRole as String ? "text_field" : focusRole == "AXWebArea" ? "web_area" : "other"
            let relation = composerFocusRelation(focused: focused, composer: itemElements[candidates[0]],
                same: { CFEqual($0, $1) }, role: roleOf, parent: parentOf,
                shouldContinue: { ProcessInfo.processInfo.systemUptime < commandDeadline })
            var result = unknown(ancestry)
            result["diagnostic"] = ["focus_role": category, "focus_relation": relation]
            return result
        }
        // The focus and window must still be the ones whose ancestry we read.
        guard let currentWindow = codexWindow(pid: pid), CFEqual(window, currentWindow) else { return unknown("window_changed") }
        guard let currentFocus = codexFocusedElement(pid: pid), CFEqual(focused, currentFocus) else { return unknown("focus_changed") }
    }
    return ["ok": true, "state": "idle", "phase": "idle"]
}

func codexComposerStateWithRetry(pid: pid_t, window: AXUIElement, requireValueSettable: Bool = true, allowFocusedDescendant: Bool = false) -> [String: Any] {
    let first = codexComposerState(pid: pid, requireValueSettable: requireValueSettable, allowFocusedDescendant: allowFocusedDescendant)
    let reason = first["reason"] as? String
    let retryable = first["state"] as? String == "unknown" || reason == "scan_incomplete" || reason == "observation_failed"
    guard retryable, ProcessInfo.processInfo.systemUptime + 0.3 < commandDeadline else { return first }
    Thread.sleep(forTimeInterval: 0.1)
    guard let current = codexWindow(pid: pid), CFEqual(window, current),
          ProcessInfo.processInfo.systemUptime < commandDeadline else { return first }
    return codexComposerState(pid: pid, requireValueSettable: requireValueSettable, allowFocusedDescendant: allowFocusedDescendant)
}

private struct GeometryAXButton {
    let element: AXUIElement
    let frame: CGRect
    let enabled: Bool
    let labels: Set<String>
}

// A button with an unavailable mandatory property cannot be skipped: it could
// have been a competing target. Preserve only labels needed for this action.
private func geometryButtonSnapshot(_ element: AXUIElement) -> GeometryAXButton? {
    guard case .value(let roleRaw) = geometryAXField(element, kAXRoleAttribute),
          (roleRaw as? String) == kAXButtonRole as String,
          geometryHidden(element) == false,
          case .value(let enabledRaw) = geometryAXField(element, kAXEnabledAttribute),
          let enabled = enabledRaw as? Bool,
          case .value(let positionRaw) = geometryAXField(element, kAXPositionAttribute),
          case .value(let sizeRaw) = geometryAXField(element, kAXSizeAttribute),
          CFGetTypeID(positionRaw) == AXValueGetTypeID(),
          CFGetTypeID(sizeRaw) == AXValueGetTypeID() else { return nil }
    var position = CGPoint.zero, size = CGSize.zero
    guard AXValueGetValue(unsafeDowncast(positionRaw, to: AXValue.self), .cgPoint, &position),
          AXValueGetValue(unsafeDowncast(sizeRaw, to: AXValue.self), .cgSize, &size),
          position.x.isFinite, position.y.isFinite, size.width.isFinite, size.height.isFinite,
          size.width > 0, size.height > 0 else { return nil }
    var labels = Set<String>()
    for attribute in [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXIdentifierAttribute, "AXPlaceholderValue"] {
        switch geometryAXField(element, attribute) {
        case .absent: continue
        case .failed: return nil
        case .value(let raw):
            guard let label = raw as? String else { return nil }
            labels.insert(label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
        }
    }
    return GeometryAXButton(element: element, frame: CGRect(origin: position, size: size), enabled: enabled, labels: labels)
}

// Geometry is a last resort, only for a recording started by this plugin and
// with the active window's unique Cancel control anchoring the same row.
func pressGeometricDictationSend(_ elements: [AXUIElement], pid: pid_t, recorderGuard: () -> Bool = { true }) -> [String: Any] {
    let failure: [String: Any] = ["ok": false, "error": "Не удалось однозначно найти кнопку диктовки"]
    guard let window = elements.first, let windowFrame = axFrame(window) else { return failure }
    // Re-scan and reject transient AX failures or a truncated tree. A missing
    // children attribute is normal for leaves, but an IPC error is not.
    guard let visible = scanCompleteVisibleTree(root: window, limit: 2500,
            shouldContinue: { ProcessInfo.processInfo.systemUptime < commandDeadline },
            isHidden: { geometryHidden($0) },
            children: { item -> [AXUIElement]? in
        var raw: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(item, kAXChildrenAttribute as CFString, &raw)
        if status == .success {
            return raw as? [AXUIElement]
        }
        return status == .noValue || status == .attributeUnsupported ? [] : nil
    }) else { return failure }
    var buttons: [GeometryAXButton] = []
    for item in visible {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              case .value(let roleRaw) = geometryAXField(item, kAXRoleAttribute),
              let role = roleRaw as? String else { return failure }
        guard role == kAXButtonRole as String else { continue }
        guard let button = geometryButtonSnapshot(item) else { return failure }
        if !buttons.contains(where: { CFEqual($0.element, item) }) { buttons.append(button) }
    }
    let cancelLabels = Set(["cancel dictation", "отменить диктовку"])
    let stopLabels = Set(finishDictation)
    let sendLabels = Set(["send", "отправить"] + submitDictation)
    let cancels = buttons.filter { $0.enabled && !cancelLabels.isDisjoint(with: $0.labels) }
    let stops = buttons.filter { $0.enabled && !stopLabels.isDisjoint(with: $0.labels) }
    guard cancels.count == 1, stops.count == 1 else { return failure }
    let cancel = cancels[0]
    let candidates = buttons.filter(\.enabled)
    guard let (leftIndex, sendIndex) = selectDictationGeometry(window: windowFrame, cancel: cancel.frame,
                                                                buttons: candidates.map(\.frame)),
          let current = codexWindow(pid: pid), CFEqual(window, current),
          axFrame(current) == windowFrame,
          CFEqual(stops[0].element, candidates[leftIndex].element),
          let freshCancel = geometryButtonSnapshot(cancel.element), freshCancel.enabled,
          freshCancel.frame == cancel.frame, !cancelLabels.isDisjoint(with: freshCancel.labels),
          let freshStop = geometryButtonSnapshot(candidates[leftIndex].element), freshStop.enabled,
          freshStop.frame == candidates[leftIndex].frame, !stopLabels.isDisjoint(with: freshStop.labels),
          let freshSend = geometryButtonSnapshot(candidates[sendIndex].element), freshSend.enabled,
          freshSend.frame == candidates[sendIndex].frame, !sendLabels.isDisjoint(with: freshSend.labels),
          let finalWindow = codexWindow(pid: pid), CFEqual(window, finalWindow), recorderGuard() else { return failure }
    let send = candidates[sendIndex].element
    return pressCodex(send, pid: pid) ? ["ok": true, "via": "dictation-geometry"] :
        ["ok": false, "error": "Не удалось отправить диктовку"]
}

// Some Codex composers label their dictation send button simply "Send". Only
// accept it within the nearest shared container of the unique stop and cancel
// controls; a generic Send elsewhere in the window is not sufficient.
func pressGenericDictationSend(_ elements: [AXUIElement], pid: pid_t, recorderGuard: () -> Bool = { true }) -> [String: Any] {
    let failure: [String: Any] = ["ok": false, "error": "Не удалось однозначно найти кнопку диктовки"]
    let exactLabels = Set(submitDictation)
    if elements.contains(where: { !exactLabels.isDisjoint(with: elementLabels($0)) }) { return failure }
    func activeButtons(_ items: [AXUIElement], labels: [String]) -> [AXUIElement] {
        codexButtons(items, labels: labels).filter {
            (axValue($0, kAXRoleAttribute) as? String) == kAXButtonRole as String &&
            (axValue($0, kAXEnabledAttribute) as? Bool) == true &&
            (axValue($0, "AXHidden") as? Bool) != true
        }
    }
    let stop = activeButtons(elements, labels: ["stop dictation", "остановить диктовку"])
    let cancel = activeButtons(elements, labels: ["cancel dictation", "отменить диктовку"])
    guard stop.count == 1, cancel.count == 1, !CFEqual(stop[0], cancel[0]),
          let originalWindow = elements.first else { return failure }
    var parent = stop[0]
    for _ in 0..<12 {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              let raw = axValue(parent, kAXParentAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
        parent = unsafeDowncast(raw, to: AXUIElement.self)
        let role = axValue(parent, kAXRoleAttribute) as? String ?? ""
        if role == kAXWindowRole as String || role == "AXWebArea" { break }
        var queue = [parent], visible: [AXUIElement] = [], index = 0
        while index < queue.count && index < 300 && ProcessInfo.processInfo.systemUptime < commandDeadline {
            let item = queue[index]; index += 1
            if axValue(item, "AXHidden") as? Bool == true { continue }
            visible.append(item)
            if let children = axValue(item, kAXChildrenAttribute) as? [AXUIElement] { queue.append(contentsOf: children) }
        }
        guard index == queue.count && ProcessInfo.processInfo.systemUptime < commandDeadline else { return failure }
        if !visible.contains(where: { CFEqual($0, cancel[0]) }) { continue }
        let matches = activeButtons(visible, labels: ["send", "отправить"])
        guard matches.count == 1,
              let currentWindow = codexWindow(pid: pid), CFEqual(originalWindow, currentWindow),
              (axValue(stop[0], kAXEnabledAttribute) as? Bool) == true,
              (axValue(cancel[0], kAXEnabledAttribute) as? Bool) == true,
              (axValue(matches[0], kAXEnabledAttribute) as? Bool) == true,
              (axValue(matches[0], "AXHidden") as? Bool) != true, recorderGuard() else { return failure }
        return pressCodex(matches[0], pid: pid) ? ["ok": true, "via": "dictation"] : ["ok": false, "error": "Не удалось отправить диктовку"]
    }
    return failure
}

// Recording can replace the composer. In that case use only one exact, enabled
// dictation button in the focused window; never fall back to a generic Send.
func pressWindowDictationButton(_ elements: [AXUIElement], labels: [String], pid: pid_t, via: String, recording: Bool = false, recorderGuard: () -> Bool = { true }) -> [String: Any] {
    let matches = codexButtons(elements, labels: labels).filter {
        (axValue($0, kAXRoleAttribute) as? String) == kAXButtonRole as String &&
        (axValue($0, kAXEnabledAttribute) as? Bool) == true &&
        (axValue($0, "AXHidden") as? Bool) != true
    }
    if matches.isEmpty && via == "dictation" {
        let result = pressGenericDictationSend(elements, pid: pid, recorderGuard: recorderGuard)
        // Never repeat a press: only an unambiguous no-action error may fall back.
        if recording && (result["error"] as? String) == "Не удалось однозначно найти кнопку диктовки" {
            return pressGeometricDictationSend(elements, pid: pid, recorderGuard: recorderGuard)
        }
        return result
    }
    guard matches.count == 1 else {
        var result: [String: Any] = ["ok": false, "error": "Не удалось однозначно найти кнопку диктовки"]
        if via == "dictation-cancel" { result["reason"] = matches.isEmpty ? "cancel_target_not_found" : "cancel_target_multiple" }
        return result
    }
    guard let originalWindow = elements.first, let currentWindow = codexWindow(pid: pid),
          CFEqual(originalWindow, currentWindow),
          (axValue(matches[0], kAXEnabledAttribute) as? Bool) == true, recorderGuard() else {
        var result: [String: Any] = ["ok": false, "error": "Окно Codex изменилось или кнопка диктовки недоступна"]
        if via == "dictation-cancel" { result["reason"] = "cancel_target_unavailable_or_window_changed" }
        return result
    }
    if pressCodex(matches[0], pid: pid) { return ["ok": true, "via": via] }
    var result: [String: Any] = ["ok": false, "error": "Не удалось нажать кнопку диктовки"]
    if via == "dictation-cancel" { result["reason"] = "cancel_press_failed" }
    return result
}

// This scan returns only fixed categories; AX labels are used transiently for
// comparison and are never included in the response or logs.
func cancelTreeSnapshot(pid: pid_t, window: AXUIElement) -> (elements: [AXUIElement]?, diagnostic: [String: String]) {
    var queue = [window], elements: [AXUIElement] = [], index = 0
    var web = false, button = false, hasLabel = false, exactCancel = false, enabledCancel = false
    var cancelEnabledUnknown = false
    let deadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + 1.4)
    let wanted = Set(cancelDictation)
    func snapshot(_ status: String, issue: String? = nil) -> (elements: [AXUIElement]?, diagnostic: [String: String]) {
        let complete = status == "complete"
        func presence(_ seen: Bool) -> String { seen ? "yes" : (complete ? "no" : "unknown") }
        let enabled = enabledCancel ? "yes" : (complete && exactCancel && !cancelEnabledUnknown ? "no" : "unknown")
        var diagnostic = ["tree_scan": status, "web_area": presence(web),
                "button": presence(button), "button_label": presence(hasLabel),
                "cancel_label": presence(exactCancel), "cancel_enabled": enabled]
        if let issue { diagnostic["scan_issue"] = issue }
        return (complete ? elements : nil, diagnostic)
    }
    while index < queue.count {
        guard ProcessInfo.processInfo.systemUptime < deadline else { return snapshot("timeout") }
        guard index < 2500 else { return snapshot("limit") }
        let item = queue[index]; index += 1
        guard let hidden = geometryHidden(item) else { return snapshot("incomplete", issue: "hidden") }
        if hidden { continue }
        elements.append(item)
        guard case .value(let rawRole) = geometryAXField(item, kAXRoleAttribute), let role = rawRole as? String else { return snapshot("incomplete", issue: "role") }
        if role == "AXWebArea" { web = true }
        if role == kAXButtonRole as String {
            button = true
            var matches = false
            for attribute in [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXIdentifierAttribute, "AXPlaceholderValue"] {
                switch geometryAXField(item, attribute) {
                case .absent: break
                case .failed: return snapshot("incomplete", issue: "button_label")
                case .value(let raw):
                    guard let label = raw as? String else { return snapshot("incomplete", issue: "button_label") }
                    let normalized = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if !normalized.isEmpty { hasLabel = true }
                    if wanted.contains(normalized) { matches = true }
                }
            }
            if matches {
                exactCancel = true
                switch geometryAXField(item, kAXEnabledAttribute) {
                case .value(let raw):
                    if let enabled = raw as? Bool { if enabled { enabledCancel = true } }
                    else { cancelEnabledUnknown = true }
                case .absent, .failed: cancelEnabledUnknown = true
                }
            }
        }
        switch geometryAXField(item, kAXChildrenAttribute) {
        case .absent: break
        case .failed: return snapshot("incomplete", issue: "children")
        case .value(let raw):
            guard let children = raw as? [AXUIElement] else { return snapshot("incomplete", issue: "children") }
            queue.append(contentsOf: children)
        }
    }
    guard ProcessInfo.processInfo.systemUptime < deadline else { return snapshot("timeout") }
    guard let current = codexWindow(pid: pid), CFEqual(window, current) else { return snapshot("window_changed") }
    return snapshot("complete")
}

// Only cancel a uniquely identified dictation control.
// The user's existing draft must never be selected or changed by this action.
func codexCancelDictation(pid: pid_t, window: AXUIElement) -> [String: Any] {
    let snapshot = cancelTreeSnapshot(pid: pid, window: window)
    guard let elements = snapshot.elements else {
        return ["ok": false, "error": "Codex недоступен или изменился фокус", "reason": "cancel_scan_unavailable", "diagnostic": snapshot.diagnostic]
    }
    var result = pressWindowDictationButton(elements, labels: cancelDictation, pid: pid, via: "dictation-cancel")
    result["diagnostic"] = snapshot.diagnostic
    return result
}

func codexSubmit(pid: pid_t, recording: Bool = false) -> [String: Any] {
    guard let elements = codexElements(pid: pid) else { return ["ok": false, "error": "Codex недоступен или изменился фокус"] }
    // During recording never fall through to an ordinary composer Send: that
    // could submit an unrelated pre-existing draft if the state changed.
    if recording { return pressWindowDictationButton(elements, labels: submitDictation, pid: pid, via: "dictation", recording: true) }
    let editors = codexComposerEditors(elements)
    if editors.isEmpty { return pressWindowDictationButton(elements, labels: submitDictation, pid: pid, via: "dictation", recording: recording) }
    guard editors.count == 1 else { return ["ok": false, "error": "Не удалось найти поле ввода чата"] }
    var parent = editors[0]
    let deadline = ProcessInfo.processInfo.systemUptime + 1.5
    for _ in 0..<12 {
        guard ProcessInfo.processInfo.systemUptime < deadline, let raw = axValue(parent, kAXParentAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
        parent = unsafeDowncast(raw, to: AXUIElement.self)
        let role = axValue(parent, kAXRoleAttribute) as? String ?? ""
        if role == kAXWindowRole as String || role == "AXWebArea" { break }
        var queue = [parent], index = 0
        while index < queue.count && index < 300 && ProcessInfo.processInfo.systemUptime < deadline {
            let item = queue[index]; index += 1
            if let children = axValue(item, kAXChildrenAttribute) as? [AXUIElement] { queue.append(contentsOf: children) }
        }
        guard index == queue.count && ProcessInfo.processInfo.systemUptime < deadline else { break }
        // Codex owns the complete stop -> transcribe -> send sequence. Press its
        // dedicated composer button once instead of racing the transcription.
        let dictationMatches = codexButtons(queue, labels: submitDictation).filter {
            (axValue($0, kAXRoleAttribute) as? String) == kAXButtonRole as String &&
            (axValue($0, kAXEnabledAttribute) as? Bool) == true &&
            (axValue($0, "AXHidden") as? Bool) != true
        }
        if dictationMatches.count == 1 {
            guard (axValue(dictationMatches[0], kAXEnabledAttribute) as? Bool) == true else {
                return ["ok": false, "error": "Кнопка отправки диктовки недоступна"]
            }
            return pressCodex(dictationMatches[0], pid: pid) ? ["ok": true, "via": "dictation"] : ["ok": false, "error": "Не удалось отправить диктовку"]
        }
        if dictationMatches.count > 1 { break }
        let matches = codexButtons(queue, labels: submitLabels).filter {
            (axValue($0, kAXRoleAttribute) as? String) == kAXButtonRole as String &&
            (axValue($0, kAXEnabledAttribute) as? Bool) == true
        }
        if matches.count == 1 {
            // An idle microphone button can be absent in the current app. Only
            // positive evidence of ongoing dictation blocks the scoped send.
            let blockers = Set(finishDictation + cancelDictation + dictationProgress)
            if queue.contains(where: { !blockers.isDisjoint(with: elementLabels($0)) }) {
                return pressGenericDictationSend(elements, pid: pid)
            }
            guard (axValue(matches[0], kAXEnabledAttribute) as? Bool) == true else {
                return ["ok": false, "error": "Кнопка отправки недоступна"]
            }
            return pressCodex(matches[0], pid: pid) ? ["ok": true] : ["ok": false, "error": "Не удалось отправить сообщение"]
        }
        if matches.count > 1 { break }
    }
    return ["ok": false, "error": "Не удалось однозначно найти кнопку отправки чата"]
}

func openCodexLink(_ url: URL, pid: pid_t) -> [String: Any] {
    guard let front = liveFrontmost(), front.processIdentifier == pid, front.bundleIdentifier == codexBundle else {
        return ["ok": false, "error": "Codex больше не является активным приложением"]
    }
    let launch = Process()
    launch.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    launch.arguments = ["-b", codexBundle, url.absoluteString]
    do {
        try launch.run()
        return ["ok": true, "queued": true]
    } catch {
        return ["ok": false, "error": "Не удалось открыть чат Codex"]
    }
}

// Prefer Codex's native menu command, independent of the current keyboard layout.
// Labels are the English and Russian menu titles in the installed Codex build.
func newCodexStandaloneChat(pid: pid_t) -> [String: Any] {
    guard let front = liveFrontmost(), front.processIdentifier == pid, front.bundleIdentifier == codexBundle else {
        return ["ok": false, "error": "frontmost-app-changed"]
    }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.2)
    guard let rawMenuBar = axValue(app, kAXMenuBarAttribute), CFGetTypeID(rawMenuBar) == AXUIElementGetTypeID() else {
        return ["ok": false, "error": "codex-standalone-menu-unavailable"]
    }
    let deadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + 1.4)
    let labels = Set(["new standalone chat", "новый отдельный чат"])
    var queue = [unsafeDowncast(rawMenuBar, to: AXUIElement.self)]
    var index = 0
    var matches: [AXUIElement] = []
    var truncated = false
    while index < queue.count && index < 500 && ProcessInfo.processInfo.systemUptime < deadline {
        let element = queue[index]
        index += 1
        if (axValue(element, kAXRoleAttribute) as? String) == kAXMenuItemRole as String,
           let title = axValue(element, kAXTitleAttribute) as? String,
           labels.contains(title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()),
           (axValue(element, kAXEnabledAttribute) as? Bool) == true {
            matches.append(element)
        }
        if let children = axValue(element, kAXChildrenAttribute) as? [AXUIElement] {
            let remaining = max(0, 500 - queue.count)
            if children.count > remaining { truncated = true }
            queue.append(contentsOf: children.prefix(remaining))
        }
    }
    guard !truncated, index == queue.count, ProcessInfo.processInfo.systemUptime < deadline, matches.count == 1 else {
        return ["ok": false, "error": "codex-standalone-menu-unavailable"]
    }
    guard let current = liveFrontmost(), current.processIdentifier == pid, current.bundleIdentifier == codexBundle else {
        return ["ok": false, "error": "frontmost-app-changed"]
    }
    guard AXUIElementPerformAction(matches[0], kAXPressAction as CFString) == .success else {
        // The action may have reached the app despite an IPC error: do not retry.
        return ["ok": false, "error": "codex-standalone-menu-press-failed"]
    }
    return ["ok": true]
}

func newCodexProjectChat(pid: pid_t, path: String, projectId: String) -> [String: Any] {
    let home = ProcessInfo.processInfo.environment["CODEX_HOME"]
        .map { URL(fileURLWithPath: $0, isDirectory: true) }
        ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".codex", isDirectory: true)
    var isDirectory: ObjCBool = false
    guard path.hasPrefix("/"), !projectId.isEmpty,
          FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory), isDirectory.boolValue,
          let bytes = try? Data(contentsOf: home.appendingPathComponent(".codex-global-state.json")),
          let state = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any],
          let projects = state["local-projects"] as? [String: [String: Any]],
          let project = projects[projectId], project["id"] as? String == projectId,
          let roots = project["rootPaths"] as? [String],
          roots.contains(where: { URL(fileURLWithPath: $0).standardizedFileURL.path == URL(fileURLWithPath: path).standardizedFileURL.path }) else {
        return ["ok": false, "error": "Папка выбранного проекта недоступна или изменилась"]
    }
    var link = URLComponents()
    link.scheme = "codex"
    link.host = "threads"
    link.path = "/new"
    link.queryItems = [URLQueryItem(name: "path", value: path), URLQueryItem(name: "projectId", value: projectId)]
    link.percentEncodedQuery = link.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    guard let url = link.url else { return ["ok": false, "error": "Не удалось подготовить ссылку нового чата"] }
    return openCodexLink(url, pid: pid)
}

@discardableResult func closeSwitcher(cancel: Bool = false) -> Bool {
    eventLock.lock()
    defer { eventLock.unlock() }
    guard switcherOpen else { return false }
    switcherTimer?.cancel()
    switcherTimer = nil
    if cancel { tap(53, flags: .maskCommand) }
    key(55, down: false)
    switcherOpen = false
    return true
}

// A stop control must share a bounded accessible ancestor with the focused
// composer. Never infer its identity from a same-named control elsewhere.
private func hasComposerPrimaryClasses(_ element: AXUIElement) -> Bool {
    guard case .value(let raw) = geometryAXField(element, "AXDOMClassList") else { return false }
    let classes = (raw as? [String]) ?? (raw as? String)?.components(separatedBy: .whitespacesAndNewlines) ?? []
    return classes.contains("size-token-button-composer") && classes.contains("bg-composer-primary")
}

private func scopedComposerStop(_ focused: AXUIElement, pid: pid_t, window: AXUIElement, expectedFocus: AXUIElement? = nil) -> (element: AXUIElement?, reason: String) {
    let labels = Set(["stop", "остановить"])
    var ancestor = focused
    for _ in 0..<12 {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return (nil, "stop_deadline") }
        guard case .value(let parentRaw) = geometryAXField(ancestor, kAXParentAttribute),
              CFGetTypeID(parentRaw) == AXUIElementGetTypeID() else { return (nil, "stop_ancestor_missing") }
        ancestor = unsafeDowncast(parentRaw, to: AXUIElement.self)
        guard case .value(let roleRaw) = geometryAXField(ancestor, kAXRoleAttribute),
              let role = roleRaw as? String else { return (nil, "stop_ancestor_role") }
        guard role != kAXWindowRole as String, role != "AXWebArea" else { return (nil, "stop_scope_boundary") }
        guard let descendants = scanCompleteVisibleTree(root: ancestor, limit: 500,
                shouldContinue: { ProcessInfo.processInfo.systemUptime < commandDeadline },
                isHidden: { geometryHidden($0) },
                children: { item -> [AXUIElement]? in
            switch geometryAXField(item, kAXChildrenAttribute) {
            case .absent: return []
            case .failed: return nil
            case .value(let raw): return raw as? [AXUIElement]
            }
        }) else { return (nil, "stop_tree_incomplete") }
        var matches: [AXUIElement] = []
        for item in descendants {
            guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return (nil, "stop_deadline") }
            guard case .value(let itemRoleRaw) = geometryAXField(item, kAXRoleAttribute),
                  let itemRole = itemRoleRaw as? String else { return (nil, "stop_node_role") }
            guard itemRole == kAXButtonRole as String else { continue }
            guard let observation = composerObservation(item) else { return (nil, "stop_node_observation") }
            if !labels.isDisjoint(with: observation.labels), !matches.contains(where: { CFEqual($0, item) }) {
                matches.append(item)
            }
        }
        if matches.count > 1 { return (nil, "stop_ambiguous") }
        if let stop = matches.first {
            guard case .value(let enabledRaw) = geometryAXField(stop, kAXEnabledAttribute),
                  (enabledRaw as? Bool) == true else { return (nil, "stop_disabled") }
            guard hasComposerPrimaryClasses(stop) else { return (nil, "stop_classes_missing") }
            guard let currentWindow = codexWindow(pid: pid), CFEqual(window, currentWindow) else { return (nil, "stop_window_changed") }
            guard let currentFocus = codexFocusedElement(pid: pid), CFEqual(expectedFocus ?? focused, currentFocus) else { return (nil, "stop_focus_changed") }
            return (stop, "found")
        }
    }
    return (nil, "stop_not_found")
}

// Chromium exposes HTML dialogs as AXGroup/AXApplicationDialog. Do not move
// focus or send a queued message when a visible modal surface is present or
// its state cannot be read.
private func recoveryModalState(_ element: AXUIElement, role: String) -> Bool? {
    if ["AXSheet", "AXDialog", "AXSystemDialog", "AXApplicationDialog", "AXApplicationAlertDialog", "AXAlertDialog", "AXMenu", "AXPopover"].contains(role) { return true }
    guard ["AXWindow", "AXGroup", "AXWebArea"].contains(role) else { return false }
    switch geometryAXField(element, kAXSubroleAttribute) {
    case .absent: break
    case .failed: return nil
    case .value(let raw):
        guard let subrole = raw as? String else { return nil }
        if ["AXApplicationDialog", "AXApplicationAlertDialog", "AXAlertDialog", "AXSystemDialog", "AXDialog", "AXSheet", "AXPopover"].contains(subrole) { return true }
    }
    switch geometryAXField(element, "AXModal") {
    case .absent: break
    case .failed: return nil
    case .value(let raw):
        guard let modal = raw as? Bool else { return nil }
        if modal { return true }
    }
    if role == kAXWindowRole as String {
        switch geometryAXField(element, "AXSheets") {
        case .absent: break
        case .failed: return nil
        case .value(let raw):
            guard let sheets = raw as? [AXUIElement] else { return nil }
            if !sheets.isEmpty { return true }
        }
    }
    return false
}

private func webAreaRecoveryCandidate(_ items: [ComposerStateObservation], modal: Bool?) -> (index: Int?, reason: String) {
    guard let modal else { return (nil, "recover_modal_unknown") }
    guard !modal else { return (nil, "recover_modal_present") }
    let candidates = items.indices.filter {
        [kAXTextAreaRole as String, kAXTextFieldRole as String].contains(items[$0].role) &&
        isCodexComposerLabel(items[$0].labels)
    }
    guard !candidates.isEmpty else { return (nil, "recover_composer_missing") }
    guard candidates.count == 1 else { return (nil, "recover_composer_ambiguous") }
    let index = candidates[0]
    guard items[index].enabled == true else { return (nil, "recover_composer_unavailable") }
    if let reason = focusedComposerFallbackReason(items, focusedIndex: index, editable: true, sameWindow: true) {
        return (nil, reason == "recording_marker_present" ? "recover_recording_active" : "recover_composer_unavailable")
    }
    return (index, "found")
}

private func webAreaComposerSnapshot(pid: pid_t, window: AXUIElement, webArea: AXUIElement,
                                     expectedFocus: AXUIElement) -> (element: AXUIElement?, reason: String) {
    guard let currentWindow = codexWindow(pid: pid), CFEqual(window, currentWindow),
          let currentFocus = codexFocusedElement(pid: pid), CFEqual(expectedFocus, currentFocus),
          case .value(let focusState) = geometryAXField(expectedFocus, kAXFocusedAttribute),
          (focusState as? Bool) == true,
          case .value(let webRole) = geometryAXField(webArea, kAXRoleAttribute),
          (webRole as? String) == "AXWebArea" else { return (nil, "recover_focus_changed") }
    let readChildren: (AXUIElement) -> [AXUIElement]? = { item in
        switch geometryAXField(item, kAXChildrenAttribute) {
        case .absent: return []
        case .failed: return nil
        case .value(let raw): return raw as? [AXUIElement]
        }
    }
    guard let visible = scanCompleteVisibleTree(root: window, limit: 2500,
            shouldContinue: { ProcessInfo.processInfo.systemUptime < commandDeadline },
            isHidden: { geometryHidden($0) }, children: readChildren) else { return (nil, "recover_tree_incomplete") }
    var elements: [AXUIElement] = [], items: [ComposerStateObservation] = [], seen: [CFHashCode: [AXUIElement]] = [:]
    for element in visible {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return (nil, "recover_deadline") }
        let hash = CFHash(element)
        if seen[hash]?.contains(where: { CFEqual($0, element) }) == true { continue }
        seen[hash, default: []].append(element)
        guard let observation = composerObservation(element) else { return (nil, "recover_observation_failed") }
        guard let modal = recoveryModalState(element, role: observation.role) else { return (nil, "recover_modal_unknown") }
        if modal { return (nil, "recover_modal_present") }
        elements.append(element); items.append(observation)
    }
    guard elements.contains(where: { CFEqual($0, webArea) }) else { return (nil, "recover_webarea_missing") }
    let selection = webAreaRecoveryCandidate(items, modal: false)
    guard let index = selection.index else { return (nil, selection.reason) }
    let editor = elements[index]
    guard let webDescendants = scanCompleteVisibleTree(root: webArea, limit: 2500,
            shouldContinue: { ProcessInfo.processInfo.systemUptime < commandDeadline },
            isHidden: { geometryHidden($0) }, children: readChildren),
          webDescendants.contains(where: { CFEqual($0, editor) }) else { return (nil, "recover_editor_unrelated") }
    guard let finalWindow = codexWindow(pid: pid), CFEqual(window, finalWindow),
          let finalFocus = codexFocusedElement(pid: pid), CFEqual(expectedFocus, finalFocus) else { return (nil, "recover_focus_changed") }
    return (editor, "found")
}

// This is the user's first/next queued follow-up gesture only after the same
// focused, empty composer has been confirmed alongside its own Stop button.
private func canSteerQueuedFromComposer(value: String?, state: String?, scopedStops: Int, sameFocus: Bool) -> Bool {
    guard sameFocus, state == "idle", scopedStops == 1, let value else { return false }
    return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
}

// The Stop-button semantics below were verified against this exact Codex
// build. An app update must use the ordinary submit until reviewed again.
private func supportsQueuedSteerViaStop(bundleId: String?, version: String?, build: String?) -> Bool {
    return bundleId == "com.openai.codex" && version == "26.1103.60933" && build == "25894"
}

// Deliver existing validated shortcuts. For actions scoped to a particular
// Codex window, verify it again immediately before the key-down sequence.
private let browserModifierKeys: [CGKeyCode] = [54, 55, 56, 60, 58, 61, 59, 62, 63]
private let browserAllowedSequences: [[Int]] = [
    [55, 58, 123], [55, 58, 124], [55, 123], [55, 33],
    [59, 56, 48], [59, 48], [58, 56, 48], [58, 48], [56, 48], [48]
]

private func browserShortcutPressFlags(_ codes: [Int]) -> CGEventFlags? {
    guard browserAllowedSequences.contains(codes) else { return nil }
    var flags: CGEventFlags = []
    for code in codes.dropLast() {
        guard let flag = modifierFlag(CGKeyCode(code)) else { return nil }
        flags.insert(flag)
    }
    return flags
}

private func browserHasHeldModifiers(_ isDown: (CGKeyCode) -> Bool) -> Bool {
    browserModifierKeys.contains(where: isDown)
}

private func browserHardwareModifierFlags(_ isDown: (CGKeyCode) -> Bool) -> CGEventFlags {
    var flags: CGEventFlags = []
    for code in browserModifierKeys where isDown(code) {
        if let flag = modifierFlag(code) { flags.insert(flag) }
    }
    return flags
}

private func browserShortcutEventPlan(_ codes: [Int], hardwareBefore: Set<CGKeyCode>) -> [(down: Bool, flags: CGEventFlags)]? {
    guard let pressFlags = browserShortcutPressFlags(codes),
          !browserHasHeldModifiers({ hardwareBefore.contains($0) }) else { return nil }
    let releaseFlags = browserHardwareModifierFlags({ hardwareBefore.contains($0) })
    return [(true, pressFlags), (false, releaseFlags)]
}

// The remote must not send a synthetic modifier release while a user is
// physically holding a modifier. Use the hardware table for this check: the
// combined-session flags can also contain a stale flag from an older plugin.
func browserHotkeySequence(pid: pid_t, codes: [Int]) -> [String: Any] {
    guard browserShortcutPressFlags(codes) != nil, let current = liveFrontmost(), current.processIdentifier == pid,
          ["com.google.Chrome", "com.apple.Safari"].contains(current.bundleIdentifier ?? "") else {
        return ["ok": false, "error": "browser-changed-or-accessibility-required"]
    }
    // Snapshot before posting: the HID key-state table can reflect flags from
    // our own synthetic key-down, even without a physical modifier key-down.
    let hardwareBefore = Set(browserModifierKeys.filter { CGEventSource.keyState(.hidSystemState, key: $0) })
    guard let plan = browserShortcutEventPlan(codes, hardwareBefore: hardwareBefore) else {
        return ["ok": false, "error": "browser-modifier-held"]
    }
    guard let finalCode = codes.last, let finalApp = liveFrontmost(), finalApp.processIdentifier == pid,
          finalApp.bundleIdentifier == current.bundleIdentifier else {
        return ["ok": false, "error": "browser-changed-or-accessibility-required"]
    }
    // Do not re-read the HID table after key-down: macOS can report our own
    // synthetic Shift/Command there. Never post synthetic modifier-key ups.
    for event in plan { key(CGKeyCode(finalCode), down: event.down, flags: event.flags) }
    return ["ok": true]
}

func sendHotkeySequence(_ request: [String: Any], expectedWindow: AXUIElement? = nil, expectedFocusedElement: AXUIElement? = nil, expectedEmptyEditor: Bool = false, emptyEditorElement: AXUIElement? = nil, requireEditorFocus: Bool = false) -> [String: Any] {
    let presses = request["presses"] as? Int ?? 1
    guard AXIsProcessTrusted(), let pid = request["pid"] as? Int32,
          liveFrontmost()?.processIdentifier == pid,
          (1...2).contains(presses),
          let codes = request["codes"] as? [Int], !codes.isEmpty, codes.count <= 6,
          codes.allSatisfy({ (0..<128).contains($0) }), Set(codes).count == codes.count,
          codes.dropLast().allSatisfy({ modifierFlag(CGKeyCode($0)) != nil }) else {
        return ["ok": false, "error": "invalid-hotkey-or-app-changed"]
    }
    let letters: [Int: String] = [0:"a",1:"s",2:"d",3:"f",4:"h",5:"g",6:"z",7:"x",8:"c",9:"v",11:"b",12:"q",13:"w",14:"e",15:"r",16:"y",17:"t",31:"o",32:"u",34:"i",35:"p",37:"l",38:"j",40:"k",45:"n",46:"m"]
    let characters = request["characters"] as? String
    if request["characters"] != nil {
        guard let characters, let last = codes.last, let base = letters[last], !codes.contains(58), !codes.contains(61),
              characters == ((codes.contains(56) || codes.contains(60)) ? base.uppercased() : base) else {
            return ["ok": false, "error": "invalid-hotkey-characters"]
        }
    }
    if expectedFocusedElement != nil && expectedWindow == nil {
        return ["ok": false, "error": "Окно Codex не определено"]
    }
    for press in 0..<presses {
        if press > 0 {
            Thread.sleep(forTimeInterval: 0.08)
            guard liveFrontmost()?.processIdentifier == pid else { return ["ok": false, "error": "frontmost-app-changed"] }
        }
        if let expectedWindow {
            guard ProcessInfo.processInfo.systemUptime < commandDeadline,
                  let currentWindow = codexWindow(pid: pid), CFEqual(expectedWindow, currentWindow) else {
                return ["ok": false, "error": "Окно Codex изменилось"]
            }
        }
        if let expectedFocusedElement {
            guard ProcessInfo.processInfo.systemUptime < commandDeadline,
                  let currentFocusedElement = codexFocusedElement(pid: pid),
                  CFEqual(expectedFocusedElement, currentFocusedElement) else {
                return ["ok": false, "error": "Поле ввода Codex изменилось"]
            }
        }
        if expectedEmptyEditor {
            guard ProcessInfo.processInfo.systemUptime < commandDeadline,
                  let editor = emptyEditorElement ?? expectedFocusedElement,
                  case .value(let raw) = geometryAXField(editor, kAXValueAttribute),
                  let value = raw as? String,
                  value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return ["ok": false, "error": "Поле ввода Codex изменилось"]
            }
        }
        if requireEditorFocus {
            guard let editor = emptyEditorElement,
                  case .value(let raw) = geometryAXField(editor, kAXFocusedAttribute),
                  (raw as? Bool) == true else {
                return ["ok": false, "error": "Фокус поля Codex изменился"]
            }
        }
        guard ProcessInfo.processInfo.systemUptime < commandDeadline else {
            return ["ok": false, "error": "Истекло время ожидания сочетания клавиш"]
        }
        var flags: CGEventFlags = []
        for (index, value) in codes.enumerated() {
            let code = CGKeyCode(value)
            if let flag = modifierFlag(code) { flags.insert(flag) }
            key(code, down: true, flags: flags, characters: index == codes.count - 1 ? characters : nil)
        }
        for (index, value) in codes.enumerated().reversed() {
            let code = CGKeyCode(value)
            if let flag = modifierFlag(code) { flags.remove(flag) }
            key(code, down: false, flags: flags, characters: index == codes.count - 1 ? characters : nil)
        }
    }
    return ["ok": true]
}

// The caller supplies the regular submit shortcut and, only when the user's
// Codex settings make it applicable, the alternate queued-steer shortcut.
// Unknown or ambiguous UI states keep the existing regular-submit behavior.
private func codexSubmitOrSteer(_ request: [String: Any]) -> [String: Any] {
    func regular(_ reason: String, window: AXUIElement? = nil, focus: AXUIElement? = nil) -> [String: Any] {
        var result = sendHotkeySequence(request, expectedWindow: window, expectedFocusedElement: focus)
        if result["ok"] as? Bool == true { result["via"] = reason }
        return result
    }
    guard let alternate = request["alternateCodes"] as? [Int],
          [[55, 36], [59, 36], [55, 56, 36], [59, 56, 36]].contains(alternate),
          let pid = request["pid"] as? Int32, pid > 0,
          let app = NSRunningApplication(processIdentifier: pid), let bundleURL = app.bundleURL,
          let bundle = Bundle(url: bundleURL),
          supportsQueuedSteerViaStop(bundleId: app.bundleIdentifier,
                                     version: bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
                                     build: bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String),
          let window = codexWindow(pid: pid) else {
        return regular("submit")
    }
    // A fresh Chromium accessibility tree can initially expose no focus or
    // value. Prepare it once and retry, without slowing the known-text path.
    var prepared = false
    var focused = codexFocusedElement(pid: pid)
    if focused == nil {
        guard prepareCodexAccessibility(pid: pid, window: window) else {
            return ["ok": false, "error": "Окно Codex изменилось или недоступно"]
        }
        prepared = true
        focused = codexFocusedElement(pid: pid)
    }
    guard let initialFocus = focused else { return regular("submit-focus", window: window) }
    var focus = initialFocus
    func editorValue() -> String? {
        guard case .value(let raw) = geometryAXField(focus, kAXValueAttribute) else { return nil }
        return raw as? String
    }
    let initialFocusIsWebArea: Bool
    if case .value(let role) = geometryAXField(focus, kAXRoleAttribute), (role as? String) == "AXWebArea" {
        initialFocusIsWebArea = true
    } else {
        initialFocusIsWebArea = false
    }
    var initialValue = initialFocusIsWebArea ? nil : editorValue()
    if !initialFocusIsWebArea && initialValue == nil && !prepared {
        guard prepareCodexAccessibility(pid: pid, window: window),
              let currentFocus = codexFocusedElement(pid: pid), CFEqual(focus, currentFocus) else {
            return ["ok": false, "error": "Окно или поле ввода Codex изменилось"]
        }
        prepared = true
        initialValue = editorValue()
    }
    if !initialFocusIsWebArea {
        guard let initialValue else { return regular("submit-value", window: window, focus: focus) }
        guard initialValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return regular("submit", window: window, focus: focus)
        }
    }
    guard prepared || prepareCodexAccessibility(pid: pid, window: window) else {
        return ["ok": false, "error": "Окно Codex изменилось или недоступно"]
    }
    // WebArea cannot itself be the labeled editor. Its recovery snapshot
    // performs the full classification directly, avoiding two doomed scans.
    var state: [String: Any] = initialFocusIsWebArea
        ? ["ok": true, "state": "unknown", "reason": "composer_focus_unrelated", "diagnostic": ["focus_role": "web_area"]]
        : codexComposerStateWithRetry(pid: pid, window: window, requireValueSettable: false, allowFocusedDescendant: true)
    var editor = focus
    var recoveredWebArea: AXUIElement?
    if state["ok"] as? Bool == true, state["state"] as? String == "unknown",
       state["reason"] as? String == "composer_focus_unrelated",
       let diagnostic = state["diagnostic"] as? [String: String], diagnostic["focus_role"] == "web_area" {
        func recoveryError(_ reason: String) -> [String: Any] {
            return ["ok": false, "error": "Не удалось безопасно выбрать поле Codex", "reason": reason]
        }
        let webArea = focus
        let snapshot = webAreaComposerSnapshot(pid: pid, window: window, webArea: webArea, expectedFocus: focus)
        guard let composer = snapshot.element else {
            if snapshot.reason == "recover_recording_active" {
                return regular("submit-state", window: window, focus: focus)
            }
            return recoveryError(snapshot.reason)
        }
        guard case .value(let raw) = geometryAXField(composer, kAXValueAttribute), let value = raw as? String else {
            return recoveryError("recover_value_unavailable")
        }
        // If a draft appeared, preserve the normal submit route and never
        // treat it as a queued-message gesture.
        guard value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return regular("submit", window: window, focus: focus)
        }
        let alreadyFocused: Bool
        if case .value(let raw) = geometryAXField(composer, kAXFocusedAttribute), let current = raw as? Bool {
            alreadyFocused = current
        } else {
            alreadyFocused = false
        }
        if !alreadyFocused {
            var settable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(composer, kAXFocusedAttribute as CFString, &settable) == .success,
                  settable.boolValue,
                  let currentWindow = codexWindow(pid: pid), CFEqual(window, currentWindow),
                  let currentFocus = codexFocusedElement(pid: pid), CFEqual(focus, currentFocus) else {
                return recoveryError("recover_focus_unavailable")
            }
            guard AXUIElementSetAttributeValue(composer, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success,
                  let currentFocus = codexFocusedElement(pid: pid),
                  (CFEqual(composer, currentFocus) || CFEqual(webArea, currentFocus)),
                  case .value(let focusedRaw) = geometryAXField(composer, kAXFocusedAttribute),
                  (focusedRaw as? Bool) == true else { return recoveryError("recover_focus_unconfirmed") }
            focus = currentFocus
        }
        // Repeat the full snapshot after potential focus change, including
        // modal and dictation checks, and reject any different composer.
        let confirmed = webAreaComposerSnapshot(pid: pid, window: window, webArea: webArea, expectedFocus: focus)
        guard let currentComposer = confirmed.element, CFEqual(composer, currentComposer) else {
            return recoveryError(confirmed.element == nil ? confirmed.reason : "recover_composer_changed")
        }
        guard case .value(let focusedRaw) = geometryAXField(composer, kAXFocusedAttribute),
              (focusedRaw as? Bool) == true else { return recoveryError("recover_focus_unconfirmed") }
        editor = composer
        recoveredWebArea = webArea
        state = ["ok": true, "state": "idle"]
    }
    guard state["ok"] as? Bool == true, state["state"] as? String == "idle" else {
        var result = regular("submit-state", window: window, focus: focus)
        // Log only fixed diagnostic codes, never labels or editor content.
        let reasons = Set(["window_unavailable", "scan_incomplete", "observation_failed", "focus_unavailable",
                           "focus_not_unique_in_tree", "focus_not_confirmed", "value_not_settable", "settable_query_failed",
                           "window_changed", "focus_changed", "deadline", "recording_marker_present", "composer_not_found",
                           "multiple_composers", "composer_not_focused", "composer_disabled", "composer_focus_deadline",
                           "composer_focus_cycle", "composer_focus_role_unknown", "composer_focus_unrelated", "composer_focus_interactive",
                           "composer_focus_other_field", "composer_focus_hidden_unknown", "composer_focus_hidden",
                           "composer_focus_parent_missing", "composer_focus_depth"])
        if let reason = state["reason"] as? String, reasons.contains(reason) { result["reason"] = reason }
        else if state["state"] as? String == "recording" { result["reason"] = "recording_active" }
        if let diagnostic = state["diagnostic"] as? [String: String] {
            var safe: [String: String] = [:]
            if let role = diagnostic["focus_role"], ["text_area", "text_field", "web_area", "other"].contains(role) { safe["focus_role"] = role }
            if let relation = diagnostic["focus_relation"], ["descendant", "ancestor", "unrelated", "unknown"].contains(relation) { safe["focus_relation"] = relation }
            if !safe.isEmpty { result["diagnostic"] = safe }
        }
        return result
    }
    let stopLookup = scopedComposerStop(editor, pid: pid, window: window, expectedFocus: focus)
    guard let stop = stopLookup.element else {
        var result = regular("submit-stop", window: window, focus: focus)
        result["reason"] = stopLookup.reason
        return result
    }
    guard ProcessInfo.processInfo.systemUptime < commandDeadline,
          let currentWindow = codexWindow(pid: pid), CFEqual(window, currentWindow),
          let currentFocus = codexFocusedElement(pid: pid), CFEqual(focus, currentFocus),
          case .value(let finalValueRaw) = geometryAXField(editor, kAXValueAttribute),
          let finalValue = finalValueRaw as? String,
          canSteerQueuedFromComposer(value: finalValue, state: state["state"] as? String, scopedStops: 1, sameFocus: true),
          geometryHidden(stop) == false,
          case .value(let stopEnabledRaw) = geometryAXField(stop, kAXEnabledAttribute),
          (stopEnabledRaw as? Bool) == true,
          hasComposerPrimaryClasses(stop),
          let stopObservation = composerObservation(stop), stopObservation.role == kAXButtonRole as String,
          !Set(["stop", "остановить"]).isDisjoint(with: stopObservation.labels),
          let finalStop = scopedComposerStop(editor, pid: pid, window: window, expectedFocus: focus).element, CFEqual(stop, finalStop) else {
        return ["ok": false, "error": "Окно или поле ввода Codex изменилось"]
    }
    if let webArea = recoveredWebArea {
        let finalSnapshot = webAreaComposerSnapshot(pid: pid, window: window, webArea: webArea, expectedFocus: focus)
        guard let finalEditor = finalSnapshot.element, CFEqual(editor, finalEditor) else {
            return ["ok": false, "error": "Окно или поле ввода Codex изменилось", "reason": finalSnapshot.element == nil ? finalSnapshot.reason : "recover_composer_changed"]
        }
    }
    var alternateRequest = request
    alternateRequest["codes"] = alternate
    alternateRequest.removeValue(forKey: "characters")
    alternateRequest["presses"] = 1
    var result = sendHotkeySequence(alternateRequest, expectedWindow: window, expectedFocusedElement: focus,
                                    expectedEmptyEditor: true, emptyEditorElement: editor,
                                    requireEditorFocus: recoveredWebArea != nil)
    if result["ok"] as? Bool == true { result["via"] = "queued-steer" }
    return result
}

// A delayed steer additionally needs the same mounted conversation and evidence
// that transcription changed its draft. Keep only handles and a digest.
private struct CodexDictationDraft {
    let thread: AXUIElement
    let turn: AXUIElement
    let digest: SHA256.Digest
}

private func codexDraftDigest(_ editor: AXUIElement) -> SHA256.Digest? {
    guard let text = axValue(editor, kAXValueAttribute) as? String else { return nil }
    return SHA256.hash(data: Data(text.trimmingCharacters(in: .whitespacesAndNewlines).utf8))
}

private func codexDictationDraft(_ editor: AXUIElement?, visible: [AXUIElement]) -> CodexDictationDraft? {
    guard let editor, let digest = codexDraftDigest(editor) else { return nil }
    var node = editor
    for _ in 0..<32 {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return nil }
        if (axValue(node, "AXDOMClassList") as? [String])?.contains("thread-scroll-container") == true {
            for item in visible.reversed() {
                guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return nil }
                if (axValue(item, "AXDOMClassList") as? [String])?.contains("bg-user-message") == true,
                   chromeHasAncestor(item, node) {
                    return CodexDictationDraft(thread: node, turn: item, digest: digest)
                }
            }
            return nil
        }
        guard let parent = axValue(node, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return nil }
        node = unsafeDowncast(parent, to: AXUIElement.self)
    }
    return nil
}

private struct CodexDictationWindowTarget {
    let pid: pid_t
    let window: AXUIElement
    let token: String
    var stop: AXUIElement?
    var cancel: AXUIElement?
    var transcriptToggle: AXUIElement?
    var draft: CodexDictationDraft?
    var stoppedForSteer = false
}
private var codexDictationWindowTarget: CodexDictationWindowTarget?

// A complete, fail-closed snapshot can be shared by the modal, composer, and
// recorder checks within one native request. It never leaves the helper.
private func codexDictationVisibleSnapshot(window: AXUIElement) -> [AXUIElement]? {
    return scanCompleteVisibleTree(root: window, limit: 2500,
            shouldContinue: { ProcessInfo.processInfo.systemUptime < commandDeadline },
            isHidden: { geometryHidden($0) }, children: { item -> [AXUIElement]? in
        switch geometryAXField(item, kAXChildrenAttribute) {
        case .absent: return []
        case .failed: return nil
        case .value(let raw): return raw as? [AXUIElement]
        }
    })
}

private func codexDictationNoModal(window: AXUIElement, visibleSnapshot: [AXUIElement]? = nil) -> Bool {
    guard telegramNoModalOrSheet(window: window),
          let visible = visibleSnapshot ?? codexDictationVisibleSnapshot(window: window) else { return false }
    for item in visible {
        guard case .value(let roleRaw) = geometryAXField(item, kAXRoleAttribute), let role = roleRaw as? String,
              !["AXDialog", "AXSheet"].contains(role) else { return false }
        switch geometryAXField(item, "AXModal") {
        case .absent: break
        case .failed: return false
        case .value(let raw): if (raw as? Bool) != false { return false }
        }
    }
    return ProcessInfo.processInfo.systemUptime < commandDeadline
}

// Construct all key events first; always release every pressed key in reverse
// order, including a raw key-up for modifiers if the target changes mid-press.
private func codexShortcutKeyPress(_ codes: [Int], characters: String?, valid: () -> Bool,
                                 post: (CGEvent) -> Void = { $0.post(tap: .cghidEventTap) }) -> Bool {
    guard !codes.isEmpty, codes.count <= 6, Set(codes).count == codes.count,
          codes.allSatisfy({ (0..<128).contains($0) }),
          codes.dropLast().allSatisfy({ modifierFlag(CGKeyCode($0)) != nil }),
          modifierFlag(CGKeyCode(codes.last!)) == nil else { return false }
    let pairs: [(code: CGKeyCode, down: CGEvent, up: CGEvent, rawUp: CGEvent?)] = codes.compactMap { value in
        let code = CGKeyCode(value)
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { return nil }
        let rawUp = modifierFlag(code) == nil ? nil : CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
        if modifierFlag(code) != nil && rawUp == nil { return nil }
        return (code, down, up, rawUp)
    }
    guard pairs.count == codes.count else { return false }
    if let characters {
        let units = Array(characters.utf16)
        for event in [pairs.last!.down, pairs.last!.up] {
            units.withUnsafeBufferPointer { buffer in
                if let base = buffer.baseAddress { event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: base) }
            }
        }
    }
    var pressed: [(code: CGKeyCode, up: CGEvent, rawUp: CGEvent?)] = [], flags: CGEventFlags = []
    defer {
        for item in pressed.reversed() {
            if let flag = modifierFlag(item.code) { flags.remove(flag); item.up.type = .flagsChanged }
            item.up.flags = flags; post(item.up)
            if let raw = item.rawUp { raw.type = .keyUp; raw.flags = flags; post(raw) }
        }
    }
    for item in pairs {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline, valid() else { return false }
        if let flag = modifierFlag(item.code) { flags.insert(flag); item.down.type = .flagsChanged }
        item.down.flags = flags; post(item.down)
        pressed.append((item.code, item.up, item.rawUp))
    }
    return true
}

private func codexShortcutCharactersValid(_ request: [String: Any], codes: [Int]) -> Bool {
    guard request["characters"] != nil else { return true }
    let letters: [Int: String] = [0:"a",1:"s",2:"d",3:"f",4:"h",5:"g",6:"z",7:"x",8:"c",9:"v",11:"b",12:"q",13:"w",14:"e",15:"r",16:"y",17:"t",31:"o",32:"u",34:"i",35:"p",37:"l",38:"j",40:"k",45:"n",46:"m"]
    guard let characters = request["characters"] as? String, let last = codes.last, let base = letters[last],
          !codes.contains(58), !codes.contains(61) else { return false }
    return characters == ((codes.contains(56) || codes.contains(60)) ? base.uppercased() : base)
}

// This is the user's explicit shortcut, sent once to the currently focused
// Codex window. No message content is read or copied.
private func codexSteer(_ request: [String: Any]) -> [String: Any] {
    guard let pid = request["pid"] as? Int32, pid > 0,
          let codes = request["codes"] as? [Int], codes.count >= 2,
          codexShortcutCharactersValid(request, codes: codes),
          let window = codexWindow(pid: pid),
          !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }) else {
        return ["ok": false, "error": "Codex недоступен или сочетание изменить нельзя"]
    }
    guard codexShortcutKeyPress(codes, characters: request["characters"] as? String, valid: {
        guard let current = codexWindow(pid: pid) else { return false }
        return CFEqual(window, current)
    }) else { return ["ok": false, "error": "Окно Codex изменилось или сочетание недоступно"] }
    return ["ok": true, "via": "steer-shortcut"]
}

// Dictation controls can be activated directly. The editor may legitimately
// lose focus when the user clicks Send; focus is not evidence of audio state.
private let startCodexDictationLabels = Set(["dictate", "диктовать"])

private func codexDictationControls(_ items: [ComposerStateObservation]) -> (phase: String, start: Int?, detail: String?) {
    let starts = items.indices.filter {
        items[$0].role == kAXButtonRole as String &&
        !startCodexDictationLabels.isDisjoint(with: items[$0].labels)
    }
    let phase = classifyDictationPhase(items)
    if phase != "unknown" {
        return starts.isEmpty ? (phase, nil, nil) : ("unknown", nil, "controls_conflict")
    }
    // An explicit Dictate button is positive idle evidence. Absence of
    // Stop alone is insufficient, especially during a UI transition.
    let markers = Set(finishDictation + cancelDictation + dictationProgress)
    guard !items.contains(where: { !markers.isDisjoint(with: $0.labels) }) else {
        return ("unknown", nil, "controls_conflict")
    }
    guard starts.count == 1 else { return ("unknown", nil, starts.isEmpty ? "start_missing" : "start_ambiguous") }
    guard items[starts[0]].enabled == true else { return ("unknown", nil, "start_disabled") }
    let composers = items.filter {
        [kAXTextAreaRole as String, kAXTextFieldRole as String].contains($0.role) && isCodexComposerLabel($0.labels)
    }
    guard composers.count == 1 else { return ("unknown", nil, composers.isEmpty ? "composer_missing" : "composer_ambiguous") }
    guard composers[0].enabled != false else { return ("unknown", nil, "composer_disabled") }
    return ("idle", starts[0], nil)
}

private struct CodexDictationSnapshot {
    let visible: [AXUIElement]
    let phase: String
    let start: AXUIElement?
    let editor: AXUIElement?
    let primary: AXUIElement?
    let detail: String?
    var state: [String: Any] { ["ok": true, "state": phase, "phase": phase] }
}

private let codexFollowUpLabels: Set<String> = ["queue", "steer", "поставить в очередь", "скорректировать"]
private let codexSendLabels: Set<String> = ["send", "отправить"]

private func codexDeliveryButton(_ observation: ComposerStateObservation, classes: () -> [String]) -> Bool {
    guard observation.role == "AXButton", observation.enabled == true,
          !codexFollowUpLabels.isDisjoint(with: observation.labels) || !codexSendLabels.isDisjoint(with: observation.labels) else { return false }
    // Codex's full-bleed icon variant has a transparent background.
    let names = classes()
    return names.contains("size-token-button-composer") && names.contains("focus-visible:outline-background-composer-primary")
}

private func codexReadDictationSnapshot(pid: pid_t, window: AXUIElement) -> CodexDictationSnapshot? {
    guard let current = codexWindow(pid: pid), CFEqual(window, current),
          let visible = codexDictationVisibleSnapshot(window: window),
          codexDictationNoModal(window: window, visibleSnapshot: visible) else { return nil }
    var elements: [AXUIElement] = [], items: [ComposerStateObservation] = [], seen: [CFHashCode: [AXUIElement]] = [:]
    for element in visible {
        guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return nil }
        let hash = CFHash(element)
        if seen[hash]?.contains(where: { CFEqual($0, element) }) == true { continue }
        seen[hash, default: []].append(element)
        guard let item = composerObservation(element) else { return nil }
        elements.append(element); items.append(item)
    }
    let controls = codexDictationControls(items)
    let editors = items.indices.filter {
        ["AXTextArea", "AXTextField"].contains(items[$0].role) && isCodexComposerLabel(items[$0].labels)
    }
    let primaries = items.indices.filter { index in
        codexDeliveryButton(items[index]) { axValue(elements[index], "AXDOMClassList") as? [String] ?? [] }
    }
    return CodexDictationSnapshot(visible: elements, phase: controls.phase, start: controls.start.map { elements[$0] },
        editor: editors.count == 1 ? elements[editors[0]] : nil,
        primary: primaries.count == 1 ? elements[primaries[0]] : nil, detail: controls.detail)
}

private func codexDictationSnapshotState(pid: pid_t, window: AXUIElement) -> CodexDictationSnapshot? {
    let first = codexReadDictationSnapshot(pid: pid, window: window)
    if let first, first.phase != "unknown" { return first }
    // Chromium can invalidate a node partway through a read, including on the
    // first probe. Retry only this read, before any press or shortcut.
    guard ProcessInfo.processInfo.systemUptime + 0.3 < commandDeadline else { return first }
    Thread.sleep(forTimeInterval: 0.1)
    return codexReadDictationSnapshot(pid: pid, window: window)
}

// Identify the same live recorder without retaining or returning its text.
// A complete tree and exactly one enabled button of each type are required.
private func codexRecorderButtons(pid: pid_t, window: AXUIElement, visibleSnapshot: [AXUIElement]? = nil, detail: inout String) -> (stop: AXUIElement, cancel: AXUIElement)? {
    guard let visible = visibleSnapshot ?? codexDictationVisibleSnapshot(window: window) else { detail = "snapshot_unavailable"; return nil }
    func active(_ labels: [String]) -> [AXUIElement] {
        codexButtons(visible, labels: labels).filter {
            (axValue($0, kAXRoleAttribute) as? String) == kAXButtonRole as String &&
            (axValue($0, kAXEnabledAttribute) as? Bool) == true && geometryHidden($0) == false
        }
    }
    let stops = active(finishDictation)
    let cancels = active(cancelDictation.filter { !["cancel transcription", "отменить расшифровку"].contains($0) })
    guard stops.count == 1, cancels.count == 1 else { detail = "buttons_not_unique"; return nil }
    guard !CFEqual(stops[0], cancels[0]) else { detail = "buttons_identical"; return nil }
    guard let current = codexWindow(pid: pid), CFEqual(window, current) else { detail = "window_changed"; return nil }
    guard ProcessInfo.processInfo.systemUptime < commandDeadline else { detail = "deadline"; return nil }
    return (stops[0], cancels[0])
}

// A streaming toolbar may replace its stop or cancel button. The live
// transcript toggle exists only while this recorder is mounted. Never
// transfer a binding on the strength of labels or window identity alone.
private func codexRecorderTranscriptToggle(stop: AXUIElement, cancel: AXUIElement) -> AXUIElement? {
    guard let parent = axValue(stop, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID(),
          let children = chromeChildren(unsafeDowncast(parent, to: AXUIElement.self)),
          children.contains(where: { CFEqual($0, cancel) }) else { return nil }
    let labels: Set<String> = ["show live transcription", "hide live transcription", "показать расшифровку в реальном времени", "скрыть расшифровку в реальном времени"]
    let matches = children.filter { (axValue($0, kAXRoleAttribute) as? String) == "AXCheckBox" &&
        !labels.isDisjoint(with: elementLabels($0)) && geometryHidden($0) == false }
    return matches.count == 1 ? matches[0] : nil
}

private func sameCodexRecorder(stop: Bool, cancel: Bool, transcriptToggle: Bool) -> Bool {
    return stop || cancel || transcriptToggle
}

private func codexBindOrValidateRecorder(pid: pid_t, window: AXUIElement, visibleSnapshot: [AXUIElement]? = nil, detail: inout String) -> Bool {
    guard var target = codexDictationWindowTarget, target.pid == pid, CFEqual(target.window, window) else { detail = "target_changed"; return false }
    guard let buttons = codexRecorderButtons(pid: pid, window: window, visibleSnapshot: visibleSnapshot, detail: &detail) else { return false }
    let transcriptToggle = codexRecorderTranscriptToggle(stop: buttons.stop, cancel: buttons.cancel)
    if let stop = target.stop, let cancel = target.cancel {
        let sameToggle = target.transcriptToggle.flatMap { old in transcriptToggle.map { CFEqual(old, $0) } } ?? false
        guard sameCodexRecorder(stop: CFEqual(stop, buttons.stop), cancel: CFEqual(cancel, buttons.cancel),
                                transcriptToggle: sameToggle) else { detail = "buttons_changed"; return false }
    } else if target.stop != nil || target.cancel != nil { detail = "partial_binding"; return false }
    target.stop = buttons.stop; target.cancel = buttons.cancel
    target.transcriptToggle = transcriptToggle
    codexDictationWindowTarget = target
    return true
}

private func codexDictationTarget(_ request: [String: Any]) -> CodexDictationWindowTarget? {
    guard let target = codexDictationWindowTarget,
          let pid = request["pid"] as? Int32, pid == target.pid,
          let token = request["windowToken"] as? String, token == target.token,
          let window = codexWindow(pid: pid), CFEqual(window, target.window) else { return nil }
    return target
}

private func codexSteerTranscript(_ request: [String: Any], target: CodexDictationWindowTarget,
                                  snapshot: CodexDictationSnapshot) -> [String: Any] {
    func reject(_ reason: String, _ message: String) -> [String: Any] {
        ["ok": false, "outcome": "not_sent", "reason": reason, "error": message]
    }
    let pending = reject("dictation_transcript_pending", "Codex распознаёт запись.")
    guard target.stoppedForSteer, let draft = target.draft,
          snapshot.visible.contains(where: { CFEqual($0, draft.turn) }),
          chromeHasAncestor(draft.turn, draft.thread) else {
        return reject("dictation_steer_target_changed", "Исходный чат изменился. Проверьте черновик.")
    }
    if snapshot.phase == "recording" {
        // AXPress can complete before the recorder transitions to transcription.
        // A later, newly mounted recording must never satisfy this request.
        var detail = "unknown"
        guard codexBindOrValidateRecorder(pid: target.pid, window: target.window,
                                          visibleSnapshot: snapshot.visible, detail: &detail) else {
            return reject("dictation_steer_target_changed", "Запись в исходном чате изменилась.")
        }
        return pending
    }
    if snapshot.phase == "transcribing" || snapshot.phase == "unknown" { return pending }
    guard snapshot.phase == "idle", let editor = snapshot.editor, chromeHasAncestor(editor, draft.thread) else {
        return reject("dictation_steer_target_changed", "Не удалось подтвердить исходное поле корректировки. Проверьте черновик.")
    }
    guard let digest = codexDraftDigest(editor) else {
        return reject("dictation_steer_target_changed", "Не удалось прочитать черновик.")
    }
    guard digest != draft.digest, digest != SHA256.hash(data: Data()) else { return pending }
    guard let action = snapshot.primary else { return pending }
    guard chromeHasAncestor(action, draft.thread) else {
        return reject("dictation_steer_target_changed", "Изменилось поле корректировки. Проверьте черновик.")
    }
    let labels = Set(elementLabels(action))
    if !codexSendLabels.isDisjoint(with: labels) {
        return reject("dictation_steer_unavailable", "Активный ответ для корректировки не найден. Текст оставлен в черновике.")
    }
    guard !codexFollowUpLabels.isDisjoint(with: labels) else { return pending }
    guard let codes = request["codes"] as? [Int], codes.count >= 2, codexShortcutCharactersValid(request, codes: codes),
          !browserHasHeldModifiers({ CGEventSource.keyState(.combinedSessionState, key: $0) }) else {
        return reject("dictation_steer_shortcut_unavailable", "Сочетание для корректировки недоступно.")
    }
    guard let focus = codexFocusedElement(pid: target.pid),
          chromeHasAncestor(focus, editor) || CFEqual(focus, action) || snapshot.start.map({ CFEqual(focus, $0) }) == true ||
            ((axValue(focus, kAXRoleAttribute) as? String) == "AXWebArea" && chromeHasAncestor(editor, focus)) else {
        return reject("dictation_steer_focus_changed", "Изменился фокус поля Codex. Текст оставлен в черновике.")
    }
    // Consume before posting: even if the transport loses the response, a
    // second request cannot press the shortcut for this transcription.
    codexDictationWindowTarget?.stoppedForSteer = false
    let sent = codexShortcutKeyPress(codes, characters: request["characters"] as? String, valid: {
        guard codexDictationTarget(request) != nil, telegramNoModalOrSheet(window: target.window),
              let currentFocus = codexFocusedElement(pid: target.pid), CFEqual(currentFocus, focus),
              chromeHasAncestor(editor, draft.thread), chromeHasAncestor(draft.turn, draft.thread),
              chromeHasAncestor(action, draft.thread), geometryHidden(action) == false,
              (axValue(action, kAXEnabledAttribute) as? Bool) == true,
              !codexFollowUpLabels.isDisjoint(with: elementLabels(action)) else { return false }
        return codexDraftDigest(editor) == digest
    })
    return sent ? ["ok": true, "outcome": "sent", "via": "dictation-steer-shortcut"] :
        reject("dictation_steer_guard_changed", "Состояние чата изменилось. Проверьте черновик.")
}

private func codexDictationAction(_ request: [String: Any], operation: String) -> [String: Any] {
    let failure: [String: Any] = ["ok": false, "error": "Окно или состояние диктовки Codex изменилось", "reason": "dictation_target_unavailable", "outcome": "not_sent"]
    func failureReason(_ reason: String, message: String? = nil) -> [String: Any] {
        var value = failure
        value["reason"] = reason
        if let message { value["error"] = message }
        return value
    }
    guard let pid = request["pid"] as? Int32, pid > 0 else { return failure }
    if operation == "codexDictationRelease" {
        if request["onlyIfExited"] as? Bool == true {
            guard kill(pid, 0) == -1, errno == ESRCH else { return failure }
        }
        if codexDictationWindowTarget == nil { return ["ok": true, "absent": true] }
        guard let target = codexDictationWindowTarget, target.pid == pid,
              let token = request["windowToken"] as? String, token == target.token else { return failure }
        codexDictationWindowTarget = nil
        return ["ok": true]
    }
    guard let token = request["windowToken"] as? String, let uuid = UUID(uuidString: token),
          token.lowercased() == uuid.uuidString.lowercased() else { return failure }
    let target = codexDictationWindowTarget
    let isToggle = operation == "codexDictationToggle"
    let isCancel = operation == "codexDictationCancel"
    let targetMissing = target == nil
    guard let window = codexWindow(pid: pid) else {
        return failureReason("dictation_window_unavailable", message: "Перейдите в окно Codex и повторите.")
    }
    if let target {
        guard target.pid == pid, target.token == token else { return failure }
        if !CFEqual(target.window, window) {
            // A different live window never inherits a recorder. If macOS
            // confirms the original AX window is gone, only a fresh 1 may
            // bind the now-current window.
            var role: CFTypeRef?
            guard isToggle,
                  AXUIElementCopyAttributeValue(target.window, kAXRoleAttribute as CFString, &role) == .invalidUIElement else {
                return failureReason("dictation_original_window_not_focused", message: "Вернитесь в окно Codex, где начали диктовку.")
            }
        }
    } else {
        guard isToggle || isCancel || operation == "codexDictationState" else { return failure }
    }
    guard prepareCodexAccessibility(pid: pid, window: window) else { return failureReason("dictation_accessibility_unavailable") }
    guard let observed = codexDictationSnapshotState(pid: pid, window: window) else {
        if operation == "codexDictationSteer", codexDictationTarget(request)?.stoppedForSteer == true {
            return failureReason("dictation_transcript_pending", message: "Codex обновляет поле ввода.")
        }
        return failureReason("dictation_snapshot_unavailable")
    }
    let visible = observed.visible, phase = observed.phase
    guard let current = codexWindow(pid: pid), CFEqual(current, window), telegramNoModalOrSheet(window: current) else { return failureReason("dictation_window_changed") }
    if operation == "codexDictationState" {
        if targetMissing {
            guard phase == "idle" else { return failure }
            return ["ok": true, "state": "idle", "phase": "idle", "targetMissing": true]
        }
        var detail = "unknown"
        if phase == "recording", !codexBindOrValidateRecorder(pid: pid, window: window, visibleSnapshot: visible, detail: &detail) {
            var refused = failureReason("dictation_recorder_unavailable")
            refused["observedPhase"] = phase
            refused["recorderDetail"] = detail
            return refused
        }
        return observed.state
    }
    if operation == "codexDictationSteer", let target = codexDictationTarget(request) {
        return codexSteerTranscript(request, target: target, snapshot: observed)
    }
    if isToggle {
        let action: String, button: AXUIElement, nextTarget: CodexDictationWindowTarget
        if phase == "idle", let start = observed.start {
            action = "start"
            button = start
            nextTarget = CodexDictationWindowTarget(pid: pid, window: window, token: token,
                draft: codexDictationDraft(observed.editor, visible: visible))
        } else if phase == "recording" {
            var detail = "unknown"
            guard let recorder = codexRecorderButtons(pid: pid, window: window, visibleSnapshot: visible, detail: &detail) else {
                var value = failureReason("dictation_recorder_unavailable")
                value["recorderDetail"] = detail
                return value
            }
            // Button 1 acts on the recorder currently shown in the confirmed
            // window. It never uses the retained Send/Cancel action handles.
            action = "stop"
            button = recorder.stop
            nextTarget = CodexDictationWindowTarget(pid: pid, window: window, token: token, stop: recorder.stop, cancel: recorder.cancel)
        } else {
            let message = phase == "starting" ? "Codex запускает запись."
                : phase == "transcribing" ? "Codex распознаёт запись."
                : "Не удалось определить состояние диктовки Codex."
            var value = failureReason("dictation_phase_unavailable", message: message)
            value["observedPhase"] = phase
            value["phaseDetail"] = observed.detail
            return value
        }
        // The exact named button cannot invert a delayed gesture the way a
        // keyboard toggle can. Never fall back to another mutating action.
        guard let finalWindow = codexWindow(pid: pid), CFEqual(window, finalWindow), telegramNoModalOrSheet(window: finalWindow),
              geometryHidden(button) == false, (axValue(button, kAXEnabledAttribute) as? Bool) == true,
              !(action == "start" ? startCodexDictationLabels : Set(finishDictation)).isDisjoint(with: elementLabels(button)),
              ProcessInfo.processInfo.systemUptime < commandDeadline else { return failureReason("dictation_guard_changed") }
        codexDictationWindowTarget = nextTarget
        guard pressCodex(button, pid: pid) else {
            return ["ok": false, "error": "Не удалось подтвердить действие диктовки Codex", "outcome": "unknown", "reason": "dictation_press_unconfirmed"]
        }
        return ["ok": true, "windowToken": token, "outcome": "sent", "action": action]
    }
    if phase == "idle" {
        return ["ok": false, "error": "Запись уже остановлена", "reason": "dictation_idle", "outcome": "not_sent", "observedPhase": phase]
    }
    guard !targetMissing else { return failureReason("dictation_target_missing") }
    func phaseFailure() -> [String: Any] {
        let message = phase == "starting" ? "Codex запускает запись."
            : phase == "transcribing" ? "Codex распознаёт запись."
            : "Не удалось определить состояние диктовки Codex."
        var result = failureReason("dictation_phase_unavailable", message: isCancel ? message : nil)
        result["observedPhase"] = phase
        result["phaseDetail"] = observed.detail
        return result
    }
    func recorderFailure(_ detail: String) -> [String: Any] {
        var result = failureReason("dictation_recorder_unavailable",
                                   message: isCancel ? "Не удалось подтвердить кнопку отмены диктовки Codex." : nil)
        result["observedPhase"] = phase
        result["recorderDetail"] = detail
        return result
    }
    if isCancel {
        guard phase == "recording" else { return phaseFailure() }
        guard let target = codexDictationTarget(request) else { return recorderFailure("target_changed") }
        var detail = "unknown"
        guard let buttons = codexRecorderButtons(pid: pid, window: window, visibleSnapshot: visible, detail: &detail) else {
            return recorderFailure(detail)
        }
        // A deliberate cancel acts on the live recorder in its original
        // window. A UI rebuild can replace the controls and mouse focus.
        // Check the fresh pair again without rebinding the handles used by Send.
        guard let finalVisible = codexDictationVisibleSnapshot(window: window) else { return recorderFailure("final_snapshot_unavailable") }
        guard codexDictationNoModal(window: window, visibleSnapshot: finalVisible) else { return recorderFailure("final_modal_or_scan_unavailable") }
        guard let finalButtons = codexRecorderButtons(pid: pid, window: window, visibleSnapshot: finalVisible, detail: &detail) else {
            return recorderFailure("final_" + detail)
        }
        guard CFEqual(finalButtons.stop, buttons.stop), CFEqual(finalButtons.cancel, buttons.cancel) else {
            return recorderFailure("final_buttons_changed")
        }
        guard codexDictationTarget(request) != nil, telegramNoModalOrSheet(window: window) else {
            return recorderFailure("final_target_changed")
        }
        let replaced = target.stop.map { !CFEqual($0, buttons.stop) } == true ||
            target.cancel.map { !CFEqual($0, buttons.cancel) } == true
        return pressCodex(buttons.cancel, pid: pid)
            ? ["ok": true, "outcome": "sent", "observedPhase": phase, "recorderDetail": replaced ? "buttons_replaced" : "buttons_verified"]
            : ["ok": false, "error": "Не удалось подтвердить отмену диктовки", "outcome": "unknown",
               "reason": "dictation_press_unconfirmed", "observedPhase": phase]
    }
    guard phase == "recording" else { return phaseFailure() }
    guard codexDictationTarget(request) != nil, let target = codexDictationWindowTarget else { return recorderFailure("target_changed") }
    guard target.stop != nil, target.cancel != nil else { return recorderFailure("not_bound") }
    var recorderDetail = "unknown"
    guard codexBindOrValidateRecorder(pid: pid, window: window, visibleSnapshot: visible, detail: &recorderDetail) else { return recorderFailure(recorderDetail) }
    if operation == "codexDictationStopForSteer" {
        guard !target.stoppedForSteer, let draft = target.draft,
              visible.contains(where: { CFEqual($0, draft.turn) }),
              let stop = codexDictationWindowTarget?.stop, chromeHasAncestor(stop, draft.thread),
              chromeHasAncestor(draft.turn, draft.thread),
              (axValue(stop, kAXEnabledAttribute) as? Bool) == true, geometryHidden(stop) == false,
              !Set(finishDictation).isDisjoint(with: elementLabels(stop)),
              codexDictationTarget(request) != nil, telegramNoModalOrSheet(window: window) else {
            return failureReason("dictation_steer_target_changed", message: "Не удалось подтвердить запись в исходном чате.")
        }
        codexDictationWindowTarget?.stoppedForSteer = true
        guard pressCodex(stop, pid: pid) else {
            codexDictationWindowTarget?.stoppedForSteer = false
            return ["ok": false, "outcome": "unknown", "error": "Не удалось подтвердить завершение записи. Проверьте черновик."]
        }
        return ["ok": true, "outcome": "sent", "action": "stop"]
    }
    if operation == "codexDictationSend" {
        // Use the same complete, modal-free snapshot as the recorder check.
        // The final guard below still checks the current window and recorder.
        var finalRecorderDetail: String?
        var result = pressWindowDictationButton(visible, labels: submitDictation, pid: pid, via: "dictation", recording: true,
            recorderGuard: {
                guard codexDictationTarget(request) != nil else { finalRecorderDetail = "final_target_changed"; return false }
                guard let finalVisible = codexDictationVisibleSnapshot(window: window) else { finalRecorderDetail = "final_snapshot_unavailable"; return false }
                guard codexDictationNoModal(window: window, visibleSnapshot: finalVisible) else { finalRecorderDetail = "final_modal_or_scan_unavailable"; return false }
                var detail = "unknown"
                guard codexBindOrValidateRecorder(pid: pid, window: window, visibleSnapshot: finalVisible, detail: &detail) else {
                    finalRecorderDetail = "final_" + detail
                    return false
                }
                finalRecorderDetail = nil
                return true
            })
        if result["ok"] as? Bool != true, let detail = finalRecorderDetail { result["recorderDetail"] = detail }
        let mayHavePressed = ["Не удалось отправить диктовку", "Не удалось нажать кнопку диктовки"].contains(result["error"] as? String ?? "")
        result["outcome"] = result["ok"] as? Bool == true ? "sent" : (mayHavePressed ? "unknown" : "not_sent")
        if result["error"] as? String == "Окно Codex изменилось или кнопка диктовки недоступна" {
            result["reason"] = "dictation_guard_changed"
        }
        return result
    }
    return failure
}

private func mattermostRemainingTime(expiresAt: Double, now: Double) -> TimeInterval? {
    guard expiresAt.isFinite, now.isFinite else { return nil }
    let remaining = expiresAt / 1000 - now
    return remaining > 0 && remaining <= 10 ? remaining : nil
}

func handle(_ request: [String: Any]) -> [String: Any] {
    let operation = request["op"] as? String ?? ""
    let enhancedOperations = ["codexComposerState", "codexCancelDictation", "codexClear", "codexSubmitOrSteer", "codexDictationToggle", "codexDictationState", "codexDictationCancel", "codexDictationSend", "codexDictationStopForSteer", "codexDictationSteer", "codexDictationRelease"]
    let budget: TimeInterval = enhancedOperations.contains(operation) ? 8 : ((["mattermostOpenThread", "mattermostMessageFocus", "mattermostThreadScroll", "mattermostThreadValidate", "mattermostThreadsOpen", "mattermostThreadsScroll", "mattermostThreadsBack", "mattermostAreaState"].contains(operation) || operation.hasPrefix("mattermostComposer")) ? 6 : (operation.hasPrefix("codex") ? 4.5 : 2))
    commandDeadline = ProcessInfo.processInfo.systemUptime + budget
    if operation.hasPrefix("mattermost") {
        // The client may time out while this request waits behind another
        // operation. An expired request must never execute a late key/click.
        guard let expiresAt = request["expiresAt"] as? Double,
              let remaining = mattermostRemainingTime(expiresAt: expiresAt, now: Date().timeIntervalSince1970) else {
            return ["ok": false, "error": "mattermost-request-expired"]
        }
        commandDeadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + remaining)
    }
    let dictationOrSteer = operation.hasPrefix("codexDictation") || operation == "codexSteer"
    if dictationOrSteer || ["codexSubmitOrSteer", "codexClear", "codexCancelDictation"].contains(operation) {
        // Reject a request that expired while queued, before any key or press.
        guard let expiresAt = request["expiresAt"] as? Double,
              let remaining = mattermostRemainingTime(expiresAt: expiresAt, now: Date().timeIntervalSince1970) else {
            return ["ok": false, "error": dictationOrSteer ? "codex-dictation-request-expired" : "Команда Codex устарела. Повторите нажатие.", "outcome": "not_sent"]
        }
        commandDeadline = min(commandDeadline, ProcessInfo.processInfo.systemUptime + remaining)
    }
    switch operation {
    case "codexSteer":
        return codexSteer(request)
    case "codexDictationToggle", "codexDictationState", "codexDictationCancel", "codexDictationSend", "codexDictationStopForSteer", "codexDictationSteer", "codexDictationRelease":
        return codexDictationAction(request, operation: operation)
    case "status":
        return ["ok": true, "trusted": AXIsProcessTrusted()]
    case "frontmost":
        guard let app = liveFrontmost() else { return ["ok": false, "error": "no-frontmost-app"] }
        return ["ok": true, "pid": app.processIdentifier, "bundleId": app.bundleIdentifier ?? "", "name": app.localizedName ?? ""]
    case "telegramVerifyComposer":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "telegram-composer-unavailable", "reason": "composer-pid"] }
        guard telegramComposer(pid: pid, focus: false, requireFocus: true, allowDirect: true) != nil else { return ["ok": false, "error": "telegram-composer-unavailable", "reason": telegramComposerFailure] }
        return ["ok": true]
    case "telegramFocusComposer", "telegramDraftState":
        func composerError(_ reason: String) -> [String: Any] { ["ok": false, "error": "telegram-composer-unavailable", "reason": reason] }
        guard let pid = request["pid"] as? Int32, pid > 0 else { return composerError("composer-pid") }
        guard let target = telegramComposer(pid: pid, focus: operation == "telegramFocusComposer", requireFocus: true, allowDirect: true) else { return composerError(telegramComposerFailure) }
        guard let text = axValue(target.editor, kAXValueAttribute) as? String else { return composerError("composer-value") }
        guard let current = telegramWindow(pid: pid), CFEqual(target.window, current) else { return composerError("composer-window-changed") }
        guard let focused = codexFocusedElement(pid: pid), CFEqual(target.editor, focused) else { return composerError("composer-focus-verify") }
        guard ProcessInfo.processInfo.systemUptime < commandDeadline else { return composerError("composer-timeout") }
        let digest = SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
        return ["ok": true, "digest": digest, "empty": text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty]
    case "telegramSubmit":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "telegram-composer-unavailable"] }
        return telegramSubmit(pid: pid)
    case "telegramClear":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "telegram-composer-unavailable"] }
        return telegramClear(pid: pid)
    case "telegramScroll":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let zone = request["zone"] as? String, let direction = request["direction"] as? String else {
            return ["ok": false, "error": "telegram-scroll-unavailable"]
        }
        return telegramScroll(pid: pid, zone: zone, direction: direction)
    case "mattermostChannelNavigate":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let direction = request["direction"] as? String else {
            return ["ok": false, "error": "mattermost-window-unavailable"]
        }
        return mattermostChannelNavigate(pid: pid, direction: direction)
    case "mattermostMessageFocus":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "mattermost-window-unavailable"] }
        return mattermostMessageFocus(pid: pid)
    case "mattermostMessageNavigate":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let direction = request["direction"] as? String else { return ["ok": false, "error": "mattermost-window-unavailable"] }
        return mattermostMessageNavigate(pid: pid, direction: direction)
    case "mattermostOpenThread":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "mattermost-window-unavailable"] }
        return mattermostOpenThread(pid: pid)
    case "mattermostThreadScroll":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let direction = request["direction"] as? String,
              let steps = mattermostScrollSteps(request["steps"]) else { return ["ok": false, "error": "mattermost-thread-scroll-unavailable"] }
        return mattermostThreadScroll(pid: pid, direction: direction, steps: steps)
    case "mattermostThreadValidate":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "mattermost-thread-unavailable"] }
        return mattermostThreadValidate(pid: pid)
    case "mattermostThreadsOpen":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "mattermost-threads-unavailable"] }
        return mattermostThreadsOpen(pid: pid)
    case "mattermostThreadsScroll":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let direction = request["direction"] as? String,
              let steps = mattermostScrollSteps(request["steps"]) else { return ["ok": false, "error": "mattermost-threads-unavailable"] }
        return mattermostThreadsScroll(pid: pid, direction: direction, steps: steps)
    case "mattermostThreadsBack":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "mattermost-threads-return-unavailable"] }
        return mattermostThreadsBack(pid: pid)
    case "mattermostAreaState":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "mattermost-area-unknown"] }
        return mattermostAreaState(pid: pid)
    case "mattermostComposerFocus":
        guard let pid = request["pid"] as? Int32, pid > 0, let zone = request["zone"] as? String else {
            return ["ok": false, "error": "mattermost-composer-unavailable"]
        }
        return mattermostComposerFocus(pid: pid, zone: zone)
    case "mattermostComposerState", "mattermostComposerClear":
        guard let pid = request["pid"] as? Int32, pid > 0, let token = request["token"] as? String else {
            return ["ok": false, "error": "mattermost-composer-unavailable"]
        }
        return mattermostComposerState(pid: pid, token: token, clear: operation == "mattermostComposerClear")
    case "mattermostComposerRelease":
        guard let pid = request["pid"] as? Int32, let token = request["token"] as? String,
              let target = mattermostComposerTarget, target.pid == pid, target.token == token else {
            return ["ok": false, "error": "mattermost-composer-changed"]
        }
        mattermostComposerTarget = nil
        return ["ok": true]
    case "mattermostComposerShortcut":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let token = request["token"] as? String, let codes = request["codes"] as? [Int],
              let presses = request["presses"] as? Int, let purpose = request["purpose"] as? String else { return ["ok": false, "error": "mattermost-composer-unavailable"] }
        return mattermostComposerShortcut(pid: pid, token: token, codes: codes, presses: presses, purpose: purpose)
    case "mattermostComposerSubmit":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let zone = request["zone"] as? String, let token = request["token"] as? String else {
            return ["ok": false, "error": "mattermost-composer-unavailable"]
        }
        return mattermostComposerSubmit(pid: pid, zone: zone, token: token)
    case "forceQuit":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let app = liveFrontmost(), app.processIdentifier == pid else {
            return ["ok": false, "error": "frontmost-app-changed"]
        }
        return ["ok": app.forceTerminate()]
    case "media":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let action = request["action"] as? String, action == "play" || action == "pause" else {
            return ["ok": false, "error": "invalid-media-request"]
        }
        return mediaControl(pid: pid, action: action)
    case "mediaClassify":
        guard let label = request["label"] as? String else { return ["ok": false, "error": "invalid-label"] }
        return ["ok": true, "kind": mediaKind(label) ?? "unknown"]
    case "chromeMediaToggle":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "browser-changed-or-accessibility-required"] }
        return chromeMediaToggle(pid: pid)
    case "chromeFocusPage":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "chrome-page-focus-unavailable"] }
        return chromeFocusPage(pid: pid)
    case "browserHotkeySequence":
        guard let pid = request["pid"] as? Int32, pid > 0, let codes = request["codes"] as? [Int] else {
            return ["ok": false, "error": "browser-changed-or-accessibility-required"]
        }
        return browserHotkeySequence(pid: pid, codes: codes)
    case "browserModifierGuardClassify":
        guard let values = request["keys"] as? [Int], values.allSatisfy({ (0..<128).contains($0) }) else {
            return ["ok": false, "error": "invalid-keys"]
        }
        let held = Set(values.map(CGKeyCode.init))
        return ["ok": true, "blocked": browserHasHeldModifiers({ held.contains($0) }),
                "releaseFlags": browserHardwareModifierFlags({ held.contains($0) }).rawValue]
    case "browserShortcutClassify":
        guard let codes = request["codes"] as? [Int], browserShortcutPressFlags(codes) != nil,
              let values = request["heldBefore"] as? [Int], values.allSatisfy({ (0..<128).contains($0) }) else {
            return ["ok": false, "error": "invalid-keys"]
        }
        let held = Set(values.map(CGKeyCode.init))
        guard let plan = browserShortcutEventPlan(codes, hardwareBefore: held) else {
            return ["ok": false, "error": "browser-modifier-held"]
        }
        return ["ok": true, "pressFlags": plan[0].flags.rawValue, "releaseFlags": plan[1].flags.rawValue]
    case "browserPageAction":
        guard let pid = request["pid"] as? Int32, pid > 0, let action = request["action"] as? String else {
            return ["ok": false, "error": "chrome-page-focus-unavailable"]
        }
        return browserPageAction(pid: pid, action: action, direction: request["direction"] as? String)
    case "yandexMusicAction":
        guard let pid = request["pid"] as? Int32, pid > 0, let action = request["action"] as? String else {
            return ["ok": false, "error": "invalid-music-action"]
        }
        return yandexMusicAction(pid: pid, action: action, direction: request["direction"] as? String)
    case "yandexMediaKey":
        guard let pid = request["pid"] as? Int32, let action = request["action"] as? String else {
            return ["ok": false, "error": "invalid-music-action"]
        }
        return yandexMediaKey(pid: pid, action: action)
    case "yandexMediaKeyPlan":
        guard let action = request["action"] as? String, let plan = yandexMediaKeyPlan(action) else {
            return ["ok": false, "error": "invalid-music-action"]
        }
        return ["ok": true, "down": plan[0], "up": plan[1]]
    case "chromeAdjust":
        guard let pid = request["pid"] as? Int32, pid > 0, let direction = request["direction"] as? String else {
            return ["ok": false, "error": "chrome-focus-unavailable"]
        }
        return chromeAdjust(pid: pid, direction: direction)
    case "chromeAdjustClassify":
        guard let role = request["role"] as? String else { return ["ok": false, "error": "invalid-role"] }
        return ["ok": true, "kind": chromeAdjustKind(role) ?? "unknown"]
    case "browserMediaEvidenceClassify":
        guard let role = request["role"] as? String, let identifier = request["identifier"] as? String,
              let label = request["label"] as? String, let youtubeHost = request["youtubeHost"] as? Bool else {
            return ["ok": false, "error": "invalid-media-evidence"]
        }
        return ["ok": true, "isMedia": browserMediaEvidence(role: role, identifier: identifier, label: label, youtubeHost: youtubeHost)]
    case "codexSubmitOrSteer":
        return codexSubmitOrSteer(request)
    case "codexClear":
        var manualStatus = "not_attempted", enhancedStatus = "not_attempted"
        func withStatus(_ value: [String: Any]) -> [String: Any] {
            withAccessibilityDiagnostic(value, manual: manualStatus, enhanced: enhancedStatus)
        }
        guard let pid = request["pid"] as? Int32, pid > 0,
              let originalWindow = codexWindow(pid: pid), prepareCodexAccessibility(pid: pid, window: originalWindow, manualResult: { manualStatus = $0 }, enhancedResult: { enhancedStatus = $0 }) else {
            return withStatus(["ok": false, "error": "Codex недоступен или изменился фокус"])
        }
        // Preserve the focus captured before classification for clearing, but
        // don't require an editable focus when detecting an active recording.
        let originalFocusedElement = codexFocusedElement(pid: pid)
        let state = codexComposerStateWithRetry(pid: pid, window: originalWindow)
        guard state["ok"] as? Bool == true else { return withStatus(state) }
        if state["state"] as? String == "recording" {
            // No action has been taken: the caller can use the normal cancel
            // path even when recording was started outside the controller.
            return withStatus(["ok": true, "state": "recording"])
        }
        guard state["state"] as? String == "idle" else {
            var result: [String: Any] = ["ok": false, "error": "Не удалось подтвердить, что запись не ведётся"]
            if let reason = state["reason"] as? String { result["reason"] = reason }
            return withStatus(result)
        }
        guard ProcessInfo.processInfo.systemUptime < commandDeadline,
              let originalFocusedElement,
              let currentWindow = codexWindow(pid: pid), CFEqual(originalWindow, currentWindow),
              let currentFocusedElement = codexFocusedElement(pid: pid),
              CFEqual(originalFocusedElement, currentFocusedElement) else {
            return withStatus(["ok": false, "error": "Окно или поле ввода Codex изменилось"])
        }
        // Reuse the validated, single-target hotkey path; do not forward a
        // caller-supplied repetition count to an action that clears a draft.
        var hotkeyRequest = request
        hotkeyRequest["op"] = "hotkeySequence"
        hotkeyRequest["presses"] = 1
        return withStatus(sendHotkeySequence(hotkeyRequest, expectedWindow: originalWindow, expectedFocusedElement: originalFocusedElement))
    case "codexComposerState", "codexCancelDictation", "codexSubmit":
        guard let pid = request["pid"] as? Int32, pid > 0 else { return ["ok": false, "error": "Codex не определён"] }
        if operation != "codexSubmit" {
            var manualStatus = "not_attempted"
            var enhancedStatus = "not_attempted"
            guard let window = codexWindow(pid: pid), prepareCodexAccessibility(pid: pid, window: window, manualResult: { manualStatus = $0 }, enhancedResult: { enhancedStatus = $0 }) else {
                return withAccessibilityDiagnostic(["ok": false, "error": "Codex недоступен или изменился фокус", "reason": "window_unavailable"], manual: manualStatus, enhanced: enhancedStatus)
            }
            if operation == "codexComposerState" { return withAccessibilityDiagnostic(codexComposerStateWithRetry(pid: pid, window: window), manual: manualStatus, enhanced: enhancedStatus) }
            func withManualStatus(_ value: [String: Any]) -> [String: Any] {
                withAccessibilityDiagnostic(value, manual: manualStatus, enhanced: enhancedStatus)
            }
            let first = codexCancelDictation(pid: pid, window: window)
            // Chromium can expose its tree asynchronously after activation. A
            // retry is allowed only when no action was performed and the same
            // window remains focused; never retry a failed press.
            let reason = first["reason"] as? String
            let retryable = reason == "cancel_target_not_found" || reason == "cancel_scan_unavailable"
            guard retryable, ProcessInfo.processInfo.systemUptime + 0.3 < commandDeadline else { return withManualStatus(first) }
            Thread.sleep(forTimeInterval: 0.1)
            guard let current = codexWindow(pid: pid), CFEqual(window, current),
                  ProcessInfo.processInfo.systemUptime < commandDeadline else { return withManualStatus(first) }
            return withManualStatus(codexCancelDictation(pid: pid, window: window))
        }
        return codexSubmit(pid: pid, recording: request["recording"] as? Bool == true)
    case "openCodexChat":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let chatId = request["chatId"] as? String, let uuid = UUID(uuidString: chatId),
              chatId.lowercased() == uuid.uuidString.lowercased(),
              let url = URL(string: "codex://threads/\(uuid.uuidString.lowercased())") else {
            return ["ok": false, "error": "invalid-chat-or-app-changed"]
        }
        return openCodexLink(url, pid: pid)
    case "newCodexProjectChat":
        guard let pid = request["pid"] as? Int32, pid > 0,
              let path = request["path"] as? String, let projectId = request["projectId"] as? String else {
            return ["ok": false, "error": "Проект для нового чата не определён"]
        }
        return newCodexProjectChat(pid: pid, path: path, projectId: projectId)
    case "newCodexStandaloneChat":
        guard let pid = request["pid"] as? Int32, pid > 0 else {
            return ["ok": false, "error": "frontmost-app-changed"]
        }
        return newCodexStandaloneChat(pid: pid)
    case "switcherOpen":
        guard AXIsProcessTrusted() else { return ["ok": false, "error": "accessibility-required"] }
        eventLock.lock()
        if !switcherOpen {
            if CGEventSource.flagsState(.combinedSessionState).contains(.maskCommand) {
                eventLock.unlock()
                return ["ok": false, "error": "command-already-held"]
            }
            key(55, down: true, flags: .maskCommand)
            tap(48, flags: .maskCommand)
            switcherOpen = true
            let timeout = DispatchSource.makeTimerSource(queue: .global())
            timeout.schedule(deadline: .now() + 30)
            timeout.setEventHandler { closeSwitcher(cancel: true) }
            switcherTimer = timeout
            timeout.resume()
        }
        eventLock.unlock()
        return ["ok": true]
    case "switcherMove":
        eventLock.lock()
        defer { eventLock.unlock() }
        guard switcherOpen else { return ["ok": false, "error": "switcher-closed"] }
        guard let direction = request["direction"] as? String, direction == "left" || direction == "right" else { return ["ok": false, "error": "invalid-direction"] }
        let flags: CGEventFlags = direction == "left" ? [.maskCommand, .maskShift] : .maskCommand
        tap(48, flags: flags)
        return ["ok": true]
    case "switcherSelect":
        return closeSwitcher() ? ["ok": true] : ["ok": false, "error": "switcher-closed"]
    case "switcherCancel":
        closeSwitcher(cancel: true)
        return ["ok": true]
    case "hotkey":
        guard AXIsProcessTrusted(), let pid = request["pid"] as? Int32,
              liveFrontmost()?.processIdentifier == pid,
              let code = request["code"] as? UInt16, code < 128 else { return ["ok": false, "error": "invalid-key-or-app-changed"] }
        let flags = CGEventFlags(rawValue: request["flags"] as? UInt64 ?? 0)
        tap(CGKeyCode(code), flags: flags)
        return ["ok": true]
    case "hotkeySequence":
        return sendHotkeySequence(request)
    case "scroll":
        guard AXIsProcessTrusted(), let pid = request["pid"] as? Int32, pid > 0,
              let current = liveFrontmost(), current.processIdentifier == pid,
              let amount = request["amount"] as? Int32, (-100...100).contains(amount) else {
            return ["ok": false, "error": "invalid-scroll-or-permission"]
        }
        if current.bundleIdentifier == codexBundle { return scrollCodex(pid: pid, amount: amount) }
        guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: amount, wheel2: 0, wheel3: 0) else {
            return ["ok": false, "error": "invalid-scroll-or-permission"]
        }
        let app = AXUIElementCreateApplication(pid)
        guard let rawWindow = axValue(app, kAXFocusedWindowAttribute), CFGetTypeID(rawWindow) == AXUIElementGetTypeID() else { return ["ok": false, "error": "active-window-unavailable"] }
        let window = unsafeDowncast(rawWindow, to: AXUIElement.self)
        guard let frame = axFrame(window) else { return ["ok": false, "error": "window-geometry-unavailable"] }
        event.location = CGPoint(x: frame.midX, y: frame.midY)
        event.postToPid(pid)
        return ["ok": true]
    default:
        return ["ok": false, "error": "unknown-operation"]
    }
}

if CommandLine.arguments.contains("--check-codex-steer-hotkey") {
    var events: [(Int, CGEventType)] = []
    let record: (CGEvent) -> Void = { events.append((Int($0.getIntegerValueField(.keyboardEventKeycode)), $0.type)) }
    guard codexShortcutCharactersValid(["characters": "J"], codes: [59,55,56,38]),
          !codexShortcutCharactersValid(["characters": "О"], codes: [59,55,56,38]),
          codexShortcutKeyPress([59,55,56,38], characters: "J", valid: { true }, post: record),
          events.map({ $0.0 }) == [59,55,56,38,38,56,56,55,55,59,59],
          events.filter({ $0.1 == .keyUp }).count == 4 else { exit(1) }
    events.removeAll()
    var calls = 0
    let interrupted = codexShortcutKeyPress([59,55,56,38], characters: "J", valid: { calls += 1; return calls == 1 }, post: record)
    guard !interrupted, events.map({ $0.0 }) == [59,59,59], events.map({ $0.1 }) == [.flagsChanged,.flagsChanged,.keyUp] else { exit(1) }
    print("codex-steer-hotkey-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-browser-focused-path") {
    func walk(roles: [Int: String], parents: [Int: Int], hidden: Set<Int> = [], allowed: Bool = true) -> Int? {
        browserAreaOnFocusedPath(focused: 0, window: 3,
            allowed: { allowed }, equal: { $0 == $1 }, hidden: { hidden.contains($0) },
            role: { roles[$0] }, parent: { parents[$0] })
    }
    let normal = [0: "AXButton", 1: "AXWebArea", 2: "AXGroup"]
    let chain = [0: 1, 1: 2, 2: 3]
    let checks = [
        walk(roles: normal, parents: chain) == 1,
        walk(roles: [0: "AXButton", 1: "AXWebArea", 2: "AXWebArea"], parents: chain) == 2,
        walk(roles: [0: "AXButton", 1: "AXGroup", 2: "AXGroup"], parents: chain) == nil,
        walk(roles: [0: "AXButton", 1: "AXWebArea", 2: "AXWindow"], parents: chain) == nil,
        walk(roles: normal, parents: chain, hidden: [1]) == nil,
        walk(roles: [0: "AXButton", 1: "AXWebArea"], parents: chain) == nil,
        walk(roles: normal, parents: [0: 1, 1: 2, 2: 1]) == nil,
        walk(roles: normal, parents: chain, allowed: false) == nil,
        browserURLAllowsFocusedPage(URL(string: "https://example.com")),
        browserURLAllowsFocusedPage(URL(string: "http://example.com")),
        browserURLAllowsFocusedPage(URL(fileURLWithPath: "/tmp/example.html")),
        !browserURLAllowsFocusedPage(URL(string: "chrome-extension://example/index.html")),
        !browserURLAllowsFocusedPage(URL(string: "devtools://devtools/bundled/inspector.html")),
        !browserURLAllowsFocusedPage(URL(string: "about:blank")),
        !browserURLAllowsFocusedPage(nil),
    ]
    guard checks.allSatisfy({ $0 }) else { fputs("browser-focused-path-failed\n", stderr); exit(1) }
    print("browser-focused-path-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-mattermost-channel-shortcut") {
    let up = mattermostChannelShortcutPlan(direction: "up", hardwareBefore: [])
    let down = mattermostChannelShortcutPlan(direction: "down", hardwareBefore: [])
    let checks = [up?.map(\.code) == [58, 126, 126, 58],
                  down?.map(\.code) == [58, 125, 125, 58],
                  up?.map(\.down) == [true, true, false, false],
                  down?.map(\.down) == [true, true, false, false],
                  up?.map(\.flags) == [.maskAlternate, .maskAlternate, .maskAlternate, []],
                  down?.map(\.flags) == [.maskAlternate, .maskAlternate, .maskAlternate, []],
                  mattermostChannelShortcutPlan(direction: "up", hardwareBefore: [55]) == nil,
                  mattermostChannelShortcutPlan(direction: "down", hardwareBefore: [61]) == nil,
                  mattermostChannelShortcutPlan(direction: "up", hardwareBefore: [63]) == nil,
                  mattermostChannelShortcutPlan(direction: "invalid", hardwareBefore: []) == nil]
    guard checks.allSatisfy({ $0 }) else { fputs("mattermost-channel-shortcut-failed\n", stderr); exit(1) }
    print("mattermost-channel-shortcut-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-codex-dictation-phase") {
    func item(_ role: String, _ label: String, enabled: Bool? = true) -> ComposerStateObservation {
        ComposerStateObservation(role: role, labels: [label], enabled: enabled)
    }
    let stop = item("AXButton", "stop dictation")
    let cancel = item("AXButton", "cancel dictation")
    let start = item("AXButton", "starting dictation; click to cancel")
    let progress = item("AXStaticText", "finishing dictation")
    let transcribeCancel = item("AXButton", "cancel transcription")
    let enabledButton = composerObservationEnabled(role: "AXButton", query: { .value(kCFBooleanTrue) })
    let disabledButton = composerObservationEnabled(role: "AXButton", query: { .value(kCFBooleanFalse) })
    let missingButton = composerObservationEnabled(role: "AXButton", query: { .absent })
    let failedButton = composerObservationEnabled(role: "AXButton", query: { .failed })
    let observedStop = item("AXButton", "stop dictation", enabled: enabledButton.enabled)
    let observedCancel = item("AXButton", "cancel dictation", enabled: enabledButton.enabled)
    let newComposer = item("AXTextArea", "Спросите Codex о чём угодно. Используйте @, чтобы выбрать плагины или упомянуть файлы")
    let homeComposerRussian = item("AXTextArea", "Поручите что угодно")
    let homeComposerEnglish = item("AXTextArea", "Do anything")
    let homeLabelOnButton = item("AXButton", "Поручите что угодно")
    let newComposerLabelOnButton = item("AXButton", "Спросите Codex о чём угодно. Используйте @, чтобы выбрать плагины или упомянуть файлы")
    let oldComposer = item("AXTextArea", "work with codex")
    let unrelated = item("AXTextArea", "Спросите Codex о чём угодно. Используйте @, чтобы выбрать плагины или упомянуть файлы extra")
    func deepFocus(blockedBy role: String? = nil, cycle: Bool = false, limit: Int = 30, steps: Int = 30) -> String? {
        var remaining = steps
        let nodeRole: (Int) -> String? = { $0 == 18 ? (role ?? "AXGroup") : "AXGroup" }
        let parent: (Int) -> Int? = { cycle && $0 == 20 ? 17 : $0 + 1 }
        let shouldContinue: () -> Bool = {
            remaining -= 1
            return remaining >= 0
        }
        return composerFocusAncestryReason(focused: 0, composer: 25, same: { $0 == $1 },
            role: nodeRole, hidden: { _ in false }, parent: parent, shouldContinue: shouldContinue, limit: limit)
    }
    let checks = [
        sameCodexRecorder(stop: true, cancel: false, transcriptToggle: false),
        sameCodexRecorder(stop: false, cancel: true, transcriptToggle: false),
        sameCodexRecorder(stop: false, cancel: false, transcriptToggle: true),
        !sameCodexRecorder(stop: false, cancel: false, transcriptToggle: false),
        codexDeliveryButton(item("AXButton", "поставить в очередь")) { ["size-token-button-composer", "focus-visible:outline-background-composer-primary", "bg-transparent"] },
        codexDeliveryButton(item("AXButton", "steer")) { ["size-token-button-composer", "focus-visible:outline-background-composer-primary", "bg-composer-primary"] },
        codexDeliveryButton(item("AXButton", "отправить")) { ["size-token-button-composer", "focus-visible:outline-background-composer-primary"] },
        !codexDeliveryButton(item("AXButton", "queue", enabled: false)) { ["size-token-button-composer", "focus-visible:outline-background-composer-primary"] },
        !codexDeliveryButton(item("AXButton", "queue")) { ["bg-composer-primary"] },
        !codexDeliveryButton(item("AXButton", "stop")) { ["size-token-button-composer", "focus-visible:outline-background-composer-primary"] },
        deepFocus() == nil,
        deepFocus(limit: 16) == "composer_focus_depth",
        deepFocus(blockedBy: "AXButton") == "composer_focus_interactive",
        deepFocus(blockedBy: "AXWebArea") == "composer_focus_unrelated",
        deepFocus(cycle: true) == "composer_focus_cycle",
        deepFocus(steps: 20) == "composer_focus_deadline",
        focusedComposerFallback([newComposer], focusedIndex: 0, editable: true, sameWindow: true) == "idle",
        focusedComposerFallback([homeComposerRussian], focusedIndex: 0, editable: true, sameWindow: true) == "idle",
        focusedComposerFallback([homeComposerEnglish], focusedIndex: 0, editable: true, sameWindow: true) == "idle",
        classifyComposerState([homeComposerRussian]) == "idle",
        classifyComposerState([homeComposerEnglish]) == "idle",
        classifyComposerState([homeComposerRussian, oldComposer]) == "unknown",
        focusedComposerFallback([oldComposer], focusedIndex: 0, editable: true, sameWindow: true) == "idle",
        focusedComposerFallbackReason([newComposer, oldComposer], focusedIndex: 0, editable: true, sameWindow: true) == "multiple_composers",
        focusedComposerFallbackReason([newComposer, item("AXButton", "other")], focusedIndex: 1, editable: true, sameWindow: true) == "composer_not_focused",
        focusedComposerFallbackReason([unrelated], focusedIndex: 0, editable: true, sameWindow: true) == "composer_not_found",
        focusedComposerFallbackReason([newComposerLabelOnButton], focusedIndex: 0, editable: true, sameWindow: true) == "composer_not_found",
        focusedComposerFallbackReason([homeLabelOnButton], focusedIndex: 0, editable: true, sameWindow: true) == "composer_not_found",
        focusedComposerFallbackReason([newComposer, stop], focusedIndex: 0, editable: true, sameWindow: true) == "recording_marker_present",
        focusedComposerFallbackReason([newComposer], focusedIndex: 0, editable: false, sameWindow: true) == "not_editable",
        focusedComposerFallbackReason([newComposer], focusedIndex: 0, editable: true, sameWindow: false) == "window_changed",
        webAreaRecoveryCandidate([newComposer], modal: false).index == 0,
        webAreaRecoveryCandidate([homeComposerRussian], modal: false).index == 0,
        webAreaRecoveryCandidate([homeComposerEnglish], modal: false).index == 0,
        webAreaRecoveryCandidate([homeLabelOnButton], modal: false).reason == "recover_composer_missing",
        webAreaRecoveryCandidate([newComposerLabelOnButton], modal: false).reason == "recover_composer_missing",
        webAreaRecoveryCandidate([newComposer, oldComposer], modal: false).reason == "recover_composer_ambiguous",
        webAreaRecoveryCandidate([newComposer, stop], modal: false).reason == "recover_recording_active",
        webAreaRecoveryCandidate([newComposer], modal: true).reason == "recover_modal_present",
        codexDictationControls([newComposer, item("AXButton", "диктовать"), item("AXWebArea", "chat")]).start == 1,
        codexDictationControls([homeComposerEnglish, item("AXButton", "dictate")]).phase == "idle",
        codexDictationControls([newComposer]).phase == "unknown",
        codexDictationControls([newComposer, item("AXButton", "dictate", enabled: false)]).phase == "unknown",
        codexDictationControls([newComposer, oldComposer, item("AXButton", "dictate")]).phase == "unknown",
        codexDictationControls([newComposer, item("AXButton", "dictate"), stop]).phase == "unknown",
        codexDictationControls([newComposer, item("AXButton", "dictate"), item("AXButton", "transcribe and send")]).phase == "unknown",
        codexDictationControls([newComposer, item("AXButton", "dictate"), item("AXButton", "диктовать")]).phase == "unknown",
        codexDictationControls([newComposer, start]).phase == "starting",
        codexDictationControls([stop, cancel]).phase == "recording",
        codexDictationControls([progress, transcribeCancel]).phase == "transcribing",
        classifyDictationPhase([start]) == "starting",
        classifyDictationPhase([stop, cancel]) == "recording",
        classifyDictationPhase([progress, transcribeCancel]) == "transcribing",
        classifyDictationPhase([transcribeCancel]) == "transcribing",
        classifyDictationPhase([start, stop, cancel]) == "unknown",
        classifyDictationPhase([stop]) == "unknown",
        classifyDictationPhase([stop, cancel, cancel]) == "unknown",
        classifyDictationPhase([item("AXButton", "stop dictation", enabled: false), cancel]) == "unknown",
        classifyDictationPhase([item("AXButton", "send")]) == "unknown",
        classifyComposerState([start]) == "recording",
        enabledButton.valid && enabledButton.enabled == true,
        disabledButton.valid && disabledButton.enabled == false,
        missingButton.valid && missingButton.enabled == nil,
        !failedButton.valid,
        classifyDictationPhase([observedStop, observedCancel]) == "recording",
        classifyDictationPhase([item("AXButton", "stop dictation", enabled: missingButton.enabled), observedCancel]) == "unknown",
        handle(["op": "codexDictationToggle", "pid": 0, "expectedPhase": "idle", "expiresAt": (Date().timeIntervalSince1970 + 1) * 1000])["outcome"] as? String == "not_sent",
        handle(["op": "codexDictationToggle", "pid": 1, "expectedPhase": "idle", "expiresAt": (Date().timeIntervalSince1970 - 1) * 1000])["outcome"] as? String == "not_sent",
    ]
    guard checks.allSatisfy({ $0 }) else { fputs("codex-dictation-phase-failed\n", stderr); exit(1) }
    print("codex-dictation-phase-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-mattermost-post-identity") {
    let valid = "0123456789abcdefghijklmnop"
    var attempts = 0
    let recovered: Int? = mattermostRetryStaleSearch(search: { attempts += 1; return attempts == 2 ? 7 : nil },
        failure: { "mattermost-thread-tree-other--25202" }, retryAllowed: { true })
    var deniedAttempts = 0
    let denied: Int? = mattermostRetryStaleSearch(search: { deniedAttempts += 1; return nil },
        failure: { "mattermost-thread-tree-other--25202" }, retryAllowed: { false })
    var otherAttempts = 0
    let other: Int? = mattermostRetryStaleSearch(search: { otherAttempts += 1; return nil },
        failure: { "mattermost-thread-tree-other--25204" }, retryAllowed: { true })
    let checks = [recovered == 7, attempts == 2, denied == nil, deniedAttempts == 1,
                  other == nil, otherAttempts == 1,
                  mattermostScrollDelta(direction: "up", steps: 1) == 150,
                  mattermostScrollDelta(direction: "down", steps: 3) == -450,
                  mattermostScrollDelta(direction: "down", steps: 0) == nil,
                  mattermostScrollDelta(direction: "up", steps: 4) == nil,
                  mattermostScrollDelta(direction: "invalid", steps: 1) == nil,
                  mattermostScrollSteps(nil) == 1, mattermostScrollSteps(2) == 2,
                  mattermostScrollSteps(true) == nil, mattermostScrollSteps(1.5) == nil,
                  mattermostScrollSteps(0) == nil, mattermostScrollSteps(4) == nil,
                  mattermostPostSuffix("post_" + valid) == valid,
                  mattermostNavigationPostIdentifier("post_" + valid) == "post_" + valid,
                  mattermostNavigationPostIdentifier("post_user-activity-" + valid) == "post_user-activity-" + valid,
                  mattermostNavigationPostIdentifier("post_user-activity-" + valid + "_" + valid) == "post_user-activity-" + valid + "_" + valid,
                  mattermostPostSuffix("post_user-activity-" + valid) == nil,
                  mattermostPostSuffix("post_user-activity-" + valid + "_" + valid) == nil,
                  mattermostNavigationPostIdentifier("post_user-activity-abc") == nil,
                  mattermostNavigationPostIdentifier("post_user-activity-" + valid + "_") == nil,
                  mattermostNavigationPostIdentifier("post_user-activity-" + valid + "_bad") == nil,
                  mattermostNavigationPostIdentifier("post_user-activity-" + Array(repeating: valid, count: 101).joined(separator: "_")) == nil,
                  mattermostNavigationPostIdentifier("post_textbox") == nil,
                  mattermostThreadSuffix("rhsPost_" + valid, prefix: "rhsPost_") == valid,
                  mattermostThreadSuffix("RHS_ROOT_time_" + valid, prefix: "RHS_ROOT_time_") == valid,
                  mattermostThreadSuffix("rhsPost_textbox", prefix: "rhsPost_") == nil,
                  mattermostThreadSuffix("rhsPost_" + valid, prefix: "RHS_ROOT_time_") == nil,
                  mattermostIsFocusedPost(1, 1, equals: ==),
                  !mattermostIsFocusedPost(2, 1, equals: ==),
                  !mattermostIsFocusedPost(2, Optional<Int>.none, equals: ==),
                  mattermostPostSuffix("post_textbox") == nil,
                  mattermostPostSuffix("post_A9") == nil,
                  mattermostPostSuffix("post_") == nil,
                  mattermostPostSuffix("rhsPost_" + valid) == nil,
                  mattermostPostSuffix("post_abc-def") == nil,
                  mattermostPostSuffix("post_" + String(repeating: "a", count: 65)) == nil,
                  mattermostPostSuffix("post_абв") == nil,
                  mattermostShouldRestoreMouse(original: CGPoint(x: 4, y: 9), current: CGPoint(x: 30, y: 60), target: CGPoint(x: 30, y: 60), buttonsDown: false),
                  !mattermostShouldRestoreMouse(original: CGPoint(x: 4, y: 9), current: CGPoint(x: 35, y: 60), target: CGPoint(x: 30, y: 60), buttonsDown: false),
                  !mattermostShouldRestoreMouse(original: CGPoint(x: 4, y: 9), current: CGPoint(x: 30, y: 60), target: CGPoint(x: 30, y: 60), buttonsDown: true),
                  !mattermostShouldRestoreMouse(original: CGPoint(x: 4, y: 9), current: CGPoint(x: CGFloat.nan, y: 60), target: CGPoint(x: 30, y: 60), buttonsDown: false)]
    guard checks.allSatisfy({ $0 }) else { fputs("mattermost-post-identity-failed\n", stderr); exit(1) }
    print("mattermost-post-identity-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-mattermost-expiry") {
    let now = 1000.0
    let checks = [mattermostRemainingTime(expiresAt: 1_007_000, now: now) == 7,
                  mattermostRemainingTime(expiresAt: 1_000_000, now: now) == nil,
                  mattermostRemainingTime(expiresAt: 999_000, now: now) == nil,
                  mattermostRemainingTime(expiresAt: 1_011_000, now: now) == nil,
                  mattermostRemainingTime(expiresAt: .nan, now: now) == nil,
                  mattermostRemainingTime(expiresAt: 1_007_000, now: .infinity) == nil]
    guard checks.allSatisfy({ $0 }) else { fputs("mattermost-expiry-failed\n", stderr); exit(1) }
    print("mattermost-expiry-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-mattermost-thread-state") {
    let checks = [mattermostThreadContainerCountState(nil) == "unavailable",
                  mattermostThreadContainerCountState(-1) == "unavailable",
                  mattermostThreadContainerCountState(0) == "absent",
                  mattermostThreadContainerCountState(1) == "present",
                  mattermostThreadContainerCountState(2) == "unavailable"]
    guard checks.allSatisfy({ $0 }) else { fputs("mattermost-thread-state-failed\n", stderr); exit(1) }
    print("mattermost-thread-state-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-mattermost-area-state") {
    let checks = [mattermostClassifyArea(globalCount: 1, postCount: 0) == "globalThreads",
                  mattermostClassifyArea(globalCount: 0, postCount: 1) == "chats",
                  mattermostClassifyArea(globalCount: 0, postCount: 0) == nil,
                  mattermostClassifyArea(globalCount: 1, postCount: 1) == nil,
                  mattermostClassifyArea(globalCount: 2, postCount: 0) == nil]
    guard checks.allSatisfy({ $0 }) else { fputs("mattermost-area-state-failed\n", stderr); exit(1) }
    print("mattermost-area-state-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-mattermost-submit-guard") {
    let good = mattermostSubmitAuthorized(expectedPid: 123, expectedZone: "thread", expectedToken: "token", pid: 123, zone: "thread", token: "token")
    let wrongPid = mattermostSubmitAuthorized(expectedPid: 123, expectedZone: "thread", expectedToken: "token", pid: 124, zone: "thread", token: "token")
    let wrongZone = mattermostSubmitAuthorized(expectedPid: 123, expectedZone: "thread", expectedToken: "token", pid: 123, zone: "messages", token: "token")
    let wrongToken = mattermostSubmitAuthorized(expectedPid: 123, expectedZone: "thread", expectedToken: "token", pid: 123, zone: "thread", token: "other")
    let emptyToken = mattermostSubmitAuthorized(expectedPid: 123, expectedZone: "thread", expectedToken: "", pid: 123, zone: "thread", token: "")
    let accepted = mattermostSubmitAccepted(value: "", enabled: false)
    let unknown = mattermostSubmitAccepted(value: "", enabled: nil)
    let notCleared = mattermostSubmitAccepted(value: "draft", enabled: false)
    let stillEnabled = mattermostSubmitAccepted(value: "", enabled: true)
    guard good && !wrongPid && !wrongZone && !wrongToken && !emptyToken && accepted && !unknown && !notCleared && !stillEnabled else { fputs("mattermost-submit-guard-failed\n", stderr); exit(1) }
    print("mattermost-submit-guard-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-mattermost-shortcut-shape") {
    let checks = [mattermostShortcutShape([53], presses: 1, purpose: "cancel"),
                  mattermostShortcutShape([59], presses: 2, purpose: "start"),
                  mattermostShortcutShape([59, 56, 9], presses: 1, purpose: "finish"),
                  !mattermostShortcutShape([36], presses: 1, purpose: "start"),
                  !mattermostShortcutShape([9], presses: 1, purpose: "start"),
                  !mattermostShortcutShape([59, 36], presses: 1, purpose: "start"),
                  !mattermostShortcutShape([55, 76], presses: 1, purpose: "finish"),
                  !mattermostShortcutShape([59, 59], presses: 1, purpose: "start"),
                  !mattermostShortcutShape([53], presses: 3, purpose: "cancel"),
                  !mattermostShortcutShape([59, 53], presses: 1, purpose: "cancel"),
                  !mattermostShortcutShape([53], presses: 1, purpose: "start"),
                  !mattermostShortcutShape([59], presses: 1, purpose: "other"),
                  !mattermostShortcutShape([], presses: 1, purpose: "start")]
    guard checks.allSatisfy({ $0 }) else { fputs("mattermost-shortcut-shape-failed\n", stderr); exit(1) }
    print("mattermost-shortcut-shape-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-telegram-shortcut") {
    let up = telegramChatShortcutPlan(direction: "up", hardwareBefore: [])
    let down = telegramChatShortcutPlan(direction: "down", hardwareBefore: [])
    let expected: CGEventFlags = [.maskCommand, .maskAlternate]
    let checks = [up?.code == 126, down?.code == 125,
                  up?.events.count == 2, down?.events.count == 2,
                  up?.events.first?.down == true, up?.events.first?.flags == expected,
                  up?.events.last?.down == false, up?.events.last?.flags == [],
                  down?.events.last?.flags == [],
                  telegramChatShortcutPlan(direction: "up", hardwareBefore: [55]) == nil,
                  telegramChatShortcutPlan(direction: "down", hardwareBefore: [61]) == nil,
                  telegramChatShortcutPlan(direction: "invalid", hardwareBefore: []) == nil]
    guard checks.allSatisfy({ $0 }) else { fputs("telegram-shortcut-failed\n", stderr); exit(1) }
    print("telegram-shortcut-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-telegram-composer-direct") {
    let roles = ["AXTextField", kAXTextAreaRole as String, kAXTextAreaRole as String, "AXButton"]
    func select(_ nodes: [Int], hidden: @escaping (Int) -> Bool? = { _ in false },
                eligible: @escaping (Int) -> Bool? = { _ in true }, allowed: @escaping () -> Bool = { true },
                role: @escaping (Int) -> String? = { roles[$0] }) -> Int? {
        telegramDirectComposer(children: nodes, allowed: allowed, role: role, hidden: hidden, eligible: eligible)
    }
    let checks = [
        telegramEnabledState(.attributeUnsupported, value: nil) == true,
        telegramEnabledState(.noValue, value: nil) == true,
        telegramEnabledState(.success, value: true) == true,
        telegramEnabledState(.success, value: false) == false,
        telegramEnabledState(.success, value: nil) == nil,
        telegramEnabledState(.cannotComplete, value: nil) == nil,
        select([0, 1, 3]) == 1,  // Search field is not the composer.
        select([0, 1, 2]) == nil, // Ambiguous editors must not be guessed.
        select([1, 2], hidden: { $0 == 2 }) == 1,
        select([1, 2], eligible: { $0 == 1 }) == 1,
        select([0, 1], eligible: { _ in nil }) == nil, // Unknown PID/parent/frame/enabled/writable.
        select([0, 1], hidden: { _ in nil }) == nil,
        select([0, 1], allowed: { false }) == nil,
        select([0, 1], role: { $0 == 0 ? nil : roles[$0] }) == nil,
        select([0, 3]) == nil,
        select(Array(repeating: 1, count: 1001)) == nil,
    ]
    guard checks.allSatisfy({ $0 }) else { fputs("telegram-composer-direct-failed\n", stderr); exit(1) }
    print("telegram-composer-direct-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-telegram-send-geometry") {
    let window = CGRect(x: 560, y: 30, width: 1325, height: 978)
    let editor = CGRect(x: 1001, y: 963, width: 784, height: 26)
    let valid = CGRect(x: 1829, y: 960, width: 40, height: 32)
    let checks = [telegramSendFrameMatches(window: window, editor: editor, button: valid),
                  !telegramSendFrameMatches(window: window, editor: editor, button: CGRect(x: 700, y: 960, width: 40, height: 32)),
                  !telegramSendFrameMatches(window: window, editor: editor, button: CGRect(x: 1829, y: 500, width: 40, height: 32)),
                  !telegramSendFrameMatches(window: window, editor: editor, button: CGRect(x: 1900, y: 960, width: 40, height: 32)),
                  !telegramSendFrameMatches(window: window, editor: editor, button: .zero)]
    guard checks.allSatisfy({ $0 }) else { fputs("telegram-send-geometry-failed\n", stderr); exit(1) }
    print("telegram-send-geometry-ok")
    exit(0)
}

if CommandLine.arguments.contains("--check-telegram-scroll-geometry") {
    let window = CGRect(x: 100, y: 100, width: 1200, height: 800)
    let editor = CGRect(x: 500, y: 800, width: 750, height: 50)
    let left = CGRect(x: 450, y: 160, width: 8, height: 600)
    let right = CGRect(x: 1290, y: 160, width: 8, height: 600)
    let rightDuplicate = CGRect(x: 1280, y: 160, width: 8, height: 600)
    let horizontal = CGRect(x: 800, y: 300, width: 400, height: 8)
    // The button has a failing AXChildren getter. It is a leaf and must not
    // prevent a sibling scrollbar from being discovered; a failed container
    // must still fail the scan, because it could hide another scrollbar.
    let fakeRoles = [kAXWindowRole as String, kAXButtonRole as String, kAXScrollBarRole as String]
    var walked: [Int] = []
    var leafChildrenAsked = false
    let leafScan = telegramScrollWalk(root: 0, maximum: 10, allowed: { true }, hidden: { _ in false },
        role: { fakeRoles[$0] }, children: { node in
            if node == 0 { return [1, 2] }
            leafChildrenAsked = true
            return nil
        }, visit: { node, _ in walked.append(node) })
    let failedContainer = telegramScrollWalk(root: 0, maximum: 10, allowed: { true }, hidden: { _ in false },
        role: { _ in kAXWindowRole as String }, children: { _ in nil as [Int]? }, visit: { _, _ in })
    let boundedScan = telegramScrollWalk(root: 0, maximum: 1, allowed: { true }, hidden: { _ in false },
        role: { fakeRoles[$0] }, children: { node in node == 0 ? [1, 2] : [] }, visit: { _, _ in })
    let branchRoles = [kAXWindowRole as String, "AXGroup", kAXScrollBarRole as String]
    var foundAfterSkippedBranch: [Int] = []
    let skippedLeftBranch = telegramScrollWalk(root: 0, maximum: 10, allowed: { true }, hidden: { _ in false },
        role: { branchRoles[$0] }, children: { node in node == 0 ? [1, 2] : nil },
        skipUnreadable: { $0 == 1 }, visit: { node, _ in foundAfterSkippedBranch.append(node) })
    let failedRightBranch = telegramScrollWalk(root: 0, maximum: 10, allowed: { true }, hidden: { _ in false },
        role: { branchRoles[$0] }, children: { node in node == 0 ? [1, 2] : nil },
        skipUnreadable: { _ in false }, visit: { _, _ in })
    let failedRootCannotSkip = telegramScrollWalk(root: 0, maximum: 10, allowed: { true }, hidden: { _ in false },
        role: { _ in kAXWindowRole as String }, children: { _ in nil as [Int]? },
        skipUnreadable: { _ in true }, visit: { _, _ in })
    let directBars = telegramDirectScrollbars(children: [0, 1, 2], allowed: { true }, hidden: { _ in false },
        role: { $0 == 0 ? "AXGroup" : kAXScrollBarRole as String }, frame: { $0 == 1 ? left : right })
    let directUnknownRole = telegramDirectScrollbars(children: [0, 1], allowed: { true }, hidden: { _ in false },
        role: { $0 == 0 ? nil : kAXScrollBarRole as String }, frame: { _ in right })
    let directMissingFrame = telegramDirectScrollbars(children: [1], allowed: { true }, hidden: { _ in false },
        role: { _ in kAXScrollBarRole as String }, frame: { _ in nil })
    let directTimedOut = telegramDirectScrollbars(children: [1], allowed: { false }, hidden: { _ in false },
        role: { _ in kAXScrollBarRole as String }, frame: { _ in right })
    let directHiddenBars = telegramDirectScrollbars(children: [0, 1, 2], allowed: { true }, hidden: { _ in true },
        role: { $0 == 0 ? nil : kAXScrollBarRole as String }, frame: { $0 == 1 ? left : right })
    let checks = [
        leafScan && walked == [0, 1, 2] && !leafChildrenAsked,
        !failedContainer && !boundedScan,
        skippedLeftBranch && foundAfterSkippedBranch == [0, 1, 2],
        !failedRightBranch && !failedRootCannotSkip,
        directBars?.count == 2 && telegramMessageScrollbar(window: window, editor: nil, bars: directBars?.map(\.1) ?? []) == 1,
        directHiddenBars?.count == 2 && telegramMessageScrollbar(window: window, editor: nil, bars: directHiddenBars?.map(\.1) ?? []) == 1,
        directUnknownRole == nil && directMissingFrame == nil && directTimedOut == nil,
        telegramScrollBranchOutsideRightEdge(window: window, branch: CGRect(x: 120, y: 120, width: 700, height: 600)),
        !telegramScrollBranchOutsideRightEdge(window: window, branch: CGRect(x: 120, y: 120, width: 1160, height: 600)),
        !telegramScrollBranchOutsideRightEdge(window: window, branch: .zero),
        telegramMessageScrollbar(window: window, editor: editor, bars: [left, right]) == 1,
        telegramMessageScrollbar(window: window, editor: nil, bars: [left, right]) == 1,
        telegramMessageScrollbar(window: window, editor: nil, bars: [right]) == 0,
        telegramMessageScrollbar(window: window, editor: nil, bars: [left]) == nil,
        telegramMessageScrollbar(window: window, editor: nil, bars: [right, rightDuplicate]) == nil,
        telegramMessageScrollbar(window: window, editor: nil, bars: [horizontal]) == nil,
        telegramMessageScrollbar(window: CGRect(x: 0, y: 0, width: 100, height: 100), editor: nil, bars: [right]) == nil,
        telegramScrollLeafRole(kAXButtonRole as String),
        telegramScrollLeafRole(kAXScrollBarRole as String),
        !telegramScrollLeafRole(kAXWindowRole as String),
        telegramScrollConfirmed(before: 1, target: 0.97, after: 0.97),
        !telegramScrollConfirmed(before: 1, target: 0.97, after: 1),
        !telegramScrollConfirmed(before: 1, target: 0.97, after: nil),
        !telegramScrollConfirmed(before: 0.5, target: 0.47, after: 0.52),
        telegramScrollConfirmed(before: 0, target: 0, after: nil),
        telegramScrollConfirmed(before: 1, target: 1, after: nil),
        !telegramScrollConfirmed(before: 0.5, target: 0.53, after: 0.5),
        telegramScrollConfirmed(before: 0.5, target: 0.53, after: 0.53),
    ]
    guard checks.allSatisfy({ $0 }) else { fputs("telegram-scroll-geometry-failed\n", stderr); exit(1) }
    print("telegram-scroll-geometry-ok")
    exit(0)
}

signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
termination.setEventHandler { closeSwitcher(cancel: true); exit(0) }
termination.resume()
let interrupt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
interrupt.setEventHandler { closeSwitcher(cancel: true); exit(0) }
interrupt.resume()

let application = NSApplication.shared
application.setActivationPolicy(.prohibited)
_ = NSWorkspace.shared
DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine() {
        guard let data = line.data(using: .utf8),
              let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            print("{\"ok\":false,\"error\":\"invalid-json\"}")
            fflush(stdout)
            continue
        }
        var result = handle(request)
        if let id = request["id"] as? Int { result["id"] = id }
        if let encoded = try? JSONSerialization.data(withJSONObject: result), let text = String(data: encoded, encoding: .utf8) { print(text) }
        fflush(stdout)
    }
    closeSwitcher(cancel: true)
    exit(0)
}
application.run()
