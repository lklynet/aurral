import assert from "node:assert/strict";
import { journey } from "./journey.mjs";
await journey(async ({ p, width, base, token, button, tap, api, location }) => {
  await p.goto(base + "/library/tracks?settings=users");
  await location(p, "profile");
  await button(p, "Devices").waitFor();
  assert.equal(await button(p, "Users").count(), 0);
  assert.equal(await button(p, "System").count(), 0);
  await tap(p, "Devices");
  await location(p, "profile/devices");
  if (width < 740) await tap(p, "Back");
  else await tap(p, "Profile");
  await location(p, "profile");
  await button(p, "Devices").waitFor();
  if (width < 740) await tap(p, "Back");
  const search = p.getByRole("textbox", { name: "Search settings" });
  await search.fill("volume");
  await tap(p, "Playback");
  await location(p, "listening");
  await searchIfVisible(p);
  await tap(p, "Volume leveling");
  await p.waitForFunction(
    () => globalThis.localStorage.getItem("aurral.player.leveling") === "false",
  );
  await tap(p, "Blocklist");
  await location(p, "listening/blocklist");
  await button(p, "Search").waitFor();
  if (width < 740) {
    await tap(p, "Back");
    await location(p, "listening");
    await tap(p, "Back");
  }
  await tap(p, "Appearance");
  await button(p, "Dracula").waitFor();
  const next = p.waitForResponse(
    (r) => r.url().endsWith("/api/users/me/theme") && r.request().method() === "PUT",
  );
  await tap(p, width === 1280 ? "Light" : "Dark");
  assert.ok((await next).ok());
  await p.waitForFunction(
    (mode) => globalThis.document.documentElement.style.colorScheme === mode,
    width === 1280 ? "light" : "dark",
  );
  const change = p.waitForResponse(
    (r) => r.url().endsWith("/api/users/me/theme") && r.request().method() === "PUT",
  );
  await tap(p, width === 1280 ? "Nord" : "Dracula");
  assert.ok((await change).ok());
  const { theme } = await api("/users/me/theme", token);
  assert.equal(theme.appearance, width === 1280 ? "light" : "dark");
  assert.equal(theme.themeId, width === 1280 ? "nord" : "dracula");
  await p.reload();
  await button(p, "Immersive mode").waitFor();
  await tap(p, "Close settings");
  await button(p, "Shuffle all").waitFor();
  assert.equal(await button(p, "Flows").count(), 0);
  assert.equal(await button(p, "Playlists").count(), 0);
  await tap(p, "Account");
  await tap(p, "Settings");
  if (width < 740) await tap(p, "Profile");
  await tap(p, "Password");
  await tap(p, "Change password");
  await p.locator("dialog").waitFor();
  assert.equal(await p.locator("dialog input[type=password]").count(), 3);
  await p.locator("dialog button[type=button]").click();
  await p.locator("dialog").waitFor({ state: "hidden" });
});
console.log(
  "Restricted account, search, device list, playback preferences, themes, password dialog and phone navigation passed",
);
async function searchIfVisible(p) {
  const input = p.getByRole("textbox", { name: "Search settings" });
  if (await input.isVisible()) assert.equal(await input.inputValue(), "");
}
