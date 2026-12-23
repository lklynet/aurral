#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../.." && pwd)
src=${BLOOD_SOURCE:?Set BLOOD_SOURCE to the Blood v0.0.20 source tree}
work="$root/.scratch/blood-web"
out="$work/dist"
pkg="$work/pkg/aurral"
mkdir -p "$pkg" "$out"
for lib in std pkg/{verify,abi,ui}; do
  rsync -ac --delete "$src/$lib/" "$work/$lib/"
done
echo 'Workspace { members: ["std", "pkg/verify", "pkg/abi", "pkg/ui", "pkg/ui/tokens", "pkg/ui/authority", "pkg/ui/doc", "pkg/ui/handoff", "pkg/ui/render_plan", "pkg/ui/web", "pkg/aurral"] }' > "$work/workspace.blood"
# Bind the SDK's versioned wire format to our own state without forking its plane readers.
sed -e 's/namespace preview/namespace aurral/' -e 's/State/Browser/g' -e 's/Model/State/g' "$src/tools/ui-preview/frame.blood" > "$pkg/frame.blood"
sed -e 's/preview/aurral/g' -e 's/"open_surface"/"au_*", "open_surface"/' "$src/tools/ui-preview/package.blood" > "$pkg/package.blood"
# The other sources are the shared application. Only the two hosts have separate entry points.
for file in "$here"/../*.blood; do
  case "${file##*/}" in
    main.blood|bench.blood|package.blood|tests.blood) continue ;;
  esac
  cp "$file" "$pkg/"
done
cp "$here"/browser.blood "$pkg/"
cp "$src/pkg/ui/web/js/"{abi,trap,window,host,render,editor}.js "$out/"
cp "$src/pkg/ui/linux/shaders.wgsl.inc" "$out/ui.wgsl"
cp "$here"/index.html "$here"/*.js "$out/"
for font in plus-jakarta-sans archivo; do
  dir="$root/frontend/node_modules/@fontsource-variable/$font"
  cp "$dir/files/$font-latin-wght-normal.woff2" "$out/$font.woff2"
  cp "$dir/LICENSE" "$out/$font.txt"
done
sed -i '/^const FACES = {/a\  16: "400 {s}px Jakarta", 17: "500 {s}px Jakarta", 18: "600 {s}px Jakarta", 19: "700 {s}px Jakarta", 20: "800 {s}px Archivo", 21: "900 {s}px Archivo",' "$out/render.js"
# Match Aurral's heading tracking on the Canvas and WebGPU text planes.
sed -i '/ink.font = (FACES/a\    if (face === 20 || face === 21) ink.letterSpacing = ((face === 21 ? -0.02 : -0.035) * size) + "px"' "$out/render.js"
sed -i 's/^function linToSrgbByte/export function linToSrgbByte/' "$out/render.js"
node "$here/../colors.mjs" "$out/colors.js"
node "$here/../effects-build.mjs" "$out/visuals.js"
node "$here/icons.mjs" "$out/icons.js"
# The stock host only exposes teardown. Extend the generated copy with the application event hook.
sed '/get dead() {/i\    e, handle,' "$out/window.js" > "$out/bridge.js"
sed -e "s@'./window.js'@'./bridge.js'@" -e 's/b.ariaLabel = c.name$/b.ariaLabel = c.name || c.value/' -e '1i\import { afterFrame, pointerMods } from "./app.js"' \
  -e 's/send(ev.down, 0, pt/send(ev.down, pointerMods(e), pt/' \
  -e 's/send(type, 0, pt/send(type, pointerMods(e), pt/' \
  -e 's/e.button !== 0 || !e.isPrimary/(e.button !== 0 \&\& e.button !== 2) || !e.isPrimary/' \
  -e '/sync(frame, type === ev.down)/a\      afterFrame(ui, frame, send)' "$out/host.js" > "$out/start.js"
cd "$work"
export BLOOD_STD_STORE=0
blood --db db load .
blood --db db build aurral --emit cdylib --target wasm32-unknown-unknown -o dist/surface.wasm
