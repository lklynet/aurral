// Exercise real writes only on an account created for this run in the disposable lab.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
const { chromium } = createRequire(new URL("../../../../package.json", import.meta.url))(
  "playwright",
);
const port = Number(process.env.EDEN_PORT);
if (!Number.isInteger(port) || port <= 0 || port > 65535)
  throw Error("Use a disposable loopback Eden proxy");
const base = "http://127.0.0.1:" + port;
const api = async (path, token, method = "GET", body) => {
  const r = await fetch(base + "/api" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  });
  assert.ok(r.ok, path + " " + r.status);
  return r.status === 204 ? null : await r.json();
};
export async function journey(run, grants = {}) {
  const admin = (await api("/auth/login", null, "POST", { username: "test", password: "password" }))
    .token;
  const username = "blood" + randomUUID().slice(0, 8);
  const password = "Aa7!" + randomUUID();
  let id, browser;
  const button = (p, name) => p.getByRole("button", { name, exact: true }).first();
  async function tap(p, name) {
    const target = button(p, name);
    await target.waitFor();
    const box = await target.boundingBox();
    assert.ok(box, name);
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2;
    if (p.viewportSize().width < 740) await p.touchscreen.tap(x, y);
    else await p.mouse.click(x, y);
  }
  async function location(p, name) {
    await p.waitForURL((u) => u.searchParams.get("settings") === name);
  }
  try {
    const { user } = await api("/health/bootstrap", admin);
    const permissions = Object.fromEntries(
      Object.keys(user.permissions).map((key) => [key, false]),
    );
    const created = await api("/users", admin, "POST", {
      username,
      password,
      permissions: { ...permissions, ...grants },
    });
    assert.equal(created.username, username);
    id = created.id;
    const { token } = await api("/auth/login", null, "POST", { username, password });
    browser = await chromium.launch({ args: ["--disable-gpu", "--mute-audio"] });
    const errors = [];
    for (const width of [1280, 390]) {
      const p = await browser.newPage({
        viewport: { width, height: 820 },
        hasTouch: width < 740,
        colorScheme: "dark",
        serviceWorkers: "block",
      });
      p.on("pageerror", (e) => errors.push(e.message));
      p.setDefaultTimeout(8500);
      await p.addInitScript((value) => {
        if (!globalThis.sessionStorage.getItem("eden"))
          globalThis.sessionStorage.setItem("eden", value);
      }, token);
      await run({ p, width, base, token, button, tap, api, location, username });
      await p.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    if (id) await api("/users/" + id, admin, "DELETE");
    await api("/auth/logout", admin, "POST");
  }
}
