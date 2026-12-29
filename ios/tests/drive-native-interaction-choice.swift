import ApplicationServices
import Foundation

struct FixtureFailure: Error, CustomStringConvertible {
    let description: String
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func elements(_ parent: AXUIElement, depth: Int = 0) -> [AXUIElement] {
    guard depth < 16 else { return [] }
    let children = (attribute(parent, kAXChildrenAttribute) as? [AXUIElement]) ?? []
    return [parent] + children.flatMap { elements($0, depth: depth + 1) }
}

func value(_ element: AXUIElement, _ name: String) -> String {
    (attribute(element, name) as? String) ?? ""
}

func frame(_ element: AXUIElement) throws -> CGRect {
    guard let pos = attribute(element, kAXPositionAttribute), let size = attribute(element, kAXSizeAttribute),
          CFGetTypeID(pos) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else {
        throw FixtureFailure(description: "Button has no accessibility bounds")
    }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(pos as! AXValue, .cgPoint, &point), AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else {
        throw FixtureFailure(description: "Cannot read button accessibility bounds")
    }
    return CGRect(origin: point, size: dimensions)
}

let appPid = pid_t(CommandLine.arguments[1])!
let mode = CommandLine.arguments[2]
let receiptURL = URL(fileURLWithPath: CommandLine.arguments[3])
let app = AXUIElementCreateApplication(appPid)

func button(_ title: String) throws -> AXUIElement {
    let deadline = Date().addingTimeInterval(6)
    repeat {
        if let match = elements(app).first(where: { element in
            value(element, kAXRoleAttribute) == kAXButtonRole &&
                [kAXTitleAttribute, kAXDescriptionAttribute].contains { value(element, $0) == title }
        }) { return match }
        Thread.sleep(forTimeInterval: 0.1)
    } while Date() < deadline
    let labels = elements(app).map { "\(value($0, kAXRoleAttribute))|\(value($0, kAXTitleAttribute))|\(value($0, kAXDescriptionAttribute))" }
    throw FixtureFailure(description: "Button \(title) was not rendered: \(labels)")
}

func press(_ button: AXUIElement) throws {
    let result = AXUIElementPerformAction(button, kAXPressAction as CFString)
    guard result == .success else {
        throw FixtureFailure(description: "Rendered control did not accept the native press action: \(result.rawValue)")
    }
}

func main() throws {
    guard AXIsProcessTrusted() else {
        throw FixtureFailure(description: "Mac Accessibility access is required for Catalyst interaction tests")
    }
    for title in ["Alpha pick", "Beta pick", "Gamma pick", "Delta pick"] {
        let choice = try button(title)
        let bounds = try frame(choice)
        // A 44-point iOS row is about 34 screen points in scaled Catalyst windows.
        guard bounds.height >= 33, bounds.width >= 180 else {
            throw FixtureFailure(description: "\(title) has an undersized hit target: \(bounds.size)")
        }
        try press(choice)
    }
    let submit = try button(mode == "question" ? "提交回答" : "接受并提交")
    try press(submit)
    let deadline = Date().addingTimeInterval(6)
    while !FileManager.default.fileExists(atPath: receiptURL.path), Date() < deadline {
        Thread.sleep(forTimeInterval: 0.1)
    }
    guard let data = try? Data(contentsOf: receiptURL),
          let receipt = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let body = receipt["body"] as? [String: Any],
          receipt["method"] as? String == "POST",
          receipt["path"] as? String == "/api/sessions/claude-mac/choice-session/interactions/ask-native/respond" else {
        throw FixtureFailure(description: "No scoped interaction POST observed after the native press sequence")
    }
    if mode == "question" {
        let answers = body["answers"] as? [String: [String: [String]]]
        guard answers?["single"]?["answers"] == ["wire-b"], answers?["multi"]?["answers"] == ["wire-g", "wire-d"] else {
            throw FixtureFailure(description: "Unexpected question answers: \(body)")
        }
    } else {
        let content = body["content"] as? [String: Any]
        guard body["action"] as? String == "accept", content?["focus"] as? String == "focus-b",
              content?["layers"] as? [String] == ["layer-g", "layer-d"] else {
            throw FixtureFailure(description: "Unexpected form answers: \(body)")
        }
    }
    print("\(mode): full-width native buttons selected single/multiple values and the scoped POST carried the exact IDs")
}

do {
    try main()
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
