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

### Never go back to an unsigned storage client

Workers adds a `cache-control` header to storage requests, and Kofra refuses it
unless the client signed it. With storage on, a build with an unsigned client
still deploys green, and then every save and every open of a saved document fails.
The release smoke never opens a saved document, so it does not notice. The
`kofra-s3-v0.1.0` tag is unsigned.

Do not merge a revert that moves the `kofra-s3` pin back, do not pin a core commit
that dropped the signing, and do not promote an older Worker version built with
either.

Every save, open and delete of a document is an ordinary request, which the core
client signs and sends itself. Check it at the exact commit you would release or
roll back to. For a rollback, that is the full commit both versions name in
`GIT_SHA`.

- **Pinned core client.** Run this in the Docs checkout. It must print one entry
  whose `source` is TogetherWeOwn/riaklo. The core commit is the 40 characters after
  `#`.

  ```sh
  git grep -A 2 'name = "kofra-s3"' <docs-commit> -- Cargo.lock
  ```
- **Docs uses that client.** Run this in the Docs checkout. It must print live code
  that calls `Client::new(` in a file that imports `Client` and `WorkersTransport`
  from `kofra_s3`, and that calls `.put(`, `.get(`, `.list(` and `.delete(` on that
  client. These checks do not cover a `presign` call, so one here is a failure.

  ```sh
  git grep -n -A 1 -E 'use kofra_s3|Client::new|presign|storage\(env\)|\.client\b' <docs-commit> -- workers/api/src
  ```
- **Ordinary requests.** Run both in a checkout of TogetherWeOwn/riaklo. The first
  must print one function, and these steps must always run, in this order. It sets
  `header::CACHE_CONTROL` to `NO_STORE` on `request`, `signing::sign_request(` signs
  that `request`, and `.transport` sends that same `request`. A header set after the
  signing is unsigned. The second must print `NO_STORE` as `"no-store"` and a
  `self.send(` call after every `pub async fn`. Otherwise an operation can skip the
  first function.

  ```sh
  git show <core-commit>:crates/kofra-s3/src/lib.rs | sed -n '/async fn send(/,/^    }/p'
  git grep -n -E 'const NO_STORE|pub async fn |self\.send\(' <core-commit> -- crates/kofra-s3/src/lib.rs
  ```

The commit passes only when every check does. A function name or a comment proves
nothing. No output, an error, another call, a line that is commented out or a result
you cannot read clearly is a failure. Do not release that commit or roll back to it.

### Fix forward

Prefer this while members can still work. Merge the fix, or a revert that leaves
the storage client alone and passes every check above. The deploy rebuilds both
Workers from that commit. To redeploy the current commit without a merge, run
**Deploy production** on `main`
(`gh workflow run deploy-production.yml -R TogetherWeOwn/riaklo-docs --ref main`).

### Before you withdraw or roll back

Both take Docs away from every member, including those who can still work. Change
nothing until the release thread holds both of these for this release:

- **Evidence that it harms members now**, such as saves or opens that fail, lost
  work, or a document shown to the wrong person. Record request IDs from Logs or
  Traces, or the same failure reproduced on the production site with a test
  account. Never record member content.
- **The Release Reviewer's approval of the exact step**, either to withdraw this
  release or to roll it back to a named pair. Approval of one does not cover the
  other.

Missing or unclear history is not evidence of harm. That includes an incomplete
release record, a failed, cancelled or missing deploy run, a version without
`GIT_SHA`, and a version list that shows no earlier release. If that is all you
have, leave the hostname, both Workers and `DOCS_PRODUCTION_ENABLED` as they are,
and give what you found to the Release Reviewer.

With both recorded, and for a rollback only once step 1 below has found the pair,
set `DOCS_PRODUCTION_ENABLED` to `false` and wait for any running deploy to end.
Otherwise the next merge puts `main` back and attaches the hostname again. Keep
both Workers, their versions and D1.

### Withdraw a first release

Do this only with the evidence and approval above, and only when leaving the
release up until the fix lands is worse for members than taking it down. Being a
first release is not a reason to withdraw, and finding no earlier pair does not
prove that this is one.

The first release with the signed client has no earlier pair to go back to. Detach
the public hostname from the web Worker in the Cloudflare dashboard (Workers →
riaklo-docs-web → Domains). Read back that the mapping is gone and that the
hostname no longer serves the app, and put both in the release record.
`deploy_docs.py withdraw` implements the same detach and readback, but it refuses
outside `deploy-production.yml` on `main`, and that workflow does not call it.

Then fix forward. Merge the fix, check that nothing else uses the hostname,
because the deploy takes it from another Worker or DNS record without asking, set
`DOCS_PRODUCTION_ENABLED` to `true` and run **Deploy production** on `main`. It
attaches the hostname again.

### Roll the web and API Workers back as a pair

Do this only when members cannot work, the fix has to wait, and you have the
evidence and approval above.

1. Find the last good version of each Worker in the release record or with
   `versions list`. In the JSON, `GIT_SHA` names the commit it was built from. Both
   versions must name the same commit, and that commit must pass every check above.
   A missing, mismatched or unclear result fails it. If you do not find such a pair,
   stop here and change nothing. That is not a reason to withdraw.

   ```sh
   npx wrangler versions list --name riaklo-docs-web
   npx wrangler versions view <version-id> --name riaklo-docs-web --json
   npx wrangler versions list --name riaklo-docs-api
   npx wrangler versions view <version-id> --name riaklo-docs-api --json
   ```
2. Detach the hostname as for a first release and wait until it no longer answers.
   The Workers change one after the other, and members must not reach a mixed
   pair.
3. Roll both back.

   ```sh
   npx wrangler rollback <api-version-id> --name riaklo-docs-api
   npx wrangler rollback <web-version-id> --name riaklo-docs-web
   ```
4. Run `npx wrangler deployments list --name <worker>` for both and check that the
   newest deployment serves the chosen version at 100%.
5. Attach the hostname to `riaklo-docs-web` again. `/health` must answer with that
   commit, which it does only when both Workers and D1 agree. If it keeps
   answering with an error or another commit, detach it again under the same
   approval and fix forward.
6. Keep `DOCS_PRODUCTION_ENABLED` at `false` until the fix is on `main`, because
   the next deploy ships `main`.

Migrations only add, so an earlier pair runs on the current D1 schema. If the
schema still requires restoration, use the rehearsed provider restore from the
release record after checking for writes since the snapshot. Record that decision
and the restoration readback before restoring public ingress. Recheck both Worker
revisions, D1 health, the error page and telemetry afterwards.

Keep `REVISION_BYTES_ENABLED=false` in the checked-in profiles. Apply the additive revision body migration before deploying the Worker. If a later rollout enables optimized writes, retain this release or a later reader-capable API for rollback. Turning the flag off restores raw writes while preserving reads of compressed and shared revisions. Historical raw bodies remain readable.

The editor textarea submits an account-scoped `body-<account>` field, and `actions.save`
in `web/src/routes/+page.server.ts` accepts both `body-<account>` and legacy `body`.
Once production is serving, do not roll back this form change with a single revert while
tabs may still be open, because a handler that reads only `body` treats a missing `body`
field as an empty document and can overwrite the saved head. Roll back in two steps
instead: first revert `web/src/routes/+page.svelte` to `name="body"` while keeping the
`body-<account>` reader in `web/src/routes/+page.server.ts`, then remove the reader in a
later deploy once already-open tabs have closed or reloaded.
