#!/usr/bin/env bash
# Deploys main to production. Called by .github/workflows/deploy-production.yml
# after `npm ci` in web/: builds the release bundle and promotes it to the
# production hostname (deploy_docs.py production), which refuses unless the
# production environment sets DOCS_PRODUCTION_ENABLED=true. Credentials come from
# that GitHub environment through the step env.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT

bash "$root/scripts/build-release-bundle.sh" "$out"
mkdir "$out/deploy"
tar -xzf "$out/docs-release.tar.gz" -C "$out/deploy"
export DOCS_WRANGLER="$root/web/node_modules/.bin/wrangler"
export WRANGLER_SEND_METRICS=false

python3 -B "$root/.github/scripts/deploy_docs.py" production "$out/deploy"
