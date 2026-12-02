import Foundation

private final class FolderPresenter: NSObject, NSFilePresenter {
    let presentedItemURL: URL?
    let presentedItemOperationQueue = OperationQueue()
    let changed: () -> Void

    init(_ url: URL, changed: @escaping () -> Void) {
        self.presentedItemURL = url
        self.changed = changed
        presentedItemOperationQueue.maxConcurrentOperationCount = 1
    }

    func presentedItemDidChange() { changed() }
    func presentedSubitemDidAppear(at url: URL) { changed() }
    func presentedSubitemDidChange(at url: URL) { changed() }
    func presentedSubitem(at oldURL: URL, didMoveTo newURL: URL) { changed() }
    func accommodatePresentedSubitemDeletion(at url: URL, completionHandler: @escaping (Error?) -> Void) {
        completionHandler(nil)
        changed()
    }
}

@MainActor
final class BookWatcher {
    private let cloud: URL?
    private let local: URL
    private var external: [URL: URL]
    private let change: (URL) -> Void
    private var query: NSMetadataQuery?
    private var observers: [NSObjectProtocol] = []
    private var presenters: [URL: FolderPresenter] = [:]
    private var pending: [URL: DispatchWorkItem] = [:]
    private var active = false

    init(local: URL, cloud: URL?, external: [URL: URL], change: @escaping (URL) -> Void) {
        self.local = local
        self.cloud = cloud
        self.external = external
        self.change = change
        resume()
    }

    private func schedule(_ root: URL) {
        pending[root]?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.pending[root] = nil
            self?.change(root)
        }
        pending[root] = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: work)
    }

    private func present(_ root: URL) {
        guard active, presenters[root] == nil else { return }
        if let url = external[root], !url.startAccessingSecurityScopedResource() { return }
        let presenter = FolderPresenter(root) { [weak self] in
            DispatchQueue.main.async { self?.schedule(root) }
        }
        presenters[root] = presenter
        NSFileCoordinator.addFilePresenter(presenter)
    }

    func addExternal(_ url: URL) {
        let root = url.standardizedFileURL
        guard external[root] == nil else { return }
        external[root] = url
        present(root)
    }

    func resume() {
        guard !active else { return }
        active = true
        present(local)
        for root in external.keys { present(root) }
        guard let cloud else { return }
        #if targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["HEBI8L_SIMULATOR_ICLOUD_DIR"] != nil {
            present(cloud)
            return
        }
        #endif
        let query = NSMetadataQuery()
        query.searchScopes = [NSMetadataQueryUbiquitousDocumentsScope]
        query.predicate = NSPredicate(format: "%K BEGINSWITH %@", NSMetadataItemPathKey, cloud.path + "/")
        self.query = query
        for name in [Notification.Name.NSMetadataQueryDidFinishGathering, .NSMetadataQueryDidUpdate] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: query, queue: .main) {
                [weak self] _ in MainActor.assumeIsolated { self?.schedule(cloud) }
            })
        }
        query.start()
    }

    func suspend() {
        active = false
        query?.stop()
        query = nil
        observers.forEach(NotificationCenter.default.removeObserver)
        observers.removeAll()
        for (root, presenter) in presenters {
            NSFileCoordinator.removeFilePresenter(presenter)
            external[root]?.stopAccessingSecurityScopedResource()
        }
        presenters.removeAll()
        pending.values.forEach { $0.cancel() }
        pending.removeAll()
    }
}
