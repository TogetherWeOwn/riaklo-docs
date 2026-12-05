const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require(process.env.DOCS_PLAYWRIGHT || '../../web/node_modules/playwright');

const collector = 'https://cloudflareinsights.com/cdn-cgi/rum';

async function collect(page, origin) {
  const [beacon, pageResponse] = await Promise.all([
    page.waitForRequest((request) => request.url() === collector && request.method() === 'POST'),
    page.goto(origin.href, { waitUntil: 'load' })
  ]);
  assert.ok(pageResponse?.ok(), 'The test page must load');
  assert.equal(pageResponse.headers()['referrer-policy'], 'strict-origin');
  assert.equal(new URL(beacon.frame().url()).origin, origin.origin);
  const response = await beacon.response();
  if (response?.ok()) {
    console.log(`Cloudflare accepted the browser's RUM beacon (HTTP ${response.status()}).`);
    return response.status();
  }
  // Chromium can hide a collector response on CORS failure. Check the same
  // browser-generated payload against the collector and report both results.
  const body = beacon.postData();
  assert.ok(body, 'The browser must generate a RUM payload');
  const receipt = await fetch(collector, {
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
  if (receipt.ok) {
    console.log(`Chromium sent the RUM beacon but could not read a success response. Cloudflare accepted the captured payload (HTTP ${receipt.status}).`);
  }
  return receipt.status;
}

(async () => {
  const origin = new URL(process.argv[2]);
  assert.equal(origin.protocol, 'https:');
  assert.match(origin.hostname, /^ts-riaklo-docs[a-z\d]+-web\.[a-z\d-]+\.workers\.dev$/);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // A freshly registered site can return 404 until the collector sees it.
    for (let attempt = 1; attempt <= 12; attempt++) {
      const status = await collect(page, origin);
      if (status >= 200 && status < 300) return;
      assert.equal(status, 404, `Cloudflare RUM returned HTTP ${status}`);
      if (attempt < 12) await delay(5000);
    }
    throw new Error('Cloudflare RUM returned HTTP 404 throughout the registration window');
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
