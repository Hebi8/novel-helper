import CryptoKit
import Foundation

typealias Parameters = [String: Any]
typealias BridgeReply = (Any?, String?) -> Void

struct BridgeError: LocalizedError {
    let code: String
    let message: String
    var errorDescription: String? { message }

    static func conflict(_ message: String) -> BridgeError {
        BridgeError(code: "ECONFLICT", message: message)
    }
}

extension Dictionary where Key == String, Value == Any {
    func string(_ key: String) throws -> String {
        guard let text = self[key] as? String else { throw POSIXError(.EINVAL) }
        return text
    }
}

func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

func normalizePrivatePrefix(_ path: String) -> String {
    if path == "/private" { return "/" }
    if path.hasPrefix("/private/") { return String(path.dropFirst("/private".count)) }
    return path
}

func logicalPath(forPlaceholderPath path: String) -> String {
    let url = URL(fileURLWithPath: path)
    let name = url.lastPathComponent
    if name.hasPrefix("."), name.hasSuffix(".icloud"), name.count > 8 {
        let logical = String(name.dropFirst().dropLast(7))
        return url.deletingLastPathComponent().appendingPathComponent(logical).path
    }
    return path
}

func posixCode(_ error: Error) -> Int32? {
    let error = error as NSError
    if error.domain == NSPOSIXErrorDomain { return Int32(error.code) }
    if let underlying = error.userInfo[NSUnderlyingErrorKey] as? NSError,
       let code = posixCode(underlying) { return code }
    guard error.domain == NSCocoaErrorDomain else { return nil }
    switch CocoaError.Code(rawValue: error.code) {
    case .fileNoSuchFile, .fileReadNoSuchFile: return ENOENT
    case .fileWriteFileExists: return EEXIST
    case .fileReadNoPermission, .fileWriteNoPermission: return EACCES
    case .fileReadInvalidFileName, .fileWriteInvalidFileName: return EINVAL
    case .featureUnsupported: return ENOTSUP
    default: return nil
    }
}

func bridgeMessage(_ error: Error) -> String {
    if let bridge = error as? BridgeError {
        return "\(bridge.code): \(bridge.message)"
    }
    let codes: [Int32: String] = [
        ENOENT: "ENOENT", EEXIST: "EEXIST", ENOTDIR: "ENOTDIR", EISDIR: "EISDIR",
        EACCES: "EACCES", EPERM: "EPERM", EINVAL: "EINVAL",
        ETIMEDOUT: "ETIMEDOUT", EIO: "EIO", EBUSY: "EBUSY",
    ]
    if let code = posixCode(error), let name = codes[code] {
        return "\(name): \(error.localizedDescription)"
    }
    return error.localizedDescription
}

func systemError() -> NSError {
    NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
}

// File coordination may fail before invoking the accessor. Preserve both error paths.
private func coordinated<T>(_ access: (inout NSError?, (Result<T, Error>) -> Void) -> Void) throws -> T {
    var coordinationError: NSError?
    var result: Result<T, Error>?
    access(&coordinationError) { result = $0 }
    if let coordinationError { throw coordinationError }
    guard let result else { throw POSIXError(.EIO) }
    return try result.get()
}

func readItem<T>(_ url: URL, options: NSFileCoordinator.ReadingOptions = [],
                 presenter: NSFilePresenter? = nil,
                 _ body: (URL) throws -> T) throws -> T {
    try coordinated { error, finish in
        NSFileCoordinator(filePresenter: presenter).coordinate(readingItemAt: url, options: options, error: &error) { item in
            finish(Result { try body(item) })
        }
    }
}

func writeItem<T>(_ url: URL, options: NSFileCoordinator.WritingOptions = [],
                  presenter: NSFilePresenter? = nil,
                  _ body: (URL) throws -> T) throws -> T {
    try coordinated { error, finish in
        NSFileCoordinator(filePresenter: presenter).coordinate(writingItemAt: url, options: options, error: &error) { item in
            finish(Result { try body(item) })
        }
    }
}

func renameExclusive(_ source: URL, _ destination: URL, presenter: NSFilePresenter? = nil) throws {
    let coordinator = NSFileCoordinator(filePresenter: presenter)
    try coordinated { error, finish in
        coordinator.coordinate(writingItemAt: source, options: .forMoving,
                               writingItemAt: destination, options: .forReplacing, error: &error) { from, to in
            finish(Result {
                if FileManager.default.fileExists(atPath: placeholder(for: to).path) { throw POSIXError(.EEXIST) }
                guard renameatx_np(AT_FDCWD, from.path, AT_FDCWD, to.path, UInt32(RENAME_EXCL)) == 0 else {
                    throw systemError()
                }
                coordinator.item(at: from, didMoveTo: to)
            })
        }
    }
}

func coordinateConflictReplace(_ original: URL, _ copy: URL, presenter: NSFilePresenter? = nil,
                               _ body: (URL, URL) throws -> Void) throws {
    let coordinator = NSFileCoordinator(filePresenter: presenter)
    try coordinated { error, finish in
        coordinator.coordinate(writingItemAt: original, options: .forReplacing,
                               writingItemAt: copy, options: .forDeleting, error: &error) { orig, conflictCopy in
            finish(Result { try body(orig, conflictCopy) })
        }
    }
}

func placeholder(for url: URL) -> URL {
    url.deletingLastPathComponent().appendingPathComponent(".\(url.lastPathComponent).icloud")
}
