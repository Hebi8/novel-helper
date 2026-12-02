import UIKit
import UniformTypeIdentifiers

final class StorageWorker: @unchecked Sendable {
    private let queue = DispatchQueue(label: "io.github.hebi8.novelhelper.storage", qos: .userInitiated)
    private let readQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "io.github.hebi8.novelhelper.storage.read"
        q.qualityOfService = .userInitiated
        q.maxConcurrentOperationCount = 8
        return q
    }()
    private var storage: BookStorage?

    private func ensureStorage() async throws -> BookStorage {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                continuation.resume(with: Result {
                    let store = try self.storage ?? BookStorage()
                    self.storage = store
                    return store
                })
            }
        }
    }

    func run<T>(_ body: @escaping (BookStorage) throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                continuation.resume(with: Result {
                    let store = try self.storage ?? BookStorage()
                    self.storage = store
                    return try body(store)
                })
            }
        }
    }

    // Runs potentially slow/blocking iCloud downloads concurrently without stalling the serial storage queue.
    func runRead<T>(_ body: @escaping (BookStorage) throws -> T) async throws -> T {
        let store = try await ensureStorage()
        return try await withCheckedThrowingContinuation { continuation in
            readQueue.addOperation {
                continuation.resume(with: Result {
                    try body(store)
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
                            let currentBookmarks = store.bookmarks
                            let root = currentBookmarks.keys.filter {
                                item.path == $0.path || item.path.hasPrefix($0.path + "/")
                            }.max { $0.path.count < $1.path.count }
                            let scope = root.flatMap { currentBookmarks[$0] }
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
                    let (environment, store) = try await worker.run { store in
                        (try store.handle(method, params), store)
                    }
                    if watcher == nil {
                        watcher = BookWatcher(
                            local: store.local,
                            cloud: store.cloud,
                            external: store.bookmarks,
                            onPresentersChanged: { [weak store] presenters in
                                store?.setPresenters(presenters)
                            },
                            isSelfWrite: { [weak store] path, mtime, size in
                                store?.isSelfWriteEcho(path: path, mtime: mtime, size: size) ?? false
                            },
                            change: { [weak self] batch in
                                self?.booksChanged(batch)
                            }
                        )
                    }
                    reply(environment, nil)
                case "fsReadFile":
                    let path = try params.string("path")
                    let value = try await worker.runRead { try $0.readFile(path) }
                    reply(value, nil)
                case "lifecycleFlushComplete":
                    let generation = params["generation"] as? Int
                    endBackgroundTask(forGeneration: generation)
                    reply(NSNull(), nil)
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

    private func booksChanged(_ batch: BookChangeBatch) {
        Task {
            do {
                let events: [Parameters] = try await worker.run { store in
                    var out: [Parameters] = []
                    let isCloud = batch.root == store.cloud
                    let isManagedShelf = isCloud || batch.root == store.local

                    if isCloud && (batch.cloudListChanged || batch.fullRefresh) {
                        let cloudBooks = try store.books(in: store.cloud)
                        out.append(["type": "icloudBooksChanged", "roots": cloudBooks])
                    }

                    if isManagedShelf {
                        if batch.fullRefresh {
                            let books = try store.books(in: batch.root)
                            for path in books {
                                out.append(["type": "bookFilesChanged", "root": path])
                            }
                        } else if !batch.urls.isEmpty {
                            let rootPrefix = normalizePrivatePrefix(batch.root.standardizedFileURL.path) + "/"
                            var pathsByBook: [String: Set<String>] = [:]
                            var fullRefreshBooks: Set<String> = []
                            for url in batch.urls {
                                let logical = logicalPath(forPlaceholderPath: url.standardizedFileURL.path)
                                let norm = normalizePrivatePrefix(logical)
                                guard norm.hasPrefix(rootPrefix) else { continue }
                                let rest = String(norm.dropFirst(rootPrefix.count))
                                guard !rest.isEmpty else { continue }
                                let slash = rest.firstIndex(of: "/")
                                let bookName = slash.map { String(rest[..<$0]) } ?? rest
                                guard !bookName.hasPrefix("."), !bookName.hasSuffix(".partial") else { continue }
                                let bookRoot = batch.root.appendingPathComponent(bookName).path
                                if let slash {
                                    let rel = String(rest[rest.index(after: slash)...])
                                    if !rel.isEmpty {
                                        pathsByBook[bookRoot, default: []].insert(rel)
                                    } else {
                                        fullRefreshBooks.insert(bookRoot)
                                    }
                                } else {
                                    fullRefreshBooks.insert(bookRoot)
                                }
                            }
                            for bookRoot in fullRefreshBooks.sorted() {
                                out.append(["type": "bookFilesChanged", "root": bookRoot])
                            }
                            for (bookRoot, rels) in pathsByBook.sorted(by: { $0.key < $1.key })
                                where !fullRefreshBooks.contains(bookRoot) {
                                out.append(["type": "bookFilesChanged", "root": bookRoot, "paths": rels.sorted()])
                            }
                        }
                    } else {
                        // External security-scoped bookmark root (may be a single book or a parent folder of books).
                        if batch.fullRefresh {
                            out.append(["type": "bookFilesChanged", "root": batch.root.path])
                        } else {
                            let rootPrefix = normalizePrivatePrefix(batch.root.standardizedFileURL.path) + "/"
                            var rels: Set<String> = []
                            for url in batch.urls {
                                let logical = logicalPath(forPlaceholderPath: url.standardizedFileURL.path)
                                let norm = normalizePrivatePrefix(logical)
                                if norm.hasPrefix(rootPrefix) {
                                    let rel = String(norm.dropFirst(rootPrefix.count))
                                    if !rel.isEmpty { rels.insert(rel) }
                                }
                            }
                            if rels.isEmpty {
                                out.append(["type": "bookFilesChanged", "root": batch.root.path])
                            } else {
                                out.append(["type": "bookFilesChanged", "root": batch.root.path, "paths": rels.sorted()])
                            }
                        }
                    }
                    return out
                }
                for event in events { emit(event) }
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
