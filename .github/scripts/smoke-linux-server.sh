#!/usr/bin/env bash
# Installs the packed Linux server with web/install.sh and starts it on a machine that has nothing
# but curl. Build runners have libraries and fonts that people's servers don't.
set -euo pipefail

releases=$(mktemp -d)
trap 'rm -rf "$releases"' EXIT
mkdir -p "$releases/download/v$AURRAL_VERSION"
cp desktop/release/aurral-server-linux-*.tar.gz{,.sha256} "$releases/download/v$AURRAL_VERSION/"
chmod -R a+rX "$releases"

docker run --rm --interactive --env AURRAL_VERSION --env AURRAL_RELEASES_URL=file:///releases \
  --volume "$releases:/releases:ro" --volume "$PWD/web/install.sh:/install.sh:ro" \
  --user 1000:1000 --env HOME=/tmp/home mirror.gcr.io/library/buildpack-deps:stable-curl \
  bash -euo pipefail <<'CHECKS'
sh /install.sh
aurral=~/.local/bin/aurral
[[ "$("$aurral" --version)" == "$AURRAL_VERSION" ]]

"$aurral" serve &
server=$!
ready() { curl -fsS --retry 60 --retry-delay 1 --retry-all-errors http://127.0.0.1:3001/api/health/live; }
ready 2>/dev/null
curl -fsS http://127.0.0.1:3001/ | grep -q '<title>'
[[ -s ~/.aurral/data/aurral.db ]]

app=$(readlink -f ~/.aurral/current)
LD_LIBRARY_PATH="$app/lib" FONTCONFIG_FILE="$app/fonts/fonts.conf" "$app/bin/node" --input-type=module -e '
  import { createRequire } from "node:module";
  const [require, fontfile] = [createRequire(process.argv[1]), process.argv[2]];
  const { data, info } = await require("sharp")({
    text: { text: "🔥", font: "Archivo, Black 60", fontfile, rgba: true },
  }).raw().toBuffer({ resolveWithObject: true });
  // Without the bundled fonts, this is a black box with a code in it.
  let colored = false;
  for (let i = 0; i < data.length; i += info.channels) colored ||= data[i] !== data[i + 2];
  if (!colored) throw new Error("The bundled fonts are missing");
' "$app/backend/package.json" "$app/backend/assets/playlist-fonts/Archivo-Black.ttf"

kill -TERM "$server"
wait "$server"
CHECKS
