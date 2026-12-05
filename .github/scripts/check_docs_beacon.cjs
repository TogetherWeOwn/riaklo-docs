const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require(process.env.DOCS_PLAYWRIGHT || '../../web/node_modules/playwright');

(async () => {
  const origin = new URL(process.argv[2]);
  assert.equal(origin.protocol, 'https:');
  assert.match(origin.hostname, /^ts-riaklo-docs[a-z\d]+-web\.[a-z\d-]+\.workers\.dev$/);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // A freshly registered site can fail CORS until the collector sees it.
    for (let attempt = 1; attempt <= 18; attempt++) {
      const [beacon, response] = await Promise.all([
        page.waitForRequest((request) =>
          request.url() === 'https://cloudflareinsights.com/cdn-cgi/rum' && request.method() === 'POST'
        ),
        page.goto(origin.href, { waitUntil: 'load' })
      ]);
      assert.ok(response?.ok(), 'The test page must load');
      assert.equal(response.headers()['referrer-policy'], 'strict-origin');
      const receipt = await beacon.response();
      if (receipt?.ok()) {
        console.log(`Cloudflare accepted the browser's RUM beacon (HTTP ${receipt.status()}).`);
        return;
      }
      if (attempt < 18) await delay(5000);
    }
    throw new Error('Cloudflare did not accept the browser beacon during registration propagation');
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
