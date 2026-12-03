#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
	cat >&2 <<'EOF'
Usage: scripts/release-testflight.sh [--build-number <N>] [--notes <text>] [--skip-upload]

Options:
  --build-number <N>  Explicit CFBundleVersion (positive integer). Defaults to
                      App Store Connect max build number + 1 (or 1 if none).
  --notes <text>      Optional TestFlight "What to Test" notes applied after
                      upload once the build registers in App Store Connect.
  --skip-upload       Build, export, and verify dist/ios-release/hebi8L.ipa
                      without uploading to App Store Connect.
  -h, --help          Show this help message.

Environment overrides:
  ASC_KEY_ID                    Default: BX97L53T6H
  ASC_KEY_PATH                  Default: $HOME/Documents/AuthKey_${ASC_KEY_ID}.p8
  ASC_ISSUER_ID                 Default: contents of $ASC_ISSUER_ID_FILE
  ASC_ISSUER_ID_FILE            Default: $HOME/.config/apple/issuer_id
  IOS_DIST_P12_PATH             Default: $HOME/.config/apple/ci/dist.p12
  IOS_DIST_P12_PASSWORD_FILE    Default: $HOME/.config/apple/ci/p12.password
EOF
	exit "${1:-2}"
}

EXPLICIT_BUILD_NUMBER=""
RELEASE_NOTES=""
SKIP_UPLOAD=0

while (($#)); do
	case "$1" in
		--build-number)
			[[ -n "${2:-}" ]] || usage 2
			if [[ ! "$2" =~ ^[1-9][0-9]*$ ]]; then
				echo "Error: --build-number must be a positive integer." >&2
				exit 2
			fi
			EXPLICIT_BUILD_NUMBER="$2"
			shift 2
			;;
		--notes)
			[[ -n "${2:-}" ]] || usage 2
			RELEASE_NOTES="$2"
			shift 2
			;;
		--skip-upload)
			SKIP_UPLOAD=1
			shift
			;;
		-h|--help)
			usage 0
			;;
		*)
			echo "Error: Unknown argument: $1" >&2
			usage 2
			;;
	esac
done

APPLE_TEAM_ID="${APPLE_TEAM_ID:-ALZ45VUZFN}"
BUNDLE_ID="${BUNDLE_ID:-io.github.hebi8.novelhelper}"
ICLOUD_CONTAINER_ID="${ICLOUD_CONTAINER_ID:-iCloud.${BUNDLE_ID}}"
APP_NAME="hebi8L"
APP_SKU="hebi8l"

ASC_KEY_ID="${ASC_KEY_ID:-BX97L53T6H}"
ASC_KEY_PATH="${ASC_KEY_PATH:-$HOME/Documents/AuthKey_${ASC_KEY_ID}.p8}"
ASC_ISSUER_ID_FILE="${ASC_ISSUER_ID_FILE:-$HOME/.config/apple/issuer_id}"
IOS_DIST_P12_PATH="${IOS_DIST_P12_PATH:-$HOME/.config/apple/ci/dist.p12}"
IOS_DIST_P12_PASSWORD_FILE="${IOS_DIST_P12_PASSWORD_FILE:-$HOME/.config/apple/ci/p12.password}"

EXPORT_DIR="$PWD/dist/ios-release"
IPA_PATH="$EXPORT_DIR/${APP_NAME}.ipa"

require_cmd() {
	if ! command -v "$1" >/dev/null 2>&1; then
		echo "Error: Required command '$1' was not found in PATH." >&2
		exit 1
	fi
}

require_file() {
	local label="$1"
	local path="$2"
	if [[ ! -f "$path" || ! -r "$path" ]]; then
		echo "Error: Missing or unreadable $label at: $path" >&2
		exit 1
	fi
	if [[ ! -s "$path" ]]; then
		echo "Error: $label file is empty: $path" >&2
		exit 1
	fi
}

for cmd in xcodebuild xcrun security openssl python3 npm unzip codesign; do
	require_cmd "$cmd"
done

require_file "App Store Connect API key (.p8)" "$ASC_KEY_PATH"
require_file "iOS Distribution certificate (.p12)" "$IOS_DIST_P12_PATH"
require_file "iOS Distribution certificate password" "$IOS_DIST_P12_PASSWORD_FILE"

if [[ -n "${ASC_ISSUER_ID:-}" ]]; then
	ASC_ISSUER_ID="$(printf '%s' "$ASC_ISSUER_ID" | tr -d '[:space:]')"
else
	require_file "App Store Connect Issuer ID" "$ASC_ISSUER_ID_FILE"
	ASC_ISSUER_ID="$(tr -d '[:space:]' < "$ASC_ISSUER_ID_FILE")"
fi

if [[ -z "$ASC_ISSUER_ID" ]]; then
	echo "Error: ASC_ISSUER_ID is empty." >&2
	exit 1
fi

MARKETING_VERSION="$(python3 -c 'import json, sys; print(json.load(open("package.json", encoding="utf-8"))["version"].strip())')"
if [[ -z "$MARKETING_VERSION" ]]; then
	echo "Error: Could not read version from package.json." >&2
	exit 1
fi

echo "==> Preparing TestFlight release for ${APP_NAME} (${BUNDLE_ID}) v${MARKETING_VERSION}"

# Isolated temp workspace and strict cleanup trap
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hebi8l-testflight.XXXXXX")"
chmod 700 "$WORK_DIR"

TMP_KEYCHAIN=""
KEYCHAIN_MODIFIED=0
ORIG_KEYCHAINS=()
INSTALLED_PROFILES=()
BACKUP_PROFILES_SRC=()
BACKUP_PROFILES_DST=()

cleanup() {
	local exit_code=$?
	trap - EXIT INT TERM

	local i
	if ((${#INSTALLED_PROFILES[@]} > 0)); then
		for i in "${!INSTALLED_PROFILES[@]}"; do
			rm -f "${INSTALLED_PROFILES[$i]}" >/dev/null 2>&1 || true
		done
	fi

	if ((${#BACKUP_PROFILES_SRC[@]} > 0)); then
		for i in "${!BACKUP_PROFILES_SRC[@]}"; do
			if [[ -f "${BACKUP_PROFILES_SRC[$i]}" ]]; then
				mv -f "${BACKUP_PROFILES_SRC[$i]}" "${BACKUP_PROFILES_DST[$i]}" >/dev/null 2>&1 || true
			fi
		done
	fi

	if [[ -n "$TMP_KEYCHAIN" && -f "$TMP_KEYCHAIN" ]]; then
		security delete-keychain "$TMP_KEYCHAIN" >/dev/null 2>&1 || true
	fi

	if [[ "$KEYCHAIN_MODIFIED" -eq 1 && ${#ORIG_KEYCHAINS[@]} -gt 0 ]]; then
		security list-keychains -d user -s "${ORIG_KEYCHAINS[@]}" >/dev/null 2>&1 || true
	fi

	if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
		rm -rf "$WORK_DIR" >/dev/null 2>&1 || true
	fi

	exit "$exit_code"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Step 1: Capture existing user keychains and import distribution certificate into temporary keychain
while IFS= read -r kc; do
	[[ -n "$kc" ]] && ORIG_KEYCHAINS+=("$kc")
done < <(security list-keychains -d user | sed -E 's/^[[:space:]]*"?([^"]*)"?[[:space:]]*$/\1/')

TMP_P12="$WORK_DIR/dist.p12"
cp "$IOS_DIST_P12_PATH" "$TMP_P12"
chmod 600 "$TMP_P12"

TMP_KEYCHAIN="$WORK_DIR/tf.keychain-db"
TMP_KEYCHAIN_PASS="$(openssl rand -hex 24)"

echo "==> Importing Apple Distribution certificate into temporary keychain..."
security create-keychain -p "$TMP_KEYCHAIN_PASS" "$TMP_KEYCHAIN"
security set-keychain-settings -lut 21600 "$TMP_KEYCHAIN"
security unlock-keychain -p "$TMP_KEYCHAIN_PASS" "$TMP_KEYCHAIN"

KEYCHAIN_MODIFIED=1
security list-keychains -d user -s "$TMP_KEYCHAIN" ${ORIG_KEYCHAINS[@]+"${ORIG_KEYCHAINS[@]}"}

P12_PASSWORD="$(tr -d '\r\n' < "$IOS_DIST_P12_PASSWORD_FILE")"
security import "$TMP_P12" \
	-k "$TMP_KEYCHAIN" \
	-P "$P12_PASSWORD" \
	-f pkcs12 \
	-T /usr/bin/codesign \
	-T /usr/bin/security \
	-T /usr/bin/codesign_allocate >/dev/null
unset P12_PASSWORD

security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$TMP_KEYCHAIN_PASS" "$TMP_KEYCHAIN" >/dev/null
unset TMP_KEYCHAIN_PASS

CERT_PEM="$WORK_DIR/dist-cert.pem"
if ! security find-certificate -c "Apple Distribution:" -p "$TMP_KEYCHAIN" > "$CERT_PEM" 2>/dev/null; then
	echo "Error: Could not find an 'Apple Distribution:' certificate in $IOS_DIST_P12_PATH." >&2
	exit 1
fi

CERT_SERIAL="$(openssl x509 -in "$CERT_PEM" -noout -serial | tr '[:lower:]' '[:upper:]' | sed 's/^SERIAL=//' | tr -d ':[:space:]')"
if [[ -z "$CERT_SERIAL" ]]; then
	echo "Error: Failed to extract certificate serial number from imported distribution certificate." >&2
	exit 1
fi
echo "    Distribution certificate serial: $CERT_SERIAL"

# Step 2: Query App Store Connect API (certificate, bundle ID, provisioning profile, app & build number)
PROFILE_TMP_PATH="$WORK_DIR/profile.mobileprovision"
ASC_META_PATH="$WORK_DIR/asc-meta.json"

echo "==> Querying App Store Connect API..."
ASC_KEY_ID="$ASC_KEY_ID" \
ASC_KEY_PATH="$ASC_KEY_PATH" \
ASC_ISSUER_ID="$ASC_ISSUER_ID" \
CERT_SERIAL="$CERT_SERIAL" \
BUNDLE_ID="$BUNDLE_ID" \
ICLOUD_CONTAINER_ID="$ICLOUD_CONTAINER_ID" \
APP_NAME="$APP_NAME" \
APP_SKU="$APP_SKU" \
MARKETING_VERSION="$MARKETING_VERSION" \
EXPLICIT_BUILD_NUMBER="$EXPLICIT_BUILD_NUMBER" \
SKIP_UPLOAD="$SKIP_UPLOAD" \
PROFILE_OUT_PATH="$PROFILE_TMP_PATH" \
META_OUT_PATH="$ASC_META_PATH" \
python3 - <<'PYEOF'
import base64
import datetime
import json
import os
import plistlib
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ASC_BASE = "https://api.appstoreconnect.apple.com"

key_id = os.environ["ASC_KEY_ID"]
key_path = os.environ["ASC_KEY_PATH"]
issuer_id = os.environ["ASC_ISSUER_ID"]
local_serial = os.environ["CERT_SERIAL"].strip().upper()
bundle_id = os.environ["BUNDLE_ID"]
icloud_container_id = os.environ["ICLOUD_CONTAINER_ID"]
app_name = os.environ["APP_NAME"]
app_sku = os.environ["APP_SKU"]
marketing_version = os.environ["MARKETING_VERSION"]
explicit_build_number = os.environ.get("EXPLICIT_BUILD_NUMBER", "").strip()
skip_upload = os.environ.get("SKIP_UPLOAD", "0") == "1"
profile_out_path = os.environ["PROFILE_OUT_PATH"]
meta_out_path = os.environ["META_OUT_PATH"]

local_serial_int = int(local_serial, 16)
managed_profile_name = f"{bundle_id} App Store"


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def der_to_p1363(der: bytes, size: int = 32) -> bytes:
    idx = 0
    if idx >= len(der) or der[idx] != 0x30:
        raise ValueError("Expected ASN.1 SEQUENCE in ECDSA signature")
    idx += 1
    seq_len = der[idx]
    idx += 1
    if seq_len & 0x80:
        n = seq_len & 0x7F
        seq_len = int.from_bytes(der[idx : idx + n], "big")
        idx += n
    end = idx + seq_len
    if end != len(der):
        raise ValueError("Invalid ASN.1 SEQUENCE length in ECDSA signature")

    parts = []
    for _ in range(2):
        if idx >= end or der[idx] != 0x02:
            raise ValueError("Expected ASN.1 INTEGER in ECDSA signature")
        idx += 1
        int_len = der[idx]
        idx += 1
        if int_len & 0x80:
            n = int_len & 0x7F
            int_len = int.from_bytes(der[idx : idx + n], "big")
            idx += n
        val = der[idx : idx + int_len].lstrip(b"\x00")
        idx += int_len
        if len(val) > size:
            raise ValueError("ECDSA integer exceeds curve field size")
        parts.append(val.rjust(size, b"\x00"))
    if idx != end:
        raise ValueError("Unexpected trailing elements in ECDSA signature")
    return parts[0] + parts[1]


def make_jwt() -> str:
    now = int(time.time())
    header = {"alg": "ES256", "kid": key_id, "typ": "JWT"}
    payload = {
        "iss": issuer_id,
        "iat": now - 30,
        "exp": now + 900,
        "aud": "appstoreconnect-v1",
    }
    signing_input = (
        f"{b64url(json.dumps(header, separators=(',', ':')).encode('ascii'))}."
        f"{b64url(json.dumps(payload, separators=(',', ':')).encode('ascii'))}"
    ).encode("ascii")
    proc = subprocess.run(
        ["openssl", "dgst", "-sha256", "-sign", key_path],
        input=signing_input,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"openssl failed to sign ASC JWT (exit {proc.returncode}).")
    sig = der_to_p1363(proc.stdout, 32)
    return f"{signing_input.decode('ascii')}.{b64url(sig)}"


token = make_jwt()


def asc_request(method: str, path_or_url: str, body=None):
    url = path_or_url if path_or_url.startswith("https://") else f"{ASC_BASE}{path_or_url}"
    data = None
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
    }
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read()
            if not raw:
                return None
            return json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            err_body = json.loads(exc.read().decode("utf-8", errors="replace"))
            errs = err_body.get("errors", [])
            if errs:
                detail = "; ".join(
                    f"{e.get('code', '')}: {e.get('title', '')} - {e.get('detail', '')}".strip(" :-")
                    for e in errs
                )
        except Exception:
            detail = exc.reason or ""
        raise RuntimeError(f"ASC API {method} {urllib.parse.urlparse(url).path} failed ({exc.code}): {detail}") from None


def asc_get_all(path: str):
    items = []
    next_url = path
    while next_url:
        resp = asc_request("GET", next_url)
        if not resp:
            break
        items.extend(resp.get("data", []))
        next_url = resp.get("links", {}).get("next")
    return items


def decode_mobileprovision(raw_bytes: bytes) -> dict:
    proc = subprocess.run(
        ["security", "cms", "-D"],
        input=raw_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    xml_bytes = proc.stdout if proc.returncode == 0 and proc.stdout else None
    if not xml_bytes:
        start = raw_bytes.find(b"<?xml")
        end = raw_bytes.find(b"</plist>")
        if start == -1 or end == -1:
            raise ValueError("Could not extract XML plist from provisioning profile.")
        xml_bytes = raw_bytes[start : end + len(b"</plist>")]
    return plistlib.loads(xml_bytes)


def der_cert_serial_int(cert_der: bytes):
    proc = subprocess.run(
        ["openssl", "x509", "-inform", "DER", "-noout", "-serial"],
        input=cert_der,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        return None
    line = proc.stdout.decode("ascii", errors="ignore").strip().upper()
    if line.startswith("SERIAL="):
        line = line[len("SERIAL=") :]
    line = line.replace(":", "").strip()
    if not line:
        return None
    return int(line, 16)


def inspect_profile(profile_obj: dict) -> dict:
    attrs = profile_obj.get("attributes", {})
    state = attrs.get("profileState", "")
    content_b64 = attrs.get("profileContent")
    if not content_b64:
        return {
            "valid": False,
            "reasons": ["missing profileContent"],
            "raw_bytes": b"",
            "plist": {},
            "ubiquity": [],
            "icloud_containers": [],
            "has_ubiquity": False,
            "has_icloud": False,
            "cert_matches": False,
            "uuid": attrs.get("uuid", ""),
            "name": attrs.get("name", ""),
        }

    raw_bytes = base64.b64decode(content_b64)
    plist_data = decode_mobileprovision(raw_bytes)
    reasons = []

    if state != "ACTIVE":
        reasons.append(f"profileState={state or 'UNKNOWN'}")

    exp = plist_data.get("ExpirationDate")
    if isinstance(exp, datetime.datetime):
        if exp.tzinfo is None:
            exp = exp.replace(tzinfo=datetime.timezone.utc)
        if exp <= datetime.datetime.now(datetime.timezone.utc):
            reasons.append("expired")
    else:
        reasons.append("missing ExpirationDate")

    cert_serials = set()
    for cert_der in plist_data.get("DeveloperCertificates", []):
        s_int = der_cert_serial_int(cert_der)
        if s_int is not None:
            cert_serials.add(s_int)
    cert_matches = local_serial_int in cert_serials
    if not cert_matches:
        reasons.append("signing certificate serial mismatch")

    def as_str_list(val):
        if isinstance(val, str):
            return [val]
        if isinstance(val, list):
            return [str(x) for x in val]
        return []

    entitlements = plist_data.get("Entitlements", {})
    ubiquity = as_str_list(entitlements.get("com.apple.developer.ubiquity-container-identifiers"))
    icloud_containers = as_str_list(entitlements.get("com.apple.developer.icloud-container-identifiers"))
    has_ubiquity = icloud_container_id in ubiquity
    has_icloud = (icloud_container_id in icloud_containers) or ("*" in icloud_containers)

    if not has_ubiquity:
        reasons.append(f"com.apple.developer.ubiquity-container-identifiers={ubiquity}")
    if not has_icloud:
        reasons.append(f"com.apple.developer.icloud-container-identifiers={icloud_containers}")

    return {
        "valid": len(reasons) == 0,
        "reasons": reasons,
        "raw_bytes": raw_bytes,
        "plist": plist_data,
        "ubiquity": ubiquity,
        "icloud_containers": icloud_containers,
        "has_ubiquity": has_ubiquity,
        "has_icloud": has_icloud,
        "cert_matches": cert_matches,
        "uuid": plist_data.get("UUID") or attrs.get("uuid", ""),
        "name": plist_data.get("Name") or attrs.get("name", ""),
    }


def create_profile(bundle_resource_id: str, cert_resource_id: str) -> dict:
    payload = {
        "data": {
            "type": "profiles",
            "attributes": {
                "name": managed_profile_name,
                "profileType": "IOS_APP_STORE",
            },
            "relationships": {
                "bundleId": {"data": {"type": "bundleIds", "id": bundle_resource_id}},
                "certificates": {"data": [{"type": "certificates", "id": cert_resource_id}]},
            },
        }
    }
    try:
        return asc_request("POST", "/v1/profiles", payload)["data"]
    except RuntimeError as exc:
        if "(409)" in str(exc):
            time.sleep(2)
            return asc_request("POST", "/v1/profiles", payload)["data"]
        raise


try:
    # 1. Match distribution certificate in ASC
    certs = asc_get_all("/v1/certificates?filter[certificateType]=DISTRIBUTION,IOS_DISTRIBUTION&limit=200")
    matched_cert = None
    for cert in certs:
        c_serial = (cert.get("attributes", {}).get("serialNumber") or "").strip().upper()
        if not c_serial:
            continue
        try:
            if int(c_serial, 16) == local_serial_int:
                matched_cert = cert
                break
        except ValueError:
            continue

    if not matched_cert:
        available = [
            f"{c.get('id')} ({c.get('attributes', {}).get('certificateType')}, serial={c.get('attributes', {}).get('serialNumber')})"
            for c in certs
        ]
        sys.stderr.write(
            f"Error: No App Store Connect distribution certificate matches local serial {local_serial}.\n"
            f"Available distribution certificates: {', '.join(available) if available else 'none'}\n"
        )
        sys.exit(1)

    cert_resource_id = matched_cert["id"]
    print(
        f"    Matched ASC certificate: {cert_resource_id} "
        f"({matched_cert['attributes'].get('certificateType')}, {matched_cert['attributes'].get('name')})"
    )

    # 2. Ensure Bundle ID exists and has ICLOUD XCODE_6 capability
    bundle_items = asc_get_all(f"/v1/bundleIds?filter[identifier]={urllib.parse.quote(bundle_id)}&limit=200")
    exact_bundles = [
        b for b in bundle_items if b.get("attributes", {}).get("identifier") == bundle_id
    ]
    matched_bundle = None
    for b in exact_bundles:
        if b.get("attributes", {}).get("platform") in ("IOS", "UNIVERSAL"):
            matched_bundle = b
            break
    if not matched_bundle and exact_bundles:
        matched_bundle = exact_bundles[0]

    if not matched_bundle:
        print(f"    Creating Bundle ID {bundle_id} in App Store Connect...")
        matched_bundle = asc_request(
            "POST",
            "/v1/bundleIds",
            {
                "data": {
                    "type": "bundleIds",
                    "attributes": {
                        "identifier": bundle_id,
                        "name": app_name,
                        "platform": "IOS",
                    },
                }
            },
        )["data"]

    bundle_resource_id = matched_bundle["id"]
    print(f"    Matched Bundle ID: {bundle_id} (resource ID: {bundle_resource_id})")

    caps = asc_get_all(f"/v1/bundleIds/{bundle_resource_id}/bundleIdCapabilities")
    has_icloud_cap = any(c.get("attributes", {}).get("capabilityType") == "ICLOUD" for c in caps)
    if not has_icloud_cap:
        print(f"    Enabling ICLOUD (XCODE_6) capability on {bundle_id}...")
        asc_request(
            "POST",
            "/v1/bundleIdCapabilities",
            {
                "data": {
                    "type": "bundleIdCapabilities",
                    "attributes": {
                        "capabilityType": "ICLOUD",
                        "settings": [
                            {
                                "key": "ICLOUD_VERSION",
                                "options": [{"key": "XCODE_6"}],
                            }
                        ],
                    },
                    "relationships": {
                        "bundleId": {"data": {"type": "bundleIds", "id": bundle_resource_id}}
                    },
                }
            },
        )

    # 3. Inspect or recreate IOS_APP_STORE provisioning profile
    all_profiles = asc_get_all("/v1/profiles?filter[profileType]=IOS_APP_STORE&include=bundleId&limit=200")
    target_profiles = []
    for prof in all_profiles:
        rel_bundle_id = (
            prof.get("relationships", {}).get("bundleId", {}).get("data", {}) or {}
        ).get("id")
        prof_name = prof.get("attributes", {}).get("name", "")
        if rel_bundle_id == bundle_resource_id:
            target_profiles.append(prof)
        elif prof_name == managed_profile_name and rel_bundle_id != bundle_resource_id:
            sys.stderr.write(
                f"Error: Profile name '{managed_profile_name}' is already used by a different Bundle ID ({rel_bundle_id}).\n"
            )
            sys.exit(1)

    valid_profiles = []
    for prof in target_profiles:
        info = inspect_profile(prof)
        if info["valid"]:
            valid_profiles.append((prof, info))
        else:
            print(
                f"    Deleting invalid/incomplete profile '{info['name']}' "
                f"(id={prof['id']}, uuid={info['uuid']}): {'; '.join(info['reasons'])}"
            )
            asc_request("DELETE", f"/v1/profiles/{prof['id']}")

    chosen_info = None
    if valid_profiles:
        preferred = [pair for pair in valid_profiles if pair[1]["name"] == managed_profile_name]
        chosen_prof, chosen_info = preferred[0] if preferred else valid_profiles[0]
        print(
            f"    Reusing valid App Store profile: '{chosen_info['name']}' "
            f"(id={chosen_prof['id']}, uuid={chosen_info['uuid']})"
        )
    else:
        print(f"    Creating App Store provisioning profile '{managed_profile_name}'...")
        new_prof = create_profile(bundle_resource_id, cert_resource_id)
        new_info = inspect_profile(new_prof)
        if not new_info["has_ubiquity"]:
            print(
                f"    Deleting incomplete newly created profile '{new_info['name']}' "
                f"(id={new_prof['id']}, uuid={new_info['uuid']})..."
            )
            asc_request("DELETE", f"/v1/profiles/{new_prof['id']}")
            sys.stderr.write(
                "\n"
                f"Error: Provisioning profile for '{bundle_id}' does not include iCloud container '{icloud_container_id}'.\n"
                f"       Decoded Entitlements['com.apple.developer.ubiquity-container-identifiers'] = {new_info['ubiquity']}\n"
                "\n"
                "Complete this one-time Apple Developer Portal setup, then re-run ./scripts/release-testflight.sh:\n"
                f"  1) Create iCloud container '{icloud_container_id}':\n"
                "     https://developer.apple.com/account/resources/identifiers/list/cloudContainer\n"
                f"  2) Tick '{icloud_container_id}' under iCloud Containers on Bundle ID '{bundle_id}':\n"
                f"     https://developer.apple.com/account/resources/identifiers/bundleId/edit/{bundle_resource_id}\n"
            )
            sys.exit(1)
        if not new_info["valid"]:
            asc_request("DELETE", f"/v1/profiles/{new_prof['id']}")
            sys.stderr.write(
                f"Error: Newly created provisioning profile failed validation: {'; '.join(new_info['reasons'])}\n"
            )
            sys.exit(1)
        chosen_info = new_info
        print(
            f"    Created valid App Store profile: '{chosen_info['name']}' "
            f"(id={new_prof['id']}, uuid={chosen_info['uuid']})"
        )

    with open(profile_out_path, "wb") as f:
        f.write(chosen_info["raw_bytes"])
    os.chmod(profile_out_path, 0o600)

    # 4. Look up App Store Connect App record and resolve build number
    apps = asc_get_all(f"/v1/apps?filter[bundleId]={urllib.parse.quote(bundle_id)}&limit=200")
    matched_app = next(
        (a for a in apps if a.get("attributes", {}).get("bundleId") == bundle_id),
        None,
    )

    if matched_app:
        app_id = matched_app["id"]
        primary_locale = matched_app.get("attributes", {}).get("primaryLocale") or "en-US"
        print(f"    Matched App Store Connect App: {matched_app['attributes'].get('name')} (id={app_id})")
        if explicit_build_number:
            build_number = explicit_build_number
            print(f"    Using explicit build number: {build_number}")
        else:
            builds = asc_get_all(
                f"/v1/builds?filter[app]={urllib.parse.quote(app_id)}"
                f"&filter[preReleaseVersion.version]={urllib.parse.quote(marketing_version)}"
                "&limit=200"
            )
            max_build = 0
            for b in builds:
                v = str(b.get("attributes", {}).get("version", "")).strip()
                if v.isdigit():
                    max_build = max(max_build, int(v))
            build_number = str(max_build + 1)
            print(
                f"    Auto-selected next build number for v{marketing_version}: {build_number} "
                f"(existing builds found: {len(builds)})"
            )
    else:
        app_id = ""
        primary_locale = ""
        build_number = explicit_build_number or "1"
        if not skip_upload:
            sys.stderr.write(
                "\n"
                f"Warning: No App Store Connect App record exists yet for '{bundle_id}'.\n"
                "         Archiving, exporting, and verifying dist/ios-release/hebi8L.ipa first,\n"
                "         then stopping before upload with App Store Connect setup instructions.\n\n"
            )
        else:
            print(
                f"    No App Store Connect App record found for '{bundle_id}'; "
                f"using build number {build_number} (--skip-upload)."
            )

    with open(meta_out_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "profile_uuid": chosen_info["uuid"],
                "profile_name": chosen_info["name"],
                "bundle_resource_id": bundle_resource_id,
                "app_id": app_id,
                "primary_locale": primary_locale,
                "build_number": build_number,
            },
            f,
        )
except RuntimeError as exc:
    sys.stderr.write(f"Error: {exc}\n")
    sys.exit(1)
PYEOF

read_meta() {
	python3 -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8")).get(sys.argv[2], ""))' "$ASC_META_PATH" "$1"
}

PROFILE_UUID="$(read_meta profile_uuid)"
APP_ID="$(read_meta app_id)"
PRIMARY_LOCALE="$(read_meta primary_locale)"
BUILD_NUMBER="$(read_meta build_number)"

if [[ -z "$PROFILE_UUID" || -z "$BUILD_NUMBER" ]]; then
	echo "Error: Failed to resolve provisioning profile UUID or build number." >&2
	exit 1
fi

# Step 3: Install temporary provisioning profile for Xcode (both standard directories)
install_profile_to_dir() {
	local dir="$1"
	mkdir -p "$dir"
	local dst="$dir/${PROFILE_UUID}.mobileprovision"
	if [[ -f "$dst" ]]; then
		local backup="$WORK_DIR/profile-backup-${#BACKUP_PROFILES_SRC[@]}.mobileprovision"
		cp "$dst" "$backup"
		BACKUP_PROFILES_SRC+=("$backup")
		BACKUP_PROFILES_DST+=("$dst")
	fi
	cp "$PROFILE_TMP_PATH" "$dst"
	chmod 600 "$dst"
	INSTALLED_PROFILES+=("$dst")
}

install_profile_to_dir "$HOME/Library/MobileDevice/Provisioning Profiles"
install_profile_to_dir "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"

# Step 4: Build embedded iOS web bundle
echo "==> Building iOS web bundle..."
npm run build:ios-web

# Step 5: Archive Release build with manual signing overrides (never mutating project.pbxproj)
ARCHIVE_PATH="$WORK_DIR/${APP_NAME}.xcarchive"
echo "==> Archiving ${APP_NAME} v${MARKETING_VERSION} (build ${BUILD_NUMBER})..."
xcodebuild \
	-project ios/hebi8L.xcodeproj \
	-scheme "$APP_NAME" \
	-configuration Release \
	-destination "generic/platform=iOS" \
	-derivedDataPath "$WORK_DIR/DerivedData" \
	-archivePath "$ARCHIVE_PATH" \
	archive \
	DEVELOPMENT_TEAM="$APPLE_TEAM_ID" \
	CURRENT_PROJECT_VERSION="$BUILD_NUMBER" \
	MARKETING_VERSION="$MARKETING_VERSION" \
	CODE_SIGN_STYLE=Manual \
	CODE_SIGN_IDENTITY="Apple Distribution" \
	PROVISIONING_PROFILE_SPECIFIER="$PROFILE_UUID"

# Step 6: Export signed IPA into dist/ios-release/
EXPORT_OPTIONS_PLIST="$WORK_DIR/exportOptions.plist"
APPLE_TEAM_ID="$APPLE_TEAM_ID" \
BUNDLE_ID="$BUNDLE_ID" \
PROFILE_UUID="$PROFILE_UUID" \
EXPORT_OPTIONS_PLIST="$EXPORT_OPTIONS_PLIST" \
python3 - <<'PYEOF'
import os
import plistlib

options = {
    "destination": "export",
    "method": "app-store-connect",
    "signingStyle": "manual",
    "signingCertificate": "Apple Distribution",
    "teamID": os.environ["APPLE_TEAM_ID"],
    "provisioningProfiles": {
        os.environ["BUNDLE_ID"]: os.environ["PROFILE_UUID"],
    },
    "manageAppVersionAndBuildNumber": False,
}
with open(os.environ["EXPORT_OPTIONS_PLIST"], "wb") as f:
    plistlib.dump(options, f)
PYEOF

rm -rf "$EXPORT_DIR"
mkdir -p "$EXPORT_DIR"

echo "==> Exporting IPA to ${EXPORT_DIR}..."
xcodebuild \
	-exportArchive \
	-archivePath "$ARCHIVE_PATH" \
	-exportPath "$EXPORT_DIR" \
	-exportOptionsPlist "$EXPORT_OPTIONS_PLIST"

if [[ ! -f "$IPA_PATH" ]]; then
	echo "Error: Expected exported IPA not found at $IPA_PATH" >&2
	exit 1
fi

# Step 7: Unpack and verify exported IPA
echo "==> Verifying exported IPA..."
VERIFY_DIR="$WORK_DIR/verify"
mkdir -p "$VERIFY_DIR"
unzip -q "$IPA_PATH" -d "$VERIFY_DIR"

VERIFY_APP_PATH="$VERIFY_DIR/Payload/${APP_NAME}.app" \
BUNDLE_ID="$BUNDLE_ID" \
ICLOUD_CONTAINER_ID="$ICLOUD_CONTAINER_ID" \
MARKETING_VERSION="$MARKETING_VERSION" \
BUILD_NUMBER="$BUILD_NUMBER" \
python3 - <<'PYEOF'
import os
import plistlib
import subprocess
import sys

app_path = os.environ["VERIFY_APP_PATH"]
expected_bundle_id = os.environ["BUNDLE_ID"]
expected_container = os.environ["ICLOUD_CONTAINER_ID"]
expected_version = os.environ["MARKETING_VERSION"]
expected_build = os.environ["BUILD_NUMBER"]

errors = []

index_html = os.path.join(app_path, "ios-web", "index.html")
if not os.path.isfile(index_html) or os.path.getsize(index_html) == 0:
    errors.append(f"Missing or empty embedded web bundle: {index_html}")

info_plist_path = os.path.join(app_path, "Info.plist")
if not os.path.isfile(info_plist_path):
    errors.append(f"Missing Info.plist: {info_plist_path}")
    info = {}
else:
    with open(info_plist_path, "rb") as f:
        info = plistlib.load(f)

if info.get("CFBundleIdentifier") != expected_bundle_id:
    errors.append(
        f"CFBundleIdentifier mismatch: expected '{expected_bundle_id}', got '{info.get('CFBundleIdentifier')}'"
    )
if info.get("CFBundleShortVersionString") != expected_version:
    errors.append(
        f"CFBundleShortVersionString mismatch: expected '{expected_version}', got '{info.get('CFBundleShortVersionString')}'"
    )
if str(info.get("CFBundleVersion")) != expected_build:
    errors.append(
        f"CFBundleVersion mismatch: expected '{expected_build}', got '{info.get('CFBundleVersion')}'"
    )
if info.get("ITSAppUsesNonExemptEncryption") is not False:
    errors.append(
        f"ITSAppUsesNonExemptEncryption must be false, got {info.get('ITSAppUsesNonExemptEncryption')!r}"
    )
if info.get("LSApplicationCategoryType") != "public.app-category.productivity":
    errors.append(
        f"LSApplicationCategoryType mismatch: got {info.get('LSApplicationCategoryType')!r}"
    )

verify_sig = subprocess.run(
    ["codesign", "--verify", "--deep", "--strict", app_path],
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    check=False,
)
if verify_sig.returncode != 0:
    errors.append(
        f"codesign --verify failed: {verify_sig.stderr.decode('utf-8', errors='replace').strip()}"
    )

ent_proc = subprocess.run(
    ["codesign", "-d", "--entitlements", "-", "--xml", app_path],
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    check=False,
)
if ent_proc.returncode != 0 or not ent_proc.stdout:
    errors.append(
        f"codesign -d --entitlements failed: {ent_proc.stderr.decode('utf-8', errors='replace').strip()}"
    )
else:
    entitlements = plistlib.loads(ent_proc.stdout)
    ubiquity = entitlements.get("com.apple.developer.ubiquity-container-identifiers") or []
    icloud = entitlements.get("com.apple.developer.icloud-container-identifiers") or []
    if expected_container not in ubiquity:
        errors.append(
            f"Signed entitlements missing '{expected_container}' in com.apple.developer.ubiquity-container-identifiers: {ubiquity}"
        )
    if expected_container not in icloud:
        errors.append(
            f"Signed entitlements missing '{expected_container}' in com.apple.developer.icloud-container-identifiers: {icloud}"
        )
    if entitlements.get("get-task-allow") is not False:
        errors.append(
            f"Signed entitlements get-task-allow must be false for App Store distribution, got {entitlements.get('get-task-allow')!r}"
        )

if errors:
    sys.stderr.write("Error: Exported IPA verification failed:\n")
    for err in errors:
        sys.stderr.write(f"  - {err}\n")
    sys.exit(1)

print(
    f"    Verified IPA: {expected_bundle_id} v{expected_version} ({expected_build}), "
    f"ITSAppUsesNonExemptEncryption=false, iCloud container={expected_container}, get-task-allow=false"
)
PYEOF

if [[ "$SKIP_UPLOAD" -eq 1 ]]; then
	echo "==> --skip-upload set. Built and verified IPA at: $IPA_PATH"
	exit 0
fi

if [[ -z "$APP_ID" ]]; then
	cat >&2 <<EOF

Error: App Store Connect does not have an App record for '${BUNDLE_ID}' yet.
       The signed IPA is already built and verified at: ${IPA_PATH}

Create the App record once in App Store Connect, then re-run ./scripts/release-testflight.sh:
  1) Open https://appstoreconnect.apple.com/apps -> '+' -> New App
  2) Platform: iOS
     Name: ${APP_NAME}
     Primary Language: Simplified Chinese / English
     Bundle ID: ${BUNDLE_ID}
     SKU: ${APP_SKU}
EOF
	exit 1
fi

# Step 8: Upload to App Store Connect (TestFlight) using isolated API key dir
PRIVATE_KEYS_DIR="$WORK_DIR/private_keys"
mkdir -p "$PRIVATE_KEYS_DIR"
chmod 700 "$PRIVATE_KEYS_DIR"
cp "$ASC_KEY_PATH" "$PRIVATE_KEYS_DIR/AuthKey_${ASC_KEY_ID}.p8"
chmod 600 "$PRIVATE_KEYS_DIR/AuthKey_${ASC_KEY_ID}.p8"

echo "==> Uploading ${IPA_PATH} to App Store Connect (TestFlight)..."
API_PRIVATE_KEYS_DIR="$PRIVATE_KEYS_DIR" \
	xcrun altool --upload-app \
	--type ios \
	--file "$IPA_PATH" \
	--apiKey "$ASC_KEY_ID" \
	--apiIssuer "$ASC_ISSUER_ID"

echo "==> Upload complete: ${APP_NAME} v${MARKETING_VERSION} (build ${BUILD_NUMBER})"

# Step 9: Optionally set TestFlight "What to Test" notes if --notes was provided
if [[ -n "$RELEASE_NOTES" ]]; then
	echo "==> Applying TestFlight release notes (waiting for App Store Connect to register build ${BUILD_NUMBER})..."
	ASC_KEY_ID="$ASC_KEY_ID" \
	ASC_KEY_PATH="$ASC_KEY_PATH" \
	ASC_ISSUER_ID="$ASC_ISSUER_ID" \
	APP_ID="$APP_ID" \
	PRIMARY_LOCALE="$PRIMARY_LOCALE" \
	MARKETING_VERSION="$MARKETING_VERSION" \
	BUILD_NUMBER="$BUILD_NUMBER" \
	RELEASE_NOTES="$RELEASE_NOTES" \
	TESTFLIGHT_NOTES_TIMEOUT_SECONDS="${TESTFLIGHT_NOTES_TIMEOUT_SECONDS:-300}" \
	python3 - <<'PYEOF'
import base64
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ASC_BASE = "https://api.appstoreconnect.apple.com"
key_id = os.environ["ASC_KEY_ID"]
key_path = os.environ["ASC_KEY_PATH"]
issuer_id = os.environ["ASC_ISSUER_ID"]
app_id = os.environ["APP_ID"]
primary_locale = os.environ.get("PRIMARY_LOCALE") or "en-US"
marketing_version = os.environ["MARKETING_VERSION"]
build_number = os.environ["BUILD_NUMBER"]
notes = os.environ["RELEASE_NOTES"]
timeout_seconds = int(os.environ.get("TESTFLIGHT_NOTES_TIMEOUT_SECONDS", "300"))


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def der_to_p1363(der: bytes, size: int = 32) -> bytes:
    idx = 0
    if idx >= len(der) or der[idx] != 0x30:
        raise ValueError("Expected ASN.1 SEQUENCE in ECDSA signature")
    idx += 1
    seq_len = der[idx]
    idx += 1
    if seq_len & 0x80:
        n = seq_len & 0x7F
        seq_len = int.from_bytes(der[idx : idx + n], "big")
        idx += n
    end = idx + seq_len
    if end != len(der):
        raise ValueError("Invalid ASN.1 SEQUENCE length in ECDSA signature")
    parts = []
    for _ in range(2):
        if idx >= end or der[idx] != 0x02:
            raise ValueError("Expected ASN.1 INTEGER in ECDSA signature")
        idx += 1
        int_len = der[idx]
        idx += 1
        if int_len & 0x80:
            n = int_len & 0x7F
            int_len = int.from_bytes(der[idx : idx + n], "big")
            idx += n
        val = der[idx : idx + int_len].lstrip(b"\x00")
        idx += int_len
        if len(val) > size:
            raise ValueError("ECDSA integer exceeds curve field size")
        parts.append(val.rjust(size, b"\x00"))
    if idx != end:
        raise ValueError("Unexpected trailing elements in ECDSA signature")
    return parts[0] + parts[1]


def make_jwt() -> str:
    now = int(time.time())
    header = {"alg": "ES256", "kid": key_id, "typ": "JWT"}
    payload = {
        "iss": issuer_id,
        "iat": now - 30,
        "exp": now + 900,
        "aud": "appstoreconnect-v1",
    }
    signing_input = (
        f"{b64url(json.dumps(header, separators=(',', ':')).encode('ascii'))}."
        f"{b64url(json.dumps(payload, separators=(',', ':')).encode('ascii'))}"
    ).encode("ascii")
    proc = subprocess.run(
        ["openssl", "dgst", "-sha256", "-sign", key_path],
        input=signing_input,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )
    return f"{signing_input.decode('ascii')}.{b64url(der_to_p1363(proc.stdout, 32))}"


def asc_request(method: str, path: str, body=None):
    token = make_jwt()
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{ASC_BASE}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=30) as resp:
        raw = resp.read()
        return json.loads(raw.decode("utf-8")) if raw else None


deadline = time.time() + max(0, timeout_seconds)
build_id = None
query = (
    f"/v1/builds?filter[app]={urllib.parse.quote(app_id)}"
    f"&filter[preReleaseVersion.version]={urllib.parse.quote(marketing_version)}"
    f"&filter[version]={urllib.parse.quote(build_number)}&limit=10"
)

try:
    while True:
        resp = asc_request("GET", query)
        items = (resp or {}).get("data", [])
        if items:
            build_id = items[0]["id"]
            break
        if time.time() >= deadline:
            break
        time.sleep(15)

    if not build_id:
        sys.stderr.write(
            f"Warning: Build {marketing_version} ({build_number}) was uploaded, but did not appear in "
            f"App Store Connect within {timeout_seconds}s. Add TestFlight 'What to Test' notes manually once processing completes.\n"
        )
        sys.exit(0)

    locs = (asc_request("GET", f"/v1/builds/{build_id}/betaBuildLocalizations") or {}).get("data", [])
    existing = next(
        (loc for loc in locs if loc.get("attributes", {}).get("locale") == primary_locale),
        locs[0] if locs else None,
    )
    if existing:
        asc_request(
            "PATCH",
            f"/v1/betaBuildLocalizations/{existing['id']}",
            {
                "data": {
                    "type": "betaBuildLocalizations",
                    "id": existing["id"],
                    "attributes": {"whatsNew": notes},
                }
            },
        )
        locale_used = existing.get("attributes", {}).get("locale", primary_locale)
    else:
        asc_request(
            "POST",
            "/v1/betaBuildLocalizations",
            {
                "data": {
                    "type": "betaBuildLocalizations",
                    "attributes": {"locale": primary_locale, "whatsNew": notes},
                    "relationships": {"build": {"data": {"type": "builds", "id": build_id}}},
                }
            },
        )
        locale_used = primary_locale
    print(f"    Updated TestFlight 'What to Test' notes ({locale_used}) for build {build_id}.")
except Exception as exc:
    sys.stderr.write(
        f"Warning: Upload succeeded, but setting TestFlight 'What to Test' notes failed: {exc}\n"
    )
PYEOF
fi
