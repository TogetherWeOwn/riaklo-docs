const assert = require('node:assert/strict');
const { chromium } = require(process.env.DOCS_PLAYWRIGHT || '../../web/node_modules/playwright');

(async () => {
  const origin = new URL(process.argv[2]);
  assert.equal(origin.protocol, 'https:');
  assert.match(origin.hostname, /^ts-riaklo-docs[a-z\d]+-web\.[a-z\d-]+\.workers\.dev$/);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const [beacon] = await Promise.all([
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return ['cloudflareinsights.com', origin.hostname].includes(url.hostname)
          && url.pathname === '/cdn-cgi/rum' && response.request().method() === 'POST'
          && response.ok();
      }),
      page.goto(origin.href, { waitUntil: 'load' })
        .then(() => page.goto(new URL('/support', origin).href))
    ]);
    console.log(`Cloudflare accepted the browser's RUM beacon (HTTP ${beacon.status()}).`);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
