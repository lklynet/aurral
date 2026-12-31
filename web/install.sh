#!/bin/sh
# Installs the Aurral server on Linux without Docker:
#
#   curl -fsSL https://aurral.org/install.sh | sh
#
# Run it again to update, which is what `aurral update` does. AURRAL_VERSION picks a version, such as
# 3.6.0. The default is the newest stable release.
set -eu

fail() {
  printf '\n%s\n' "$1" >&2
  exit 1
}

# Renaming a link over another one is atomic, so `aurral` always points at a whole install.
use_version() {
  ln -sfn "$1" "$home/.current"
  mv -T "$home/.current" "$home/current"
}

setting() {
  sed -n "s/^$1=//p" "$home/aurral.env"
}

# Runs when the new version stopped while it was starting. `aurral up` leaves it stopped.
go_back() {
  [ -n "$previous" ] || exit 1
  printf '\nGoing back to Aurral %s\n' "${previous#versions/}"
  data=$(setting AURRAL_DATA_DIR)
  db=$(setting AURRAL_DB_PATH)
  db="${db:-$data/aurral.db}"
  # Aurral saves a copy right before it upgrades the database. If there is no copy from this update,
  # the database is as it was.
  copy=$(find "$data/backups" -name 'before-upgrade-*.db' -newer "$started" 2>/dev/null | head -n 1)
  if [ -n "$copy" ]; then
    cp "$copy" "$db.restoring"
    for part in "" -wal -shm; do
      rm -f "$db.failed-update$part"
      [ ! -f "$db$part" ] || mv "$db$part" "$db.failed-update$part"
    done
    mv "$db.restoring" "$db"
  fi
  use_version "$previous"
  rm -rf "$target"
  "$home/current/aurral" up || exit 1
  fail "Aurral $version didn't start, so Aurral ${previous#versions/} is running again with your data as it was. Please report what \"journalctl --user -u aurral\" says: https://github.com/lklynet/aurral/issues"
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
    installed=$(cat "$home/current/VERSION" 2>/dev/null || true)
    # sort puts 3.6.0~nightly before 3.6.0, and 3.6.0-nightly after it.
    if [ -n "$installed" ] && [ "$installed" != "$version" ] &&
      printf '%s\n' "$version" "$installed" | tr - '~' | sort -VC; then
      echo "Aurral $installed is newer than the newest stable version, $version. Nothing changed."
      exit
    fi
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
  use_version "versions/$version"
  ln -sfn "$home/current/aurral" "$bin_dir/aurral"

  # `aurral up` writes this file, and `aurral down` removes it.
  background=
  [ ! -f "$HOME/.config/systemd/user/aurral.service" ] || background=1
  if [ -n "$background" ] && [ "$previous" != "versions/$version" ]; then
    started=$(mktemp "$home/.update.XXXXXX")
    trap 'rm -rf "${staging:-}" "$started"' EXIT
    "$home/current/aurral" up || go_back
  fi

  # A running server still uses the version it started with, so keep the last one too.
  if [ "$previous" != "versions/$version" ]; then
    for old in "$home/versions"/*; do
      case "versions/${old##*/}" in "versions/$version" | "$previous") ;; *) rm -rf "$old" ;; esac
    done
  fi

  if [ -n "$background" ]; then
    printf '\nAurral %s is installed.\n' "$version"
    exit
  fi
  printf '\nAurral %s is installed. ' "$version"
  command="$bin_dir/aurral"
  case ":$PATH:" in *":$bin_dir:"*) command=aurral ;; esac
  if [ -n "$previous" ]; then
    echo "If it was running, stop it and start it again."
  else
    echo "To run it in the background and start it at boot:"
    printf '\n  %s up\n\nTo run it only in this terminal, use "%s serve".\n' "$command" "$command"
  fi
  [ "$command" = aurral ] || printf '\nTo type just "aurral", add %s to your PATH.\n' "$bin_dir"
}

main
