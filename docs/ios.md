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
