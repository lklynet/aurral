#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../hub"
export WRANGLER_SEND_METRICS=false
vp exec wrangler d1 migrations apply DB --local --persist-to "$RUNNER_TEMP/hub-local"
vp exec wrangler deploy --dry-run --outdir "$RUNNER_TEMP/hub-worker"
