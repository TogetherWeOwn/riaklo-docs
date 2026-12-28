# Production release

The production workflow is dormant. Leave the protected production environment's
`DOCS_PRODUCTION_ENABLED` variable unset or set to `false`. Before switching it on,
record the shared core release (CORE-PROD) and the cleared Privacy & Legal gates
(SUITE-DELETION, SUITE-NOTICE, SUITE-SUPPORT-INTAKE) in the live release thread.
The document editor, lifecycle processing and support intake remain disabled in
this release configuration. Enabling them requires reviewed live bindings and a
separate release under the same gate.

## Synthetic verification

A PR labeled `preview` deploys the bundle CI built to a fresh `docspr<N>` lane
(`.github/workflows/preview.yml`, see [03_release.md](./03_release.md)) with
`deploy_docs.py test`. The `staging` environment provides `CLOUDFLARE_ACCOUNT_ID`
and `CLOUDFLARE_API_TOKEN` for Workers and D1. Set its `CF_WEB_ANALYTICS_TOKEN`
secret to the suite's shared staging beacon token for the account's
`<account>.workers.dev` suffix. Every Docs lane reuses that registration.
The lane gets its own D1 database. All Docs lanes share one test sign-in rate limit
and one test request dataset, separate from production's. The deploy stops if a
production setting has no test value.

The deploy checks the revision stamped on each Worker through the private API
binding and runs a read-only schema query in the migrated test D1. It checks every application
HTML route, including forced errors, for the registered Cloudflare beacon and,
except on a kept preview, waits for Cloudflare to accept a beacon from Chromium. It records deployed Logs
and Traces settings, and prints the request IDs and Ray IDs. Use `t3-trace <request-id>` and
`t3-trace <ray-id>` with the printed Worker name to verify the error log and trace.
The test uses no account sessions or Kofra storage. A preview keeps its Workers and
database until its cleanup deletes them; a lane started without `--keep-site` deletes
them after the smoke and reads back their absence.

After an interrupted test run has stopped, use the staging credential and
`python3 .github/scripts/test_site_sweep.py --project riaklo --key-prefix docs --only ts-riaklo-<site-key> --delete-site --apply`.
Verify the named Workers and D1 are gone. The core suite's hourly sweep removes
legacy per-lane Web Analytics registrations.

## Production environment

Protect the `production` GitHub environment with a custom deployment branch
policy admitting only `main`, and no reviewers or wait timer. Its secrets are
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the production account, and
`CF_WEB_ANALYTICS_TOKEN`, the registered manual Web Analytics token for the
production hostname. Its variables are `DOCS_PRODUCTION_D1_ID`, the existing
database named in the API Wrangler configuration, and `DOCS_PRODUCTION_ENABLED`.
Keep the public hostname free of Cloudflare Access. The web Worker is the only
public ingress. The API uses a private service binding.

Every merge to `main` runs `deploy-production.yml`, which runs
`scripts/release-deploy.sh`: it rebuilds the bundle from that commit, checks
`DOCS_PRODUCTION_ENABLED`, applies D1 migrations, deploys the API and then attaches
the web Worker to the hostname in Wrangler config. Confirm health, public help,
forced errors, RUM, Logs and Traces. Check request errors and health for at least
30 minutes. For any future release that enables scheduled work, also verify the
first successful execution of each schedule.

## Release record

Before setting `DOCS_PRODUCTION_ENABLED=true`, record in the live release thread:

- The main SHA, the green CI run and its review links
- A preview run's smoke output, error log and trace IDs, and cleanup readback
- Verified bindings, open risks resolved, CORE-PROD evidence and Privacy & Legal decisions for deletion, notice and support intake
- Previous web and API version IDs, pre-migration D1 snapshot and restore rehearsal, or read-only empty database proof and first-release snapshot, plus the choice of rollback below
- The first production smoke evidence and observation start and end times with scheduled-job outcomes where applicable

## Rollback

For a user-visible regression, merge a revert of the offending change to `main`:
its deploy rebuilds and promotes the reverted commit. Run **Deploy production** on
`main` (`gh workflow run deploy-production.yml -R TogetherWeOwn/riaklo-docs --ref main`)
to redeploy the current commit without a new merge. For a first release, which has
no previous deploy, withdraw instead: detach the public hostname from the web
Worker in the Cloudflare dashboard (Workers → riaklo-docs-web → Domains) and read
back that the mapping is gone. `deploy_docs.py withdraw` implements the same detach
and readback, but it refuses outside `deploy-production.yml` on `main`. The API,
retained Worker versions and D1 remain available to recover. Verify the hostname
no longer serves the app and record the withdrawal and readback in the release
record.

For a subsequent recovery, revert to the last compatible web and API source
together and check compatibility with the current D1 schema. If the schema
requires restoration, use the rehearsed provider restore from the release record
after checking for writes since the snapshot. Record that decision and the
restoration readback before redeploying. Recheck both Worker revisions, D1 health,
the error page and telemetry after restoring public ingress.

Keep `REVISION_BYTES_ENABLED=false` in the checked-in profiles. Apply the additive revision body migration before deploying the Worker. If a later rollout enables optimized writes, retain this release or a later reader-capable API for rollback. Turning the flag off restores raw writes while preserving reads of compressed and shared revisions. Historical raw bodies remain readable.

The editor textarea submits an account-scoped `body-<account>` field, and `actions.save`
in `web/src/routes/+page.server.ts` accepts both `body-<account>` and legacy `body`.
Once production is serving, do not roll back this form change with a single revert while
tabs may still be open, because a handler that reads only `body` treats a missing `body`
field as an empty document and can overwrite the saved head. Roll back in two steps
instead: first revert `web/src/routes/+page.svelte` to `name="body"` while keeping the
`body-<account>` reader in `web/src/routes/+page.server.ts`, then remove the reader in a
later deploy once already-open tabs have closed or reloaded.
