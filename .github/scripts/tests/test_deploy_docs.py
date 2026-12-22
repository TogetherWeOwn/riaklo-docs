import contextlib, io, json, tempfile, tomllib, unittest, uuid
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import deploy_docs as D

REPO = D.ROOT
SHA = "a" * 40
DATABASE_ID = str(uuid.UUID(int=45))
ENVIRONMENT = {
    "CLOUDFLARE_ACCOUNT_ID": "synthetic", "CLOUDFLARE_API_TOKEN": "synthetic", "CF_WEB_ANALYTICS_TOKEN": "0" * 32,
    "GITHUB_REPOSITORY": "o/r", "GITHUB_REF": "refs/heads/main", "GITHUB_SHA": SHA, "GIT_SHA": SHA,
    "GITHUB_WORKFLOW_REF": "o/r/.github/workflows/deploy-production.yml@refs/heads/main",
    "DOCS_PRODUCTION_D1_ID": DATABASE_ID,
}


class FakeTarget:
    """Stands in for Cloudflare and Wrangler, and records what each receives."""
    def __init__(self, root):
        self.calls, self.deployed, self.root = [], {}, root

    def http(self, method, url, token, body=None):
        self.calls.append((method, url))
        script = self.deployed.get(Path(url).parent.name)
        if url.endswith("/workers/subdomain"):
            result = {"subdomain": "synthetic"}
        elif url.endswith("/settings"):
            if not script:
                return 404, {}
            result = {"observability": script["observability"]}
        elif url.endswith("/subdomain"):
            result = {"enabled": script["workers_dev"], "previews_enabled": False}
        elif "/d1/database" in url:
            result = {"uuid": DATABASE_ID, "name": "riaklo-docs"}
        else:
            raise AssertionError(f"Unexpected Cloudflare call: {method} {url}")
        return 200, {"success": True, "result": result}

    def wrangler(self, args, **kwargs):
        self.calls.append(args[1:3])
        config = json.loads(Path(args[args.index("--config") + 1]).read_text())
        if args[1] == "deploy":
            self.deployed[config["name"]] = config

    def run(self, *args, changes=(), environment=()):
        for relative, _ in D.WORKER_CONFIGS.values():
            (self.root / relative).mkdir(parents=True)
            text = (REPO / relative / "wrangler.toml").read_text()
            for path, old, new in changes:
                if path == relative:
                    before, marker, production = text.partition("[env.production]")
                    if old not in production:
                        raise AssertionError(f"{old} is not in the production settings")
                    text = before + marker + production.replace(old, new)
            (self.root / relative / "wrangler.toml").write_text(text)
        bundle = self.root / "bundle"
        for name in ("web/worker.js", "api/index.js", "assets/app.js", "migrations/0001.sql"):
            (bundle / name).parent.mkdir(parents=True, exist_ok=True)
            (bundle / name).touch()
        with (mock.patch.dict("os.environ", {**ENVIRONMENT, **dict(environment)}, clear=True),
              mock.patch("sys.argv", ["deploy_docs.py", args[0], str(bundle), *args[1:]]),
              mock.patch.multiple(D, ROOT=self.root, http=self.http, smoke=mock.DEFAULT,
                                  Cloudflare=lambda *_: SimpleNamespace(get_all=lambda _: []),
                                  subprocess=SimpleNamespace(run=self.wrangler, check_output=lambda *_, **__: SHA)),
              contextlib.redirect_stdout(io.StringIO())):
            D.main()
        return self.deployed


def resources(web):
    return ([(limit["name"], limit["namespace_id"], limit["simple"]) for limit in web["ratelimits"]],
            [(entry["binding"], entry["dataset"]) for entry in web["analytics_engine_datasets"]])


class PreviewIsolation(unittest.TestCase):
    def deploy(self, *args, **options):
        with tempfile.TemporaryDirectory() as directory:
            self.target = FakeTarget(Path(directory))
            return self.target.run(*args, **options)

    def preview(self, *changes):
        deployed = self.deploy("test", "--site-key", "docspr45", "--keep-site", changes=changes)
        return deployed["ts-riaklo-docspr45-web"], deployed["ts-riaklo-docspr45-api"]

    def test_preview_uses_its_own_resources(self):
        web, api = self.preview()
        limits, datasets = resources(web)
        self.assertEqual(limits, [("SIGNIN_RATE_LIMIT", "21309", {"limit": 20, "period": 60})])
        self.assertEqual(datasets, [("RELIABILITY_REQUESTS", "docs_test_requests")])
        checked_in = tomllib.loads((REPO / "web/wrangler.toml").read_text())
        for settings in (checked_in, checked_in["env"]["production"]):
            self.assertNotIn("21309", [limit["namespace_id"] for limit in settings["ratelimits"]])
        self.assertEqual(web["services"], [{"binding": "DOCUMENTS", "service": api["name"]}])
        self.assertEqual([(d["database_name"], d["database_id"]) for d in api["d1_databases"]],
                         [("ts-riaklo-docspr45-db", DATABASE_ID)])
        self.assertEqual((web["routes"], api["routes"], api["workers_dev"]), ([], [], False))

    def test_production_keeps_its_own_resources_and_stays_off(self):
        with self.assertRaisesRegex(RuntimeError, "switch is off"):
            self.deploy("production")
        self.assertEqual(self.target.calls, [])
        deployed = self.deploy("production", environment={"DOCS_PRODUCTION_ENABLED": "true"})
        self.assertEqual(set(deployed), {"riaklo-docs-web", "riaklo-docs-api"})
        self.assertEqual(resources(deployed["riaklo-docs-web"]),
                         ([("SIGNIN_RATE_LIMIT", "21301", {"limit": 20, "period": 60})],
                          [("RELIABILITY_REQUESTS", "docs_production_requests")]))

    def test_preview_stops_before_the_first_call_when_a_setting_is_shared_or_missing(self):
        web, api = "web", "workers/api"
        limit = ('[[env.production.ratelimits]]\nname = "SIGNIN_RATE_LIMIT"\nnamespace_id = "21301"\n'
                 "simple = { limit = 20, period = 60 }\n")
        dataset = ('[[env.production.analytics_engine_datasets]]\nbinding = "RELIABILITY_REQUESTS"\n'
                   'dataset = "docs_production_requests"\n')
        service = '[[env.production.services]]\nbinding = "DOCUMENTS"\nservice = "riaklo-docs-api"\n'
        database = '[[env.production.d1_databases]]\nbinding = "DOCUMENTS_DB"\n'
        variables = "[env.production.vars]\n"
        cases = {
            "missing limiter": (web, limit, "", "ratelimits must be exactly SIGNIN_RATE_LIMIT"),
            "limiter without a rate": (web, limit, limit.replace("simple = { limit = 20, period = 60 }\n", ""), "ratelimits"),
            "second limiter": (web, limit, limit + limit.replace("SIGNIN", "SEARCH"), "ratelimits"),
            "production on the test limiter": (web, "21301", "21309", "SIGNIN_RATE_LIMIT"),
            "missing dataset": (web, dataset, "", "analytics_engine_datasets must be exactly RELIABILITY_REQUESTS"),
            "second dataset": (web, dataset, dataset + dataset.replace("RELIABILITY_", "SEARCH_"), "analytics_engine_datasets"),
            "production on the test dataset": (web, "docs_production_requests", "docs_test_requests", "RELIABILITY_REQUESTS"),
            "second service": (web, service, service + service.replace("DOCUMENTS", "CORE_AUTH"), "services"),
            "service entrypoint": (web, service, service + 'entrypoint = "Live"\n', "services"),
            "second database": (api, database, database.replace("DOCUMENTS_DB", "LIVE_DB") + database, "d1_databases"),
            "storage bucket": (api, variables, '[[env.production.r2_buckets]]\nbinding = "FILES"\nbucket_name = "live"\n' + variables, "r2_buckets"),
            "tail consumer": (web, variables, '[[env.production.tail_consumers]]\nservice = "live"\n' + variables, "tail_consumers"),
            "log destination": (web, variables, '[env.production.observability]\nenabled = true\n[env.production.observability.logs]\n'
                                'enabled = true\ndestinations = ["live"]\n' + variables, "logs"),
            "live address": (web, variables, variables + 'CORE_ISSUER = "https://live.invalid"\n', "CORE_ISSUER"),
        }
        for name, (*change, setting) in cases.items():
            with self.subTest(name):
                with self.assertRaisesRegex(RuntimeError, setting):
                    self.preview(change)
                self.assertEqual(self.target.calls, [])
