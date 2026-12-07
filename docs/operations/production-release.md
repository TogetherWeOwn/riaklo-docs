# Production release

The production workflow is dormant. Leave the protected production environment's
`DOCS_PRODUCTION_ENABLED` variable unset or set to `false`. Before switching it on,
record the shared core release (CORE-PROD) and the cleared Privacy & Legal gates
(SUITE-DELETION, SUITE-NOTICE, SUITE-SUPPORT-INTAKE) in the live release thread.
The document editor, lifecycle processing and support intake remain disabled in
this release configuration. Enabling them requires reviewed live bindings and a
separate release under the same gate.

## Synthetic verification

The nightly release (see [03_release.md](./03_release.md)) is the staging step. Its
`Deploy to staging` job runs `scripts/release-deploy.sh staging`: it builds the same
bundle CI checks and calls `deploy_docs.py test` on a fresh `docsnightly<run>` lane.
The `staging` environment provides `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN` for Workers and D1. Set its `CF_WEB_ANALYTICS_TOKEN`
secret to the suite's shared staging beacon token for the account's
`<account>.workers.dev` suffix. Every Docs lane reuses that registration.

The deploy checks the revision stamped on each Worker through the private API
binding and runs a read-only schema query in the migrated test D1. It checks every application
HTML route, including forced errors, for the registered Cloudflare beacon and
waits for Cloudflare to accept a beacon from Chromium. It records deployed Logs
and Traces settings, and prints the request IDs and Ray IDs. Use `t3-trace <request-id>` and
`t3-trace <ray-id>` with the printed Worker name to verify the error log and trace.
The test uses no account sessions or Kofra storage. After the smoke it deletes
the Workers and database and reads back their absence.

After an interrupted test run has stopped, use the staging credential and
`python3 .github/scripts/test_site_sweep.py --project riaklo --key-prefix docs --only ts-riaklo-<site-key> --idle-hours 0 --max-hours 0 --apply`.
Verify the named Workers and D1 are gone. The core suite's hourly sweep removes
legacy per-lane Web Analytics registrations.

## Production environment

Protect the `production` GitHub environment with a custom deployment branch
policy admitting only `main`. Store the production Cloudflare account and deploy
credential in its secrets. Set its `CF_WEB_ANALYTICS_TOKEN` to the registered
manual Web Analytics token for the production hostname, and
`DOCS_PRODUCTION_D1_ID` to the existing database named in the API Wrangler
configuration. Keep the public hostname free of Cloudflare Access. The web
Worker is the only public ingress. The API uses a private service binding.

A stable release promotes the commit of the latest nightly: dispatch **Release** on
`main` with `channel=stable` once the release record below is complete. Its
`Deploy to production` job runs `scripts/release-deploy.sh production`, which
rebuilds the bundle from that commit, checks `DOCS_PRODUCTION_ENABLED`, applies D1
migrations, deploys the API and then attaches the web Worker to the hostname in
Wrangler config. Confirm health, public help, forced errors, RUM, Logs and Traces. Check request
errors and health for at least 30 minutes. For any future release that enables
scheduled work, also verify the first successful execution of each schedule.

## Release record (§2 step 8)

- **8a** Main SHA, artifact SHA-256, green CI run and tier review links
- **8b** Exact artifact's successful staging run, smoke output, error log and trace IDs, and cleanup readback
- **8c** Verified bindings, open risks resolved, CORE-PROD evidence and Privacy & Legal decisions for deletion, notice and support intake
- **8d** Previous web and API version IDs, pre-migration D1 snapshot and restore rehearsal, or read-only empty database proof and first-release snapshot, plus the choice of rollback below
- **8e** Fresh release reviewer approval and thread link
- **8f** Protected workflow run URL, production smoke evidence, and observation start and end times with scheduled-job outcomes where applicable

## Rollback

For a user-visible regression, cancel any running or queued production deploy
and wait for it to stop, then redeploy the previous stable release through the
release workflow: re-run that tag's `Release` run
(`gh run rerun <run-id> -R TogetherWeOwn/riaklo-docs`). It rebuilds the tagged
commit and promotes it through the protected `production` environment. Agents
may start it themselves. GitHub allows a re-run for 30 days after the original
run. For a first release, which has no previous stable release, withdraw
instead: detach the public hostname from the web Worker in the Cloudflare
dashboard (Workers → riaklo-docs-web → Domains) and read back that the mapping is
gone. `deploy_docs.py withdraw` implements the same detach and readback, but it
runs only inside the protected release workflow. The API, retained Worker
versions and D1 remain available to recover. Verify the hostname no longer serves the app and
record the withdrawal and readback in the release record.

For a subsequent recovery, revert to the last compatible web and API source
together, check compatibility with the current D1 schema, and let CI, a nightly and a stable release run on the revert commit. If the schema requires
restoration, use the rehearsed provider restore from 8d after checking for
writes since the snapshot. Record that decision and the restoration readback
before redeploying. Recheck both Worker revisions, D1 health, the error page and
telemetry after restoring public ingress.

Keep `REVISION_BYTES_ENABLED=false` in the checked-in profiles. Apply the additive revision body migration before deploying the Worker. If a later rollout enables optimized writes, retain this release or a later reader-capable API for rollback. Turning the flag off restores raw writes while preserving reads of compressed and shared revisions. Historical raw bodies remain readable.
