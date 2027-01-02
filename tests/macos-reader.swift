// Run after npm run build. Exercise the production chunks in a real WKWebView,
// without opening or modifying the user's application library.
import AppKit
import WebKit

let app = NSApplication.shared
let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let dist = root.appendingPathComponent("dist")
let fixture = root.appendingPathComponent("tests/fixtures/sherlock.epub")
let files = try FileManager.default.contentsOfDirectory(atPath: dist.appendingPathComponent("assets").path)
guard let reader = files.first(where: {
    $0.hasPrefix("epub-") && !$0.hasPrefix("epub-cover-") && $0.hasSuffix(".js")
}) else { fatalError("Build the frontend first") }

final class Harness: NSObject, WKURLSchemeHandler, WKScriptMessageHandler {
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let url = task.request.url!
        let file = url.path == "/sherlock.epub" ? fixture : dist.appendingPathComponent(url.path)
        let types = ["js":"text/javascript", "css":"text/css", "html":"text/html", "epub":"application/epub+zip"]
        guard url.host == "localhost", !url.path.contains(".."), let data = try? Data(contentsOf: file) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        task.didReceive(URLResponse(url: url, mimeType: types[url.pathExtension],
                                    expectedContentLength: data.count, textEncodingName: nil))
        task.didReceive(data)
        task.didFinish()
    }
    func userContentController(_ ctl: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let result = message.body as? String else { return }
        print(result)
        exit(result == "PASS" ? 0 : 1)
    }
}

let harness = Harness()
let config = WKWebViewConfiguration()
// Wry enables playback without another gesture after asynchronous synthesis.
config.mediaTypesRequiringUserActionForPlayback = []
if #available(macOS 14.0, *) {
    // Headless test runs can mark the web view inactive; keep timers running.
    config.preferences.inactiveSchedulingPolicy = .none
}
config.websiteDataStore = .nonPersistent()
config.setURLSchemeHandler(harness, forURLScheme: "tauri")
config.userContentController.add(harness, name: "report")
let script = try String(contentsOf: root.appendingPathComponent("tests/macos-reader.js"), encoding: .utf8)
    .replacingOccurrences(of: "__READER__", with: reader)
config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 840),
                      styleMask: [.borderless], backing: .buffered, defer: false)
let view = WKWebView(frame: window.frame, configuration: config)
window.contentView = view
window.alphaValue = 0.01
window.orderBack(nil)
view.load(URLRequest(url: URL(string: "tauri://localhost/index.html")!))
DispatchQueue.main.asyncAfter(deadline: .now() + 90) { print("WKWebView timed out"); exit(2) }
app.run()
