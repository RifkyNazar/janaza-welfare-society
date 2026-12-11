// Uses a local Next build with test VAPID keys and intercepts subscription writes.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.JWS_PLAYWRIGHT_MODULE || "playwright");
const origin = new URL(process.env.JWS_QA_BASE_URL || "http://localhost:3177").origin;
assert.match(origin, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/);

const browser = await chromium.launch({
  executablePath: process.env.JWS_CHROMIUM_EXE,
  headless: true,
  args: ["--disable-background-networking"],
});

try {
  const manifest = await fetch(origin + "/manifest.webmanifest").then((response) => response.json());
  assert.equal(manifest.display, "standalone");
  for (const { src } of manifest.icons) {
    assert.match((await fetch(origin + src)).headers.get("content-type"), /^image\/png/);
  }
  assert.equal((await fetch(origin + "/api/maintenance/push", { method: "POST" })).status, 401);
  const redirect = await fetch(origin + "/admin/service-requests/1", { redirect: "manual" });
  assert.match(redirect.headers.get("location"), /\/admin\/login$/);
  for (const [mode, width] of [["granted", 1366], ["denied", 390], ["unsupported", 360], ["ios", 390]]) {
    const context = await browser.newContext({ viewport: { width, height: 800 } });
    try {
      let saves = 0;
      let scheduledRequests = 0;
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === "/api/push-subscriptions" && url.search === "?mode=customer") {
          if (route.request().method() === "POST") saves++;
          else if (route.request().method() !== "DELETE") scheduledRequests++;
          return route.fulfill({ json: { enabled: route.request().method() === "POST", id: "qa-customer-browser-device" } });
        }
        return route.continue();
      });
      await context.addInitScript((mode) => {
        window.pushQaCalls = 0;
        if (mode === "unsupported") delete window.PushManager;
        if (mode === "ios") Object.defineProperty(navigator, "userAgent", { value: "iPhone" });
        Notification.requestPermission = async () => {
          window.pushQaCalls++;
          return mode;
        };
        if (window.PushManager) {
          let subscription = null;
          PushManager.prototype.getSubscription = async () => subscription;
          PushManager.prototype.subscribe = async () => {
            subscription = {
              toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/qa-simulated" }),
              unsubscribe: async () => { subscription = null; },
            };
            return subscription;
          };
        }
      }, mode);
      const page = await context.newPage();
      const navigations = [];
      page.on("request", (request) => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations.push(request.url());
      });
      await page.goto(origin + "/request-service", { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Janazah Services" }).click();
      await page.getByRole("checkbox").first().check();
      await page.getByRole("button", { name: "Submit Request" }).waitFor();
      const enable = page.getByRole("button", { name: "Enable Notifications" });
      await enable.waitFor();
      assert.equal(await page.evaluate(() => window.pushQaCalls), 0);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (mode === "granted") {
        await enable.click();
        await page.getByText("Notifications are enabled for this request.").waitFor();
        assert.equal(await page.locator('[name="pushDeviceId"]').inputValue(), "qa-customer-browser-device");
        assert.deepEqual(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations())
          .map((registration) => [new URL(registration.scope).pathname, registration.active.state])), [["/request-service", "activated"]]);
        await page.getByRole("button", { name: "Disable Notifications" }).click();
        await enable.waitFor();
        assert.equal(await page.locator('[name="pushDeviceId"]').inputValue(), "");
        assert.equal(saves, 1);
      } else if (mode === "denied") {
        await enable.click();
        await page.getByText("Notification permission was denied.", { exact: false }).waitFor();
        assert.equal(await page.getByRole("button", { name: "Submit Request" }).isEnabled(), true);
      } else {
        await page.getByText(mode === "ios" ? "Add to Home Screen" : "This browser does not support notifications.", { exact: false }).waitFor();
        assert.equal(await enable.isEnabled(), false);
        assert.equal(await page.getByRole("button", { name: "Submit Request" }).isEnabled(), true);
      }
      await page.waitForTimeout(1000);
      assert.equal(scheduledRequests, 0);
      assert.deepEqual(navigations, [origin + "/request-service"]);
      if (mode !== "granted") assert.equal(saves, 0);
      console.log(`PASS: ${mode}, viewport ${width}px, no automatic prompt, no polling or reloads`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
