"""Promote a checked Docs CI bundle to production or exercise it on an isolated test site."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import tomllib
import urllib.error
import urllib.request
from urllib.parse import urlsplit
import uuid

from test_site_sweep import CF, Cloudflare, http


ROOT = Path(__file__).resolve().parents[2]
WRANGLER = os.environ.get("DOCS_WRANGLER", str(ROOT / "web/node_modules/.bin/wrangler"))
BEACON = b"https://static.cloudflareinsights.com/beacon.min.js"
WORKER_CONFIGS = {"web": ("web", "worker.js"), "api": ("workers/api", "index.js")}
# Every Worker in the account that names a rate-limit namespace or a dataset shares it.
TEST_RATE_LIMITS = {"SIGNIN_RATE_LIMIT": "21309"}
TEST_DATASETS = {"RELIABILITY_REQUESTS": "docs_test_requests"}
# The bindings stage() gives a test site its own value for, with the fields of each.
TEST_BINDINGS = {
    "web": {
        "services": {"DOCUMENTS": {"binding", "service"}},
        "ratelimits": dict.fromkeys(TEST_RATE_LIMITS, {"name", "namespace_id", "simple"}),
        "analytics_engine_datasets": dict.fromkeys(TEST_DATASETS, {"binding", "dataset"}),
    },
    "api": {"d1_databases": {"DOCUMENTS_DB": {"binding", "database_name", "database_id", "migrations_dir"}}},
}
TEST_SETTINGS = {"name", "main", "compatibility_date", "compatibility_flags", "workers_dev", "preview_urls",
                 "routes", "assets", "observability", "triggers", "vars", "find_additional_modules"}


def cf(method, path, body=None, *, statuses=(200,)):
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    status, envelope = http(method, f"{CF}/accounts/{account}/{path}",
                            os.environ["CLOUDFLARE_API_TOKEN"], body)
    if status not in statuses or (status not in (204, 404) and envelope.get("success") is not True):
        raise RuntimeError(f"Cloudflare {method} {path} returned HTTP {status}")
    return status, envelope.get("result")


def production_config(role):
    relative, _ = WORKER_CONFIGS[role]
    config = tomllib.loads((ROOT / relative / "wrangler.toml").read_text())
    production = config.pop("env")["production"]
    config.pop("build", None)
    # Wrangler does not inherit bindings, so a missing production limit must not become the local one.
    config.pop("ratelimits", None)
    config.update(production)
    if config["workers_dev"] or config["preview_urls"] or config["routes"]:
        raise RuntimeError(f"Checked-in production ingress must stay dormant ({role})")
    if any(config["vars"][flag] != "false" for flag in ("DOCS_TEST_ENABLED", "DATA_LIFECYCLE_ENABLED")):
        raise RuntimeError(f"Editor and data lifecycle must stay dormant ({role})")
    if role == "api" and any(
        config["vars"][flag] != "false"
        for flag in ("REVISION_COMPACTION_ENABLED", "REVISION_BYTES_ENABLED")
    ):
        raise RuntimeError("Revision compaction and byte optimization must stay dormant.")
    if role == "web" and config["vars"]["SUPPORT_INTAKE_ENABLED"] != "false":
        raise RuntimeError("Support intake must stay dormant")
    return config


def configs(bundle, sha):
    result = {}
    for role, (_, entry) in WORKER_CONFIGS.items():
        config = production_config(role)
        main = bundle / role / entry
        if not main.is_file():
            raise RuntimeError(f"The CI bundle is missing the {role} Worker")
        config.update(main=str(main), find_additional_modules=True)
        config["vars"]["GIT_SHA"] = sha
        result[role] = config
    if not (bundle / "assets").is_dir() or not list((bundle / "migrations").glob("*.sql")):
        raise RuntimeError("The CI bundle is missing web assets or D1 migrations")
    result["web"]["assets"]["directory"] = str(bundle / "assets")
    result["api"]["d1_databases"][0]["migrations_dir"] = str(bundle / "migrations")
    return result


def deploy(config, *, dry_run=False, rum_token=None):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "wrangler.json"
        path.write_text(json.dumps(config))
        options = ["--config", str(path)]
        if dry_run:
            options.append("--dry-run")
        elif "d1_databases" in config:
            binding = config["d1_databases"][0]["binding"]
            subprocess.run([WRANGLER, "d1", "migrations", "apply", binding, "--remote", *options],
                           cwd=ROOT, check=True)
        if rum_token:
            secrets = path.with_name("secrets.json")
            secrets.write_text(json.dumps({"CF_WEB_ANALYTICS_TOKEN": rum_token}))
            options.extend(["--secrets-file", str(secrets)])
        if dry_run:
            options.extend(["--outdir", str(path.parent / "dry-run")])
        subprocess.run([WRANGLER, "deploy", "--no-bundle", *options], cwd=ROOT, check=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def smoke_request(origin, path, expected, *, method="GET", headers=None, attempts=12):
    request = urllib.request.Request(
        origin + path, method=method,
        headers={"Accept": "text/html", "User-Agent": "Docs-Release/1.0", **(headers or {})},
    )
    opener = urllib.request.build_opener(NoRedirect)
    for attempt in range(attempts):
        response = None
        try:
            response = opener.open(request, timeout=10)
        except urllib.error.HTTPError as error:
            response = error
        except (urllib.error.URLError, TimeoutError) as error:
            received = type(error).__name__
        if response is not None:
            with response:
                request_id = response.headers.get("X-Request-ID")
                if response.status == expected and request_id:
                    return response.headers, response.read()
                received = f"HTTP {response.status}, Request ID {request_id}, Ray {response.headers.get('CF-Ray')}"
        if attempt + 1 < attempts:
            time.sleep(3)
    raise RuntimeError(f"{method} {path}: expected HTTP {expected} with a request ID, got {received}")


def smoke(origin, sha, rum_token, *, health_attempts=12):
    headers, body = smoke_request(
        origin, "/health", 200, headers={"Accept": "application/json"}, attempts=health_attempts,
    )
    if headers.get("X-App-Revision") != sha or json.loads(body) != {"status": "ok", "revision": sha}:
        raise RuntimeError("Health did not verify both Workers and D1 at the candidate SHA")
    print(f"Web-to-API health and migrated D1 verified at {origin}, SHA {sha}; Ray {headers.get('CF-Ray')}.",
          flush=True)
    cases = (
        ("/", 200, "GET"), ("/support", 200, "GET"), ("/support/export", 200, "GET"),
        ("/support/report", 200, "GET"), ("/export", 404, "GET"),
        ("/release-smoke-missing", 404, "GET"), ("/support/report", 403, "POST"),
    )
    for path, status, method in cases:
        headers, body = smoke_request(origin, path, status, method=method)
        if headers.get("X-App-Revision") != sha or not headers.get("Content-Type", "").startswith("text/html"):
            raise RuntimeError(f"{path} did not return candidate HTML")
        if body.count(BEACON) != 1 or f'{{"token":"{rum_token}"}}'.encode() not in body:
            raise RuntimeError(f"{path} did not include exactly one registered Web Analytics beacon")
        request_id = str(uuid.UUID(headers["X-Request-ID"]))
        if path == "/" and b"The editor is currently unavailable." not in body:
            raise RuntimeError("The editor must stay unavailable")
        if status >= 400:
            marker = rb'<code data-request-id(?:="")?>' + request_id.encode() + rb'</code>'
            if not re.search(marker, body):
                raise RuntimeError(f"{path} did not show the response request ID")
            print(f"{method} {path} HTTP {status}, Request ID {request_id}, Ray {headers.get('CF-Ray')}.",
                  flush=True)
    print("Cloudflare Web Analytics beacon verified on all application HTML routes and error pages.", flush=True)


def worker_settings(config):
    for role, settings in config.items():
        script = settings["name"]
        _, metadata = cf("GET", f"workers/scripts/{script}/settings")
        observability = metadata.get("observability") or {}
        if not (observability.get("enabled") and observability.get("logs", {}).get("enabled")
                and observability.get("traces", {}).get("enabled")):
            raise RuntimeError(f"Workers Logs and Traces must be enabled for {role}")
        _, ingress = cf("GET", f"workers/scripts/{script}/subdomain")
        if ingress.get("enabled") != settings["workers_dev"] or ingress.get("previews_enabled"):
            raise RuntimeError(f"Unexpected workers.dev ingress for {role}")
        print(f"{script}: Workers Logs and Traces enabled; workers.dev {ingress['enabled']}.", flush=True)


def delete_and_verify(path, *, probe=None):
    cf("DELETE", path, statuses=(200, 204, 404))
    status, _ = cf("GET", probe or path, statuses=(200, 404))
    if status != 404:
        raise RuntimeError(f"Teardown did not remove {path}")


def isolate(config):
    """Give a test site its own rate limits and datasets, or refuse a setting it would share with production."""
    faults = []
    for role, settings in config.items():
        bindings = TEST_BINDINGS[role]
        for section, expected in bindings.items():
            entries = settings.get(section, [])
            found = {entry.get("binding", entry.get("name")): entry.keys() for entry in entries}
            if found != expected or len(entries) != len(expected):
                faults.append(f"{role} {section} must be exactly {', '.join(expected)}")
        faults += [f"{role} {name} has no test value" for name in settings.keys() - TEST_SETTINGS - bindings.keys()]
        faults += [f"{role} {name} has no test value" for name, value in settings["vars"].items()
                   if value not in ("true", "false") and name not in ("APP_NAME", "DOCS_ORIGIN", "GIT_SHA")]
        faults += [f"{role} {signal} has no test destination" for signal in ("logs", "traces")
                   if "destinations" in settings["observability"].get(signal, {})]
    if faults:
        raise RuntimeError(f"The test site cannot be isolated from production: {'; '.join(sorted(faults))}")
    for section, key, field, values in (("ratelimits", "name", "namespace_id", TEST_RATE_LIMITS),
                                        ("analytics_engine_datasets", "binding", "dataset", TEST_DATASETS)):
        for entry in config["web"][section]:
            if entry[field] == values[entry[key]]:
                raise RuntimeError(f"Production uses the test value of {entry[key]}")
            entry[field] = values[entry[key]]


def stage(config, sha, key, *, keep_site=False):
    isolate(config)
    token = rum_token(os.environ.get("CF_WEB_ANALYTICS_TOKEN", ""))
    site = f"ts-riaklo-{key}"
    web, api = config["web"], config["api"]
    for role, settings in config.items():
        settings["name"] = f"{site}-{role}"
        path = f"workers/scripts/{settings['name']}"
        status, _ = cf("GET", f"{path}/settings", statuses=(200, 404))
        if status != 404:
            raise RuntimeError(f"The isolated {role} Worker already exists")
    _, account_host = cf("GET", "workers/subdomain")
    subdomain = account_host.get("subdomain", "")
    if not re.fullmatch(r"[a-z0-9-]+", subdomain):
        raise RuntimeError("A Cloudflare workers.dev account subdomain is required")
    host = f"{web['name']}.{subdomain}.workers.dev"
    origin = f"https://{host}"
    web["workers_dev"] = True
    web["vars"]["DOCS_ORIGIN"] = origin
    web["services"][0]["service"] = api["name"]
    database = api["d1_databases"][0]
    database["database_name"] = f"{site}-db"
    with ExitStack() as cleanup:
        _, created = cf("POST", "d1/database", {"name": database["database_name"]}, statuses=(200, 201))
        database["database_id"] = str(uuid.UUID(created["uuid"]))
        cleanup.callback(delete_and_verify, f"d1/database/{database['database_id']}")
        for role in ("api", "web"):
            path = f"workers/scripts/{config[role]['name']}"
            cleanup.callback(delete_and_verify, path, probe=f"{path}/settings")
            deploy(config[role], rum_token=token if role == "web" else None)
        worker_settings(config)
        cloudflare = Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
        if any(domain.get("service") in (web["name"], api["name"])
               for domain in cloudflare.get_all("workers/domains")):
            raise RuntimeError("Isolated Workers may only use workers.dev")
        smoke(origin, sha, token)
        if keep_site:
            # A PR preview serves PR-built pages, so no browser opens it next to the credentials.
            # The smoke above already checked the beacon tag. It stays up until its cleanup deletes it.
            cleanup.pop_all()
        else:
            subprocess.run(["node", ROOT / ".github/scripts/check_docs_beacon.cjs", origin], check=True)
    if keep_site:
        with open(os.environ.get("GITHUB_OUTPUT", os.devnull), "a") as output:
            output.write(f"web_url={origin}\n")
        print(f"Kept {site} at {origin}.", flush=True)
        return
    print(f"Swept and verified absence of the Workers and D1 for {site}.", flush=True)


def rum_token(token):
    if not re.fullmatch(r"[a-fA-F0-9]{32}", token):
        raise RuntimeError("A 32-character Cloudflare Web Analytics token is required")
    return token


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=("test", "production", "dry-run", "withdraw"))
    parser.add_argument("bundle", type=Path, nargs="?")
    parser.add_argument("--site-key", default="docsprodpipe")
    parser.add_argument("--keep-site", action="store_true", help="leave the test site up after the smoke")
    args = parser.parse_args()
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    if args.target == "test" and os.environ.get("GIT_SHA"):
        # A PR preview deploys the bundle CI built for the PR's commit from main's checkout.
        sha = os.environ["GIT_SHA"]
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            parser.error("GIT_SHA must be a full commit SHA")

    if args.target in ("production", "withdraw"):
        # Only the production workflow, running main's own commit, may change production.
        ref = os.environ.get("GITHUB_REF", "")
        if (ref != "refs/heads/main"
                or os.environ.get("GITHUB_SHA") != sha
                or os.environ.get("GITHUB_WORKFLOW_REF") !=
                f"{os.environ.get('GITHUB_REPOSITORY')}/.github/workflows/deploy-production.yml@{ref}"):
            raise RuntimeError("Production changes require the deploy-production workflow")
    if args.target == "withdraw":
        web = production_config("web")
        host = urlsplit(web["vars"]["DOCS_ORIGIN"]).hostname
        client = Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
        for domain in client.get_all("workers/domains"):
            if domain["hostname"] == host and domain["service"] == web["name"]:
                delete_and_verify(f"workers/domains/{domain['id']}")
        if any(domain["hostname"] == host for domain in client.get_all("workers/domains")):
            raise RuntimeError("The production hostname still has an attached Worker")
        print("Verified that the production hostname is detached.", flush=True)
        return
    if not args.bundle:
        parser.error("A checked CI bundle is required")
    config = configs(args.bundle.resolve(), sha)
    if args.target == "dry-run":
        for settings in config.values():
            deploy(settings, dry_run=True)
        return
    if args.target == "test":
        if not re.fullmatch(r"docs[a-z0-9]{1,28}", args.site_key):
            parser.error("The test site needs a Docs row key")
        stage(config, sha, args.site_key, keep_site=args.keep_site)
        return

    if os.environ.get("DOCS_PRODUCTION_ENABLED") != "true":
        raise RuntimeError("The production release switch is off")
    token = rum_token(os.environ.get("CF_WEB_ANALYTICS_TOKEN", ""))
    database = config["api"]["d1_databases"][0]
    database["database_id"] = str(uuid.UUID(os.environ["DOCS_PRODUCTION_D1_ID"]))
    _, remote = cf("GET", f"d1/database/{database['database_id']}")
    if remote.get("name") != database["database_name"]:
        raise RuntimeError("The production D1 database does not match the deployment config")
    web = config["web"]
    origin = web["vars"]["DOCS_ORIGIN"]
    web["routes"] = [{"pattern": urlsplit(origin).hostname, "custom_domain": True}]
    deploy(config["api"])
    deploy(web, rum_token=token)
    worker_settings(config)
    smoke(origin, sha, token, health_attempts=60)


if __name__ == "__main__":
    main()
