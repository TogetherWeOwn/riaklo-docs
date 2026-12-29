"""Exercise the hosted editor against a seeded synthetic issuer session."""

import argparse
import hashlib
import html as markup
import http.client
import http.cookiejar
import json
import math
import re
import sys
import time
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
        assert response.code == status, (
            f"Expected {status}, received {response.code}, "
            f"request ID {response.headers.get('x-request-id')}"
        )
        return response.headers, response.read()


def editor_body(html):
    match = re.search(rb'<textarea\b[^>]*\bname="body(?:-[A-Za-z0-9_-]+)?"[^>]*>(.*?)</textarea>', html, re.S)
    assert match, "Missing signed-in editor text"
    return markup.unescape(match[1].decode())


def editor(browser, origin, expected=None):
    headers, html = call(browser, origin + "/")
    assert b"static.cloudflareinsights.com/beacon.min.js" in html
    assert headers["x-request-id"]
    revision = re.search(rb'name="revision" value="([^"]*)"', html)
    assert revision, "Missing signed-in editor"
    if expected is not None:
        assert re.search(rb'role="status">\s*Saved\s*</p>', html), "Save was not confirmed"
        assert sha256(editor_body(html)) == sha256(expected), "Reloaded text hash differs"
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
        assert b'role="alert"' in html and not re.search(rb'role="status">\s*Saved\s*</p>', html)
        assert editor_body(html) == body, "The rejected draft was replaced"


def sha256(body):
    return hashlib.sha256(body.encode()).hexdigest()


def abort_upload(jar, origin, revision):
    # Send a valid form prefix, withholding its final field. Content-Length
    # tells the edge that the upload is incomplete even if the prefix parses.
    path = "/?/save"
    form = urllib.parse.urlencode({"body": "Aborted upload", "revision": revision}).encode()
    request = urllib.request.Request(origin + path)
    jar.add_cookie_header(request)
    cookie = request.get_header("Cookie")
    assert cookie, "Missing signed-in app session"
    connection = http.client.HTTPSConnection(urllib.parse.urlsplit(origin).hostname, timeout=10)
    try:
        connection.request("POST", path, form, {
            "Origin": origin,
            "Cookie": cookie,
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": str(len(form) + len(b"&complete=1")),
        })
        connection.sock.settimeout(0.25)
        try:
            with connection.getresponse() as response:
                raise AssertionError(f"Incomplete upload received a response ({response.status})")
        except TimeoutError:
            pass
    finally:
        connection.close()


def export(browser, origin, body, text):
    for query, suffix in (("", "txt"), ("?format=md", "md")):
        headers, content = call(browser, origin + "/export" + query)
        assert headers["Content-Disposition"] == f'attachment; filename="document.{suffix}"'
        assert content == (text if suffix == "txt" else body).encode(), f"Unexpected {suffix} export body"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin")
    parser.add_argument("issuer")
    parser.add_argument("phase", choices=("save", "interrupt", "recover", "measure"))
    parser.add_argument("--sha", help="Assert the web Worker's deployed commit SHA")
    args = parser.parse_args()
    for origin in (args.origin, args.issuer):
        assert re.fullmatch(r"https://ts-[a-z\d-]+\.[a-z\d-]+\.workers\.dev", origin)
    core_session = sys.stdin.readline().strip()
    assert re.fullmatch(r"[a-zA-Z0-9_-]{43}", core_session)
    jar = http.cookiejar.CookieJar()
    browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect())
    if args.sha:
        assert re.fullmatch(r"[a-f\d]{40}", args.sha)
        headers, _ = call(browser, args.origin + "/")
        assert headers["x-app-revision"] == args.sha, "Unexpected deployed revision"
    headers, _ = call(browser, args.origin + "/auth/start", 303, b"", {"Origin": args.origin})
    authorization = headers["Location"]
    assert authorization.startswith(args.issuer + "/authorize?")
    headers, _ = call(browser, authorization, 303, headers={"Cookie": "__Host-session=" + core_session})
    callback = headers["Location"]
    assert callback.startswith(args.origin + "/auth/callback?")
    headers, _ = call(browser, callback, 303)
    assert headers["Location"] == "/", "Core OIDC callback did not establish the app session"
    revision = editor(browser, args.origin)
    first = "# First revision\n"
    winning_draft = "# Confirmed\n\nCafé ☕\n"
    losing_edit = "Independent edit from the second tab\n"
    confirmed = winning_draft + "\n" + losing_edit
    confirmed_text = "Confirmed\n\nCafé ☕\n\n" + losing_edit
    recovered = "# Recovered\n"
    evidence = {"phase": args.phase, "worker": args.origin, "result": "pass"}
    if args.sha:
        evidence["sha"] = args.sha
    if args.phase == "save":
        assert revision == ""
        save(browser, args.origin, revision, first)
        revision = editor(browser, args.origin, first)
        assert revision
        other_tab = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect())
        assert editor(other_tab, args.origin, first) == revision
        save(browser, args.origin, revision, winning_draft)
        winner = editor(browser, args.origin, winning_draft)
        assert winner != revision
        save(other_tab, args.origin, revision, first + "\n" + losing_edit, 409)
        assert editor(browser, args.origin, winning_draft) == winner
        # Reopen the winner and reapply the losing edit against its revision.
        assert editor(other_tab, args.origin, winning_draft) == winner
        save(other_tab, args.origin, winner, confirmed)
        revision = editor(browser, args.origin, confirmed)
        assert revision != winner
        abort_upload(jar, args.origin, revision)
        assert editor(browser, args.origin, confirmed) == revision
        export(browser, args.origin, confirmed, confirmed_text)
        evidence["confirmed_sha256"] = sha256(confirmed)
    elif args.phase == "interrupt":
        assert editor(browser, args.origin, confirmed) == revision
        save(browser, args.origin, revision, "Interrupted edit", 503)
        assert editor(browser, args.origin, confirmed) == revision
        export(browser, args.origin, confirmed, confirmed_text)
        evidence["confirmed_sha256"] = sha256(confirmed)
    elif args.phase == "recover":
        assert editor(browser, args.origin, confirmed) == revision
        save(browser, args.origin, revision, recovered)
        assert editor(browser, args.origin, recovered) != revision
        export(browser, args.origin, recovered, "Recovered\n")
        evidence["confirmed_sha256"] = sha256(recovered)
    else:
        durations = []
        for sample in range(20):
            body = f"# Save latency sample {sample + 1}\n\nCafé ☕\n"
            start = time.perf_counter()
            save(browser, args.origin, revision, body)
            next_revision = editor(browser, args.origin, body)
            durations.append((time.perf_counter() - start) * 1000)
            assert next_revision != revision
            revision = next_revision
        p95 = sorted(durations)[math.ceil(len(durations) * 0.95) - 1]
        evidence.update(samples=len(durations), p95_ms=round(p95, 1))
    print(json.dumps(evidence))


if __name__ == "__main__":
    main()
