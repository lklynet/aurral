#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
repo='lklynet/aurral'
tag="${RELEASE_TAG:?RELEASE_TAG is required}"
pkgrel="${PKGREL:-1}"

if [[ ! "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Expected a stable release tag, got $tag." >&2
  exit 1
fi

[[ "$pkgrel" =~ ^[1-9][0-9]*$ ]] || exit 1
mode=${AUR_MODE:-validate}
if [[ "$mode" == auto ]]; then
  if [[ -n "${AUR_SSH_PRIVATE_KEY:-}" ]]; then
    mode=publish
  else
    echo "::warning::AUR publishing is not configured. Validating only."
    mode=validate
  fi
fi
case "$mode" in
  publish) : "${AUR_SSH_PRIVATE_KEY:?Publishing requires the AUR SSH key}" ;;
  validate) ;;
  *) exit 1 ;;
esac

pkgname='aurral-bin'
version="${tag#v}"
pkgver="${version//-/_}"
release_json="$(gh api "repos/$repo/releases/tags/$tag")"

declare -A appimage_names appimage_checksums
for architecture in x86_64 aarch64; do
  if [[ "$architecture" == "x86_64" ]]; then
    arch_candidates=(
      "Aurral-linux-x86_64.AppImage"
      "Aurral-linux-x64.AppImage"
      "Aurral-${version}-linux-x86_64.AppImage"
      "Aurral-${version}-linux-x64.AppImage"
    )
  else
    arch_candidates=("Aurral-linux-arm64.AppImage" "Aurral-${version}-linux-arm64.AppImage")
  fi

  asset="$(jq -er --argjson names "$(printf '%s\n' "${arch_candidates[@]}" | jq -R . | jq -s .)" '
    [.assets[] | select(.name as $n | $names | index($n) != null)]
    | select(length == 1) | .[0] | [.name, (.digest // "")] | @tsv
  ' <<<"$release_json")" || {
    echo "Release $tag must contain exactly one AppImage for $architecture (${arch_candidates[*]})." >&2
    exit 1
  }

  IFS=$'\t' read -r asset_name asset_digest <<<"$asset"
  checksum="${asset_digest#sha256:}"
  if [[ ! "$checksum" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Release $tag is missing the SHA-256 digest for $asset_name." >&2
    exit 1
  fi
  appimage_names[$architecture]="$asset_name"
  appimage_checksums[$architecture]="$checksum"
done

work_dir="$(mktemp -d)"
trap 'rm -rf -- "$work_dir"' EXIT
gh api -H 'Accept: application/vnd.github.raw' \
  "repos/$repo/contents/LICENSE?ref=$tag" > "$work_dir/LICENSE"
license_sha256="$(sha256sum "$work_dir/LICENSE" | awk '{print $1}')"

package_dir="$repo_root/packaging/aur/$pkgname"
cd "$package_dir"
sed -Ei \
  -e "s/^pkgver=.*/pkgver=$pkgver/" \
  -e "s/^pkgrel=.*/pkgrel=$pkgrel/" \
  -e "/# upstream license$/s/'[0-9a-f]{64}'/'$license_sha256'/" \
  PKGBUILD

for architecture in x86_64 aarch64; do
  sed -Ei \
    -e "s/^_asset_${architecture}=.*/_asset_${architecture}=\"${appimage_names[$architecture]}\"/" \
    -e "s/^sha256sums_${architecture}=.*/sha256sums_${architecture}=('${appimage_checksums[$architecture]}')/" \
    PKGBUILD
done

run_as_builder() {
  if [[ "$(id -u)" == 0 ]]; then
    runuser -u builder -- "$@"
  else
    "$@"
  fi
}

if [[ "$(id -u)" == 0 ]]; then
  chown -R builder:builder "$package_dir"
fi
run_as_builder namcap PKGBUILD
run_as_builder makepkg --printsrcinfo > .SRCINFO
run_as_builder makepkg --syncdeps --cleanbuild --clean --noconfirm
run_as_builder namcap "$(run_as_builder makepkg --packagelist)"

if [[ "$mode" == validate ]]; then
  echo "Validated $pkgname $pkgver-$pkgrel. No AUR publish requested." | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 0
fi

if [[ "$(gh api "repos/$repo/releases/latest" --jq .tag_name)" != "$tag" ]]; then
  echo "Refusing to publish an older release." >&2
  exit 1
fi

key_file="$work_dir/id_ed25519"
known_hosts_file="$work_dir/known_hosts"
aur_dir="$work_dir/$pkgname"
printf '%s\n' "$AUR_SSH_PRIVATE_KEY" > "$key_file"
chmod 600 "$key_file"
printf '%s\n' \
  'aur.archlinux.org ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEuBKrPzbawxA/k2g6NcyV5jmqwJ2s+zpgZGZ7tpLIcN' \
  > "$known_hosts_file"
export GIT_SSH_COMMAND="ssh -i $key_file -o IdentitiesOnly=yes -o UserKnownHostsFile=$known_hosts_file -o StrictHostKeyChecking=yes"

git clone "ssh://aur@aur.archlinux.org/$pkgname.git" "$aur_dir"
cp PKGBUILD .SRCINFO "$aur_dir/"
cd "$aur_dir"
git config user.name 'aurral-ci'
git config user.email 'noreply@aurral.org'
git add -A

if ! git diff --cached --quiet; then
  git commit -m "$pkgname: update to $pkgver-$pkgrel"
  git push origin HEAD:master
fi

remote=$(git ls-remote --exit-code origin refs/heads/master | cut -f1)
test "$remote" = "$(git rev-parse HEAD)"
echo "Verified $pkgname $pkgver-$pkgrel on AUR at $remote." | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
