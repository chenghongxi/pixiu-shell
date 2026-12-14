#!/bin/bash
set -euo pipefail

ROOT="${PIXIU_RELEASE_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
ROOT="$(cd "$ROOT" && pwd)"
cd "$ROOT"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "macOS release packaging must run on macOS." >&2
  exit 1
fi

NOTARIZE=false
TARGET=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --notarize) NOTARIZE=true; shift ;;
    --target)
      [[ $# -ge 2 ]] || { echo "--target requires a value." >&2; exit 1; }
      TARGET="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done
if [[ -n "$TARGET" ]]; then
  case "$TARGET" in
    aarch64-apple-darwin|x86_64-apple-darwin) ;;
    *) echo "Unsupported macOS target: $TARGET" >&2; exit 1 ;;
  esac
else
  TARGET="$(rustc -vV | sed -n 's/^host: //p')"
fi
case "$TARGET" in
  aarch64-apple-darwin) ARCH="aarch64"; MACH_ARCH="arm64" ;;
  x86_64-apple-darwin) ARCH="x86_64"; MACH_ARCH="x86_64" ;;
  *) echo "Unsupported macOS target: $TARGET" >&2; exit 1 ;;
esac
TARGET_DIR="$ROOT/src-tauri/target/$TARGET"

PRODUCT="$(node -p 'require("./src-tauri/tauri.conf.json").productName')"
VERSION="$(node -p 'require("./src-tauri/tauri.conf.json").version')"
EXPECTED_BUNDLE_ID="com.xiaobai.pixiu-shell"
CONFIGURED_BUNDLE_ID="$(node -p 'require("./src-tauri/tauri.conf.json").identifier')"
IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
TEAM_ID="${APPLE_SIGNING_TEAM_ID:-}"
PROFILE="${APPLE_NOTARY_PROFILE:-PIXIU_SHELL_NOTARY}"
BUNDLE_DIR="$TARGET_DIR/release/bundle/macos"
APP="$BUNDLE_DIR/$PRODUCT.app"
CANDIDATE="$BUNDLE_DIR/$PRODUCT-$VERSION-macos-signed-notarization-pending.zip"
RELEASE="$BUNDLE_DIR/$PRODUCT-$VERSION-macos.zip"
UPDATER="$BUNDLE_DIR/$PRODUCT.app.tar.gz"
DMG="$TARGET_DIR/release/bundle/dmg/${PRODUCT}_${VERSION}_${ARCH}.dmg"
NOTARY_ARGS=(--keychain-profile "$PROFILE")
if [[ -n "${APPLE_SIGNING_KEYCHAIN:-}" ]]; then
  NOTARY_ARGS+=(--keychain "$APPLE_SIGNING_KEYCHAIN")
fi

if [[ "$CONFIGURED_BUNDLE_ID" != "$EXPECTED_BUNDLE_ID" ]]; then
  echo "Refusing to package bundle identifier '$CONFIGURED_BUNDLE_ID'; expected '$EXPECTED_BUNDLE_ID'." >&2
  exit 1
fi

if [[ "$NOTARIZE" == true && "$IDENTITY" == "-" ]]; then
  echo "Notarization requires an explicit Developer ID identity; ad-hoc signatures cannot be notarized." >&2
  exit 1
fi

if [[ "$IDENTITY" != "-" ]]; then
  if [[ -z "$TEAM_ID" ]]; then
    echo "APPLE_SIGNING_TEAM_ID is required with a Developer ID signing identity." >&2
    exit 1
  fi
  if ! security find-identity -v -p codesigning | grep -Fq "$IDENTITY"; then
    echo "Developer ID signing identity is unavailable: $IDENTITY" >&2
    exit 1
  fi
fi
if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  echo "TAURI_SIGNING_PRIVATE_KEY is required before building updater artifacts." >&2
  exit 1
fi

npm run release:check

verify_signed_app() {
  if [[ ! -d "$APP" ]]; then
    echo "Expected app bundle was not created: $APP" >&2
    exit 1
  fi

  codesign --verify --deep --strict --verbose=2 "$APP"
  local signature
  signature="$(codesign -dv --verbose=4 "$APP" 2>&1)"
  printf '%s\n' "$signature"
  if [[ "$IDENTITY" == "-" ]]; then
    if ! grep -Fxq "Signature=adhoc" <<<"$signature"; then
      echo "App bundle does not have the expected ad-hoc signature." >&2
      exit 1
    fi
  elif ! grep -Fxq "Authority=$IDENTITY" <<<"$signature" || ! grep -Fxq "TeamIdentifier=$TEAM_ID" <<<"$signature"; then
    echo "App bundle is not signed by the expected Developer ID team." >&2
    exit 1
  fi
  if ! grep -Fxq "Identifier=$EXPECTED_BUNDLE_ID" <<<"$signature"; then
    echo "App bundle has the wrong bundle identifier." >&2
    exit 1
  fi
  lipo "$APP/Contents/MacOS/pixiu-shell" -verify_arch "$MACH_ARCH"
  local dependency dependencies
  dependencies="$(otool -L "$APP/Contents/MacOS/pixiu-shell")"
  while IFS= read -r dependency; do
    case "$dependency" in
      /System/Library/*|/usr/lib/*|@executable_path/*|@loader_path/*|@rpath/*) ;;
      *)
        echo "App bundle depends on a build-machine library: $dependency" >&2
        exit 1
        ;;
    esac
  done < <(printf '%s\n' "$dependencies" | sed -n '2,$s/^[[:space:]]*\(.*\) (compatibility version.*/\1/p')
  local app_version
  app_version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")"
  if [[ "$app_version" != "$VERSION" ]]; then
    echo "App bundle version $app_version does not match $VERSION." >&2
    exit 1
  fi
}

TEMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TEMP_DIR"' EXIT

notarize() {
  xcrun notarytool submit "$1" "${NOTARY_ARGS[@]}" --wait --output-format json > "$TEMP_DIR/notary.json"
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(r.status!=="Accepted"){console.error("Notarization failed:",r.status,r.id);process.exit(1)}' "$TEMP_DIR/notary.json"
}

finalize_release() {
  # Archive the final signed bundle, after stapling when notarization is enabled.
  tar -czf "$TEMP_DIR/$PRODUCT.app.tar.gz" -C "$BUNDLE_DIR" "$PRODUCT.app"
  node node_modules/@tauri-apps/cli/tauri.js signer sign \
    --app-version "$VERSION" "$TEMP_DIR/$PRODUCT.app.tar.gz"
  test -s "$TEMP_DIR/$PRODUCT.app.tar.gz.sig"

  mkdir -p "$TEMP_DIR/image" "$(dirname "$DMG")"
  ditto "$APP" "$TEMP_DIR/image/$PRODUCT.app"
  ln -s /Applications "$TEMP_DIR/image/Applications"
  hdiutil create -volname "$PRODUCT" -srcfolder "$TEMP_DIR/image" -format UDZO "$TEMP_DIR/release.dmg"
  local sign_args=(--sign "$IDENTITY")
  if [[ "$IDENTITY" != "-" ]]; then
    sign_args+=(--timestamp)
    if [[ -n "${APPLE_SIGNING_KEYCHAIN:-}" ]]; then
      sign_args+=(--keychain "$APPLE_SIGNING_KEYCHAIN")
    fi
  fi
  codesign "${sign_args[@]}" "$TEMP_DIR/release.dmg"
  if [[ "$NOTARIZE" == true ]]; then
    notarize "$TEMP_DIR/release.dmg"
    xcrun stapler staple "$TEMP_DIR/release.dmg"
    xcrun stapler validate "$TEMP_DIR/release.dmg"
    spctl --assess --type open --context context:primary-signature --verbose=4 "$TEMP_DIR/release.dmg"
  fi
  codesign --verify --strict "$TEMP_DIR/release.dmg"

  ditto -c -k --sequesterRsrc --keepParent "$APP" "$TEMP_DIR/release.zip"
  mv "$TEMP_DIR/$PRODUCT.app.tar.gz" "$UPDATER"
  mv "$TEMP_DIR/$PRODUCT.app.tar.gz.sig" "$UPDATER.sig"
  mv "$TEMP_DIR/release.dmg" "$DMG"
  mv "$TEMP_DIR/release.zip" "$RELEASE"
  echo "Release archive: $RELEASE"
  echo "Installer: $DMG"
  echo "Signed updater: $UPDATER"
}

if [[ "$NOTARIZE" == true ]]; then
  if [[ ! -f "$CANDIDATE" ]]; then
    echo "Signed candidate is missing; first run npm run release:macos." >&2
    exit 1
  fi
  if [[ -e "$RELEASE" || -e "$DMG" ]]; then
    echo "Notarized archive already exists; preserve it and bump the package version before rebuilding." >&2
    exit 1
  fi
  verify_signed_app
  if ! xcrun notarytool history "${NOTARY_ARGS[@]}" --output-format json >/dev/null; then
    echo "Apple notarization credentials are unavailable for keychain profile '$PROFILE'." >&2
    exit 1
  fi
  notarize "$CANDIDATE"
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
  verify_signed_app
  spctl --assess --type execute --verbose=4 "$APP"

  finalize_release
  echo "Apple notarization and stapling completed."
  exit 0
fi

if [[ -e "$CANDIDATE" || -e "$RELEASE" || -e "$DMG" || -e "$UPDATER" || -e "$UPDATER.sig" ]]; then
  echo "A release archive already exists for version $VERSION; preserve it and bump the package version before rebuilding." >&2
  exit 1
fi

OPENSSL_STATIC=1 LIBZ_SYS_STATIC=1 APPLE_SIGNING_IDENTITY="$IDENTITY" \
  npm run tauri -- build --bundles app --target "$TARGET" -- --locked
verify_signed_app

if [[ "$IDENTITY" == "-" ]]; then
  finalize_release
  echo "Ad-hoc signed release; not Apple-notarized. Users may need to allow the app in Privacy & Security."
  exit 0
fi

ditto -c -k --sequesterRsrc --keepParent "$APP" "$CANDIDATE"
echo "Signed candidate: $CANDIDATE"
echo "Notarization was not requested. This candidate is not ready to distribute to other Macs."
