#!/usr/bin/env bash
set -euo pipefail
cd desktop/release
channel=latest
if [[ "$AURRAL_VERSION" == *-nightly.* ]]; then channel=nightly; fi
prefix="Aurral-$AURRAL_VERSION"
case "$1" in
  macos-arm64)
    manifest="$channel-mac.yml"
    files=("$prefix"-mac-arm64.{dmg,zip}) ;;
  windows-2025)
    manifest="$channel.yml"
    files=("$prefix-win-x64.exe") ;;
  ubuntu-24.04)
    manifest="$channel-linux.yml"
    files=(Aurral-linux-x86_64.AppImage "$prefix-linux-amd64.deb") ;;
  ubuntu-24.04-arm)
    manifest="$channel-linux-arm64.yml"
    files=(Aurral-linux-arm64.AppImage "$prefix-linux-arm64.deb") ;;
  *) exit 1 ;;
esac

grep -Fx "version: $AURRAL_VERSION" "$manifest"
for file in "${files[@]}"; do
  test -s "$file"
  case "$file" in *.dmg|*.zip|*.exe) test -s "$file.blockmap" ;; esac
  expected=$(openssl dgst -sha512 -binary "$file" | openssl base64 -A)
  grep -Fx -A1 "  - url: $file" "$manifest" | grep -Fx "    sha512: $expected"
done
