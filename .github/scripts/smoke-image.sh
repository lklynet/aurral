#!/usr/bin/env bash
set -euo pipefail

container="aurral-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
trap 'docker logs "$container"; docker rm -fv "$container" >/dev/null' EXIT
docker run --detach --name "$container" --env PUID=3007 --env PGID=3001 \
  --volume /db --env AURRAL_DB_PATH=/db/aurral.db "$IMAGE"

for _ in {1..30}; do
  if docker exec "$container" node -e \
    'fetch("http://127.0.0.1:3001/api/health").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))'; then
    break
  fi
  sleep 2
done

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
