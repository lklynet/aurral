#!/usr/bin/env bash
set -euo pipefail

base=${1:-HEAD^1}
workspace=(package.json pnpm-lock.yaml pnpm-workspace.yaml .nvmrc .github/scripts/changes.sh)
image=(backend frontend lib docs/package.json scripts/build-backend.mts Dockerfile .dockerignore .github/scripts/smoke-image.sh "${workspace[@]}")

changed() {
  if git diff --quiet "$base" HEAD -- "$@"; then echo false; else echo true; fi
}

case "$2" in
  ci)
    echo "image=$(changed "${image[@]}" .github/workflows/ci.yml)"
    echo "player=$(changed backend frontend lib eden .github/workflows/ci.yml .github/actions/install-ffmpeg "${workspace[@]}")"
    echo "relay=$(changed relay lib .dockerignore "${workspace[@]}")"
    echo "hub=$(changed hub lib .github/workflows/hub.yml .github/scripts/check-hub.sh "${workspace[@]}")"
    echo "workflows=$(changed .github)"
    ;;
  perf)
    echo "changed=$(changed backend frontend lib scripts/perf{,-report}.mts .tests/perf .tests/helpers \
      .tests/{setup-env,offline-guard}.ts .tests/download/youtube-music-search.fixtures.json eden/standins/bin \
      .github/workflows/perf{,-report}.yml .github/actions/install-ffmpeg Dockerfile "${workspace[@]}")"
    ;;
  nightly)
    echo "changed=$(changed "${image[@]}" desktop hosted packaging/server web/install.sh .github/scripts/{check-desktop,smoke-linux-server,smoke-mac-server}.sh scripts/deploy-hosted.ts scripts/resolve-nightly-version.ts .github/workflows/{nightly,desktop,desktop-publish,mac-server,hosted}.yml)"
    ;;
  image) echo "image=$(changed "${image[@]}" .github/workflows/nightly.yml)" ;;
  *) exit 1 ;;
esac
