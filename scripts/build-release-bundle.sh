#!/usr/bin/env bash
# Builds the Docs release bundle that CI checks and the release workflow deploys:
# the Rust API Worker, the SvelteKit web Worker and its assets, and the D1
# migrations, then dry-runs it with .github/scripts/deploy_docs.py.
# Usage: scripts/build-release-bundle.sh <output-dir>
# Needs `npm ci` in web/ first. Leaves <output-dir>/docs-release.tar.gz.
set -euo pipefail

out="${1:?usage: scripts/build-release-bundle.sh <output-dir>}"
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
export WRANGLER_SEND_METRICS=false

if ! command -v worker-build >/dev/null || ! worker-build --version | grep -q '0\.9\.0'; then
  cargo install worker-build --version 0.9.0 --locked
fi
(cd "$root/workers/api" && worker-build --release -- --locked)

web_worker="$(mktemp -d)"
trap 'rm -rf -- "$web_worker"' EXIT
(
  cd "$root/web"
  npm run build
  # Use the app's Worker wrapper around the SvelteKit adapter build.
  rm -f .wrangler/deploy/config.json
  npx --no-install wrangler deploy --config wrangler.toml --env="" --dry-run --outdir "$web_worker"
)

bundle="$out/bundle"
rm -rf "$bundle"
mkdir -p "$bundle/api" "$bundle/web"
cp "$root"/workers/api/build/{index.js,index_bg.wasm} "$bundle/api/"
cp -R "$root/web/.svelte-kit/cloudflare/client" "$bundle/assets"
cp -R "$root/workers/api/migrations" "$bundle/migrations"
cp -R "$web_worker/." "$bundle/web/"
find "$bundle/web" -type f \( -name README.md -o -name '*.map' \) -delete
python3 -B "$root/.github/scripts/deploy_docs.py" dry-run "$bundle"
tar -czf "$out/docs-release.tar.gz" -C "$bundle" .
echo "Wrote $out/docs-release.tar.gz"
