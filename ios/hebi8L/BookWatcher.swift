import Foundation

struct BookChangeBatch {
    let root: URL
    let fullRefresh: Bool
    let urls: Set<URL>
    let cloudListChanged: Bool
}

private final class FolderPresenter: NSObject, NSFilePresenter {
    let presentedItemURL: URL?
    let presentedItemOperationQueue = OperationQueue()
    let changed: (URL?) -> Void

    init(_ url: URL, changed: @escaping (URL?) -> Void) {
        self.presentedItemURL = url
        self.changed = changed
        presentedItemOperationQueue.maxConcurrentOperationCount = 1
    }

    func presentedItemDidChange() { changed(nil) }
    func presentedSubitemDidAppear(at url: URL) { changed(url) }
    func presentedSubitemDidChange(at url: URL) { changed(url) }
    func presentedSubitem(at oldURL: URL, didMoveTo newURL: URL) {
        changed(oldURL)
        changed(newURL)
    }
    func accommodatePresentedSubitemDeletion(at url: URL, completionHandler: @escaping (Error?) -> Void) {
        completionHandler(nil)
        changed(url)
    }
}

@MainActor
final class BookWatcher {
    private struct CloudStamp: Equatable {
        let mtime: Date?
        let size: Int64?
        let status: String?
    }

    private struct PendingChange {
        var fullRefresh = false
        var urls: Set<URL> = []
        var cloudListChanged = false
        var work: DispatchWorkItem?
    }

    private var cloud: URL?
    private let local: URL
    private var external: [URL: URL]
    private let change: (BookChangeBatch) -> Void
    private let onPresentersChanged: ([URL: NSFilePresenter]) -> Void
    private let isSelfWrite: (String, Date?, Int64?) -> Bool
    private var query: NSMetadataQuery?
    private var observers: [NSObjectProtocol] = []
    private var presenters: [URL: FolderPresenter] = [:]
    private var pending: [URL: PendingChange] = [:]
    private var cloudStamps: [String: CloudStamp] = [:]
    private var hasGatheredCloud = false
    private var active = false

    init(local: URL, cloud: URL?, external: [URL: URL],
         onPresentersChanged: @escaping ([URL: NSFilePresenter]) -> Void,
         isSelfWrite: @escaping (String, Date?, Int64?) -> Bool,
         change: @escaping (BookChangeBatch) -> Void) {
        self.local = local
        self.cloud = cloud
        self.external = external
        self.onPresentersChanged = onPresentersChanged
        self.isSelfWrite = isSelfWrite
        self.change = change
        resume()
    }

    private func publishPresenters() {
        var map: [URL: NSFilePresenter] = [:]
        for (root, presenter) in presenters {
            map[root] = presenter
        }
        onPresentersChanged(map)
    }

    private func schedule(_ root: URL, url: URL? = nil, fullRefresh: Bool = false, cloudListChanged: Bool = false) {
        if let url, !fullRefresh, isSelfWrite(url.path, nil, nil) {
            return
        }
        var entry = pending[root] ?? PendingChange()
        entry.work?.cancel()
        if fullRefresh || (url == nil && !cloudListChanged) {
            entry.fullRefresh = true
        }
        if let url {
            entry.urls.insert(url.standardizedFileURL)
        }
        if cloudListChanged {
            entry.cloudListChanged = true
        }
        let work = DispatchWorkItem { [weak self] in
            guard let self, let flushed = self.pending.removeValue(forKey: root) else { return }
            self.change(BookChangeBatch(root: root, fullRefresh: flushed.fullRefresh,
                                        urls: flushed.urls, cloudListChanged: flushed.cloudListChanged))
        }
        entry.work = work
        pending[root] = entry
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: work)
    }

    private func scheduleCloud(urls: Set<URL>, cloudListChanged: Bool) {
        guard let cloud, !urls.isEmpty || cloudListChanged else { return }
        var entry = pending[cloud] ?? PendingChange()
        entry.work?.cancel()
        entry.urls.formUnion(urls)
        if cloudListChanged { entry.cloudListChanged = true }
        let work = DispatchWorkItem { [weak self] in
            guard let self, let flushed = self.pending.removeValue(forKey: cloud) else { return }
            self.change(BookChangeBatch(root: cloud, fullRefresh: flushed.fullRefresh,
                                        urls: flushed.urls, cloudListChanged: flushed.cloudListChanged))
        }
        entry.work = work
        pending[cloud] = entry
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: work)
    }

    private func present(_ root: URL) {
        guard active, presenters[root] == nil else { return }
        if let url = external[root], !url.startAccessingSecurityScopedResource() { return }
        let presenter = FolderPresenter(root) { [weak self] subitem in
            DispatchQueue.main.async {
                self?.schedule(root, url: subitem, fullRefresh: subitem == nil)
            }
        }
        presenters[root] = presenter
        NSFileCoordinator.addFilePresenter(presenter)
        publishPresenters()
    }

    func addExternal(_ url: URL) {
        let root = url.standardizedFileURL
        guard external[root] == nil else { return }
        external[root] = url
        present(root)
    }

    func updateCloud(_ nextCloud: URL?) {
        guard cloud != nextCloud else { return }
        stopCloudWatch()
        cloud = nextCloud
        cloudStamps.removeAll()
        hasGatheredCloud = false
        if active {
            startCloudWatch()
        }
    }

    private func extractCloudItem(_ item: NSMetadataItem) -> (normPath: String, stamp: CloudStamp)? {
        let rawPath = (item.value(forAttribute: NSMetadataItemPathKey) as? String)
            ?? (item.value(forAttribute: NSMetadataItemURLKey) as? URL)?.path
        guard let rawPath, !rawPath.isEmpty else { return nil }
        let logical = logicalPath(forPlaceholderPath: rawPath)
        let normPath = normalizePrivatePrefix(URL(fileURLWithPath: logical).standardizedFileURL.path)
        let mtime = item.value(forAttribute: NSMetadataItemFSContentChangeDateKey) as? Date
        let size = (item.value(forAttribute: NSMetadataItemFSSizeKey) as? NSNumber)?.int64Value
        let status = item.value(forAttribute: NSMetadataUbiquitousItemDownloadingStatusKey) as? String
        return (normPath, CloudStamp(mtime: mtime, size: size, status: status))
    }

    private func isDirectBookFolder(_ normPath: String, under cloudRoot: URL) -> Bool {
        let prefix = normalizePrivatePrefix(cloudRoot.standardizedFileURL.path) + "/"
        guard normPath.hasPrefix(prefix) else { return false }
        let rest = normPath.dropFirst(prefix.count)
        return !rest.isEmpty && !rest.contains("/")
    }

    private func handleCloudGather(_ query: NSMetadataQuery) {
        guard let cloud else { return }
        query.disableUpdates()
        defer { query.enableUpdates() }

        var nextStamps: [String: CloudStamp] = [:]
        var changedURLs: Set<URL> = []
        var listChanged = !hasGatheredCloud

        let items = (query.results as? [NSMetadataItem]) ?? []
        for item in items {
            guard let (normPath, stamp) = extractCloudItem(item) else { continue }
            nextStamps[normPath] = stamp
            if hasGatheredCloud {
                let previous = cloudStamps[normPath]
                if previous != stamp && !isSelfWrite(normPath, stamp.mtime, stamp.size) {
                    changedURLs.insert(URL(fileURLWithPath: normPath))
                    if previous == nil && isDirectBookFolder(normPath, under: cloud) {
                        listChanged = true
                    }
                }
            }
        }
        if hasGatheredCloud {
            for oldPath in cloudStamps.keys where nextStamps[oldPath] == nil {
                if !isSelfWrite(oldPath, nil, nil) {
                    changedURLs.insert(URL(fileURLWithPath: oldPath))
                    if isDirectBookFolder(oldPath, under: cloud) {
                        listChanged = true
                    }
                }
            }
        }
        cloudStamps = nextStamps
        hasGatheredCloud = true
        scheduleCloud(urls: changedURLs, cloudListChanged: listChanged)
    }

    private func handleCloudUpdate(_ query: NSMetadataQuery, notification: Notification) {
        guard let cloud else { return }
        query.disableUpdates()
        defer { query.enableUpdates() }

        let info = notification.userInfo
        let added = info?[NSMetadataQueryUpdateAddedItemsKey] as? [NSMetadataItem] ?? []
        let changed = info?[NSMetadataQueryUpdateChangedItemsKey] as? [NSMetadataItem] ?? []
        let removed = info?[NSMetadataQueryUpdateRemovedItemsKey] as? [NSMetadataItem] ?? []

        if added.isEmpty && changed.isEmpty && removed.isEmpty {
            // Some updates carry no item arrays; diff the full query result set without blindly triggering re-reads.
            handleCloudGather(query)
            return
        }

        var changedURLs: Set<URL> = []
        var listChanged = false

        for item in removed {
            guard let (normPath, _) = extractCloudItem(item) else { continue }
            cloudStamps.removeValue(forKey: normPath)
            if !isSelfWrite(normPath, nil, nil) {
                changedURLs.insert(URL(fileURLWithPath: normPath))
                if isDirectBookFolder(normPath, under: cloud) { listChanged = true }
            }
        }
        for item in added {
            guard let (normPath, stamp) = extractCloudItem(item) else { continue }
            cloudStamps[normPath] = stamp
            if !isSelfWrite(normPath, stamp.mtime, stamp.size) {
                changedURLs.insert(URL(fileURLWithPath: normPath))
                if isDirectBookFolder(normPath, under: cloud) { listChanged = true }
            }
        }
        for item in changed {
            guard let (normPath, stamp) = extractCloudItem(item) else { continue }
            // Ignore upload-progress-only metadata ticks when content mtime/size/download state did not change.
            if cloudStamps[normPath] == stamp { continue }
            cloudStamps[normPath] = stamp
            if !isSelfWrite(normPath, stamp.mtime, stamp.size) {
                changedURLs.insert(URL(fileURLWithPath: normPath))
            }
        }

        scheduleCloud(urls: changedURLs, cloudListChanged: listChanged)
    }

    private func startCloudWatch() {
        guard let cloud else { return }
        #if targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["HEBI8L_SIMULATOR_ICLOUD_DIR"] != nil {
            present(cloud)
            return
        }
        #endif
        let query = NSMetadataQuery()
        query.searchScopes = [NSMetadataQueryUbiquitousDocumentsScope]
        // Search scope already restricts results to our ubiquity container's Documents/;
        // avoid NSMetadataItemPathKey BEGINSWITH because /private prefixes differ on devices.
        query.predicate = NSPredicate(format: "%K LIKE '*'", NSMetadataItemFSNameKey)
        self.query = query
        observers.append(NotificationCenter.default.addObserver(
            forName: .NSMetadataQueryDidFinishGathering, object: query, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let query = self.query else { return }
                self.handleCloudGather(query)
            }
        })
        observers.append(NotificationCenter.default.addObserver(
            forName: .NSMetadataQueryDidUpdate, object: query, queue: .main
        ) { [weak self] notification in
            MainActor.assumeIsolated {
                guard let self, let query = self.query else { return }
                self.handleCloudUpdate(query, notification: notification)
            }
        })
        query.start()
    }

    private func stopCloudWatch() {
        query?.stop()
        query = nil
        observers.forEach(NotificationCenter.default.removeObserver)
        observers.removeAll()
        if let cloud, let presenter = presenters.removeValue(forKey: cloud) {
            NSFileCoordinator.removeFilePresenter(presenter)
            publishPresenters()
        }
        if let cloud {
            pending.removeValue(forKey: cloud)?.work?.cancel()
        }
    }

    func resume() {
        guard !active else { return }
        active = true
        present(local)
        for root in external.keys { present(root) }
        startCloudWatch()
    }

    func suspend() {
        active = false
        stopCloudWatch()
        for (root, presenter) in presenters {
            NSFileCoordinator.removeFilePresenter(presenter)
            external[root]?.stopAccessingSecurityScopedResource()
        }
        presenters.removeAll()
        publishPresenters()
        pending.values.forEach { $0.work?.cancel() }
        pending.removeAll()
    }
}
