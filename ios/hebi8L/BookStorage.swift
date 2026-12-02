import Foundation

// Storage operations run on StorageWorker's serial queue, except `readFile` which runs
// on a concurrent read queue so slow/offline iCloud downloads never block writes or metadata.
final class BookStorage: @unchecked Sendable {
    let manager = FileManager.default
    let local: URL
    let support: URL
    private let lock = NSLock()
    private var _cloud: URL?
    private var _bookmarks: [URL: URL] = [:]
    private var _presenters: [URL: NSFilePresenter] = [:]
    private var _selfWrites: [String: SelfWriteStamp] = [:]
    private let bookmarksKey = "externalBookBookmarks"

    private struct SelfWriteStamp {
        let exists: Bool
        let mtimeSec: Int
        let mtimeNsec: Int
        let size: Int64
        let recordedAt: TimeInterval
    }

    var cloud: URL? {
        lock.withLock { _cloud }
    }

    var bookmarks: [URL: URL] {
        lock.withLock { _bookmarks }
    }

    init() throws {
        local = URL.documentsDirectory.appendingPathComponent("Books").standardizedFileURL
        support = URL.applicationSupportDirectory.appendingPathComponent("Novel Helper")
        try manager.createDirectory(at: local, withIntermediateDirectories: true)
        _cloud = Self.resolveCloudContainer(using: manager)

        let saved = UserDefaults.standard.dictionary(forKey: bookmarksKey) as? [String: Data] ?? [:]
        var updatedSaved = saved
        for (id, data) in saved {
            var stale = false
            guard let url = try? URL(resolvingBookmarkData: data, options: [.withoutUI],
                                     relativeTo: nil, bookmarkDataIsStale: &stale),
                  url.startAccessingSecurityScopedResource() else { continue }
            defer { url.stopAccessingSecurityScopedResource() }
            let resolved = url.standardizedFileURL
            _bookmarks[resolved] = url
            if stale, let renewed = try? bookmark(url) {
                if id != resolved.path { updatedSaved.removeValue(forKey: id) }
                updatedSaved[resolved.path] = renewed
            } else if id != resolved.path {
                updatedSaved.removeValue(forKey: id)
                updatedSaved[resolved.path] = data
            }
        }
        UserDefaults.standard.set(updatedSaved, forKey: bookmarksKey)
    }

    private static func resolveCloudContainer(using fm: FileManager) -> URL? {
        #if targetEnvironment(simulator)
        let override = ProcessInfo.processInfo.environment["HEBI8L_SIMULATOR_ICLOUD_DIR"]
        let container = override.map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? fm.url(forUbiquityContainerIdentifier: "iCloud.io.github.hebi8.novelhelper")
        #else
        let container = fm.url(forUbiquityContainerIdentifier: "iCloud.io.github.hebi8.novelhelper")
        #endif
        guard let docs = container?.appendingPathComponent("Documents").standardizedFileURL else { return nil }
        do {
            try fm.createDirectory(at: docs, withIntermediateDirectories: true)
            return docs
        } catch {
            NSLog("iCloud container unavailable; degrading to local storage: %@", bridgeMessage(error))
            return nil
        }
    }

    func refreshCloudContainer() -> (changed: Bool, cloud: URL?) {
        let next = Self.resolveCloudContainer(using: manager)
        return lock.withLock {
            let changed = _cloud != next
            _cloud = next
            return (changed, next)
        }
    }

    func setPresenters(_ presenters: [URL: NSFilePresenter]) {
        lock.withLock { _presenters = presenters }
    }

    private func presenter(for url: URL) -> NSFilePresenter? {
        let target = normalizePrivatePrefix(url.standardizedFileURL.path)
        let current = lock.withLock { _presenters }
        return current
            .filter { root, _ in
                let rootPath = normalizePrivatePrefix(root.standardizedFileURL.path)
                return target == rootPath || target.hasPrefix(rootPath + "/")
            }
            .max { $0.key.path.count < $1.key.path.count }?
            .value
    }

    private func recordSelfWrite(_ url: URL) {
        let now = ProcessInfo.processInfo.systemUptime
        let norm = normalizePrivatePrefix(url.standardizedFileURL.path)
        var info = stat()
        let stamp: SelfWriteStamp
        if lstat(url.path, &info) == 0 {
            stamp = SelfWriteStamp(exists: true, mtimeSec: info.st_mtimespec.tv_sec,
                                   mtimeNsec: info.st_mtimespec.tv_nsec, size: info.st_size, recordedAt: now)
        } else {
            stamp = SelfWriteStamp(exists: false, mtimeSec: 0, mtimeNsec: 0, size: 0, recordedAt: now)
        }
        lock.withLock {
            _selfWrites[norm] = stamp
            if _selfWrites.count > 128 {
                _selfWrites = _selfWrites.filter { now - $0.value.recordedAt <= 10 }
            }
        }
    }

    func isSelfWriteEcho(path: String, mtime: Date? = nil, size: Int64? = nil) -> Bool {
        let now = ProcessInfo.processInfo.systemUptime
        let logical = logicalPath(forPlaceholderPath: path)
        let norm = normalizePrivatePrefix(URL(fileURLWithPath: logical).standardizedFileURL.path)
        guard let stamp = lock.withLock({ _selfWrites[norm] }), now - stamp.recordedAt <= 5.0 else {
            return false
        }
        if stamp.exists {
            var info = stat()
            if lstat(logical, &info) == 0 {
                return info.st_mtimespec.tv_sec == stamp.mtimeSec &&
                    info.st_mtimespec.tv_nsec == stamp.mtimeNsec &&
                    info.st_size == stamp.size
            }
            if let size, size != stamp.size { return false }
            if let mtime {
                let stampEpoch = Double(stamp.mtimeSec) + Double(stamp.mtimeNsec) / 1e9
                return abs(mtime.timeIntervalSince1970 - stampEpoch) < 1.5
            }
            return false
        } else {
            return !FileManager.default.fileExists(atPath: logical)
        }
    }

    private func bookmark(_ url: URL) throws -> Data {
        try url.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
    }

    func remember(_ url: URL) throws -> String {
        guard url.startAccessingSecurityScopedResource() else { throw POSIXError(.EACCES) }
        defer { url.stopAccessingSecurityScopedResource() }
        let path = url.standardizedFileURL
        let data = try bookmark(url)
        lock.withLock {
            var saved = UserDefaults.standard.dictionary(forKey: bookmarksKey) as? [String: Data] ?? [:]
            saved[path.path] = data
            UserDefaults.standard.set(saved, forKey: bookmarksKey)
            _bookmarks[path] = url
        }
        return path.path
    }

    func books(in root: URL?) throws -> [String] {
        guard let root else { return [] }
        return try readItem(root, presenter: presenter(for: root)) { folder in
            try manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
                                            options: .skipsHiddenFiles).compactMap { url in
                let values = try url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
                guard values.isDirectory == true, values.isSymbolicLink != true,
                      !url.lastPathComponent.hasSuffix(".partial") else { return nil }
                return root.appendingPathComponent(url.lastPathComponent).path
            }.sorted()
        }
    }

    private func within(_ url: URL, _ root: URL) -> Bool {
        url.path == root.path || url.path.hasPrefix(root.path + "/")
    }

    func access<T>(_ path: String, follow: Bool = true, allowRoot: Bool = true,
                   _ body: (URL) throws -> T) throws -> T {
        guard path.hasPrefix("/"), !path.contains("\0"), !path.split(separator: "/").contains("..") else {
            throw POSIXError(.EINVAL)
        }
        let url = URL(fileURLWithPath: path).standardizedFileURL
        let (currentCloud, currentBookmarks) = lock.withLock { (_cloud, _bookmarks) }
        let roots = [local] + [currentCloud].compactMap { $0 } + Array(currentBookmarks.keys)
        guard let root = roots.filter({ within(url, $0) }).max(by: { $0.path.count < $1.path.count }),
              allowRoot || url.path != root.path else { throw POSIXError(.EACCES) }
        let scoped = currentBookmarks[root]
        if let scoped, !scoped.startAccessingSecurityScopedResource() { throw POSIXError(.EACCES) }
        defer { scoped?.stopAccessingSecurityScopedResource() }
        let fm = FileManager()
        let checked = follow || url.path == root.path ? url : url.deletingLastPathComponent()
        // Resolve existing ancestors as well as existing leaves for newly created paths.
        var ancestor = checked
        while !fm.fileExists(atPath: ancestor.path), ancestor.path != root.path {
            if (try? fm.destinationOfSymbolicLink(atPath: ancestor.path)) != nil { throw POSIXError(.ENOENT) }
            ancestor.deleteLastPathComponent()
        }
        guard within(ancestor.resolvingSymlinksInPath(), root.resolvingSymlinksInPath()) else {
            throw POSIXError(.EACCES)
        }
        return try body(url)
    }

    private func materialize(_ url: URL, using fm: FileManager) throws {
        func pending() -> Bool {
            if !fm.fileExists(atPath: url.path) { return fm.fileExists(atPath: placeholder(for: url).path) }
            var item = url
            item.removeCachedResourceValue(forKey: .ubiquitousItemDownloadingStatusKey)
            let values = try? item.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey])
            return values?.ubiquitousItemDownloadingStatus.map { $0 != .current } ?? false
        }
        guard pending() else { return }
        do {
            try fm.startDownloadingUbiquitousItem(at: url)
        } catch where posixCode(error) == ENOENT {
            let stub = placeholder(for: url)
            if fm.fileExists(atPath: stub.path) {
                do {
                    try fm.startDownloadingUbiquitousItem(at: stub)
                } catch {
                    throw POSIXError(.EIO)
                }
            } else {
                // A known cloud item whose download failed must never look like a new, empty file.
                throw POSIXError(.EIO)
            }
        }
        let deadline = ProcessInfo.processInfo.systemUptime + 30
        while pending() || !fm.fileExists(atPath: url.path) {
            guard ProcessInfo.processInfo.systemUptime < deadline else { throw POSIXError(.ETIMEDOUT) }
            Thread.sleep(forTimeInterval: 0.1)
        }
    }

    private func metadata(_ url: URL, follow: Bool) throws -> Parameters {
        var info = stat()
        let status = follow ? stat(url.path, &info) : lstat(url.path, &info)
        guard status == 0 else { throw systemError() }
        let type = info.st_mode & S_IFMT
        let milliseconds = Double(info.st_mtimespec.tv_sec) * 1000 + Double(info.st_mtimespec.tv_nsec) / 1e6
        return ["exists": true, "isFile": type == S_IFREG, "isDirectory": type == S_IFDIR,
                "isSymbolicLink": type == S_IFLNK, "size": info.st_size, "mtimeMs": milliseconds]
    }

    private func placeholderMetadata(_ url: URL) throws -> Parameters {
        var info = stat()
        guard lstat(url.path, &info) == 0 else { throw systemError() }
        guard (info.st_mode & S_IFMT) == S_IFREG else { throw POSIXError(.ENOENT) }
        let milliseconds = Double(info.st_mtimespec.tv_sec) * 1000 + Double(info.st_mtimespec.tv_nsec) / 1e6
        var logicalSize: Int64 = info.st_size
        if let data = try? Data(contentsOf: url),
           let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
           let sizeNum = plist["NSURLFileSizeKey"] as? NSNumber {
            logicalSize = sizeNum.int64Value
        }
        return ["exists": true, "isFile": true, "isDirectory": false,
                "isSymbolicLink": false, "size": logicalSize, "mtimeMs": milliseconds]
    }

    private func entries(_ folder: URL) throws -> [Parameters] {
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey]
        let items = try manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys))
        var entries: [String: Parameters] = [:]
        for item in items {
            let name = item.lastPathComponent
            if name.hasPrefix("."), name.hasSuffix(".icloud"), name.count > 8 {
                let logical = String(name.dropFirst().dropLast(7))
                if entries[logical] == nil {
                    entries[logical] = ["name": logical, "isFile": true, "isDirectory": false, "isSymbolicLink": false]
                }
            } else {
                let values = try item.resourceValues(forKeys: keys)
                entries[name] = ["name": name, "isFile": values.isRegularFile == true,
                                 "isDirectory": values.isDirectory == true, "isSymbolicLink": values.isSymbolicLink == true]
            }
        }
        return entries.keys.sorted().compactMap { entries[$0] }
    }

    private func makeDirectory(_ url: URL, recursive: Bool) throws {
        try writeItem(url, presenter: presenter(for: url)) { item in
            if recursive {
                try manager.createDirectory(at: item, withIntermediateDirectories: true)
            } else {
                if manager.fileExists(atPath: placeholder(for: item).path) { throw POSIXError(.EEXIST) }
                guard mkdir(item.path, 0o755) == 0 else { throw systemError() }
            }
            recordSelfWrite(item)
        }
    }

    private func trashWithoutCoordination(_ item: URL) throws {
        do { try manager.trashItem(at: item, resultingItemURL: nil) }
        catch where posixCode(error) == ENOTSUP || posixCode(error) == ENOSYS {
            let folder = support.appendingPathComponent(".Trash").appendingPathComponent(UUID().uuidString)
            try manager.createDirectory(at: folder, withIntermediateDirectories: true)
            try manager.moveItem(at: item, to: folder.appendingPathComponent(item.lastPathComponent))
        }
    }

    private func trash(_ url: URL, expectedSha256: String? = nil) throws {
        try writeItem(url, options: .forDeleting, presenter: presenter(for: url)) { item in
            if let expected = expectedSha256 {
                var info = stat()
                guard lstat(item.path, &info) == 0 else {
                    if errno == ENOENT {
                        throw BridgeError.conflict("File changed")
                    }
                    throw systemError()
                }
                guard (info.st_mode & S_IFMT) == S_IFREG else {
                    throw BridgeError.conflict("File changed")
                }
                let current: Data
                do {
                    current = try Data(contentsOf: item)
                } catch where posixCode(error) == ENOENT {
                    throw BridgeError.conflict("File changed")
                }
                guard sha256Hex(current) == expected.lowercased() else {
                    throw BridgeError.conflict("File changed")
                }
            }
            try trashWithoutCoordination(item)
            recordSelfWrite(item)
        }
    }

    private func writeExclusive(_ data: Data, to item: URL) throws {
        if manager.fileExists(atPath: item.path) || manager.fileExists(atPath: placeholder(for: item).path) {
            throw POSIXError(.EEXIST)
        }
        let temp = item.deletingLastPathComponent()
            .appendingPathComponent(".\(item.lastPathComponent).\(UUID().uuidString).tmp")
        try data.write(to: temp, options: .withoutOverwriting)
        guard renameatx_np(AT_FDCWD, temp.path, AT_FDCWD, item.path, UInt32(RENAME_EXCL)) == 0 else {
            let error = systemError()
            unlink(temp.path)
            throw error
        }
    }

    // Runs on StorageWorker's concurrent read queue so evicted iCloud downloads never stall writes/stats.
    func readFile(_ path: String) throws -> Any {
        let fm = FileManager()
        do {
            return try access(path) { url in
                try materialize(url, using: fm)
                return try readItem(url, presenter: presenter(for: url)) {
                    ["exists": true, "base64": try Data(contentsOf: $0).base64EncodedString()]
                }
            }
        } catch where posixCode(error) == ENOENT {
            return ["exists": false]
        }
    }

    func handle(_ method: String, _ params: Parameters) throws -> Any {
        switch method {
        case "getEnvironment":
            let currentCloud = cloud
            return ["appName": "hebi8L", "version": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") ?? "",
                    "localBooksPath": local.path, "icloudAvailable": currentCloud != nil, "icloudContainerPath": currentCloud?.path ?? ""]
        case "listLocalBooks": return try books(in: local)
        case "listICloudBooks": return try books(in: cloud)
        case "listExternalBookBookmarks": return bookmarks.keys.map(\.path).sorted()
        case "createBookFolder":
            let name = try params.string("name")
            guard !name.isEmpty, !name.contains("/"), !name.contains("\0"), name != ".", name != ".." else {
                throw POSIXError(.EINVAL)
            }
            let root: URL
            switch try params.string("location") {
            case "local": root = local
            case "icloud":
                guard let currentCloud = cloud else { throw POSIXError(.ENOENT) }
                root = currentCloud
            default: throw POSIXError(.EINVAL)
            }
            let url = root.appendingPathComponent(name)
            try makeDirectory(url, recursive: false)
            return ["root": url.path]
        case "fsStat", "fsLstat":
            let follow = method == "fsStat"
            do {
                return try access(params.string("path"), follow: follow) { url in
                    // Never download evicted iCloud items on stat/lstat; fall back to placeholder metadata immediately.
                    try readItem(url, options: .immediatelyAvailableMetadataOnly, presenter: presenter(for: url)) { item in
                        do { return try metadata(item, follow: follow) }
                        catch where posixCode(error) == ENOENT {
                            return try placeholderMetadata(placeholder(for: item))
                        }
                    }
                }
            } catch where posixCode(error) == ENOENT {
                return ["exists": false, "isFile": false, "isDirectory": false, "isSymbolicLink": false, "size": 0, "mtimeMs": 0]
            }
        case "fsReaddir":
            return try access(params.string("path")) { try readItem($0, presenter: presenter(for: $0), entries) }
        case "fsReadFile":
            return try readFile(params.string("path"))
        case "fsWriteFileAtomic":
            let data: Data
            switch (params["utf8"] as? String, params["base64"] as? String) {
            case (let text?, nil): data = Data(text.utf8)
            case (nil, let encoded?):
                guard let bytes = Data(base64Encoded: encoded) else { throw POSIXError(.EINVAL) }
                data = bytes
            default: throw POSIXError(.EINVAL)
            }
            let exclusive = params["exclusive"] as? Bool ?? false
            let expectedSha256 = params["expectedSha256"] as? String
            guard !(exclusive && expectedSha256 != nil) else { throw POSIXError(.EINVAL) }
            try access(params.string("path"), allowRoot: false) { url in
                try writeItem(url, options: .forReplacing, presenter: presenter(for: url)) { item in
                    if exclusive {
                        try writeExclusive(data, to: item)
                    } else if let expected = expectedSha256 {
                        let current: Data
                        do {
                            current = try Data(contentsOf: item)
                        } catch where posixCode(error) == ENOENT {
                            throw BridgeError.conflict("Target file missing before save")
                        }
                        guard sha256Hex(current) == expected.lowercased() else {
                            throw BridgeError.conflict("Target file changed before save")
                        }
                        try data.write(to: item, options: .atomic)
                    } else {
                        try data.write(to: item, options: .atomic)
                    }
                    recordSelfWrite(item)
                }
            }
        case "fsResolveConflictReplace":
            let originalPath = try params.string("originalPath")
            let copyPath = try params.string("copyPath")
            let beforeHash = try params.string("beforeHash").lowercased()
            let afterHash = try params.string("afterHash").lowercased()
            try access(originalPath, follow: false, allowRoot: false) { origURL in
                try access(copyPath, follow: false, allowRoot: false) { copyURL in
                    guard origURL.path != copyURL.path else { throw POSIXError(.EINVAL) }
                    for target in [origURL, copyURL] {
                        var info = stat()
                        if lstat(target.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFLNK {
                            throw POSIXError(.EACCES)
                        }
                    }
                    let activePresenter = presenter(for: origURL) ?? presenter(for: copyURL)
                    try coordinateConflictReplace(origURL, copyURL, presenter: activePresenter) { orig, copy in
                        let origBytes: Data
                        let copyBytes: Data
                        do {
                            origBytes = try Data(contentsOf: orig)
                        } catch where posixCode(error) == ENOENT {
                            throw BridgeError.conflict("Original file missing before conflict replacement")
                        }
                        do {
                            copyBytes = try Data(contentsOf: copy)
                        } catch where posixCode(error) == ENOENT {
                            throw BridgeError.conflict("Conflict copy missing before conflict replacement")
                        }
                        guard sha256Hex(origBytes) == beforeHash, sha256Hex(copyBytes) == afterHash else {
                            throw BridgeError.conflict("Conflict files changed before replacement")
                        }
                        try copyBytes.write(to: orig, options: .atomic)
                        try trashWithoutCoordination(copy)
                        recordSelfWrite(orig)
                        recordSelfWrite(copy)
                    }
                }
            }
        case "fsMkdir":
            guard let recursive = params["recursive"] as? Bool else { throw POSIXError(.EINVAL) }
            try access(params.string("path")) { try makeDirectory($0, recursive: recursive) }
        case "fsRenameExclusive":
            try access(params.string("fromPath"), follow: false, allowRoot: false) { from in
                try access(params.string("toPath"), follow: false, allowRoot: false) { to in
                    try renameExclusive(from, to, presenter: presenter(for: from) ?? presenter(for: to))
                    recordSelfWrite(from)
                    recordSelfWrite(to)
                }
            }
        case "fsTrash":
            let expectedSha256 = params["expectedSha256"] as? String
            try access(params.string("path"), follow: false, allowRoot: false) { url in
                try trash(url, expectedSha256: expectedSha256)
            }
        case "appDataRead", "appDataWriteAtomic", "appDataDelete", "appDataList":
            return try appData(method, params)
        default: throw POSIXError(.EINVAL)
        }
        return NSNull()
    }

    private func appData(_ method: String, _ params: Parameters) throws -> Any {
        let rel = try params.string(method == "appDataList" ? "relDir" : "relPath")
        guard !rel.hasPrefix("/"), !rel.contains("\0"), !rel.split(separator: "/").contains(".."),
              method == "appDataList" || rel.split(separator: "/").contains(where: { $0 != "." }) else {
            throw POSIXError(.EINVAL)
        }
        let url = support.appendingPathComponent(rel)
        switch method {
        case "appDataRead":
            do { return try String(contentsOf: url, encoding: .utf8) }
            catch where posixCode(error) == ENOENT { return NSNull() }
        case "appDataWriteAtomic":
            try manager.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data(params.string("content").utf8).write(to: url, options: .atomic)
        case "appDataDelete":
            if unlink(url.path) != 0, errno != ENOENT { throw systemError() }
        default:
            do {
                let items = try manager.contentsOfDirectory(at: url, includingPropertiesForKeys: [.isRegularFileKey])
                return try items.filter { try $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true }
                    .map(\.lastPathComponent).sorted()
            }
            catch where posixCode(error) == ENOENT { return [String]() }
        }
        return NSNull()
    }
}
