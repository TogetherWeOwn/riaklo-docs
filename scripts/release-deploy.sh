#!/usr/bin/env bash
# Deploys one release of Docs. Called by .github/workflows/release.yml.
#   staging     builds the bundle, deploys it to a synthetic workers.dev site,
#               verifies it, then deletes the site (deploy_docs.py test).
#   production  builds the bundle and promotes it to the production hostname
#               (deploy_docs.py production). Refuses unless the protected
#               production environment sets DOCS_PRODUCTION_ENABLED=true.
# Needs `npm ci` in web/ first, and the Cloudflare credentials of the matching
# GitHub environment in the step env.
set -euo pipefail

target="${1:?usage: scripts/release-deploy.sh staging|production}"
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT

bash "$root/scripts/build-release-bundle.sh" "$out"
mkdir "$out/deploy"
tar -xzf "$out/docs-release.tar.gz" -C "$out/deploy"
export DOCS_WRANGLER="$root/web/node_modules/.bin/wrangler"
export DOCS_PLAYWRIGHT="$root/web/node_modules/playwright"
export WRANGLER_SEND_METRICS=false

case "$target" in
  staging)
    (cd "$root/web" && npx --no-install playwright install --with-deps chromium)
    # One hyphen-free lane per nightly run, so overlapping runs never share a site.
    python3 -B "$root/.github/scripts/deploy_docs.py" test "$out/deploy" \
      --site-key "docsnightly${GITHUB_RUN_NUMBER:-0}"
    ;;
  production)
    python3 -B "$root/.github/scripts/deploy_docs.py" production "$out/deploy"
    ;;
  *)
    echo "unknown target: $target" >&2
    exit 2
    ;;
esac
