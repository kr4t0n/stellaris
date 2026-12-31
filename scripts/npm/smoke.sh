#!/usr/bin/env bash
# Installs the packed npm packages in a scratch prefix and uses them as a user would: the CLI
# creates a society, the server serves the interface, a runner enrolls and is approved through the
# API, connects, connects again after a restart with what it saved, follows the server to another
# address with `repoint`, and starts Grok Build's session process on an SDK it installs itself, then
# again with no registry in reach. Usage: smoke.sh <directory holding the .tgz files>
set -euo pipefail

tarballs=$(cd "$1" && pwd)
work=$(mktemp -d)
cleanup() {
  kill $(jobs -p) 2> /dev/null || true
  wait 2> /dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

npm install --global --prefix "$work/prefix" --no-audit --no-fund "$tarballs"/*.tgz > /dev/null
export PATH="$work/prefix/bin:$PATH" STELLARIS_DATA_DIR="$work/data"
echo "stellaris $(stellaris --version), stellaris-server $(stellaris-server --version), stellaris-runner $(stellaris-runner --version)"

json() { node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0, "utf8"))[process.argv[1]]))' "$1"; }
stellaris --json init --name smoke > /dev/null
user_token=$(stellaris --json user token --rotate | json userToken)

port=$((40000 + RANDOM % 20000))
url="http://127.0.0.1:$port"
STELLARIS_PORT=$port stellaris-server > "$work/server.log" 2>&1 &
server=$!
for _ in $(seq 1 100); do curl -fs "$url/health" > /dev/null && break; sleep 0.2; done
curl -fs "$url/health" > /dev/null || { cat "$work/server.log"; exit 1; }
curl -fs "$url/" | grep -q "<title>Stellaris</title>" || { echo "the server does not serve the interface"; exit 1; }

api() { curl -fs -H "Authorization: Bearer $user_token" -H "content-type: application/json" "$@"; }
runner() {
  STELLARIS_SERVER_URL=$url STELLARIS_RUNNER_DIR="$work/runner" stellaris-runner > "$work/$1" 2>&1 &
}

runner runner.log
first=$!
code=""
for _ in $(seq 1 100); do
  code=$(api "$url/api/enrollments" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8"))[0]?.userCode ?? "")')
  [ -n "$code" ] && break
  sleep 0.2
done
[ -n "$code" ] || { echo "the runner did not ask to enroll"; cat "$work/runner.log"; exit 1; }
api -X POST -d '{"name":"smoke"}' "$url/api/enrollments/$code/approve" > /dev/null
for _ in $(seq 1 100); do
  curl -fs -H "Authorization: Bearer $user_token" "$url/api/runners" | grep -q '"status":"connected"' && break
  sleep 0.2
done
curl -fs -H "Authorization: Bearer $user_token" "$url/api/runners" | grep -q '"status":"connected"' ||
  { echo "the runner did not connect"; cat "$work/runner.log"; exit 1; }
[ "$(stat -c %a "$work/runner/credentials.json")" = 600 ] || { echo "the runner's credentials are readable by others"; exit 1; }

kill "$first"
wait "$first" || true
runner runner-again.log
again=$!
for _ in $(seq 1 100); do grep -q '"msg":"runner connected"' "$work/runner-again.log" && break; sleep 0.2; done
grep -q '"msg":"runner connected"' "$work/runner-again.log" ||
  { echo "the runner did not connect again with its saved token"; cat "$work/runner-again.log"; exit 1; }
[ "$(api "$url/api/enrollments")" = "[]" ] || { echo "the restarted runner asked to enroll again"; exit 1; }

# The server moves to another port; the runner is pointed there and connects as itself.
kill "$again" "$server"
wait "$again" "$server" || true
old=$url
url="http://127.0.0.1:$((port + 1))"
STELLARIS_PORT=$((port + 1)) stellaris-server > "$work/server-moved.log" 2>&1 &
for _ in $(seq 1 100); do curl -fs "$url/health" > /dev/null && break; sleep 0.2; done
curl -fs "$url/health" > /dev/null || { cat "$work/server-moved.log"; exit 1; }
STELLARIS_RUNNER_DIR="$work/runner" stellaris-runner repoint "$url" > "$work/repoint" ||
  { echo "repoint failed"; cat "$work/repoint"; exit 1; }
printf '%s\n' "smoke now points at $url (was $old)." "The board there knows this runner." \
  "Restart it with STELLARIS_SERVER_URL=$url." | diff - "$work/repoint"
[ "$(stat -c %a "$work/runner/credentials.json")" = 600 ] || { echo "the repointed credentials are readable by others"; exit 1; }
runner runner-moved.log
moved=$!
for _ in $(seq 1 100); do grep -q '"msg":"runner connected"' "$work/runner-moved.log" && break; sleep 0.2; done
grep -q '"msg":"runner connected"' "$work/runner-moved.log" ||
  { echo "the runner did not connect at the server's new address"; cat "$work/runner-moved.log"; exit 1; }
[ "$(api "$url/api/enrollments")" = "[]" ] || { echo "the moved runner asked to enroll again"; exit 1; }
runners=$(api "$url/api/runners" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).map((r) => r.name).join(" "))')
[ "$runners" = smoke ] || { echo "the board lists the runners $runners after the move, not smoke alone"; exit 1; }

# Grok Build's SDK is in none of the packages: a runner that lists grok installs it from npm's
# registry, at the versions and hashes it pins. Only the SDK itself, in the session process, says
# there is no sign-in. The second start has the SDK already, and a registry nobody answers at.
[ -z "$(find "$work/prefix" -path '*@cursor*' -print -quit)" ] || { echo "a package brought Cursor's SDK"; exit 1; }
last=$moved
grok_runner() {
  kill "$last"
  wait "$last" || true
  STELLARIS_CLIS=grok runner "$1"
  last=$!
  for _ in $(seq 1 300); do grep -qs '"msg":"runner connected"' "$work/$1" && break; sleep 0.2; done
  grep -q '"msg":"runner connected"' "$work/$1" ||
    { echo "the runner did not start with grok"; cat "$work/$1"; exit 1; }
  grep -q '"cli":"grok","gap":"signed_out"' "$work/$1" ||
    { echo "Grok Build's session process did not load the SDK"; cat "$work/$1"; exit 1; }
}
grok_runner runner-grok.log
grep -q "installing Grok Build's SDK" "$work/runner-grok.log" || { echo "the runner installed no SDK"; exit 1; }
export npm_config_registry=http://127.0.0.1:9
grok_runner runner-grok-offline.log
! grep -q "installing Grok Build's SDK" "$work/runner-grok-offline.log" || { echo "the runner installed the SDK twice"; exit 1; }
echo "smoke passed: a society, the server with its interface, and a runner enrolled, connected, back, moved with its server, and started with Grok Build"
