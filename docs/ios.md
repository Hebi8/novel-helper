# hebi8L for iPhone and iPad

Use Xcode with the iOS SDK and the Node.js toolchain used by the desktop app.
From the repository root, install dependencies with `npm ci`, then run:

```sh
scripts/build-ios.sh simulator
xcrun simctl install booted dist/ios-native/Build/Products/Debug-iphonesimulator/hebi8L.app
xcrun simctl launch booted io.github.hebi8.novelhelper
```

For a signed device build, sign into Xcode with access to team `ALZ45VUZFN`.
Enable iCloud Documents for the App ID and associate the container
`iCloud.io.github.hebi8.novelhelper`. To build, or build and install on a paired device:

```sh
scripts/build-ios.sh device
scripts/build-ios.sh device --device <udid> --install
```

With exactly one available physical iPhone or iPad, `device --install` selects it automatically.

Both commands regenerate the web bundle and copy it into the application. When building
directly in Xcode, run `npm run build:ios-web` first. The checked-in project can be
regenerated with `xcodegen generate --spec ios/project.yml` after building the web bundle.

For an isolated simulator library, copy `examples/` (including hidden files) into
`<temporary directory>/Documents/Sample Book/`. Set
`SIMCTL_CHILD_HEBI8L_SIMULATOR_ICLOUD_DIR` to that temporary directory when launching
with `simctl`. This exercises book discovery and coordinated local file operations.
Verifying CloudDocuments sync and eviction requires an iCloud-enabled device.

## TestFlight Release

Use `scripts/release-testflight.sh` to archive a Release build, export a signed IPA to
`dist/ios-release/hebi8L.ipa`, verify the bundle and entitlements, and upload it to
App Store Connect (TestFlight):

```sh
./scripts/release-testflight.sh
./scripts/release-testflight.sh --build-number 42
./scripts/release-testflight.sh --notes "Fix iCloud sync and touch popover layout"
./scripts/release-testflight.sh --skip-upload
```

- `--build-number <N>` overrides `CFBundleVersion`; when omitted, the script queries
  App Store Connect for the current `package.json` marketing version and uses
  `max(existing) + 1` (or `1` if none exist yet).
- `--notes <text>` applies TestFlight "What to Test" notes after upload once App Store
  Connect registers the build.
- `--skip-upload` stops after archiving, exporting, and verifying
  `dist/ios-release/hebi8L.ipa`.

The script imports the distribution certificate into a temporary keychain, installs the
App Store provisioning profile temporarily for `xcodebuild`, passes manual signing build
settings on the command line (without modifying `ios/hebi8L.xcodeproj/project.pbxproj`),
and cleans up all temporary signing files and restores `security list-keychains -d user`
on exit.

### Local Signing Credentials

Keep all signing credentials outside the repository with `0600` permissions. Default
paths (all overridable via environment variables):

| File / Variable | Default Path / Value | Purpose |
| --- | --- | --- |
| `ASC_KEY_ID` | `BX97L53T6H` | App Store Connect API Key ID |
| `ASC_KEY_PATH` | `~/Documents/AuthKey_${ASC_KEY_ID}.p8` | App Store Connect API private key |
| `ASC_ISSUER_ID` / `ASC_ISSUER_ID_FILE` | `~/.config/apple/issuer_id` | App Store Connect Issuer ID (trimmed) |
| `IOS_DIST_P12_PATH` | `~/.config/apple/ci/dist.p12` | Apple Distribution certificate and private key |
| `IOS_DIST_P12_PASSWORD_FILE` | `~/.config/apple/ci/p12.password` | Password for `dist.p12` |

### One-Time Portal & App Store Connect Setup

Before the first TestFlight upload for team `ALZ45VUZFN` and bundle ID
`io.github.hebi8.novelhelper`, complete these two one-time web console steps (Apple's
App Store Connect REST API does not expose iCloud container creation/association or new
App record creation):

1. **Associate the iCloud container in Apple Developer Portal**
   - Create iCloud container `iCloud.io.github.hebi8.novelhelper` at
     `https://developer.apple.com/account/resources/identifiers/list/cloudContainer`.
   - Open Bundle ID `io.github.hebi8.novelhelper` in Apple Developer Portal
     (`https://developer.apple.com/account/resources/identifiers/list/bundleId`), enable
     iCloud (CloudKit / iCloud Documents), and tick
     `iCloud.io.github.hebi8.novelhelper` under iCloud Containers.
   - If the provisioning profile is missing `iCloud.io.github.hebi8.novelhelper` in
     `com.apple.developer.ubiquity-container-identifiers`, `release-testflight.sh` deletes
     the incomplete profile and prints the direct Bundle ID edit URL.
2. **Create the App record in App Store Connect**
   - Open `https://appstoreconnect.apple.com/apps` -> `+` -> **New App**.
   - Select **iOS**, Name `hebi8L`, Primary Language (Simplified Chinese or English),
     Bundle ID `io.github.hebi8.novelhelper`, and SKU `hebi8l`.
   - If the App record does not exist yet (and the provisioning profile is valid),
     `release-testflight.sh` still builds, exports, and verifies
     `dist/ios-release/hebi8L.ipa`, then stops before upload with these instructions.
