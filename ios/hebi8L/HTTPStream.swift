import Foundation
import Security

enum Keychain {
    private static func query(_ provider: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "io.github.hebi8.novelhelper",
         kSecAttrAccount as String: provider]
    }

    private static func check(_ status: OSStatus) throws {
        if status != errSecSuccess { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    static func has(_ provider: String) throws -> Bool {
        let status = SecItemCopyMatching(query(provider) as CFDictionary, nil)
        if status == errSecItemNotFound { return false }
        try check(status)
        return true
    }

    static func clear(_ provider: String) throws {
        let status = SecItemDelete(query(provider) as CFDictionary)
        if status != errSecItemNotFound { try check(status) }
    }

    static func set(_ provider: String, key: String) throws {
        let value = key.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return try clear(provider) }
        let attributes: [String: Any] = [kSecValueData as String: Data(value.utf8),
                                          kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock]
        let query = query(provider)
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            try check(SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil))
        } else { try check(status) }
    }

    fileprivate static func readSecret(_ provider: String) throws -> String? {
        var query = query(provider)
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        try check(status)
        guard let data = result as? Data, let secret = String(data: data, encoding: .utf8) else {
            throw POSIXError(.EINVAL)
        }
        return secret
    }
}

// Delegate callbacks, start and abort all run on the main queue. One session owns one stream.
final class HTTPStream: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let id: String
    private let event: (Parameters) -> Void
    private let finished: () -> Void
    private var reply: BridgeReply?
    private var task: URLSessionDataTask?
    private var aborted = false
    private var credentials: [String] = []

    init(id: String, reply: @escaping BridgeReply, event: @escaping (Parameters) -> Void,
         finished: @escaping () -> Void) {
        self.id = id
        self.reply = reply
        self.event = event
        self.finished = finished
    }

    func start(_ params: Parameters) throws {
        guard let url = URL(string: try params.string("url")), ["http", "https"].contains(url.scheme?.lowercased()),
              url.host != nil, let headers = params["headers"] as? [String: String] else { throw POSIXError(.EINVAL) }
        var request = URLRequest(url: url)
        request.httpMethod = params["method"] as? String ?? "POST"
        request.allHTTPHeaderFields = headers
        request.httpBody = Data(try params.string("body").utf8)
        if let provider = params["provider"] as? String {
            let field = provider == "anthropic" ? "x-api-key" : "Authorization"
            if request.value(forHTTPHeaderField: field) == nil, let key = try Keychain.readSecret(provider) {
                request.setValue(provider == "anthropic" ? key : "Bearer \(key)", forHTTPHeaderField: field)
            }
        }
        credentials = ["Authorization", "x-api-key"].compactMap { request.value(forHTTPHeaderField: $0) }
            .map { $0.lowercased().hasPrefix("bearer ") ? String($0.dropFirst(7)) : $0 }
            .filter { !$0.isEmpty }
        let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: .main)
        let task = session.dataTask(with: request)
        self.task = task
        task.resume()
        session.finishTasksAndInvalidate()
    }

    func abort() {
        aborted = true
        task?.cancel()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // Return cross-origin redirects to the caller without forwarding credentials or manuscript content.
        let from = task.originalRequest?.url
        let to = request.url
        let sameOrigin = from?.scheme == to?.scheme && from?.host == to?.host && from?.port == to?.port
        completionHandler(sameOrigin ? request : nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard !aborted, let http = response as? HTTPURLResponse else { completionHandler(.cancel); return }
        reply?(["status": http.statusCode], nil)
        reply = nil
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if !aborted { event(["type": "httpChunk", "streamId": id, "base64": data.base64EncodedString()]) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer { reply = nil; self.task = nil; finished() }
        if let error {
            var message = error.localizedDescription
            for credential in credentials { message = message.replacingOccurrences(of: credential, with: "[redacted]") }
            reply?(nil, message)
            if !(aborted && (error as NSError).code == NSURLErrorCancelled) {
                event(["type": "httpError", "streamId": id, "message": message])
            }
        } else {
            reply?(nil, "No HTTP response")
            if !aborted { event(["type": "httpEnd", "streamId": id]) }
        }
    }
}
