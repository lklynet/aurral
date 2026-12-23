// A single-use journey. Refuse to create an account outside an empty Eden run.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
const { chromium } = createRequire(new URL("../../../../package.json", import.meta.url))(
  "playwright",
);
const port = Number(process.env.EDEN_PORT);
const run = process.env.EDEN_RUN_ID;
assert.ok(Number.isInteger(port) && port > 0 && port < 65536 && /^[\da-f-]{36}$/.test(run));
const base = "http://127.0.0.1:" + port;
const library = resolve(".eden-tests", run, "library");
const read = (path) => fetch(base + "/api" + path).then((r) => r.json());
assert.equal((await read("/health/bootstrap")).onboardingRequired, true);
assert.equal((await read("/filesystem/browse")).suggestedDownloadFolder, library);
const browser = await chromium.launch({ args: ["--disable-gpu", "--mute-audio"] });
const password = "Aa7!" + randomUUID(),
  username = "blood" + randomUUID().slice(0, 7);
const errors = [];
try {
  for (const width of [390, 1280]) {
    const p = await browser.newPage({
      viewport: { width, height: 820 },
      serviceWorkers: "block",
      hasTouch: width === 390,
      colorScheme: "dark",
    });
    p.setDefaultTimeout(10000);
    p.on("pageerror", (e) => errors.push(e.message));
    const button = (name) => p.getByRole("button", { name, exact: true }).first();
    const tap = async (name) => {
      const box = await button(name).boundingBox();
      assert.ok(box, name);
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      if (width === 390) await p.touchscreen.tap(x, y);
      else await p.mouse.click(x, y);
    };
    await p.goto(base + "/");
    await tap("Local account only");
    const user = p.locator("[name=username]"),
      first = p.locator("[name=password]"),
      second = p.locator("[name=confirm]");
    assert.equal(await user.inputValue(), "admin");
    await user.fill(username);
    await first.fill("short");
    assert.equal(await first.getAttribute("aria-invalid"), "true");
    await first.fill(password);
    await second.fill("wrong");
    assert.equal(await second.getAttribute("aria-invalid"), "true");
    assert.equal(await button("Continue").count(), 0);
    await second.fill(password);
    await tap("Continue");
    const path = p.locator("[name=folder]");
    await button("Browse folders").waitFor();
    assert.equal(await path.inputValue(), library);
    await tap("Browse folders");
    await tap("Cancel");
    await button("Browse folders").waitFor();
    assert.equal(await path.inputValue(), library);
    await tap("Back");
    assert.equal(await user.inputValue(), username);
    assert.ok((await first.inputValue()) === password);
    await tap("Continue");
    await button("Browse folders").waitFor();
    assert.equal(await path.inputValue(), library);
    if (width === 390) {
      assert.equal((await read("/health/bootstrap")).onboardingRequired, true);
      await p.close();
      continue;
    }
    const complete = p.waitForResponse((r) => r.url().endsWith("/api/onboarding/complete"));
    await tap("Continue");
    assert.ok((await complete).ok());
    await p.waitForURL(base + "/welcome");
    assert.equal(await p.locator("#login input").count(), 0);
    await button("Radiohead").waitFor();
    await tap("Bring your own history");
    await tap("Spotify");
    await button("Choose files").waitFor();
    await tap("Back to services");
    await tap("Back to artists");
    await tap("Radiohead");
    await button("Continue").waitFor();
    const feedback = p.waitForResponse((r) => r.url().endsWith("/api/discover/feedback/artists"));
    await tap("Continue");
    const result = await feedback;
    assert.ok(result.ok());
    assert.deepEqual(
      result
        .request()
        .postDataJSON()
        .artists.map((a) => a.name),
      ["Radiohead"],
    );
    await p.waitForURL(base + "/");
    await button("Discover").waitFor();
    const loggedIn = await p.evaluate(async () => {
      const headers = { Authorization: "Bearer " + globalThis.sessionStorage.getItem("eden") };
      const { user } = await fetch("/api/health/bootstrap", { headers }).then((r) => r.json());
      const result = await fetch("/api/auth/logout", { method: "POST", headers });
      return { name: user.username, admin: user.permissions.accessSettings, logout: result.ok };
    });
    assert.deepEqual(loggedIn, { name: username, admin: true, logout: true });
    await p.close();
  }
  assert.deepEqual(errors, []);
  console.log(
    "Passed first-run setup, validation, folder selection, history sources, artist picks and sign-out",
  );
} finally {
  await browser.close();
}
