#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
    echo "Usage: scripts/build-ios.sh simulator | device [--device <udid>] [--install]" >&2
    exit 2
}
platform=${1:-}
[[ "$platform" == simulator || "$platform" == device ]] || usage
shift
device=""
install=false
while (($#)); do
    case "$1" in
        --device) [[ "$platform" == device && -n "${2:-}" ]] || usage; device=$2; shift 2 ;;
        --install) [[ "$platform" == device ]] || usage; install=true; shift ;;
        *) usage ;;
    esac
done
if [[ "$install" == true && -z "$device" ]]; then
    device=$(xcrun xcdevice list | node -e '
        const devices = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
            .filter(d => d.available && !d.simulator && d.platform === "com.apple.platform.iphoneos");
        if (devices.length !== 1) {
            console.error("Connect one iOS device or select it with --device <udid>.");
            process.exit(2);
        }
        console.log(devices[0].identifier);
    ')
fi

npm run build:ios-web
derived="$PWD/dist/ios-native"
args=(-project ios/hebi8L.xcodeproj -scheme hebi8L -configuration Debug -derivedDataPath "$derived")
if [[ "$platform" == simulator ]]; then
    sdk=iphonesimulator
    args+=(-destination "generic/platform=iOS Simulator")
else
    sdk=iphoneos
    destination="generic/platform=iOS"
    if [[ -n "$device" ]]; then destination="id=$device"; fi
    args+=(-destination "$destination" DEVELOPMENT_TEAM=ALZ45VUZFN -allowProvisioningUpdates)
fi
xcodebuild "${args[@]}" -sdk "$sdk" build
app="$derived/Build/Products/Debug-$sdk/hebi8L.app"
if [[ "$install" == true ]]; then xcrun devicectl device install app --device "$device" "$app"; fi
echo "$app"
