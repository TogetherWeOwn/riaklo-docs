"""Exercise the hosted editor against a seeded synthetic issuer session."""

import argparse
import http.cookiejar
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def call(browser, url, status=200, data=None, headers=None):
    request = urllib.request.Request(url, data, {"Accept": "text/html", "User-Agent": "DocumentEditorStagingSmoke/1.0", **(headers or {})})
    try:
        response = browser.open(request, timeout=30)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        assert response.code == status, f"Expected {status}, received {response.code}"
        return response.headers, response.read()


def editor(browser, origin):
    headers, html = call(browser, origin + "/")
    assert b"static.cloudflareinsights.com/beacon.min.js" in html
    assert headers["x-request-id"]
    revision = re.search(rb'name="revision" value="([^"]*)"', html)
    assert revision, "Missing signed-in editor"
    return revision[1].decode()


def save(browser, origin, revision, body, status=303):
    headers, html = call(
        browser, origin + "/?/save", status,
        urllib.parse.urlencode({"body": body, "revision": revision}).encode(),
        {"Content-Type": "application/x-www-form-urlencoded", "Origin": origin},
    )
    if status == 303:
        assert headers["Location"] == "/"
    else:
        assert headers["x-request-id"].encode() in html
        assert b"cloudflareinsights.com/beacon.min.js" in html


def export(browser, origin, body):
    for query, suffix in (("", "txt"), ("?format=md", "md")):
        headers, content = call(browser, origin + "/export" + query)
        assert headers["Content-Disposition"] == f'attachment; filename="document.{suffix}"'
        assert content == body.encode(), f"Unexpected {suffix} export body"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin")
    parser.add_argument("issuer")
    parser.add_argument("phase", choices=("save", "interrupt", "recover"))
    args = parser.parse_args()
    for origin in (args.origin, args.issuer):
        assert re.fullmatch(r"https://ts-[a-z\d-]+\.[a-z\d-]+\.workers\.dev", origin)
    core_session = sys.stdin.readline().strip()
    assert re.fullmatch(r"[a-zA-Z0-9_-]{43}", core_session)
    jar = http.cookiejar.CookieJar()
    browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect())
    headers, _ = call(browser, args.origin + "/auth/start", 303, b"", {"Origin": args.origin})
    authorization = headers["Location"]
    assert authorization.startswith(args.issuer + "/authorize?")
    headers, _ = call(browser, authorization, 303, headers={"Cookie": "__Host-session=" + core_session})
    callback = headers["Location"]
    assert callback.startswith(args.origin + "/auth/callback?")
    headers, _ = call(browser, callback, 303)
    assert headers["Location"] == "/", "Core OIDC callback did not establish the app session"
    revision = editor(browser, args.origin)
    first, confirmed, recovered = "# First revision\n", "# Confirmed\n\nCafé ☕\n", "# Recovered\n"
    if args.phase == "save":
        assert revision == ""
        save(browser, args.origin, revision, first)
        revision = editor(browser, args.origin)
        assert revision
        save(browser, args.origin, revision, confirmed)
        assert editor(browser, args.origin) != revision
        export(browser, args.origin, confirmed)
        save(browser, args.origin, revision, "Stale edit", 409)
        export(browser, args.origin, confirmed)
    elif args.phase == "interrupt":
        save(browser, args.origin, revision, "Interrupted edit", 503)
        assert editor(browser, args.origin) == revision
        export(browser, args.origin, confirmed)
    else:
        save(browser, args.origin, revision, recovered)
        assert editor(browser, args.origin) != revision
        export(browser, args.origin, recovered)
    print(json.dumps({"phase": args.phase, "worker": args.origin, "result": "pass"}))


if __name__ == "__main__":
    main()
