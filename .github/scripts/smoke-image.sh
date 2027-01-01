#!/usr/bin/env bash
set -euo pipefail

container="aurral-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
upgrade="$container-upgrade"
cleanup() {
  for name in "$container" "$upgrade"; do
    docker logs "$name" 2>/dev/null || true
    docker rm -fv "$name" >/dev/null 2>&1 || true
  done
  docker volume rm -f "$upgrade" >/dev/null
}
trap cleanup EXIT

wait_until_ready() {
  for _ in {1..30}; do
    if docker exec "$1" node -e \
      'fetch("http://127.0.0.1:3001/api/health").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))'; then
      return
    fi
    sleep 2
  done
  return 1
}

docker run --detach --name "$container" --env PUID=3007 --env PGID=3001 \
  --volume /db --env AURRAL_DB_PATH=/db/aurral.db "$IMAGE"

wait_until_ready "$container"

docker exec "$container" node --input-type=module -e '
  import fs from "node:fs/promises";
  const server = (await fs.readFile("/proc/1/task/1/children", "utf8")).trim();
  const status = await fs.readFile(`/proc/${server}/status`, "utf8");
  const groups = status.match(/^Groups:\s*(.*)$/m)?.[1].trim().split(/\s+/) ?? [];
  if (!groups.includes("3001")) throw new Error(`PGID 3001 missing from process groups:\n${status}`);
  const health = await (await fetch("http://127.0.0.1:3001/api/health")).json();
  if (health.status !== "ok") {
    throw new Error(`Health check failed: ${JSON.stringify(health)}`);
  }
'

# The rest runs as the app's user, with the same environment as the server.
docker exec --interactive --user 3007:3001 "$container" bash -exuo pipefail <<'CHECKS'
[[ -s /db/aurral.db ]]
grep -q libjemalloc "/proc/$(tr -d ' ' < /proc/1/task/1/children)/maps"

yt-dlp --version
ffmpeg -version
cloudflared --version

licenses=/usr/local/share/licenses
grep -q "ffmpeg-$(ffmpeg -version | sed -n 's/^ffmpeg version \([0-9.]*\).*/\1/p').tar.xz" "$licenses/ffmpeg/README"
[[ -s "$licenses/ffmpeg/COPYING.GPLv3" && -s "$licenses/cloudflared/LICENSE" ]]
grep -q '^## react ' frontend/dist/licenses.txt

for font in 'DejaVu Sans' 'Noto Sans CJK JP' 'Noto Color Emoji'; do
  [[ -n "$(fc-list "$font")" ]]
done

# sharp bundles its own fontconfig, so it needs somewhere to write a cache even
# though the image ships one.
[[ -z "$(cd backend && node -e '
  require("sharp")({ text: { text: "Aurral" } }).png().toBuffer()
' 2>&1)" ]]

orphan=$(bash -c 'sleep 0.1 >&- & echo $!')
sleep 1
[[ ! -e "/proc/$orphan" ]]
CHECKS

# People upgrade from the last stable release or nightly, so this image has to open what they saved.
post() {
  docker exec --env TARGET="http://127.0.0.1:3001$1" --env BODY="$2" "$upgrade" node -e '
    const { TARGET, BODY } = process.env;
    fetch(TARGET, { method: "POST", headers: { "content-type": "application/json" }, body: BODY })
      .then(async (r) => { if (!r.ok) throw new Error(`${TARGET}: ${r.status} ${await r.text()}`); })
  '
}

previous=(latest)
# Nightlies are amd64 only.
[[ "$(uname -m)" != x86_64 ]] || previous+=(nightly)
for version in "${previous[@]}"; do
  echo "Upgrading from $version"
  docker run --detach --pull always --name "$upgrade" --volume "$upgrade:/config" \
    "ghcr.io/lklynet/aurral:$version"
  wait_until_ready "$upgrade"
  post /api/onboarding/complete '{"authUser":"smoke","authPassword":"smoke-password"}'
  docker stop "$upgrade" >/dev/null
  docker rm "$upgrade" >/dev/null

  docker run --detach --name "$upgrade" --volume "$upgrade:/config" "$IMAGE"
  wait_until_ready "$upgrade"
  post /api/auth/login '{"username":"smoke","password":"smoke-password"}'
  docker logs "$upgrade"
  docker rm -f "$upgrade" >/dev/null
  docker volume rm "$upgrade" >/dev/null
done
