// Use the proxy on Eden's configured web port so the OIDC redirect returns here.
import { createRequire } from "node:module";
import assert from "node:assert/strict";
const { chromium } = createRequire(new URL("../../../../package.json", import.meta.url))(
  "playwright",
);
const port = Number(process.env.EDEN_PORT);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const origin = "http://127.0.0.1:" + port;
const browser = await chromium.launch({ args: ["--disable-gpu", "--mute-audio"] });
try {
  for (const width of [1280, 390]) {
    const p = await browser.newPage({
      viewport: { width, height: 820 },
      hasTouch: width < 740,
      serviceWorkers: "block",
    });
    const calls = [],
      errors = [];
    p.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (path.startsWith("/api/")) calls.push(path);
    });
    if (process.env.DEBUG_EDEN)
      p.on("response", (r) => console.log(r.status(), new URL(r.url()).pathname));
    p.on("pageerror", (e) => errors.push(e.message));
    p.setDefaultTimeout(10000);
    async function tap(name) {
      const el = p.getByRole("button", { name, exact: true }).first();
      await el.waitFor();
      const b = await el.boundingBox();
      assert.ok(b);
      const x = b.x + b.width / 2,
        y = b.y + b.height / 2;
      if (width < 740) await p.touchscreen.tap(x, y);
      else await p.mouse.click(x, y);
    }
    const target = origin + "/library/tracks?q=airbag";
    try {
      await p.goto(target);
      await tap("Log in with a local account");
      assert.deepEqual(calls, ["/api/health/bootstrap"]);
      await p.locator("#login").waitFor();
      await tap("Back");
      await tap("Sign in with SSO");
      await p.getByRole("link", { name: width > 740 ? "Ada" : "Grace", exact: true }).click();
      await p.waitForURL(target);
      await p.getByRole("button", { name: "Airbag", exact: true }).first().waitFor();
      assert.ok(calls.includes("/api/auth/oidc/exchange"));
      assert.ok(!p.url().includes("#code"));
      assert.equal(await p.locator("#login input").count(), 0);
      await tap("Account");
      await tap("Settings");
      if (width < 740) await p.getByRole("button", { name: "Profile", exact: true }).waitFor();
      else await p.getByRole("button", { name: "Devices", exact: true }).waitFor();
      assert.equal(
        await p.getByRole("button", { name: "Users", exact: true }).count(),
        Number(width > 740),
      );
      assert.deepEqual(errors, []);
    } finally {
      const token = await p
        .evaluate(() => globalThis.sessionStorage.getItem("eden"))
        .catch(() => null);
      if (token)
        await fetch(origin + "/api/auth/logout", {
          method: "POST",
          headers: { Authorization: "Bearer " + token },
        });
      await p.close();
    }
  }
  console.log("SSO callback, protected deep link, desktop admin and phone listener passed");
} finally {
  await browser.close();
}
