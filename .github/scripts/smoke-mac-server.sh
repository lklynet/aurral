#!/usr/bin/env bash
# Installs the packed Mac server with web/install.sh and runs it in the background, through a crash
# and three updates. It uses the real home folder and login session, so only run it on a throwaway Mac.
# macOS has bash 3.2, where a failed [[ ]] does not stop the script. test does.
set -euo pipefail
: "${CI:?Only run this on a throwaway Mac}"

releases=$(mktemp -d)
export AURRAL_RELEASES_URL="file://$releases"
aurral=~/.local/bin/aurral
api=http://localhost:4000/api

publish() {
  mkdir -p "$releases/download/v$1"
  tar -czf "$releases/download/v$1/aurral-server-mac-arm64.tar.gz" --options gzip:compression-level=1 -C "$releases" aurral
  (cd "$releases/download/v$1" && shasum -a 256 aurral-server-mac-arm64.tar.gz >aurral-server-mac-arm64.tar.gz.sha256)
}
wait_for() { for _ in {1..90}; do "$@" && return; sleep 1; done; echo "Gave up on: $*" >&2; return 1; }
alive() { curl -fsS $api/health/live >/dev/null 2>&1; }
runs() { alive && test "$("$aurral" --version)" = "$1"; }
status() { curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' "$@"; }
trap 'tail -n 40 ~/.aurral/{aurral,update}.log || true' ERR

mkdir -p "$releases/download/v$AURRAL_VERSION"
cp desktop/release/aurral-server-mac-arm64.tar.gz{,.sha256} "$releases/download/v$AURRAL_VERSION/"
tar -xzf desktop/release/aurral-server-mac-arm64.tar.gz -C "$releases"
for version in 90.0.0 90.1.0; do
  echo "$version" >"$releases/aurral/VERSION"
  publish "$version"
done
echo 90.2.0 >"$releases/aurral/VERSION"
echo 'throw new Error("This release is broken")' >"$releases/aurral/backend/dist/server.mjs"
publish 90.2.0

echo "::group::Install and start"
AURRAL_VERSION=$AURRAL_VERSION sh web/install.sh
test "$("$aurral" --version)" = "$AURRAL_VERSION"
# The service gets its environment from launchd, not from here.
launchctl setenv AURRAL_RELEASES_URL "$AURRAL_RELEASES_URL"
"$aurral" up --port 4000 | tee /tmp/up
grep -q 'starts when you log in' /tmp/up
# The made-up versions below shouldn't ask aurral.org for updates.
echo GITHUB_REPO=none/none >>~/.aurral/aurral.env
echo "::endgroup::"

echo "::group::Create the admin account"
account='{"authUser":"admin","authPassword":"smoke-password"}'
test "$(status -d "$account" $api/onboarding/complete)" = 401
curl -fsS -c /tmp/cookies -o /dev/null "$(grep -o 'http://localhost.*' /tmp/up)"
test "$(status -b /tmp/cookies -d "$account" $api/onboarding/complete)" = 200
echo "::endgroup::"

echo "::group::Restart after a crash"
server=$(lsof -ti tcp:4000 -s tcp:listen)
kill -KILL "$server"
wait_for alive
test "$(lsof -ti tcp:4000 -s tcp:listen)" != "$server"
echo "::endgroup::"

echo "::group::Update in the terminal"
"$aurral" update 90.0.0
runs 90.0.0
echo "::endgroup::"

echo "::group::Update with the button"
# shellcheck disable=SC2016
"$HOME/.aurral/current/bin/node" -e '
  const Database = require("module").createRequire(process.argv[1])("better-sqlite3");
  const feed = { stable: { version: "90.1.0", url: "https://example.com", notes: [] }, nightly: null };
  new Database(`${process.env.HOME}/.aurral/data/aurral.db`)
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .run("updates:feed", JSON.stringify(feed));
' "$HOME/.aurral/current/backend/package.json"
token=$(curl -fsS -H 'content-type: application/json' -d '{"username":"admin","password":"smoke-password"}' $api/auth/login |
  "$HOME/.aurral/current/bin/node" -p 'JSON.parse(fs.readFileSync(0, "utf8")).token')
test "$(status -X POST -H "authorization: Bearer $token" $api/updates/install)" = 202
wait_for grep -q '^exit ' ~/.aurral/update.log
cat ~/.aurral/update.log
runs 90.1.0
echo "::endgroup::"

echo "::group::Go back from a broken update"
if "$aurral" update 90.2.0; then exit 1; fi
runs 90.1.0
grep -q 'This release is broken' ~/.aurral/aurral.log.old
password=$("$aurral" reset-password | sed -n 's/^Password: //p')
login=$(printf '{"username":"admin","password":"%s"}' "$password")
test "$(status -d "$login" $api/auth/login)" = 200
echo "::endgroup::"

"$aurral" down
if alive; then exit 1; fi
test ! -e ~/Library/LaunchAgents/org.aurral.server.plist
