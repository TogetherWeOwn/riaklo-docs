const assert = require('node:assert/strict');
const { chromium } = require(process.env.DOCS_PLAYWRIGHT || '../../web/node_modules/playwright');

(async () => {
  const origin = new URL(process.argv[2]);
  assert.equal(origin.protocol, 'https:');
  assert.match(origin.hostname, /^ts-riaklo-docs[a-z\d]+-web\.[a-z\d-]+\.workers\.dev$/);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const [beacon, pageResponse] = await Promise.all([
      page.waitForRequest((request) =>
        request.url() === 'https://cloudflareinsights.com/cdn-cgi/rum' && request.method() === 'POST'
      ),
      page.goto(origin.href, { waitUntil: 'load' })
    ]);
    assert.ok(pageResponse?.ok(), 'The test page must load');
    assert.equal(pageResponse.headers()['referrer-policy'], 'strict-origin');
    assert.equal(new URL(beacon.frame().url()).origin, origin.origin);
    const response = await beacon.response();
    if (response?.ok()) {
      console.log(`Cloudflare accepted the browser's RUM beacon (HTTP ${response.status()}).`);
      return;
    }
    // Chromium can hide the response on a CORS failure. Check the same
    // browser-generated payload against the collector and report both results.
    assert.equal(response, null, 'The browser received a non-success response from Cloudflare RUM');
    const body = beacon.postDataBuffer();
    assert.ok(body?.length, 'The browser must generate a RUM payload');
    const receipt = await fetch(beacon.url(), {
      method: 'POST',
      headers: {
        origin: origin.origin,
        referer: origin.href,
        'content-type': 'application/json',
        'user-agent': await page.evaluate(() => navigator.userAgent)
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000)
    });
    assert.ok(receipt.ok, `Cloudflare RUM returned HTTP ${receipt.status}`);
    console.log(`Chromium sent the RUM beacon but could not read the response. Cloudflare accepted the captured payload (HTTP ${receipt.status}).`);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
