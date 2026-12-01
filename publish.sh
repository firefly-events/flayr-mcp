#!/usr/bin/env bash
# Publish server.json to the official MCP Registry as social.flayr/flayr.
# Run on a machine with Portunus (holds the flayr.social DNS key) and mcp-publisher
# (`brew install mcp-publisher`). See flayr's docs/stores/mcp-registry.md for the DNS proof.
#
#   ./publish.sh            check, log in with the DNS key, publish, verify
#   ./publish.sh --dry-run  only the checks
set -euo pipefail
cd "$(dirname "$0")"

REGISTRY="https://registry.modelcontextprotocol.io/v0/servers"
NAME="social.flayr/flayr"
KEY_REF="flayr-mcp-registry-dns-key"

need() { command -v "$1" >/dev/null || { echo "missing: $1 ($2)" >&2; exit 1; }; }
need node "Node 20+"
need curl "curl"

version=$(node -p 'require("./server.json").version')
repo=$(node -p 'require("./server.json").repository?.url ?? ""')
[ -n "$repo" ] || { echo "server.json has no repository.url; Glama would show no repo link" >&2; exit 1; }

# The repo must match the live server before we publish it (the registry check is expected to fail here).
if ! node scripts/sync-from-live.mjs --check > /tmp/flayr-mcp-publish-check.txt; then
  if grep -q 'is out of date with the live server' /tmp/flayr-mcp-publish-check.txt; then
    cat /tmp/flayr-mcp-publish-check.txt >&2
    echo "Run node scripts/sync-from-live.mjs and merge it first." >&2
    exit 1
  fi
fi

published=$(curl -fsS "$REGISTRY?search=$NAME" | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const v = process.argv[1];
    console.log(JSON.parse(s).servers.some((x) => x.server.name === "'"$NAME"'" && x.server.version === v) ? "yes" : "no");
  });' "$version")
if [ "$published" = "yes" ]; then
  echo "$NAME $version is already in the registry (it rejects re-publishing a version)."
  exit 0
fi

echo "Will publish $NAME $version (repository $repo)."
[ "${1:-}" = "--dry-run" ] && exit 0

need mcp-publisher "brew install mcp-publisher"
need portunus "the Portunus CLI holds $KEY_REF"

portunus state "$KEY_REF" enabled
# Portunus substitutes the key into argv at exec time; it is never printed.
portunus resolve --exec mcp-publisher login dns --domain flayr.social --private-key "{{secret:$KEY_REF}}"
mcp-publisher publish

curl -fsS "$REGISTRY?search=$NAME" | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const latest = JSON.parse(s).servers.find((x) => x._meta?.["io.modelcontextprotocol.registry/official"]?.isLatest);
    console.log("registry latest:", latest?.server.version, "repository:", latest?.server.repository?.url ?? "(none)");
  });'
