import UIKit
import WebKit
import UniformTypeIdentifiers

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: nil, sessionRole: session.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = EditorController()
        self.window = window
        window.makeKeyAndVisible()
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        (window?.rootViewController as? EditorController)?.watcher?.suspend()
    }
}

private final class BundleScheme: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        do {
            guard let url = task.request.url, url.host == "app",
                  let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath.removingPercentEncoding,
                  !path.split(separator: "/").contains(".."), !path.contains("\0"),
                  let root = Bundle.main.url(forResource: "ios-web", withExtension: nil) else { throw URLError(.badURL) }
            let item = root.appendingPathComponent(path).resolvingSymlinksInPath()
            guard item.path.hasPrefix(root.resolvingSymlinksInPath().path + "/") else { throw URLError(.noPermissionsToReadFile) }
            let mimeTypes = ["html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8",
                             "css": "text/css; charset=utf-8", "svg": "image/svg+xml", "woff2": "font/woff2"]
            let type = mimeTypes[item.pathExtension] ?? UTType(filenameExtension: item.pathExtension)?.preferredMIMEType
            let data = try Data(contentsOf: item, options: .mappedIfSafe)
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                           headerFields: ["Content-Type": type ?? "application/octet-stream"])!
            task.didReceive(response)
            task.didReceive(data)
            task.didFinish()
        } catch { task.didFailWithError(error) }
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

private final class ScriptProxy: NSObject, WKScriptMessageHandlerWithReply {
    weak var owner: EditorController?
    init(_ owner: EditorController) { self.owner = owner }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping BridgeReply) {
        guard let owner, message.frameInfo.isMainFrame, message.frameInfo.request.url == EditorController.entry,
              let request = message.body as? Parameters, let method = request["method"] as? String else {
            replyHandler(nil, "EACCES: Invalid bridge request")
            return
        }
        owner.invoke(method, request["params"] as? Parameters ?? [:], replyHandler)
    }
}

final class EditorController: UIViewController, WKNavigationDelegate, UIDocumentPickerDelegate {
    static let entry = URL(string: "hebi8l://app/index.html")!
    private(set) var webView: WKWebView!
    let worker = StorageWorker()
    var streams: [String: HTTPStream] = [:]
    var pickerReply: BridgeReply?
    var watcher: BookWatcher?
    private var backgroundTask = UIBackgroundTaskIdentifier.invalid
    private var backgroundGeneration = 0
    private var lastLifecycle = ""

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    override func loadView() {
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(BundleScheme(), forURLScheme: "hebi8l")
        config.userContentController.addScriptMessageHandler(ScriptProxy(self), contentWorld: .page, name: "hebi8l")
        config.userContentController.addUserScript(WKUserScript(source: "window.novelPlatform = 'ios';",
                                                               injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.isScrollEnabled = false
        webView.allowsBackForwardNavigationGestures = false
        webView.focusGroupIdentifier = nil
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        webView.scrollView.backgroundColor = .systemBackground
        webView.underPageBackgroundColor = .systemBackground
        #if DEBUG
        webView.isInspectable = true
        #endif
        view = webView
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        for name in [UIScene.willDeactivateNotification, UIApplication.willResignActiveNotification,
                     UIScene.didEnterBackgroundNotification, UIApplication.didEnterBackgroundNotification,
                     UIScene.didActivateNotification, UIApplication.didBecomeActiveNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(lifecycle), name: name, object: nil)
        }
        NotificationCenter.default.addObserver(self, selector: #selector(ubiquityIdentityChanged),
                                               name: .NSUbiquityIdentityDidChange, object: nil)
        webView.load(URLRequest(url: Self.entry))
    }

    override func shouldUpdateFocus(in context: UIFocusUpdateContext) -> Bool {
        // Keep hardware Tab in WebKit's responder chain when editing on iPad.
        if presentedViewController == nil, [.next, .previous].contains(context.focusHeading),
           context.previouslyFocusedView?.isDescendant(of: webView) == true,
           context.nextFocusedView?.isDescendant(of: webView) != true { return false }
        return super.shouldUpdateFocus(in: context)
    }

    // UIKit can consume these commands before the web content receives a keydown.
    // Leave Tab, Escape and text-producing Option combinations on the native IME path.
    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand.inputRightArrow, ",", "w"].map {
            let command = UIKeyCommand(input: $0, modifierFlags: .command, action: #selector(forwardCommand))
            command.wantsPriorityOverSystemBehavior = true
            return command
        }
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(forwardCommand) {
            return presentedViewController == nil && webView?.findTextInput()?.markedTextRange == nil
        }
        return super.canPerformAction(action, withSender: sender)
    }

    @objc private func forwardCommand(_ command: UIKeyCommand) {
        let key: String
        let code: String
        switch command.input {
        case UIKeyCommand.inputRightArrow: (key, code) = ("ArrowRight", "ArrowRight")
        case ",": (key, code) = (",", "Comma")
        case "w": (key, code) = ("w", "KeyW")
        default: return
        }
        webView.callAsyncJavaScript("""
            const field = document.activeElement;
            if (!field) return;
            const unhandled = field.dispatchEvent(new KeyboardEvent("keydown", {
                key, code, metaKey: true, bubbles: true, cancelable: true
            }));
            if (unhandled && key === "ArrowRight") {
                if (field instanceof HTMLInputElement && field.selectionEnd !== null) {
                    field.setSelectionRange(field.value.length, field.value.length);
                } else {
                    window.getSelection()?.modify("move", "right", "lineboundary");
                }
            }
            """, arguments: ["key": key, "code": code], in: nil, in: .page, completionHandler: nil)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.targetFrame?.isMainFrame == true && action.request.url == Self.entry ? .allow : .cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        let activeStreams = Array(streams.values)
        streams.removeAll()
        activeStreams.forEach { $0.abort() }
        pickerReply?(nil, nil)
        pickerReply = nil
        backgroundGeneration += 1
        endBackgroundTask()
        webView.load(URLRequest(url: Self.entry))
    }

    func emit(_ event: Parameters) {
        webView.callAsyncJavaScript("window.__hebi8lNativeEvent?.(event)", arguments: ["event": event],
                                    in: nil, in: .page, completionHandler: nil)
    }

    @objc private func ubiquityIdentityChanged() {
        Task {
            do {
                let (changed, nextCloud, books) = try await worker.run { store -> (Bool, URL?, [String]) in
                    let (changed, cloud) = store.refreshCloudContainer()
                    let books = changed ? (try? store.books(in: cloud)) ?? [] : []
                    return (changed, cloud, books)
                }
                guard changed else { return }
                watcher?.updateCloud(nextCloud)
                emit(["type": "icloudBooksChanged", "roots": books])
            } catch {
                NSLog("Failed to refresh iCloud container after identity change: %@", bridgeMessage(error))
            }
        }
    }

    @objc private func lifecycle(_ notification: Notification) {
        if let scene = notification.object as? UIScene, scene !== view.window?.windowScene { return }
        let state: String
        switch notification.name {
        case UIScene.willDeactivateNotification, UIApplication.willResignActiveNotification: state = "willResignActive"
        case UIScene.didEnterBackgroundNotification, UIApplication.didEnterBackgroundNotification: state = "didEnterBackground"
        default: state = "didBecomeActive"
        }
        guard state != lastLifecycle else { return }
        lastLifecycle = state
        if state == "didEnterBackground" {
            watcher?.suspend()
            endBackgroundTask()
            backgroundGeneration += 1
            let generation = backgroundGeneration
            backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Flush documents") { [weak self] in
                self?.endBackgroundTask(forGeneration: generation)
            }
            // Generous safety cap; JS ends this early via `lifecycleFlushComplete`.
            DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in
                self?.endBackgroundTask(forGeneration: generation)
            }
            emit(["type": "appLifecycle", "state": state, "generation": generation])
            return
        } else if state == "didBecomeActive" {
            endBackgroundTask()
            watcher?.resume()
        }
        emit(["type": "appLifecycle", "state": state])
    }

    func endBackgroundTask(forGeneration generation: Int? = nil) {
        if let generation, generation != backgroundGeneration {
            return
        }
        if backgroundTask != .invalid {
            UIApplication.shared.endBackgroundTask(backgroundTask)
            backgroundTask = .invalid
        }
    }
}

private extension UIView {
    func findTextInput() -> UITextInput? {
        if isFirstResponder { return self as? UITextInput }
        for view in subviews {
            if let input = view.findTextInput() { return input }
        }
        return nil
    }
}
