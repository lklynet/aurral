#!/bin/sh
# Installs the Aurral server on Linux without Docker:
#
#   curl -fsSL https://aurral.org/install.sh | sh
#
# Run it again to update. AURRAL_VERSION picks a version, such as 3.6.0. The default is the newest
# stable release.
set -eu

fail() {
  printf '\n%s\n' "$1" >&2
  exit 1
}

# Everything runs from here, so a download of this script that is cut off does nothing.
main() {
  releases="${AURRAL_RELEASES_URL:-https://github.com/lklynet/aurral/releases}"
  home="$HOME/.aurral"
  bin_dir="$HOME/.local/bin"

  [ "$(uname -s)" = Linux ] || fail "This installs the Linux server. For macOS and Windows, get Aurral Desktop from https://aurral.org/download"
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "Aurral needs a 64-bit Intel, AMD, or ARM computer. This one is $(uname -m)." ;;
  esac
  for tool in curl tar gzip sha256sum; do
    command -v "$tool" >/dev/null || fail "Install $tool, then run this again."
  done
  for existing in "$(command -v aurral || true)" "$bin_dir/aurral"; do
    if [ -e "$existing" ] && [ "$(readlink "$existing" || true)" != "$home/current/aurral" ]; then
      fail "Another aurral command is already at $existing. Aurral Desktop can run a server itself, so you may not need this."
    fi
  done

  version="${AURRAL_VERSION:-}"
  version="${version#v}"
  if [ -z "$version" ]; then
    latest=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$releases/latest") ||
      fail "Couldn't reach GitHub to find the newest version. Check your connection and try again."
    version="${latest##*/v}"
  fi
  case "$version" in "" | *[!0-9A-Za-z.-]*) fail "Couldn't tell which version to install." ;; esac

  target="$home/versions/$version"
  mkdir -p "$home/versions" "$bin_dir"
  if [ ! -x "$target/aurral" ]; then
    staging=$(mktemp -d "$home/versions/.install.XXXXXX")
    trap 'rm -rf "$staging"' EXIT
    trap 'exit 1' INT TERM HUP
    archive="aurral-server-linux-$arch.tar.gz"
    url="$releases/download/v$version/$archive"
    echo "Downloading Aurral $version"
    curl -fL --progress-bar -o "$staging/$archive" "$url" ||
      fail "Couldn't download Aurral $version for Linux. Check your connection, and that this version has a Linux server at $releases/tag/v$version"
    curl -fsSL -o "$staging/$archive.sha256" "$url.sha256" || fail "Couldn't download the checksum. Try again."
    (cd "$staging" && sha256sum -c "$archive.sha256" >/dev/null 2>&1) ||
      fail "The download is damaged. Nothing was installed. Try again."
    tar -xzf "$staging/$archive" -C "$staging" --no-same-owner
    "$staging/aurral/aurral" --version >/dev/null ||
      fail "Aurral can't run on this system. Use Docker instead: https://docs.aurral.org/getting-started/docker/"
    mv "$staging/aurral" "$target"
  fi

  previous=$(readlink "$home/current" || true)
  # Renaming a link over another one is atomic, so `aurral` always points at a whole install.
  ln -sfn "versions/$version" "$home/.current"
  mv -T "$home/.current" "$home/current"
  ln -sfn "$home/current/aurral" "$bin_dir/aurral"

  # A running server still uses the version it started with, so keep the last one too.
  if [ "$previous" != "versions/$version" ]; then
    for old in "$home/versions"/*; do
      case "versions/${old##*/}" in "versions/$version" | "$previous") ;; *) rm -rf "$old" ;; esac
    done
  fi

  printf '\nAurral %s is installed. ' "$version"
  if [ -n "$previous" ]; then
    echo "If it was running, stop it and start it again:"
  else
    echo "Start it with:"
  fi
  case ":$PATH:" in
    *":$bin_dir:"*) printf '\n  aurral serve\n\n' ;;
    *) printf '\n  %s serve\n\nTo type just "aurral", add %s to your PATH.\n' "$bin_dir/aurral" "$bin_dir" ;;
  esac
}

main
