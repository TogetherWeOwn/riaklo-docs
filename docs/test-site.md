# Isolated test site

Use lane key `docsmvp` for the first proof. Later lanes use a hyphen-free `docs`-prefixed row slug so the hourly sweep touches only this repository's resources. Keep all routes empty. The web and core issuer Workers use workers.dev. The document API uses a private service binding. Give the app and issuer separate D1 databases.

Build the Rust API with `worker-build --release -- --locked` in `workers/api`. Build the web bundle with `npm ci` and `npm run build` in `web`. Use the deployment version of core OIDC on the lane's synthetic issuer and register the web Worker as a public client with its exact `/auth/callback` redirect URI. Apply the issuer's own migrations. Apply `workers/api/migrations` to the app database.

On the web Worker, set `DOCS_TEST_ENABLED=true`, `DOCS_ORIGIN` to its exact HTTPS origin, `CORE_ISSUER` to the test issuer origin, `CORE_CLIENT_ID` to the registered client, and `CF_WEB_ANALYTICS_TOKEN` to the lane beacon token. Bind `DOCUMENTS` to the Rust Worker. Use a random 32-byte base64url `DOCS_COOKIE_KEY` Worker secret.

On the API Worker, bind `DOCUMENTS_DB` and set `DOCS_TEST_ENABLED=true`, the same `CORE_ISSUER`, and `TEST_LANE` to the lane key. Set `KOFRA_ENDPOINT`, `KOFRA_REGION` and `KOFRA_BUCKET` to the staging customer bucket. Load `KOFRA_ACCESS_KEY_ID` and `KOFRA_SECRET_ACCESS_KEY` as Worker secrets. Scope the test credentials to the disposable test data. Bodies use keys below `lanes/<key>/documents/`.

Use a synthetic account session from the lane issuer. Sign in, create a document, edit it and reload after the save confirmation. Check a stale save from a second tab returns a request ID and preserves the confirmed body. To interrupt a write after the S3 PUT, install a temporary D1 trigger with `BEFORE UPDATE ON documents` and `SELECT RAISE(ABORT, 'fixture interruption')` in its body. Attempt a save and reload. The editor and both downloads must show the previous confirmed text. Drop the trigger, save again and compare both exports byte-for-byte.

Each save writes an immutable object and advances its D1 head only if the expected revision matches. Older and unpublished bodies remain within the disposable lane prefix. Before live rollout, add durable retention for superseded and unpublished objects that preserves bodies referenced by in-flight reads. End the test by deleting the lane's Kofra object prefix, Workers and databases and verifying absence. The hourly Cloudflare sweep is a backstop for Worker-side resources.

Use `scripts/test_site_smoke.py` with the web origin, issuer origin and phase `save`, `interrupt` or `recover`. Supply the opaque synthetic issuer session on stdin. Run the interrupt phase with the D1 trigger installed and recover after dropping it. For CI, configure `CORE_READ_TOKEN` with read access scoped to the private core repository and refresh short-lived installation tokens before reuse.
