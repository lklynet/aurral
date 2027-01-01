#!/usr/bin/env bash
# Installs the packed Linux server with web/install.sh and starts it on a machine that has nothing
# but curl. Build runners have libraries and fonts that people's servers don't. Then runs it in the
# background on a machine with systemd, through a reboot.
set -euo pipefail

releases=$(mktemp -d)
trap 'docker rm --force aurral-smoke >/dev/null 2>&1 || true; rm -rf "$releases"' EXIT
mkdir -p "$releases/download/v$AURRAL_VERSION"
cp desktop/release/aurral-server-linux-*.tar.gz{,.sha256} "$releases/download/v$AURRAL_VERSION/"
chmod -R a+rX "$releases"

image=mirror.gcr.io/library/buildpack-deps:stable-curl
# Starts first, because it takes a while to install systemd.
docker run --detach --name aurral-smoke --privileged --cgroupns=private --tmpfs /run \
  --volume "$releases:/releases:ro" --volume "$PWD/web/install.sh:/install.sh:ro" "$image" \
  bash -euc '
    if [ ! -d /home/lee ]; then
      apt-get update -qq
      apt-get install -qq --no-install-recommends systemd libpam-systemd dbus-user-session polkitd
      useradd --create-home lee
    fi
    exec /lib/systemd/systemd' >/dev/null

docker run --rm --interactive --env AURRAL_VERSION --env AURRAL_RELEASES_URL=file:///releases \
  --volume "$releases:/releases:ro" --volume "$PWD/web/install.sh:/install.sh:ro" \
  --user 1000:1000 --env HOME=/tmp/home "$image" \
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
for tool in ffmpeg node yt-dlp dejavu-fonts noto-fonts; do [[ -s "$app/licenses/$tool.txt" ]]; done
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

as_lee() {
  docker exec --interactive --user lee --env HOME=/home/lee --env AURRAL_VERSION \
    --env AURRAL_RELEASES_URL=file:///releases aurral-smoke bash -euo pipefail
}
booted() { docker exec aurral-smoke systemctl is-active --quiet multi-user.target >/dev/null 2>&1; }
wait_for() { for _ in {1..90}; do "$@" && return; sleep 1; done; echo "Gave up on: $*" >&2; return 1; }

wait_for booted
as_lee <<'CHECKS'
sh /install.sh
~/.local/bin/aurral up --port 4000 | tee ~/up
grep -q 'starts at boot' ~/up
CHECKS
docker restart aurral-smoke >/dev/null
alive() { docker exec aurral-smoke curl -fsS http://127.0.0.1:4000/api/health/live >/dev/null 2>&1; }
wait_for alive
as_lee <<'CHECKS'
api=http://localhost:4000/api
status() { curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' "$@"; }
account='{"authUser":"admin","authPassword":"smoke-password"}'
[[ "$(status -d "$account" $api/onboarding/complete)" == 401 ]]
curl -fsS -c ~/cookies -o /dev/null "$(grep -o 'http://localhost.*' ~/up)"
[[ "$(status -b ~/cookies -d "$account" $api/onboarding/complete)" == 200 ]]
[[ "$(status $api/health/live)" == 200 && ! -e ~/.aurral/data/setup-token ]]
password=$(~/.local/bin/aurral reset-password | sed -n 's/^Password: //p')
[[ "$(status -d "{\"username\":\"admin\",\"password\":\"$password\"}" $api/auth/login)" == 200 ]]
[[ "$(~/.local/bin/aurral status)" == *http://localhost:4000* ]]
[[ "$(~/.local/bin/aurral logs)" == *"Aurral $AURRAL_VERSION"* ]]
~/.local/bin/aurral down
if curl -fsS http://127.0.0.1:4000/api/health/live 2>/dev/null; then exit 1; fi
~/.local/bin/aurral up
~/.local/bin/aurral uninstall
if curl -fsS http://127.0.0.1:4000/api/health/live 2>/dev/null; then exit 1; fi
[[ ! -e ~/.local/bin/aurral && ! -e ~/.aurral/versions && -s ~/.aurral/data/aurral.db ]]
CHECKS
