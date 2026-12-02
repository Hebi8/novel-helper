import Foundation

// All methods run on the bridge's serial storage queue, including ubiquity lookup and hydration.
final class BookStorage {
    let manager = FileManager.default
    let local: URL
    let cloud: URL?
    let support: URL
    private(set) var bookmarks: [URL: URL] = [:]
    private let bookmarksKey = "externalBookBookmarks"

    init() throws {
        local = URL.documentsDirectory.appendingPathComponent("Books").standardizedFileURL
        support = URL.applicationSupportDirectory.appendingPathComponent("Novel Helper")
        try manager.createDirectory(at: local, withIntermediateDirectories: true)
        #if targetEnvironment(simulator)
        let override = ProcessInfo.processInfo.environment["HEBI8L_SIMULATOR_ICLOUD_DIR"]
        let container = override.map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? manager.url(forUbiquityContainerIdentifier: "iCloud.io.github.hebi8.novelhelper")
        #else
        let container = manager.url(forUbiquityContainerIdentifier: "iCloud.io.github.hebi8.novelhelper")
        #endif
        cloud = container?.appendingPathComponent("Documents").standardizedFileURL
        if let cloud { try manager.createDirectory(at: cloud, withIntermediateDirectories: true) }
        var saved = UserDefaults.standard.dictionary(forKey: bookmarksKey) as? [String: Data] ?? [:]
        for (id, data) in saved {
            var stale = false
            guard let url = try? URL(resolvingBookmarkData: data, options: [.withoutUI],
                                     relativeTo: nil, bookmarkDataIsStale: &stale),
                  url.startAccessingSecurityScopedResource() else { continue }
            defer { url.stopAccessingSecurityScopedResource() }
            bookmarks[url.standardizedFileURL] = url
            if stale, let renewed = try? bookmark(url) { saved[id] = renewed }
        }
        UserDefaults.standard.set(saved, forKey: bookmarksKey)
    }

    private func bookmark(_ url: URL) throws -> Data {
        try url.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
    }

    func remember(_ url: URL) throws -> String {
        guard url.startAccessingSecurityScopedResource() else { throw POSIXError(.EACCES) }
        defer { url.stopAccessingSecurityScopedResource() }
        let path = url.standardizedFileURL
        var saved = UserDefaults.standard.dictionary(forKey: bookmarksKey) as? [String: Data] ?? [:]
        saved[path.path] = try bookmark(url)
        UserDefaults.standard.set(saved, forKey: bookmarksKey)
        bookmarks[path] = url
        return path.path
    }

    func books(in root: URL?) throws -> [String] {
        guard let root else { return [] }
        return try readItem(root) { folder in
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
        let roots = [local] + [cloud].compactMap { $0 } + bookmarks.keys
        guard let root = roots.filter({ within(url, $0) }).max(by: { $0.path.count < $1.path.count }),
              allowRoot || url.path != root.path else { throw POSIXError(.EACCES) }
        let scoped = bookmarks[root]
        if let scoped, !scoped.startAccessingSecurityScopedResource() { throw POSIXError(.EACCES) }
        defer { scoped?.stopAccessingSecurityScopedResource() }
        let checked = follow || url.path == root.path ? url : url.deletingLastPathComponent()
        // Resolve existing ancestors as well as existing leaves for newly created paths.
        var ancestor = checked
        while !manager.fileExists(atPath: ancestor.path), ancestor.path != root.path {
            if (try? manager.destinationOfSymbolicLink(atPath: ancestor.path)) != nil { throw POSIXError(.ENOENT) }
            ancestor.deleteLastPathComponent()
        }
        guard within(ancestor.resolvingSymlinksInPath(), root.resolvingSymlinksInPath()) else {
            throw POSIXError(.EACCES)
        }
        return try body(url)
    }

    private func materialize(_ url: URL) throws {
        func pending() -> Bool {
            if !manager.fileExists(atPath: url.path) { return manager.fileExists(atPath: placeholder(for: url).path) }
            var item = url
            item.removeCachedResourceValue(forKey: .ubiquitousItemDownloadingStatusKey)
            let values = try? item.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey])
            return values?.ubiquitousItemDownloadingStatus.map { $0 != .current } ?? false
        }
        guard pending() else { return }
        do { try manager.startDownloadingUbiquitousItem(at: url) }
        catch where posixCode(error) == ENOENT {
            // A known cloud item whose download failed must never look like a new, empty file.
            throw CocoaError(.fileReadUnknown, userInfo: [NSLocalizedDescriptionKey: "Could not download the iCloud item."])
        }
        let deadline = ProcessInfo.processInfo.systemUptime + 30
        while pending() || !manager.fileExists(atPath: url.path) {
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
        try writeItem(url) { item in
            if recursive {
                try manager.createDirectory(at: item, withIntermediateDirectories: true)
            } else {
                if manager.fileExists(atPath: placeholder(for: item).path) { throw POSIXError(.EEXIST) }
                guard mkdir(item.path, 0o755) == 0 else { throw systemError() }
            }
        }
    }

    private func trash(_ url: URL) throws {
        try writeItem(url, options: .forDeleting) { item in
            do { try manager.trashItem(at: item, resultingItemURL: nil) }
            catch where posixCode(error) == ENOTSUP || posixCode(error) == ENOSYS {
                let folder = support.appendingPathComponent(".Trash").appendingPathComponent(UUID().uuidString)
                try manager.createDirectory(at: folder, withIntermediateDirectories: true)
                try manager.moveItem(at: item, to: folder.appendingPathComponent(item.lastPathComponent))
            }
        }
    }

    func handle(_ method: String, _ params: Parameters) throws -> Any {
        switch method {
        case "getEnvironment":
            return ["appName": "hebi8L", "version": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") ?? "",
                    "localBooksPath": local.path, "icloudAvailable": cloud != nil, "icloudContainerPath": cloud?.path ?? ""]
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
                guard let cloud else { throw POSIXError(.ENOENT) }
                root = cloud
            default: throw POSIXError(.EINVAL)
            }
            let url = root.appendingPathComponent(name)
            try makeDirectory(url, recursive: false)
            return ["root": url.path]
        case "fsStat", "fsLstat":
            let follow = method == "fsStat"
            do {
                return try access(params.string("path"), follow: follow) { url in
                    if follow { try materialize(url) }
                    return try readItem(url, options: .immediatelyAvailableMetadataOnly) { item in
                        do { return try metadata(item, follow: follow) }
                        catch where !follow && posixCode(error) == ENOENT {
                            return try metadata(placeholder(for: item), follow: false)
                        }
                    }
                }
            } catch where posixCode(error) == ENOENT {
                return ["exists": false, "isFile": false, "isDirectory": false, "isSymbolicLink": false, "size": 0, "mtimeMs": 0]
            }
        case "fsReaddir":
            return try access(params.string("path")) { try readItem($0, entries) }
        case "fsReadFile":
            do {
                return try access(params.string("path")) { url in
                    try materialize(url)
                    return try readItem(url) { ["exists": true, "base64": try Data(contentsOf: $0).base64EncodedString()] }
                }
            } catch where posixCode(error) == ENOENT { return ["exists": false] }
        case "fsWriteFileAtomic":
            let data: Data
            switch (params["utf8"] as? String, params["base64"] as? String) {
            case (let text?, nil): data = Data(text.utf8)
            case (nil, let encoded?):
                guard let bytes = Data(base64Encoded: encoded) else { throw POSIXError(.EINVAL) }
                data = bytes
            default: throw POSIXError(.EINVAL)
            }
            try access(params.string("path"), allowRoot: false) { url in
                try materialize(url)
                try writeItem(url, options: .forReplacing) { try data.write(to: $0, options: .atomic) }
            }
        case "fsMkdir":
            guard let recursive = params["recursive"] as? Bool else { throw POSIXError(.EINVAL) }
            try access(params.string("path")) { try makeDirectory($0, recursive: recursive) }
        case "fsRenameExclusive":
            try access(params.string("fromPath"), follow: false, allowRoot: false) { from in
                try access(params.string("toPath"), follow: false, allowRoot: false) { try renameExclusive(from, $0) }
            }
        case "fsTrash":
            try access(params.string("path"), follow: false, allowRoot: false, trash)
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
