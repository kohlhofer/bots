#!/bin/bash
# Builds Bots.app and Bots.dmg into mac/dist (docs/mac-app.md). The app carries install/install.sh from this checkout.
#
#   mac/build.sh                 ad-hoc signed: runs on this Mac; another Mac's Gatekeeper refuses it until it is notarized
#   SIGN_ID="Developer ID Application: Name (TEAM)" NOTARY_PROFILE=bots mac/build.sh
#                                signed with the hardened runtime, notarized with `xcrun notarytool` (a keychain profile made once with
#                                `xcrun notarytool store-credentials bots`), and stapled: opens on any Mac
set -euo pipefail
cd "$(dirname "$0")"
DIST="$PWD/dist"
APP="$DIST/Bots.app"
VERSION=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' ../package.json | head -1)
SIGN_ID="${SIGN_ID:--}"

rm -rf "$DIST"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
swift build -c release --arch arm64 --arch x86_64
cp "$(swift build -c release --arch arm64 --arch x86_64 --show-bin-path)/Bots" "$APP/Contents/MacOS/Bots"
cp ../install/install.sh "$APP/Contents/Resources/install.sh"
swift icon.swift "$DIST/Bots.iconset" >/dev/null
iconutil -c icns "$DIST/Bots.iconset" -o "$APP/Contents/Resources/Bots.icns"
# The Dock icon's moods while the app runs (Watch.swift): a bot needs you, and all quiet; busy is the app's own icon.
cp icon-needs.svg icon-quiet.svg "$APP/Contents/Resources/"
rm -rf "$DIST/Bots.iconset"
cat >"$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleName</key><string>Bots</string>
	<key>CFBundleDisplayName</key><string>Bots</string>
	<key>CFBundleIdentifier</key><string>io.github.kohlhofer.bots</string>
	<key>CFBundleExecutable</key><string>Bots</string>
	<key>CFBundleIconFile</key><string>Bots</string>
	<key>CFBundlePackageType</key><string>APPL</string>
	<key>CFBundleShortVersionString</key><string>$VERSION</string>
	<key>CFBundleVersion</key><string>$VERSION</string>
	<key>LSMinimumSystemVersion</key><string>14.0</string>
	<key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
	<key>NSHighResolutionCapable</key><true/>
	<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
	<key>NSHumanReadableCopyright</key><string>Copyright © 2026 Field Bureau and Werkstatt LLC</string>
</dict>
</plist>
EOF

if [ "$SIGN_ID" = "-" ]; then
	codesign --force --sign - "$APP"
else
	codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$APP"
fi
codesign --verify --strict "$APP"

STAGE="$DIST/dmg"
mkdir -p "$STAGE"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
hdiutil create -quiet -volname Bots -srcfolder "$STAGE" -ov -format UDZO "$DIST/Bots.dmg"
rm -rf "$STAGE"
if [ "$SIGN_ID" != "-" ]; then
	codesign --force --timestamp --sign "$SIGN_ID" "$DIST/Bots.dmg"
	if [ -n "${NOTARY_PROFILE:-}" ]; then
		xcrun notarytool submit "$DIST/Bots.dmg" --keychain-profile "$NOTARY_PROFILE" --wait
		xcrun stapler staple "$DIST/Bots.dmg"
	fi
fi
echo "$DIST/Bots.dmg"
