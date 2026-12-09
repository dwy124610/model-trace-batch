import AppKit
import ApplicationServices

guard AXIsProcessTrusted() else { exit(77) }
let args = Array(CommandLine.arguments.dropFirst())
let locate = args == ["--locate"]
let port = args.first.flatMap(Int.init)
let pid = args.dropFirst().first.flatMap(Int32.init)

func value<T>(_ element: AXUIElement, _ key: String) -> T? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &result) == .success else { return nil }
    return result as? T
}

let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.yetone.magpie")
var desktop: AXUIElement?
for app in apps where pid == nil || app.processIdentifier == pid {
    let root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 2)
    _ = AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    guard let windows: [AXUIElement] = value(root, "AXWindows"), !windows.isEmpty else { continue }
    if locate { print(app.processIdentifier); exit(0) }
    desktop = root
    break
}
guard let desktop, let port else { exit(78) }

func shellArea(_ node: AXUIElement) -> AXUIElement? {
    let role: String? = value(node, "AXRole")
    if role == "AXWebArea" { return node }
    for child in value(node, "AXChildren") as [AXUIElement]? ?? [] {
        if let shell = shellArea(child) { return shell }
    }
    return nil
}

func owner(_ item: AXUIElement) -> AXUIElement? {
    var node = item
    for _ in 0..<24 {
        let role: String? = value(node, "AXRole")
        if role == "AXWebArea" { return node }
        guard let parent: AXUIElement = value(node, "AXParent") else { return nil }
        node = parent
    }
    return nil
}

func control(_ role: String, _ labels: [String], inside: Bool = false) -> AXUIElement? {
    guard let windows: [AXUIElement] = value(desktop, "AXWindows"),
          let window = windows.first(where: { value($0, "AXMain") as Bool? == true }) ?? windows.first,
          let shell = shellArea(window) else { return nil }
    AXUIElementSetMessagingTimeout(shell, 5)
    for label in labels {
        let query: [String: Any] = ["AXSearchKey": role + "SearchKey", "AXSearchText": label,
                                    "AXDirection": "AXDirectionNext", "AXResultsLimit": 16]
        var result: CFTypeRef?
        guard AXUIElementCopyParameterizedAttributeValue(shell, "AXUIElementsForSearchPredicate" as CFString,
              query as CFDictionary, &result) == .success, let items = result as? [AXUIElement] else { continue }
        if let item = items.first(where: { item in
            guard let area = owner(item), ["AXTitle", "AXDescription", "AXValue"].contains(where: {
                value(item, $0) as String? == label
            }) else { return false }
            if !inside { return CFEqual(area, shell) }
            guard let url: URL = value(area, "AXURL") else { return false }
            return url.port == port && ["127.0.0.1", "localhost"].contains(url.host ?? "")
        }) { return item }
    }
    return nil
}

func press(_ item: AXUIElement?) -> Bool {
    guard let item else { return false }
    return AXUIElementPerformAction(item, kAXPressAction as CFString) == .success
}

func button(_ labels: [String], timeout: Double = 8) -> AXUIElement? {
    let end = Date().addingTimeInterval(timeout)
    repeat {
        if let item = control("AXButton", labels) { return item }
        RunLoop.current.run(until: Date().addingTimeInterval(0.25))
    } while Date() < end
    return nil
}

func openModelTrace() -> Bool {
    let names = ["gpt 降智指纹批检", "gpt 降智指紋批檢", "GPT downgrade fingerprint checks", "模型指纹批检", "模型指紋批檢", "Batch model fingerprints"]
    if control("AXButton", names) == nil && !press(button(["插件", "外掛程式", "Plugins"])) { return false }
    guard press(button(names)) else { return false }
    let end = Date().addingTimeInterval(18)
    var retried = false
    repeat {
        if control("AXHeading", ["批量检测"], inside: true) != nil,
           control("AXButton", ["开始检测"], inside: true) != nil { return true }
        if !retried, let retry = control("AXButton", ["重试", "重試", "Retry"]) { retried = press(retry) }
        RunLoop.current.run(until: Date().addingTimeInterval(0.25))
    } while Date() < end
    return false
}

guard openModelTrace() && openModelTrace() else {
    print("原生 Magpie 侧栏未能两次打开批量检测页。"); exit(1)
}
print("原生 Magpie「插件 → gpt 降智指纹批检」两次打开通过。")
