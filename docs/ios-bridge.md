# iOS / iPadOS Native Bridge Specification

This document specifies the contract between the portable web application bundle (`dist/ios-web/`) and the native Swift `WKWebView` host on iOS / iPadOS. The TypeScript definitions live in [`src/mobile/bridgeTypes.ts`](../src/mobile/bridgeTypes.ts).

---

## 1. Web Bundle & WKWebView Setup

- **Build command**: `npm run build:ios-web`
- **Output directory**: `dist/ios-web/` (relative asset paths via `base: './'`, entry `dist/ios-web/index.html`)
- **Loading in Swift**: Serve `dist/ios-web/` from the app bundle via a custom `WKURLSchemeHandler` (recommended, e.g., `hebi8l://app/index.html` returning appropriate `Content-Type` headers for `.html`, `.js`, `.css`) so `<script type="module">` loads without `file://` origin restrictions in `WKWebView`.
- **Script message handler**: Register a `WKScriptMessageHandlerWithReply` on `WKUserContentController` under the exact name **`hebi8l`**:
  ```swift
  userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "hebi8l")
  ```
- **Viewport & keyboard**:
  - `dist/ios-web/index.html` sets `viewport-fit=cover`, `maximum-scale=1.0`, `user-scalable=no`, and tracks `window.visualViewport` resize/scroll events to size `--app-height` above the software keyboard.
  - Set `webView.scrollView.contentInsetAdjustmentBehavior = .never` and `webView.scrollView.isScrollEnabled = false` so the web layout manages scrolling and `env(safe-area-inset-*)` cleanly without outer rubber-banding.
  - Disable `allowsBackForwardNavigationGestures` so horizontal edge swipes do not navigate away from the app.

---

## 2. Wire Protocol

### 2.1 JS -> Swift Requests (`WKScriptMessageHandlerWithReply`)

Every call from JS uses:

```ts
window.webkit.messageHandlers.hebi8l.postMessage({
	method: '<methodName>',
	params: { /* optional JSON object */ },
});
```

- **Success**: Reply with the JSON-serializable return value described below (or `NSNull()` / `nil` for `void` methods).
- **Failure**: Reject the reply handler with an error string or structured error containing a POSIX-like code when applicable. The JS wrapper parses `{ code, message }` or string errors; for filesystem methods, Swift MUST include the matching POSIX code in error rejections (or error description prefix / dictionary `{ code, message }`):
  - `ENOENT`: Path does not exist.
  - `EEXIST`: Destination already exists (required for `fsRenameExclusive`, `fsMkdir(..., recursive: false)`, and `createBookFolder`).
  - `ENOTDIR`: Path component is not a directory.
  - `EISDIR`: Path is a directory where a file was expected.
  - `EACCES`: Permission denied or security-scoped access unavailable.
  - `EINVAL`: Invalid argument (e.g., invalid folder name).

### 2.2 Swift -> JS Push Events

Swift dispatches asynchronous events by invoking the global callback registered by `createWebKitBridge()`:

```swift
webView.evaluateJavaScript("window.__hebi8lNativeEvent && window.__hebi8lNativeEvent(\(jsonString))")
```

All push events conform to `IosNativeEvent`:

| `type` | Payload | Purpose |
|---|---|---|
| `httpChunk` | `{ type: "httpChunk", streamId: string, base64: string }` | Raw bytes chunk from active `URLSession` stream |
| `httpEnd` | `{ type: "httpEnd", streamId: string }` | Stream completed cleanly (EOF) |
| `httpError` | `{ type: "httpError", streamId: string, message: string }` | Network/TLS/stream failure |
| `bookFilesChanged` | `{ type: "bookFilesChanged", root: string, paths?: string[] }` | Coordinated iCloud/external change inside an open book (`paths` are book-relative POSIX paths; omit `paths` to rescan the book) |
| `icloudBooksChanged` | `{ type: "icloudBooksChanged", roots: string[] }` | Updated list of book folder paths in the iCloud Ubiquity Container `Documents/` |
| `appLifecycle` | `{ type: "appLifecycle", state: "willResignActive" \| "didEnterBackground" \| "didBecomeActive" }` | Triggers immediate dirty-editor flush & snapshot drain before backgrounding |

---

## 3. Native Storage Roots & iCloud Requirements

### 3.1 Dedicated iCloud Ubiquity Container

- **Container identifier**: `iCloud.io.github.hebi8.novelhelper`
- Resolve `FileManager.default.url(forUbiquityContainerIdentifier: "iCloud.io.github.hebi8.novelhelper")` **off the main thread** at startup and expose its `Documents/` directory as `icloudContainerPath`.
- Ensure `Documents/` exists once the container is available so the app folder appears in the iOS Files app and macOS `~/Library/Mobile Documents/iCloud~io~github~hebi8~novelhelper/Documents/`.
- Books stored here sync seamlessly with the Mac desktop app (`src/main/book/icloud.ts` automatically prefers `iCloud~io~github~hebi8~novelhelper/Documents/` when present).

### 3.2 Coordinated Filesystem Access & `.icloud` Placeholders

All `fs*` methods operating on book paths MUST:
1. Activate security-scoped access (`startAccessingSecurityScopedResource()` / balanced `stopAccessingSecurityScopedResource()`) if the path belongs to an external Document Picker bookmark.
2. Perform reads, writes, directory enumerations, moves, and trashing inside `NSFileCoordinator(filePresenter: nil)` so iCloud Drive sync never reads half-written files or races with editors.
3. **Ubiquitous `.icloud` download handling**:
   - When `fsReadFile(path)` encounters an evicted ubiquitous item (either a `.foo.md.icloud` placeholder sibling or `URLUbiquitousItemDownloadingStatusKey != .current`), trigger `FileManager.default.startDownloadingUbiquitousItem(at:)` and wait (with a bounded timeout, e.g. 30s) until the local file is materialized before reading bytes.
   - When `fsReaddir(path)` enumerates an iCloud directory, map `.name.icloud` placeholders transparently to their logical filename (`name`) OR trigger download for metadata files (`.novel-helper/project.json`, `.novel-helper/buoys/*.json`) so book indexing sees complete chapters and lore even before every file is opened.
   - Never modify file bytes during read/write: `fsReadFile` returns raw bytes in `base64` so JS enforces fatal UTF-8 decoding (`TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`) and lossless line-ending checks (`\n` vs `\r\n`, rejecting mixed line endings) identically to Mac.

### 3.3 Local Books & App Support Data

- **Local books directory** (`localBooksPath`): `<App Container>/Documents/Books` (visible in "On My iPad / On My iPhone -> hebi8L" when `UIFileSharingEnabled` / `LSSupportsOpeningDocumentsInPlace` are configured).
- **App support data** (`appData*`): `<App Container>/Library/Application Support/Novel Helper/` (NOT synced to iCloud; holds `settings.json`, `usage.json`, `windows.json`, `word-counts/*.json`, `assistant/*.json`, and `snapshots/<bookId>/*` — mirroring macOS per-device isolation).

---

## 4. Bridge Method Reference

### 4.1 Environment & Book Discovery

#### `getEnvironment()`
- **Params**: none
- **Returns**:
  ```json
  {
    "appName": "hebi8L",
    "version": "0.4.0",
    "icloudAvailable": true,
    "icloudContainerPath": "/private/var/mobile/Library/Mobile Documents/iCloud~io~github~hebi8~novelhelper/Documents",
    "localBooksPath": "/var/mobile/Containers/Data/Application/.../Documents/Books"
  }
  ```

#### `listLocalBooks()`
- **Params**: none
- **Returns**: `string[]` — absolute paths of direct child book directories under `localBooksPath` (excluding hidden `.` folders and `*.partial` directories).

#### `listExternalBookBookmarks()`
- **Params**: none
- **Returns**: `string[]` — resolved paths of folders previously picked via `pickFolder()` whose security-scoped bookmarks are still valid.

#### `listICloudBooks()`
- **Params**: none
- **Returns**: `string[]` — absolute paths of direct child book directories under `icloudContainerPath` (excluding hidden `.` folders and `*.partial` directories). Return `[]` if `icloudAvailable` is `false`.

#### `pickFolder()`
- **Params**: none
- **Behavior**: Presents `UIDocumentPickerViewController(forOpeningContentTypes: [.folder])`. When the user selects a directory, creates and persists a security-scoped bookmark (storing it in UserDefaults / Application Support), starts accessing it, and returns its canonical path.
- **Returns**: `string | null` (`null` if user cancelled).

#### `createBookFolder({ name, location })`
- **Params**: `{ name: string, location: "local" | "icloud" }`
- **Behavior**: Validates `name` (non-empty, no `/`, not `.` or `..`). Creates `<base>/<name>` **exclusively** (never overwriting an existing directory; throws `EEXIST` if it exists).
- **Returns**: `{ root: string }`

#### `revealPath({ path })`
- **Params**: `{ path: string }`
- **Behavior**: Presents an iOS Files reveal / share sheet (`UIActivityViewController` or `UIDocumentInteractionController` / `shareddocuments://` when supported) for `path`.
- **Returns**: `void`

---

### 4.2 Coordinated Filesystem Operations (`fs*`)

#### `fsStat({ path })` / `fsLstat({ path })`
- **Params**: `{ path: string }`
- **Behavior**: `fsStat` follows symlinks; `fsLstat` does NOT follow symlinks (reports `isSymbolicLink: true`). If the path does not exist, return `{ exists: false, isFile: false, isDirectory: false, isSymbolicLink: false, size: 0, mtimeMs: 0 }` (do NOT throw `ENOENT`).
- **Returns**: `IosStatResult`

#### `fsReaddir({ path })`
- **Params**: `{ path: string }`
- **Returns**: `Array<{ name: string, isFile: boolean, isDirectory: boolean, isSymbolicLink: boolean }>`
- **Errors**: `ENOENT` if missing, `ENOTDIR` if not a directory.

#### `fsReadFile({ path })`
- **Params**: `{ path: string }`
- **Behavior**: Coordinated read returning raw file bytes as Base64. If path does not exist, return `{ exists: false }`.
- **Returns**: `{ exists: boolean, base64?: string }`

#### `fsWriteFileAtomic({ path, base64?, utf8? })`
- **Params**: `{ path: string, base64?: string, utf8?: string }` (exactly one of `base64` or `utf8` is provided)
- **Behavior**: Coordinated atomic write (write to temporary sibling in the same directory and replace atomically via `Data.write(to:options:.atomic)` or `FileManager.replaceItemAt`). Preserves exact bytes without altering line endings.
- **Returns**: `void`

#### `fsMkdir({ path, recursive })`
- **Params**: `{ path: string, recursive: boolean }`
- **Behavior**: Creates directory. When `recursive === false`, MUST fail with `EEXIST` if `path` already exists.
- **Returns**: `void`

#### `fsRenameExclusive({ fromPath, toPath })`
- **Params**: `{ fromPath: string, toPath: string }`
- **Behavior**: Coordinated move/rename that **MUST NEVER overwrite an existing destination**. Check existence inside the file coordinator and fail with `EEXIST` if `toPath` already exists (use POSIX `renameatx_np(..., RENAME_EXCL)` on APFS where supported, falling back to coordinated check + `moveItem`).
- **Returns**: `void`

#### `fsTrash({ path })`
- **Params**: `{ path: string }`
- **Behavior**: Coordinated `FileManager.default.trashItem(at:resultingItemURL:)`, with fallback to an app-managed Trash folder only if `trashItem` is unsupported on the target volume (e.g. certain third-party FileProvider volumes).
- **Returns**: `void`

#### `fsCopyBookToICloud({ sourceRoot, bookName })` *(optional native fast path)*
- **Params**: `{ sourceRoot: string, bookName: string }`
- **Behavior**: If omitted, JS performs the full verified `.partial` copy over `fsReaddir` / `fsReadFile` / `fsWriteFileAtomic` / `fsRenameExclusive` / `fsTrash`. If implemented natively, must skip `.git`, `node_modules`, and `.novel-helper/snapshots`, copy via `<bookName>.partial`, verify bytes, and exclusively rename to `<bookName>`.
- **Returns**: `{ targetRoot: string }`

---

### 4.3 Application Support Data Storage (`appData*`)

All `relPath` / `relDir` arguments are relative POSIX paths under `<Application Support>/Novel Helper/` (reject any `..` traversal).

- `appDataRead({ relPath })` -> `string | null` (`null` if missing)
- `appDataWriteAtomic({ relPath, content })` -> `void` (auto-creates parent directories, atomic write UTF-8)
- `appDataDelete({ relPath })` -> `void` (no-op if already missing)
- `appDataList({ relDir })` -> `string[]` (direct child file names inside `relDir`; `[]` if `relDir` does not exist)

---

### 4.4 Keychain Secrets

Store secrets in iOS Keychain under service `io.github.hebi8.novelhelper` (matching Mac Keychain isolation; never stored inside iCloud or book folders).

- `secretsHas({ provider })` -> `boolean` (`provider`: `'anthropic' | 'openai' | 'deepseek' | 'gemini' | 'openaiCompatible'`)
- `secretsSet({ provider, key })` -> `void` (stores trimmed key in Keychain; deletes entry if empty)
- `secretsClear({ provider })` -> `void` (deletes Keychain entry)

> **Keychain Isolation with `httpStreamStart`**: Swift does **NOT** need to expose `secretsGet` to JS. When `secretsGet` is not exposed, JS checks `secretsHas(provider)` and passes `provider` inside `httpStreamStart`. Swift reads the key directly from Keychain and attaches `x-api-key: <key>` (when `provider == "anthropic"`) or `Authorization: Bearer <key>` (for `openai`, `deepseek`, `gemini`, `openaiCompatible`) to the outgoing `URLRequest` if that header is absent.

---

### 4.5 Native HTTP Streaming (`URLSession` SSE)

Because `WKWebView` enforces browser CORS policies against LLM APIs, all LLM requests route through Swift `URLSession`.

#### `httpStreamStart({ streamId, url, method?, headers, body, provider? })`
- **Params**: `IosHttpStreamStartInput`
- **Behavior**:
  1. Build a `URLRequest` with `url`, `method ?? "POST"`, `headers`, and UTF-8 `body`.
  2. If `provider` is present and no auth header is set, inject the Keychain secret for `provider` (see §4.4).
  3. Start a streaming `URLSessionDataTask` (or `URLSession.bytes(for:)`).
  4. Resolve the reply promise with `{ status: httpResponse.statusCode }` as soon as response headers arrive (even for non-2xx statuses such as `401` / `429`!).
  5. Stream ALL response body bytes (both 200 SSE streams and 4xx/5xx error JSON bodies) back to JS via `window.__hebi8lNativeEvent({ type: "httpChunk", streamId, base64 })`, followed by `{ type: "httpEnd", streamId }` on completion, or `{ type: "httpError", streamId, message }` on transport failure (redacting any API key from error text).
- **Returns**: `{ status: number }`

#### `httpStreamAbort({ streamId })`
- **Params**: `{ streamId: string }`
- **Behavior**: Cancels the active `URLSessionTask` for `streamId` immediately (idempotent if already finished). Do not emit `httpError` for an aborted stream.
- **Returns**: `void`

#### `openExternalUrl({ url })` *(optional)*
- **Params**: `{ url: string }`
- **Behavior**: Opens `https://` or `http://` links in `SFSafariViewController` or `UIApplication.shared.open`.

---

## 5. Lifecycle & Background Saving

Swift should observe `UIApplication` / `UIScene` notifications and dispatch `appLifecycle` events:
- `sceneWillResignActive` -> `{ type: "appLifecycle", state: "willResignActive" }`
- `sceneDidEnterBackground` -> `{ type: "appLifecycle", state: "didEnterBackground" }` (request a short background task assertion `beginBackgroundTask` so JS can finish flushing dirty editors and timed snapshots!)
- `sceneDidBecomeActive` -> `{ type: "appLifecycle", state: "didBecomeActive" }`
