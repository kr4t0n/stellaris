#!/usr/bin/env bash
# Runs the built images as a deployment would, with nothing from the checkout mounted: the server
# image creates a society on a fresh volume, starts with its own command, passes its own health
# check, and serves the interface and the API; the runner image runs as its own user with the CLIs
# on its PATH, and its own command enrolls with that server, is approved through the API, connects,
# with `repoint` connects as itself at another address of the server, and starts Grok Build's session
# process on an SDK it installs in its volume, then again with no registry in reach. Run from the
# repository root, which it reads only for the version both must report.
# Usage: smoke.sh <server image> <runner image>
set -euo pipefail

server_image=$1
runner_image=$2
version=$(sed -n 's/^export const STELLARIS_VERSION = "\(.*\)";$/\1/p' packages/shared/src/version.ts)
[ -n "$version" ] || { echo "no STELLARIS_VERSION in packages/shared/src/version.ts"; exit 1; }

run="stellaris-smoke-$$"
server="$run-server"
runner="$run-runner"
cleanup() {
  docker rm --force "$server" "$runner" > /dev/null 2>&1 || true
  docker volume rm "$run-data" "$run-home" > /dev/null 2>&1 || true
  docker network rm "$run" > /dev/null 2>&1 || true
}
trap cleanup EXIT
logs() {
  echo "--- $1"
  docker logs "$1" 2>&1 | tail -n 50
}
same() {
  [ "$2" = "$3" ] || { echo "$1: expected $3, got $2"; exit 1; }
}
json() { node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0, "utf8"))[process.argv[1]]))' "$1"; }

same "the server image's admin CLI version" "$(docker run --rm "$server_image" stellaris --version)" "$version"
same "the server image's server version" \
  "$(docker run --rm "$server_image" node /app/server/dist/index.js --version)" "$version"
same "the runner image's runner version" "$(docker run --rm "$runner_image" stellaris-runner --version)" "$version"
# The account the chart's securityContext and the deployment guide's volume steps assume, and the CLIs,
# git, kubectl, helm with its diff plugin, and helmfile that turns shell out to, on the PATH the image
# sets. None of them leaves the container: kubectl's --client keeps it from looking for a cluster,
# helm's plugin list and `helm diff version` read and run the plugin from climage's root-owned
# HELM_PLUGINS as this account, and helmfile's --version flag, unlike its version command, asks
# GitHub for no newer release.
same "the runner image's account" \
  "$(docker run --rm "$runner_image" sh -c 'echo "$(id -un) $(id -u):$(id -g) $HOME"')" \
  "stellaris 1000:100 /home/stellaris"
docker run --rm "$runner_image" sh -c 'claude --version && codex --version && agy --version && git --version &&
  kubectl version --client && helm version && helm plugin list | grep "^diff[[:space:]]" &&
  helm diff version && helmfile --version'
# Any clone or checkout of a repository with LFS pointers runs git-lfs, through the filters the
# system gitconfig registers for every account, so the image needs git-lfs 3.8.1 or later, which
# fixes CVE-2026-105803, CVE-2026-105802, CVE-2026-69261 and CVE-2026-69260, and the filters
# registered outside the home the image moves. Both are printed before either is checked.
git_lfs_min=3.8.1
git_lfs=$(docker run --rm "$runner_image" git lfs version) || git_lfs=""
lfs_filters=$(docker run --rm "$runner_image" git config --system --get-regexp '^filter\.lfs\.') ||
  lfs_filters=""
echo "the runner image's git lfs version: ${git_lfs:-<none>}"
echo "its system gitconfig's LFS filters:"
echo "${lfs_filters:-<none>}"
git_lfs_version=$(printf '%s\n' "$git_lfs" | sed -n 's#^git-lfs/\([0-9][0-9.]*\) .*#\1#p')
if [ -z "$git_lfs_version" ] ||
  [ "$(printf '%s\n' "$git_lfs_min" "$git_lfs_version" | sort -V | head -n 1)" != "$git_lfs_min" ]; then
  echo "the runner image's git-lfs is not $git_lfs_min or later: ${git_lfs:-no git lfs}"
  exit 1
fi
[ -n "$(docker run --rm "$runner_image" git config --system --get filter.lfs.process)" ] ||
  { echo "the runner image's system gitconfig registers no filter.lfs.process"; exit 1; }
echo "the runner image's git-lfs $git_lfs_version is $git_lfs_min or later, with the system LFS filters"
# Turns run helm on the charts, repositories, and registries they name, so the image needs Helm
# 3.22.2 or later, which fixes GHSA-qjw6-785x-f32h, GHSA-pc4m-vgvp-h97q, GHSA-93vf-7wpc-3qjq,
# GHSA-57p9-mwjh-ccg7, GHSA-h9jf-x595-f46h and GHSA-2hw7-vh8c-mm54. Its `helm version` is printed
# before it is checked.
helm_min=3.22.2
helm=$(docker run --rm "$runner_image" helm version) || helm=""
echo "the runner image's helm version: ${helm:-<none>}"
helm_version=$(printf '%s\n' "$helm" | sed -n 's#^version\.BuildInfo{Version:"v\([0-9][0-9.]*\)".*#\1#p')
if [ -z "$helm_version" ] ||
  [ "$(printf '%s\n' "$helm_min" "$helm_version" | sort -V | head -n 1)" != "$helm_min" ]; then
  echo "the runner image's helm is not $helm_min or later: ${helm:-no helm}"
  exit 1
fi
echo "the runner image's helm $helm_version is $helm_min or later"
# Antigravity turns run the shell commands a model chooses, with every permission, so the image
# needs agy 1.5.27 or later, which stops shell commands from reaching the account sign-in, plan
# selection, and user-data deletion of agy's local server, which its changelog calls a local
# security improvement, with no CVE named. Its `agy --version` is printed before it is checked.
agy_min=1.5.27
agy=$(docker run --rm "$runner_image" agy --version) || agy=""
echo "the runner image's agy version: ${agy:-<none>}"
agy_version=$(printf '%s\n' "$agy" | sed -n 's#^\([0-9][0-9]*\.[0-9][0-9.]*\)$#\1#p')
if [ -z "$agy_version" ] ||
  [ "$(printf '%s\n' "$agy_min" "$agy_version" | sort -V | head -n 1)" != "$agy_min" ]; then
  echo "the runner image's agy is not $agy_min or later: ${agy:-no agy}"
  exit 1
fi
echo "the runner image's agy $agy_version is $agy_min or later"
# A turn takes a published skill with `npx -y skills add`, in a folder from `mktemp -d`. npm's own
# npx never looks in /usr/local, so it downloads the newest `skills` past the one the image pins.
# climage's npx, from 0.7.5, runs the pinned one unless the folder's project or the npm prefix has
# its own, and this image moves that prefix with the home. `--no` refuses a download, so only an
# installed `skills` can answer. Both versions are printed before they are compared.
pinned_skills=$(docker run --rm "$runner_image" /usr/local/bin/skills --version) || pinned_skills=""
npx_skills=$(docker run --rm "$runner_image" sh -c 'cd "$(mktemp -d)" && npx --no -- skills --version') ||
  npx_skills=""
echo "the runner image's skills version: ${pinned_skills:-<none>}, and through npx: ${npx_skills:-<none>}"
if [ -z "$pinned_skills" ] || [ "$npx_skills" != "$pinned_skills" ]; then
  echo "the runner image's npx does not run its pinned skills ${pinned_skills:-<none>}: ${npx_skills:-<none>}"
  exit 1
fi
echo "the runner image's npx runs its pinned skills $pinned_skills"
# The runner's Claude turns run the Agent SDK's own Claude Code, not the claude on the PATH: the
# binary in the SDK's per-platform package, found here as the SDK finds it. Brotli 1.2.1, the fix
# for CVE-2026-111497, added this error code, so a binary without it embeds an older decoder.
sdk_claude=$(docker run --rm "$runner_image" node -e '
  const { createRequire } = require("node:module");
  const adapter = createRequire("/opt/stellaris-runner/package.json").resolve("@stellaris/adapter-claude");
  const sdk = createRequire(adapter).resolve("@anthropic-ai/claude-agent-sdk");
  console.log(createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-linux-${process.arch}/claude`));')
docker run --rm "$runner_image" grep -aq _ERROR_FORMAT_BLOCK_SWITCH "$sdk_claude" ||
  { echo "the Agent SDK's Claude Code at $sdk_claude has a Brotli older than 1.2.1"; exit 1; }
echo "the Agent SDK's Claude Code at $sdk_claude has Brotli 1.2.1 or later"
# The version that binary reports, so the run's log says which Claude Code the turns run. It must
# be 2.1.354 or later, which "Added Claude Opus 5.6 (`claude-opus-5-6`), now the default Opus
# model on most plans and providers" and Claude Sonnet 5.6 (`claude-sonnet-5-6`), "now the default
# Sonnet model on most plans and providers": a citizen on `opus` or `sonnet` runs the model the
# SDK's Claude Code resolves that name to.
sdk_claude_min=2.1.354
sdk_claude_version=$(docker run --rm "$runner_image" "$sdk_claude" --version) ||
  { echo "the Agent SDK's Claude Code at $sdk_claude did not print its version"; exit 1; }
echo "the Agent SDK's Claude Code version: $sdk_claude_version"
sdk_claude_number=$(printf '%s\n' "$sdk_claude_version" |
  sed -n 's#^\([0-9][0-9]*\.[0-9][0-9.]*\) (Claude Code)$#\1#p')
if [ -z "$sdk_claude_number" ] ||
  [ "$(printf '%s\n' "$sdk_claude_min" "$sdk_claude_number" | sort -V | head -n 1)" != "$sdk_claude_min" ]; then
  echo "the Agent SDK's Claude Code is not $sdk_claude_min or later: $sdk_claude_version"
  exit 1
fi
echo "the Agent SDK's Claude Code $sdk_claude_number is $sdk_claude_min or later"

docker network create "$run" > /dev/null
docker volume create "$run-data" > /dev/null
docker volume create "$run-home" > /dev/null
user_token=$(docker run --rm -v "$run-data:/data" "$server_image" stellaris --json init --name smoke | json userToken)
# The image's own health check, polled every 2 s instead of every 30 s.
docker run --detach --name "$server" --network "$run" -v "$run-data:/data" -p 127.0.0.1::4700 \
  --health-interval 2s --health-start-period 0s "$server_image" > /dev/null
url="http://$(docker port "$server" 4700/tcp | head -n 1)"
for _ in $(seq 1 100); do curl -fs "$url/health" > /dev/null && break; sleep 0.2; done
curl -fs "$url/health" > /dev/null || { logs "$server"; exit 1; }
curl -fs "$url/" | grep -q "<title>Stellaris</title>" || { echo "the server does not serve the interface"; exit 1; }

api() { curl -fs -H "Authorization: Bearer $user_token" -H "content-type: application/json" "$@"; }
# Starts the runner against a server's address, with more of `docker run`'s options after it.
start_runner() {
  docker run --detach --name "$runner" --network "$run" -v "$run-home:/home/stellaris" \
    -e "STELLARIS_SERVER_URL=$1" "${@:2}" "$runner_image" > /dev/null
}
start_runner "http://$server:4700"
code=""
for _ in $(seq 1 150); do
  code=$(api "$url/api/enrollments" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8"))[0]?.userCode ?? "")')
  [ -n "$code" ] && break
  sleep 0.2
done
[ -n "$code" ] || { echo "the runner did not ask to enroll"; logs "$runner"; exit 1; }
api -X POST -d '{"name":"smoke"}' "$url/api/enrollments/$code/approve" > /dev/null
connected() {
  api "$url/api/runners" | node -e '
    const runners = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.exit(runners.some((r) => r.status === "connected" && r.version === process.argv[1]) ? 0 : 1);
  ' "$version"
}
for _ in $(seq 1 150); do connected && break; sleep 0.2; done
connected || { echo "the runner did not connect at version $version"; logs "$runner"; exit 1; }

# The server at another address, its own on the network: the running runner is pointed there, as in
# a pod before its upgrade, and the next container connects as the same runner.
moved="http://$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$server"):4700"
repointed=$(docker exec "$runner" stellaris-runner repoint "$moved" 2>&1) || { echo "repoint failed: $repointed"; exit 1; }
echo "$repointed"
same "what repoint says of the board at $moved" "$(echo "$repointed" | sed -n 2p)" "The board there knows this runner."
gone() { ! connected; }
remove_runner() {
  docker rm --force "$runner" > /dev/null
  for _ in $(seq 1 150); do gone && break; sleep 0.2; done
  gone || { echo "the board still lists the removed container's runner as connected"; exit 1; }
}
remove_runner
start_runner "$moved"
for _ in $(seq 1 150); do connected && break; sleep 0.2; done
connected || { echo "the runner did not connect at the server's other address"; logs "$runner"; exit 1; }
same "the runners the board lists after the move" "$(api "$url/api/runners" |
  node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).map((r) => r.name).join(" "))')" smoke

# Grok Build's SDK is not in the image: a runner that lists grok installs it from npm's registry
# into its volume, at the versions and hashes it pins. Only the SDK itself, in the session process,
# says there is no sign-in. The second start has the SDK already, and a registry nobody answers at.
[ -z "$(docker run --rm --user root "$runner_image" find / -xdev -path '*@cursor*' -print -quit)" ] ||
  { echo "the runner image holds Cursor's SDK"; exit 1; }
grok_runner() {
  remove_runner
  start_runner "$moved" -e STELLARIS_CLIS=grok "$@"
  for _ in $(seq 1 300); do connected && break; sleep 0.2; done
  connected || { echo "the runner did not start with grok"; logs "$runner"; exit 1; }
  grok_log=$(docker logs "$runner" 2>&1)
  grep -q '"cli":"grok","gap":"signed_out"' <<< "$grok_log" ||
    { echo "Grok Build's session process did not load the SDK"; logs "$runner"; exit 1; }
}
grok_runner
grep -q "installing Grok Build's SDK" <<< "$grok_log" || { echo "the runner installed no SDK"; exit 1; }
grok_runner -e npm_config_registry=http://127.0.0.1:9
! grep -q "installing Grok Build's SDK" <<< "$grok_log" || { echo "the runner installed the SDK twice"; exit 1; }

health=""
for _ in $(seq 1 30); do
  health=$(docker inspect --format '{{.State.Health.Status}}' "$server")
  [ "$health" = healthy ] && break
  sleep 1
done
same "the server's health check" "$health" healthy
echo "smoke passed: the server $version with its interface and health check, and the runner $version enrolled, connected, moved to another address, and started with Grok Build"
