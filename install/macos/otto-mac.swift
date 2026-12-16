// otto-mac: this Mac's windows and what's in them, for `otto desktop` (box/device/src/control-mac.ts), through the Accessibility
// API. A child of otto-device: JSON requests a line each on stdin, {id, op, …}, an answer a line each on stdout,
// {id, text, …} or {id, error, status}. It stays up between requests because a ref (e12) is an AXUIElement it holds.
//
// The Accessibility and Screen Recording permissions are Otto.app's: macOS asks who is responsible for this process,
// which is the app that started it. So it isn't in Otto.app: the app is signed ad hoc, and changing anything in it
// would make it a new program to macOS, its permissions gone, with each version of this file.
import AppKit
import ApplicationServices

// The window id an element belongs to: what CGWindowList and screencapture know a window by. Not in the headers, but
// unchanged since 10.6 and what every window manager uses.
@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ e: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

struct Failure: Error { let message: String; let status: Int }
func fail(_ m: String, _ status: Int = 404) -> Failure { Failure(message: m, status: status) }

// Reading elements

let MESSAGE_TIMEOUT: Float = 3 // seconds an app has for one question; a hung one would otherwise hold it for 6

func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}

func element(_ v: AnyObject?) -> AXUIElement? {
  guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}

func actions(_ e: AXUIElement) -> [String] {
  var v: CFArray?
  return AXUIElementCopyActionNames(e, &v) == .success ? (v as? [String] ?? []) : []
}

func settable(_ e: AXUIElement, _ name: String) -> Bool {
  var b = DarwinBoolean(false)
  return AXUIElementIsAttributeSettable(e, name as CFString, &b) == .success && b.boolValue
}

func windowId(_ e: AXUIElement) -> CGWindowID? {
  var id: CGWindowID = 0
  return _AXUIElementGetWindow(e, &id) == .success && id != 0 ? id : nil
}

func pid(of e: AXUIElement) -> pid_t {
  var p: pid_t = 0
  AXUIElementGetPid(e, &p)
  return p
}

let READ = ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXValue", "AXPosition", "AXSize", "AXEnabled", "AXFocused",
            "AXSelected", "AXChildren", "AXHelp", "AXPlaceholderValue", "AXExpanded", "AXIdentifier", "AXTitleUIElement"]
let TEXT_ROLES: Set = ["TextField", "TextArea", "ComboBox", "SearchField"]
let CHECK_ROLES: Set = ["CheckBox", "RadioButton", "Switch"]
// Pressed by what they are: Chromium doesn't list the press among some of their actions
let PRESS_ROLES: Set = ["Button", "Link", "MenuItem", "MenuBarItem", "CheckBox", "RadioButton", "Switch", "PopUpButton", "MenuButton", "DisclosureTriangle"]
// Chromium says AXExpanded = false of everything: "collapsed" means something only on these
let OPENS: Set = ["PopUpButton", "MenuButton", "ComboBox", "DisclosureTriangle"]
let VALUE_ROLES: Set = ["PopUpButton", "Slider", "Incrementor", "ProgressIndicator", "LevelIndicator", "MenuButton", "ValueIndicator"]

struct Node {
  let e: AXUIElement
  var role = "", subrole = "", label = "", value = "", hint = "", id = ""
  var frame: CGRect?
  var enabled = true, focused = false, selected = false
  var expanded: Bool?, checked: Int?
  var children: [AXUIElement] = []
  var password: Bool { subrole == "AXSecureTextField" }
  var text: Bool { TEXT_ROLES.contains(role) }

  /// All of an element's attributes in one message to its app: one each would take a large page minutes.
  init?(_ e: AXUIElement) {
    self.e = e
    var out: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(e, READ as CFArray, AXCopyMultipleAttributeOptions(), &out) == .success,
          let v = out as? [AnyObject], v.count == READ.count else { return nil }
    func s(_ i: Int) -> String {
      if let s = v[i] as? String { return s }
      if let a = v[i] as? NSAttributedString { return a.string }
      return ""
    }
    func b(_ i: Int) -> Bool? { CFGetTypeID(v[i]) == CFBooleanGetTypeID() ? (v[i] as? Bool) : nil }
    role = s(0).hasPrefix("AX") ? String(s(0).dropFirst(2)) : s(0)
    if role.isEmpty { return nil }
    subrole = s(1)
    let title = s(2).trimmed, desc = s(3).trimmed, help = s(11).trimmed
    if let n = v[4] as? NSNumber { value = n.stringValue } else { value = s(4) }
    var p = CGPoint.zero, z = CGSize.zero
    if CFGetTypeID(v[5]) == AXValueGetTypeID(), CFGetTypeID(v[6]) == AXValueGetTypeID(),
       AXValueGetValue(v[5] as! AXValue, .cgPoint, &p), AXValueGetValue(v[6] as! AXValue, .cgSize, &z) { frame = CGRect(origin: p, size: z) }
    enabled = b(7) ?? true
    focused = b(8) ?? false
    selected = b(9) ?? false
    children = (v[10] as? [AXUIElement] ?? []).filter { !isApp($0) }
    hint = s(12).trimmed
    expanded = b(13)
    id = s(14)
    if CHECK_ROLES.contains(role) || ["AXSwitch", "AXToggle"].contains(subrole) { checked = (v[4] as? NSNumber)?.intValue }
    if role == "StaticText" {
      label = value.trimmed.isEmpty ? (title.isEmpty ? desc : title) : value.trimmed
      value = ""
    } else {
      label = !title.isEmpty ? title : !desc.isEmpty ? desc : help
      if label.isEmpty, let t = element(v[15]) { label = ((attr(t, "AXValue") as? String) ?? (attr(t, "AXTitle") as? String) ?? "").trimmed }
      if ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"].contains(subrole) { label = String(subrole.dropFirst(2)) }
    }
    if password { value = value.isEmpty ? "" : "•••" }
  }
}

extension String {
  var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
  var oneLine: String {
    let s = replacingOccurrences(of: "\n", with: "\\n").replacingOccurrences(of: "\"", with: "\\\"")
    return s.count > 300 ? s.prefix(300) + "…" : s
  }
}

func bounds(_ r: CGRect) -> String { "[\(Int(r.minX)),\(Int(r.minY))][\(Int(r.maxX)),\(Int(r.maxY))]" }

// Refs: numbered on from where the last helper stopped (otto-device says), so one from before a restart is refused, not
// taken for another element.

let KEPT = 20_000
var refs: [Int: AXUIElement] = [:]
var nextRef = max(1, CommandLine.arguments.dropFirst().first.flatMap { Int($0) } ?? 1)

struct Key: Hashable {
  let e: AXUIElement
  static func == (a: Key, b: Key) -> Bool { CFEqual(a.e, b.e) }
  func hash(into h: inout Hasher) { h.combine(CFHash(e)) }
}
var known: [Key: Int] = [:]

/// An element keeps its ref from one dump to the next.
func ref(_ e: AXUIElement) -> Int {
  if let n = known[Key(e: e)] { return n }
  let n = nextRef
  nextRef += 1
  refs[n] = e
  known[Key(e: e)] = n
  if let old = refs.removeValue(forKey: n - KEPT) { known[Key(e: old)] = nil }
  return n
}

func resolve(_ r: String) throws -> Node {
  guard r.hasPrefix("e"), let n = Int(r.dropFirst()) else { throw fail("\(r) is not a ref (e12, from otto desktop ui)", 400) }
  guard let e = refs[n], let node = Node(e) else { throw fail("\(r) is gone: the window changed, or it's from long ago. Run otto desktop ui again") }
  return node
}

/// Whether the keys typed into its app go there: every row of a focused list says it's focused too.
func isFocus(_ e: AXUIElement) -> Bool {
  element(attr(AXUIElementCreateApplication(pid(of: e)), "AXFocusedUIElement")).map { CFEqual($0, e) } ?? false
}

func line(_ n: Node, _ r: Int?, _ press: Bool) -> String {
  var s = n.role
  if !n.label.isEmpty { s += " \"\(n.label.oneLine)\"" }
  if !n.value.isEmpty, n.text || VALUE_ROLES.contains(n.role), n.value != n.label { s += " value=\"\(n.value.oneLine)\"" }
  if n.value.isEmpty, !n.hint.isEmpty, n.hint != n.label { s += " hint=\"\(n.hint.oneLine)\"" }
  if n.label.isEmpty, !n.id.isEmpty, !n.id.hasPrefix("_NS:") { s += " id=\(n.id.oneLine)" }
  if let r { s += " [ref=e\(r)]" }
  if let f = n.frame { s += " \(bounds(f))" }
  if press { s += " click" }
  if n.text { s += " edit" }
  if n.focused, isFocus(n.e) { s += " focused" }
  if let c = n.checked { s += c == 0 ? " unchecked" : c == 1 ? " checked" : " mixed" }
  if n.selected { s += " selected" }
  if let x = n.expanded, x || OPENS.contains(n.role) { s += x ? " expanded" : " collapsed" }
  if !n.enabled { s += " disabled" }
  if n.password { s += " password" }
  return s
}

// Apps and windows

struct Win { let id: CGWindowID; let pid: pid_t; let title: String; let frame: CGRect; let onScreen: Bool }

/// Every app's ordinary windows, front to back, on every Space.
func windows() -> [Win] {
  let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  return list.compactMap { w in
    guard (w[kCGWindowLayer as String] as? Int) == 0, let id = w[kCGWindowNumber as String] as? CGWindowID,
          let pid = w[kCGWindowOwnerPID as String] as? pid_t, let b = w[kCGWindowBounds as String] as? NSDictionary,
          let r = CGRect(dictionaryRepresentation: b), (w[kCGWindowAlpha as String] as? Double ?? 1) > 0 else { return nil }
    return Win(id: id, pid: pid, title: w[kCGWindowName as String] as? String ?? "", frame: r, onScreen: w[kCGWindowIsOnscreen as String] as? Bool ?? false)
  }
}

func front() -> NSRunningApplication? { NSWorkspace.shared.frontmostApplication }

/// The apps a person would name: those in the Dock, and others only when they have a window.
func apps(_ wins: [Win]) -> [NSRunningApplication] {
  let pids = Set(wins.filter { !$0.title.isEmpty }.map(\.pid))
  return NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular || ($0.activationPolicy == .accessory && pids.contains($0.processIdentifier)) }
}

func name(_ a: NSRunningApplication) -> String { a.localizedName ?? a.bundleIdentifier ?? "pid \(a.processIdentifier)" }

func findApp(_ q: String) throws -> NSRunningApplication {
  let wins = windows(), all = apps(wins), w = q.lowercased()
  if let pid = pid_t(q) {
    guard let a = NSRunningApplication(processIdentifier: pid) else { throw fail("no app with pid \(pid)") }
    return a
  }
  let tests: [(NSRunningApplication) -> Bool] = [
    { name($0).lowercased() == w || $0.bundleIdentifier?.lowercased() == w },
    { name($0).lowercased().hasPrefix(w) },
    { name($0).lowercased().contains(w) },
  ]
  for t in tests {
    var hits = all.filter(t)
    if hits.count > 1 {
      let with = hits.filter { a in wins.contains { $0.pid == a.processIdentifier && !$0.title.isEmpty } }
      if !with.isEmpty { hits = with }
    }
    if hits.count == 1 { return hits[0] }
    if hits.count > 1 {
      throw fail("\"\(q)\" could be any of these; give --app its pid: " + hits.map { a in
        "\(a.processIdentifier) \(name(a))" + (wins.first { $0.pid == a.processIdentifier && !$0.title.isEmpty }.map { " \"\($0.title.oneLine)\"" } ?? "")
      }.joined(separator: ", "), 409)
    }
  }
  throw fail("no app \"\(q)\" is open (otto desktop windows)")
}

func axApp(_ a: NSRunningApplication) -> AXUIElement {
  let e = AXUIElementCreateApplication(a.processIdentifier)
  AXUIElementSetMessagingTimeout(e, MESSAGE_TIMEOUT)
  return e
}

/// An app's windows as elements. AXWindows leaves out those on another Space; the main and focused ones are asked for
/// by name, which finds a full-screen app's.
func axWindows(_ app: AXUIElement) -> [AXUIElement] {
  allWindows(app).filter { !isApp($0) }
}

/// While the Mac is locked, macOS gives an app as its own window and its own child, without end.
func isApp(_ e: AXUIElement) -> Bool { CFEqual(e, AXUIElementCreateApplication(pid(of: e))) }

func screenLocked() -> Bool { (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool ?? false }

func lockedFailure() -> Failure { fail("this Mac is locked: macOS doesn't give what's in its windows until it's unlocked", 409) }

private func allWindows(_ app: AXUIElement) -> [AXUIElement] {
  var list = attr(app, "AXWindows") as? [AXUIElement] ?? []
  for k in ["AXFocusedWindow", "AXMainWindow"] {
    if let w = element(attr(app, k)), !list.contains(where: { CFEqual($0, w) }) { list.append(w) }
  }
  return list
}

/// The app and the window (nil: all of them) a request names; the app in front when it names none.
func target(_ q: [String: Any]) throws -> (NSRunningApplication, AXUIElement?) {
  let want = (q["window"] as? String)?.trimmed ?? ""
  if want.isEmpty {
    if let a = q["app"] as? String, !a.isEmpty { return (try findApp(a), nil) }
    guard let a = front() else { throw fail("no app is in front") }
    return (a, nil)
  }
  let wins = windows()
  let id = CGWindowID(want.hasPrefix("w") ? String(want.dropFirst()) : want)
  let app = try (q["app"] as? String).flatMap { $0.isEmpty ? nil : try findApp($0) }
  let hits = wins.filter { w in
    (app == nil || w.pid == app!.processIdentifier) && (id != nil ? w.id == id : w.title.lowercased().contains(want.lowercased()))
  }
  if id == nil, hits.count > 1 { throw fail("\"\(want)\" could be any of these: " + hits.map { "w\($0.id) \"\($0.title.oneLine)\"" }.joined(separator: ", "), 409) }
  guard let w = hits.first, let a = NSRunningApplication(processIdentifier: w.pid) else { throw fail("no window \(want) (otto desktop windows)") }
  guard let e = axWindows(axApp(a)).first(where: { windowId($0) == w.id }) else {
    if screenLocked() { throw lockedFailure() }
    throw fail("\(name(a))'s window w\(w.id) is on another Space, where macOS shows its picture but not its elements: otto desktop screenshot --window w\(w.id), or otto desktop focus w\(w.id) to go there", 409)
  }
  return (a, e)
}

// Electron apps and Chrome build their tree only for who asks, each its own way. And Chromium gives a page none while
// its window is covered or hidden, if it wasn't built before; whether a page that had one keeps it then is up to the app
// (2026-12: Slack's and Obsidian's stay, T3 Code's went). What was asked stays asked, as a screen reader leaves it.

var asked = Set<pid_t>()

func wake(_ a: NSRunningApplication) {
  let pid = a.processIdentifier
  guard !asked.contains(pid), let how = chromium(a) else { return }
  asked.insert(pid)
  let app = axApp(a)
  AXUIElementSetAttributeValue(app, how as CFString, kCFBooleanTrue)
  // The tree comes a moment later, the web page's last
  var before = -1
  for _ in 0..<20 {
    usleep(200_000)
    let n = axWindows(app).reduce(0) { $0 + web($1, 0) }
    if n > 0, n == before { break }
    before = n
  }
}

func chromium(_ a: NSRunningApplication) -> String? {
  guard let dir = a.bundleURL?.appendingPathComponent("Contents/Frameworks"),
        let list = try? FileManager.default.contentsOfDirectory(atPath: dir.path) else { return nil }
  if list.contains("Electron Framework.framework") { return "AXManualAccessibility" }
  return list.contains { $0.hasSuffix(" Framework.framework") && ["Chrom", "Edge", "Brave", "Vivaldi", "Opera", "Arc"].contains(where: $0.contains) } ? "AXEnhancedUserInterface" : nil
}

/// How many elements are under the web pages in e, looked at a few levels down: whether a page's tree has come.
func web(_ e: AXUIElement, _ depth: Int, inside: Bool = false) -> Int {
  if depth > 14 { return 0 }
  let here = inside || attr(e, "AXRole") as? String == "AXWebArea"
  let kids = attr(e, "AXChildren") as? [AXUIElement] ?? []
  return (inside ? 1 : 0) + kids.prefix(40).reduce(0) { $0 + web($1, depth + 1, inside: here) }
}

// The dump

let QUIET: Set = ["Group", "Unknown", "SplitGroup", "ScrollArea", "LayoutArea", "LayoutItem", "Row", "Cell", "Column", "List", "Outline", "Table",
                  "Splitter", "ScrollBar", "Toolbar", "WebArea", "GenericElement", "ListMarker", "Image", "TabGroup", "Grid", "MenuBar", "Menu"]
let MAX_LINES = 1500
let MAX_SECONDS = 20.0

final class Dump {
  var lines: [String] = []
  var hidden = 0, cut = false
  let all: Bool, depth: Int, view: CGRect?, until = Date().addingTimeInterval(MAX_SECONDS)
  init(all: Bool, depth: Int, view: CGRect?) { self.all = all; self.depth = depth; self.view = view }

  private var presses = 0

  func walk(_ e: AXUIElement, _ level: Int, _ above: String) {
    if lines.count >= MAX_LINES || Date() > until { cut = true; return }
    guard let n = Node(e) else { return }
    // Rows scrolled out of a virtual list are left a pixel high
    let empty = n.frame.map { $0.width <= 1 || $0.height <= 1 } ?? false
    if !all {
      if n.role == "ScrollBar" || n.role == "Splitter" { return }
      if let f = n.frame, let view, !empty, !f.intersects(view) { hidden += 1; return }
    }
    let press = n.role != "StaticText" && (PRESS_ROLES.contains(n.role) || actions(e).contains("AXPress"))
    // A button's own text again, as its child
    let echo = n.role == "StaticText" && (n.label.isEmpty || above.contains(n.label))
    let plain = QUIET.contains(n.role) && n.label.isEmpty
    let show = all || (!empty && !echo && (!plain || n.focused && isFocus(e)))
    if !show && empty && n.role == "StaticText" && !echo { hidden += 1 }
    if show {
      lines.append(String(repeating: "  ", count: level) + line(n, ref(e), press))
      if press { presses += 1 }
      if level >= depth { return }
    }
    if n.role == "StaticText" && !all { return }
    let start = lines.count, before = presses
    for c in n.children { walk(c, show ? level + 1 : level, show && !n.label.isEmpty ? n.label : above) }
    // A nameless group that takes a click is a card or a custom button, shown over its text; but web pages put click
    // handlers on whole pages too, so not when there's something to click inside
    if !show, press, !empty, presses == before {
      for i in start..<lines.count { lines[i] = "  " + lines[i] }
      lines.insert(String(repeating: "  ", count: level) + line(n, ref(e), true), at: start)
      presses += 1
    }
  }
}

func ui(_ q: [String: Any]) throws -> [String: Any] {
  let (app, win) = try target(q)
  wake(app)
  let all = q["all"] as? Bool ?? false, depth = q["depth"] as? Int ?? 1000
  let root = axApp(app), isFront = front()?.processIdentifier == app.processIdentifier
  var out: [String] = [], hidden = 0, cut = false
  func add(_ e: AXUIElement, _ view: CGRect?) {
    let d = Dump(all: all, depth: depth, view: view)
    for c in Node(e)?.children ?? [] { d.walk(c, 0, "") }
    out += d.lines
    hidden += d.hidden
    cut = cut || d.cut
  }
  if q["menu"] as? Bool ?? false {
    guard let bar = element(attr(root, "AXMenuBar")) else { throw fail("\(name(app)) has no menu bar") }
    out.append("# menu bar \(name(app))")
    // Closed menus have no size on screen, but their items can be clicked all the same
    let d = Dump(all: true, depth: depth, view: nil)
    for c in Node(bar)?.children ?? [] { d.walk(c, 0, "") }
    out += d.lines.filter { !$0.trimmed.hasPrefix("Menu [") }
    cut = d.cut
  } else {
    let list = win.map { [$0] } ?? axWindows(root)
    if list.isEmpty {
      if screenLocked() { throw lockedFailure() }
      let other = windows().filter { $0.pid == app.processIdentifier && !$0.title.isEmpty }
      throw fail("\(name(app)) has no window " + (other.isEmpty ? "open" : "on this Space (it has \(other.map { "w\($0.id) \"\($0.title.oneLine)\"" }.joined(separator: ", ")) on another): otto desktop focus --app takes the user's screen there"))
    }
    for w in list {
      let n = Node(w)
      out.append("# window \(name(app))" + (windowId(w).map { " w\($0)" } ?? "") + (n.map { $0.label.isEmpty ? "" : " \"\($0.label.oneLine)\"" } ?? "")
        + (isFront && (attr(w, "AXMain") as? Bool ?? false) ? " active" : "") + (attr(w, "AXMinimized") as? Bool ?? false ? " minimized" : "")
        + (n?.frame.map { " \(bounds($0))" } ?? ""))
      add(w, n?.frame)
    }
  }
  if chromium(app) != nil, !out.contains(where: { $0.contains("WebArea") }), q["menu"] as? Bool != true {
    out.append("(its page isn't here: \(name(app)) has it only while some of the window shows on the screen, and this one is covered or hidden. otto desktop screenshot still shows it; otto desktop focus --app brings it up, over what the user is doing)")
  }
  if hidden > 0 { out.append("(\(hidden) more out of view: --all for them too)") }
  if cut { out.append("(cut short: a large tree. --window, or --depth N, for less)") }
  return ["text": out.joined(separator: "\n"), "next": nextRef]
}

func listWindows() -> [String: Any] {
  let wins = windows(), f = front()?.processIdentifier
  var out: [String] = []
  for a in apps(wins).sorted(by: { ($0.processIdentifier == f ? 0 : 1, name($0).lowercased()) < ($1.processIdentifier == f ? 0 : 1, name($1).lowercased()) }) {
    let pid = a.processIdentifier, ax = axWindows(axApp(a))
    out.append("\(name(a)) \(a.bundleIdentifier ?? "") pid=\(pid)" + (pid == f ? " front" : "") + (a.isHidden ? " hidden" : ""))
    var seen = Set<CGWindowID>()
    for e in ax {
      guard let id = windowId(e), let n = Node(e) else { continue }
      seen.insert(id)
      out.append("  w\(id) \"\(n.label.oneLine)\"" + (n.frame.map { " \(bounds($0))" } ?? "") + (attr(e, "AXMinimized") as? Bool ?? false ? " minimized" : ""))
    }
    // An app keeps windows it never shows; one on another Space has a title and a size
    for w in wins where w.pid == pid && !seen.contains(w.id) && !w.title.isEmpty && w.frame.height > 60 {
      out.append("  w\(w.id) \"\(w.title.oneLine)\" \(bounds(w.frame))" + (w.onScreen ? "" : " offscreen"))
    }
  }
  return ["text": out.joined(separator: "\n")]
}

// Acting

/// The element a request means: its ref, or the one with that text (or label) in an app's windows.
func pick(_ q: [String: Any]) throws -> Node {
  if let r = q["ref"] as? String { return try resolve(r) }
  guard let t = (q["text"] as? String)?.trimmed.lowercased(), !t.isEmpty else { throw fail("which element: a ref (e12, from otto desktop ui), or --text", 400) }
  let (app, win) = try target(q)
  wake(app)
  var exact: [Node] = [], partial: [Node] = []
  let until = Date().addingTimeInterval(MAX_SECONDS)
  func look(_ e: AXUIElement) {
    guard Date() < until, let n = Node(e) else { return }
    let l = n.label.lowercased()
    if l == t { exact.append(n) } else if l.contains(t), n.role != "WebArea" { partial.append(n) }
    for c in n.children { look(c) }
  }
  for w in win.map({ [$0] }) ?? axWindows(axApp(app)) { for c in Node(w)?.children ?? [] { look(c) } }
  // A button before the text in it
  let rank = { (n: Node) in n.role == "StaticText" ? 1 : 0 }
  if exact.isEmpty, partial.isEmpty, screenLocked() { throw lockedFailure() }
  let hits = exact.filter { rank($0) == 0 } + exact.filter { rank($0) == 1 } + partial.filter { rank($0) == 0 } + partial.filter { rank($0) == 1 }
  let i = q["index"] as? Int ?? 0
  guard i >= 0, i < hits.count else { throw fail("nothing in \(name(app)) says \"\(q["text"] as? String ?? "")\"" + (hits.isEmpty ? "" : " \(i + 1) times")) }
  return hits[i]
}

func does(_ e: AXUIElement, _ action: String) throws {
  let r = AXUIElementPerformAction(e, action as CFString)
  // An action that opens a menu or a dialog answers only once that closes: the timeout says it began
  if r != .success && r != .cannotComplete { throw fail("macOS refused \(action) there (\(r.rawValue))", 502) }
}

func click(_ q: [String: Any]) throws -> [String: Any] {
  let n = try pick(q)
  if !n.enabled { throw fail("it's disabled: \(line(n, nil, false))", 409) }
  let want = q["right"] as? Bool ?? false ? ["AXShowMenu"] : ["AXPress", "AXPick", "AXConfirm", "AXOpen"]
  // The text of a button, or an icon in it: the press is the button's
  var at: AXUIElement? = n.e
  for _ in 0..<5 {
    guard let e = at else { break }
    let has = actions(e)
    if let a = want.first(where: has.contains) {
      try does(e, a)
      return ["text": "\(want[0] == "AXShowMenu" ? "right-clicked" : "clicked") \(line(Node(e) ?? n, nil, false))"]
    }
    at = element(attr(e, "AXParent"))
  }
  // A row of a list is chosen, not pressed
  at = n.e
  for _ in 0..<5 {
    guard let e = at else { break }
    if want[0] == "AXPress", settable(e, "AXSelected"), AXUIElementSetAttributeValue(e, "AXSelected" as CFString, kCFBooleanTrue) == .success {
      return ["text": "selected \(line(Node(e) ?? n, nil, false))"]
    }
    at = element(attr(e, "AXParent"))
  }
  let c = n.frame.map { " otto desktop click \(Int($0.midX)) \(Int($0.midY)) clicks there, with its window in front" } ?? ""
  throw fail("it takes no click: \(line(n, nil, false)).\(c)", 409)
}

/// In a web page, Chromium's or Safari's.
func onPage(_ e: AXUIElement) -> Bool {
  var names: CFArray?
  return AXUIElementCopyAttributeNames(e, &names) == .success && (names as? [String] ?? []).contains("AXDOMIdentifier")
}

func type(_ q: [String: Any]) throws -> [String: Any] {
  let text = q["value"] as? String ?? "", append = q["append"] as? Bool ?? false, submit = q["submit"] as? Bool ?? false
  guard q["ref"] != nil || q["text"] != nil else { // into the app's own focused field, by keys
    let app = try keysTo(q)
    keys(text, app.processIdentifier)
    if submit { try press("enter", app.processIdentifier) }
    return ["text": "typed \(text.count) characters into \(name(app))"]
  }
  let n = try pick(q), p = pid(of: n.e)
  if !n.enabled { throw fail("it's disabled: \(line(n, nil, false))", 409) }
  AXUIElementSetAttributeValue(n.e, "AXFocused" as CFString, kCFBooleanTrue)
  var focused = false
  for _ in 0..<10 where !focused { usleep(30_000); focused = isFocus(n.e) }
  let old = attr(n.e, "AXValue") as? String ?? "", want = append ? old + text : text
  var how = "typed"
  // A page's field is typed into: a value set on a rich text editor (Slack's, T3 Code's) changes what it shows, and the
  // page never hears of it. Anything else is set, which needs no focus
  if focused, onPage(n.e) {
    var r = CFRange(location: append ? old.utf16.count : 0, length: append ? 0 : old.utf16.count)
    if let v = AXValueCreate(.cfRange, &r) { AXUIElementSetAttributeValue(n.e, "AXSelectedTextRange" as CFString, v) }
    usleep(50_000)
    if text.isEmpty { if !append, !old.isEmpty { try press("backspace", p) } } else { keys(text, p) }
  } else if settable(n.e, "AXValue"), AXUIElementSetAttributeValue(n.e, "AXValue" as CFString, want as CFString) == .success {
    how = onPage(n.e) ? "set (its page may not have noticed: the app's keyboard focus is elsewhere)" : "set"
  } else { throw fail("it takes no text: \(line(n, nil, false))", 409) }
  var took = n.password
  for _ in 0..<10 where !took { usleep(50_000); took = (attr(n.e, "AXValue") as? String)?.trimmed == want.trimmed }
  if !took {
    let emoji = how == "typed" && text.unicodeScalars.contains { $0.value > 0xffff }
    how += emoji ? " (but not the emoji: a page takes none as keys)" : " (it reads differently now: see below)"
  }
  if submit {
    if isFocus(n.e) { try press("enter", p) } else { try does(n.e, "AXConfirm") }
  }
  return ["text": "\(how): \(line(Node(n.e) ?? n, nil, false))"]
}

/// The app keys go to; with a window named, only if it's the one that has the app's keyboard.
func keysTo(_ q: [String: Any]) throws -> NSRunningApplication {
  let (app, win) = try target(q)
  if let win, let f = element(attr(axApp(app), "AXFocusedWindow")), !CFEqual(f, win) {
    throw fail("\(name(app))'s keys go to another of its windows, \(windowId(f).map { "w\($0)" } ?? "?"): type into an element of this one (a ref) instead", 409)
  }
  return app
}

// Keys, to one app only: they reach it behind other windows, and nothing else sees them

let KEYS: [String: CGKeyCode] = [
  "enter": 36, "return": 36, "tab": 48, "space": 49, "backspace": 51, "delete": 117, "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126,
  "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101,
  "f10": 109, "f11": 103, "f12": 111,
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18,
  "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
  "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
]
let MODS: [String: CGEventFlags] = ["cmd": .maskCommand, "shift": .maskShift, "alt": .maskAlternate, "option": .maskAlternate, "ctrl": .maskControl]

func press(_ combo: String, _ pid: pid_t) throws {
  var flags = CGEventFlags()
  let parts = combo.lowercased().split(separator: "+").map(String.init)
  for m in parts.dropLast() {
    guard let f = MODS[m] else { throw fail("no modifier \"\(m)\": cmd, shift, alt, ctrl", 400) }
    flags.insert(f)
  }
  guard let k = parts.last, let code = KEYS[k] else { throw fail("no key \"\(combo)\": a letter, digit or \(KEYS.keys.filter { $0.count > 1 }.sorted().joined(separator: ", ")), with cmd+ shift+ alt+ ctrl+", 400) }
  for down in [true, false] {
    let ev = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
    ev?.flags = flags
    ev?.postToPid(pid)
    usleep(8000)
  }
}

func keys(_ text: String, _ pid: pid_t) {
  for (i, l) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
    if i > 0 { try? press("shift+enter", pid) } // a chat box sends at a plain Enter
    for ch in l { key(Array(String(ch).utf16), pid) } // one a key: Chromium drops an event with several
  }
}

func key(_ u: [UInt16], _ pid: pid_t) {
  for down in [true, false] {
    let ev = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
    ev?.flags = []
    ev?.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u)
    ev?.postToPid(pid)
    usleep(2000)
  }
}

func focus(_ q: [String: Any]) throws -> [String: Any] {
  let n = try pick(q)
  guard AXUIElementSetAttributeValue(n.e, "AXFocused" as CFString, kCFBooleanTrue) == .success else { throw fail("it takes no focus: \(line(n, nil, false))", 409) }
  return ["text": "focused \(line(Node(n.e) ?? n, nil, false))"]
}

func scroll(_ q: [String: Any]) throws -> [String: Any] {
  let n = try pick(q)
  try does(n.e, "AXScrollToVisible")
  usleep(200_000)
  return ["text": "in view: \(line(Node(n.e) ?? n, nil, false))"]
}

func bringToFront(_ q: [String: Any]) throws -> [String: Any] {
  var app: NSRunningApplication, win: AXUIElement?
  do { (app, win) = try target(q) } catch let f as Failure {
    // On another Space: going to its app goes there
    guard f.status == 409, let want = q["window"] as? String, let id = CGWindowID(want.hasPrefix("w") ? String(want.dropFirst()) : want),
          let w = windows().first(where: { $0.id == id }), let a = NSRunningApplication(processIdentifier: w.pid) else { throw f }
    (app, win) = (a, nil)
  }
  if let win {
    AXUIElementSetAttributeValue(win, "AXMinimized" as CFString, kCFBooleanFalse)
    AXUIElementPerformAction(win, "AXRaise" as CFString)
  }
  // Set on the app element: NSRunningApplication.activate is only a request, which macOS turns down from a background process
  AXUIElementSetAttributeValue(axApp(app), "AXFrontmost" as CFString, kCFBooleanTrue)
  for _ in 0..<20 {
    usleep(50_000)
    RunLoop.main.run(mode: .default, before: Date())
    if front()?.processIdentifier == app.processIdentifier { return ["text": "\(name(app)) is in front"] }
  }
  throw fail("\(name(app)) didn't come to the front", 502)
}

func close(_ q: [String: Any]) throws -> [String: Any] {
  guard let win = try target(q).1 else { throw fail("which window: w123 (otto desktop windows), or part of its title", 400) }
  guard let b = element(attr(win, "AXCloseButton")) else { throw fail("that window has no close button", 409) }
  let title = Node(win)?.label.oneLine ?? ""
  try does(b, "AXPress")
  return ["text": "closed \"\(title)\" (its app may ask to save first)"]
}

/// What a click at a point, or a key, would reach: checked before one goes through the screen (control-mac.ts).
func at(_ q: [String: Any]) throws -> [String: Any] {
  let want = try (q["app"] as? String).flatMap { $0.isEmpty ? nil : try findApp($0) }
  guard let x = q["x"] as? Double, let y = q["y"] as? Double else {
    guard let f = front() else { throw fail("no app is in front") }
    if let want, want.processIdentifier != f.processIdentifier { throw fail("\(name(f)) is in front, not \(name(want))", 409) }
    return ["text": name(f)]
  }
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  let hit = list.first { w in
    guard let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b) else { return false }
    // A layer over the whole screen that clicks go through (the Dock's, a screen recorder's)
    if (w[kCGWindowLayer as String] as? Int ?? 0) != 0, r.width > 1000, r.height > 600 { return false }
    return (w[kCGWindowAlpha as String] as? Double ?? 1) > 0 && r.contains(CGPoint(x: x, y: y))
  }
  let owner = hit?[kCGWindowOwnerName as String] as? String ?? "the desktop", title = hit?[kCGWindowName as String] as? String ?? ""
  if let want, (hit?[kCGWindowOwnerPID as String] as? pid_t) != want.processIdentifier {
    throw fail("\(owner) is at \(Int(x)),\(Int(y)), not \(name(want)): otto desktop focus --app \"\(name(want))\" first (it takes the user's screen)", 409)
  }
  return ["text": owner + (title.isEmpty ? "" : " \"\(title.oneLine)\"")]
}

// Pictures

/// The screen, or a window wherever it is (behind others too), at one pixel a point: a place in the picture, plus the
/// origin given, is the place otto desktop click takes. full: every pixel.
func screenshot(_ q: [String: Any]) throws -> [String: Any] {
  guard CGPreflightScreenCaptureAccess() else { throw fail("Otto may not see this Mac's screen: turn on Otto in System Settings, Privacy & Security, Screen & System Audio Recording", 403) }
  let file = NSTemporaryDirectory() + "otto-mac-\(ProcessInfo.processInfo.processIdentifier).png"
  defer { try? FileManager.default.removeItem(atPath: file) }
  var args = ["-x", "-t", "png"], frame = CGDisplayBounds(CGMainDisplayID()), what = "the screen"
  if q["app"] as? String ?? "" != "" || q["window"] as? String ?? "" != "" {
    let wins = windows(), want = (q["window"] as? String ?? "").trimmed
    let app = try (q["app"] as? String).flatMap { $0.isEmpty ? nil : try findApp($0) }
    let id = CGWindowID(want.hasPrefix("w") ? String(want.dropFirst()) : want)
    let hits = wins.filter { w in
      (app == nil || w.pid == app!.processIdentifier) && (want.isEmpty ? !w.title.isEmpty && w.frame.height > 60 : id != nil ? w.id == id : w.title.lowercased().contains(want.lowercased()))
    }
    guard let w = hits.first(where: \.onScreen) ?? hits.first else { throw fail("no such window (otto desktop windows)") }
    args += ["-o", "-l", String(w.id)]
    frame = w.frame
    what = "w\(w.id) \"\(w.title.oneLine)\""
  } else { args += ["-m"] }
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  p.arguments = args + [file]
  p.standardError = FileHandle.nullDevice
  p.standardOutput = FileHandle.nullDevice
  try p.run()
  p.waitUntilExit()
  guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: file) as CFURL, nil), var img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    throw fail("macOS gave no picture of \(what) (the Mac locked, or the window gone)", 502)
  }
  var w = Double(img.width), h = Double(img.height)
  if !(q["full"] as? Bool ?? false) { (w, h) = (frame.width, frame.height) }
  if let max = q["max"] as? Double, max > 0, Swift.max(w, h) > max { let k = max / Swift.max(w, h); (w, h) = (w * k, h * k) }
  if Int(w) != img.width, let ctx = CGContext(data: nil, width: Int(w), height: Int(h), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) {
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: Int(w), height: Int(h)))
    if let small = ctx.makeImage() { img = small }
  }
  guard let png = NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:]) else { throw fail("the picture couldn't be made", 502) }
  let k = Double(img.width) / frame.width
  return ["text": "\(img.width)x\(img.height) \(what) at \(Int(frame.minX)),\(Int(frame.minY))" + (abs(k - 1) < 0.01 ? "" : " (scaled by \(String(format: "%.2f", k)): divide by it for otto desktop click)"),
          "png": png.base64EncodedString()]
}

func handle(_ q: [String: Any]) throws -> [String: Any] {
  let op = q["op"] as? String ?? ""
  if op == "screenshot" { return try screenshot(q) }
  guard AXIsProcessTrusted() else {
    throw fail("Otto may not control this Mac yet: turn on Otto in System Settings, Privacy & Security, Accessibility (a Mac managed by a company may not let you)", 403)
  }
  switch op {
  case "windows": return listWindows()
  case "ui": return try ui(q)
  case "click": return try click(q)
  case "type": return try type(q)
  case "focus": return try q["ref"] != nil || q["text"] != nil ? focus(q) : bringToFront(q)
  case "close": return try close(q)
  case "where":
    let n = try pick(q)
    guard let f = n.frame else { throw fail("it has no place on the screen: \(line(n, nil, false))", 409) }
    let d = try JSONSerialization.data(withJSONObject: ["x": Int(f.midX), "y": Int(f.midY), "app": String(pid(of: n.e))])
    return ["text": String(data: d, encoding: .utf8) ?? ""]
  case "scroll": return try scroll(q)
  case "at": return try at(q)
  case "pointer":
    guard let p = CGEvent(source: nil)?.location else { throw fail("macOS doesn't say where the pointer is") }
    return ["text": "{\"x\":\(p.x),\"y\":\(p.y)}"]
  case "key":
    let app = try keysTo(q)
    try press(q["key"] as? String ?? "", app.processIdentifier)
    return ["text": "pressed \(q["key"] as? String ?? "") in \(name(app))"]
  default: throw fail("no such op: \(op)", 400)
  }
}

setvbuf(stdout, nil, _IOLBF, 0)
while let l = readLine() {
  RunLoop.main.run(mode: .default, before: Date()) // the list of apps is kept current by the run loop only
  autoreleasepool {
    let q = (try? JSONSerialization.jsonObject(with: Data(l.utf8))) as? [String: Any] ?? [:]
    var r: [String: Any]
    do { r = try handle(q) } catch let f as Failure { r = ["error": f.message, "status": f.status] } catch { r = ["error": "\(error)", "status": 502] }
    r["id"] = q["id"] ?? 0
    if let d = try? JSONSerialization.data(withJSONObject: r), let s = String(data: d, encoding: .utf8) { print(s) }
  }
}
