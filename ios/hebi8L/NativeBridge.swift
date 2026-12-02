import UIKit
import UniformTypeIdentifiers

final class StorageWorker: @unchecked Sendable {
    private let queue = DispatchQueue(label: "io.github.hebi8.novelhelper.storage", qos: .userInitiated)
    private var storage: BookStorage?

    func run<T>(_ body: @escaping (BookStorage) throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                continuation.resume(with: Result {
                    let storage = try self.storage ?? BookStorage()
                    self.storage = storage
                    return try body(storage)
                })
            }
        }
    }
}

extension EditorController {
    func invoke(_ method: String, _ params: Parameters, _ reply: @escaping BridgeReply) {
        Task<Void, Never> { [self] in
            do {
                switch method {
                case "pickFolder":
                    guard presentedViewController == nil, pickerReply == nil else { throw POSIXError(.EBUSY) }
                    pickerReply = reply
                    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
                    picker.delegate = self
                    present(picker, animated: true)
                case "revealPath":
                    guard presentedViewController == nil else { throw POSIXError(.EBUSY) }
                    let (item, scope) = try await worker.run { store in
                        try store.access(params.string("path")) { item -> (URL, URL?) in
                            let root = store.bookmarks.keys.filter {
                                item.path == $0.path || item.path.hasPrefix($0.path + "/")
                            }.max { $0.path.count < $1.path.count }
                            let scope = root.flatMap { store.bookmarks[$0] }
                            if let scope, !scope.startAccessingSecurityScopedResource() { throw POSIXError(.EACCES) }
                            return (item, scope)
                        }
                    }
                    guard presentedViewController == nil else {
                        scope?.stopAccessingSecurityScopedResource()
                        throw POSIXError(.EBUSY)
                    }
                    let sheet = UIActivityViewController(activityItems: [item], applicationActivities: nil)
                    sheet.popoverPresentationController?.sourceView = view
                    sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY,
                                                                             width: 1, height: 1)
                    sheet.completionWithItemsHandler = { _, _, _, _ in scope?.stopAccessingSecurityScopedResource() }
                    present(sheet, animated: true)
                    reply(NSNull(), nil)
                case "getEnvironment":
                    let (environment, local, cloud, external) = try await worker.run { store in
                        (try store.handle(method, params), store.local, store.cloud, store.bookmarks)
                    }
                    if watcher == nil {
                        watcher = BookWatcher(local: local, cloud: cloud, external: external) { [weak self] root in
                            self?.booksChanged(root)
                        }
                    }
                    reply(environment, nil)
                case "secretsHas", "secretsSet", "secretsClear":
                    let value: Any = try await worker.run { _ in
                        let provider = try params.string("provider")
                        switch method {
                        case "secretsHas": return try Keychain.has(provider)
                        case "secretsSet": try Keychain.set(provider, key: params.string("key"))
                        default: try Keychain.clear(provider)
                        }
                        return NSNull()
                    }
                    reply(value, nil)
                case "httpStreamStart":
                    let id = try params.string("streamId")
                    guard streams[id] == nil else { throw POSIXError(.EEXIST) }
                    let stream = HTTPStream(id: id, reply: reply, event: { [weak self] in self?.emit($0) },
                                            finished: { [weak self] in self?.streams[id] = nil })
                    try stream.start(params)
                    streams[id] = stream
                case "httpStreamAbort":
                    streams[try params.string("streamId")]?.abort()
                    reply(NSNull(), nil)
                case "openExternalUrl":
                    guard let url = URL(string: try params.string("url")), ["http", "https"].contains(url.scheme) else {
                        throw POSIXError(.EINVAL)
                    }
                    _ = await UIApplication.shared.open(url)
                    reply(NSNull(), nil)
                default:
                    let value = try await worker.run { try $0.handle(method, params) }
                    reply(value, nil)
                }
            } catch { reply(nil, bridgeMessage(error)) }
        }
    }

    private func booksChanged(_ root: URL) {
        Task {
            do {
                let (books, isCloud) = try await worker.run { store in
                    let isCloud = root == store.cloud
                    let books = isCloud || root == store.local ? try store.books(in: root) : [root.path]
                    return (books, isCloud)
                }
                if isCloud { emit(["type": "icloudBooksChanged", "roots": books]) }
                for path in books { emit(["type": "bookFilesChanged", "root": path]) }
            } catch { NSLog("Could not refresh book list: %@", bridgeMessage(error)) }
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        pickerReply?(NSNull(), nil)
        pickerReply = nil
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        let reply = pickerReply
        pickerReply = nil
        guard let url = urls.first else { reply?(NSNull(), nil); return }
        Task {
            do {
                let path = try await worker.run { try $0.remember(url) }
                watcher?.addExternal(url)
                reply?(path, nil)
            } catch { reply?(nil, bridgeMessage(error)) }
        }
    }
}
