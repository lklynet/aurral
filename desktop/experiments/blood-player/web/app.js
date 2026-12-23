import { fullscreen } from "./screen.js";
import { renderer } from "./audio.js";
import { speakers } from "./speakers.js";
import { playback } from "./playback.js";
import { paint, wash } from "./media.js";
import "./api.js";
import { subscribe } from "./realtime.js";
import "./client.js";
import "./devices.js";
import "./desktop.js";
import "./welcome.js";
import "./entry.js";
import "./queue.js";
import "./sections.js";
import "./plugins.js";
import "./system.js";
import "./downloads.js";
import "./folders.js";
import "./admin.js";
import "./appearance.js";
import "./profile.js";
import "./preferences.js";
import { promptFields, copyText, openLink, importHistory, pickFiles } from "./controls.js";
import "./touch.js";
import { connect, navigate, setSettings } from "./routes.js";
const { document, sessionStorage, location, requestAnimationFrame } = globalThis;
let token = sessionStorage.getItem("eden"),
  realtime;
const headers = token ? { Authorization: "Bearer " + token } : {};
const writer =
  sessionStorage.getItem("writer") || "Web " + globalThis.crypto.randomUUID().slice(0, 8);
sessionStorage.setItem("writer", writer);
const dispatch = globalThis.AurralClient.create(
  async (path, method, body) => {
    const r = await fetch("/api" + path, {
      method,
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: path === "/play-queue" && method !== "GET",
    });
    return { status: r.status, data: await r.json().catch(() => null) };
  },
  {
    account: globalThis.AurralShared.account,
    credentials: () =>
      Object.fromEntries(new globalThis.FormData(document.querySelector("#login"))),
    authorize(provider) {
      sessionStorage.setItem("returnTo", location.pathname + location.search);
      location.assign("/api/auth/" + provider + "/login");
    },
    forget() {
      if (!token) return;
      realtime?.close();
      sessionStorage.removeItem("queue");
      sessionStorage.removeItem("eden");
      token = null;
      delete headers.Authorization;
    },
    writer,
    server: location.origin,
    secure: promptFields,
    copy: copyText,
    open: openLink,
    importHistory,
    replaceSession(next) {
      token = next;
      sessionStorage.setItem("eden", token);
      headers.Authorization = "Bearer " + token;
      realtime?.connect();
    },
    async transfer(path, name) {
      if (!name) {
        if (path !== "/backup/restore") throw Error("Unsupported transfer.");
        const [file] = await pickFiles(".zip");
        if (!file) return -1;
        const r = await fetch("/api" + path, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/zip" },
          body: file,
        });
        return r.status;
      }
      const r = await fetch("/api" + path, { headers });
      if (!r.ok) return r.status;
      const href = URL.createObjectURL(await r.blob());
      const a = document.createElement("a");
      a.href = href;
      a.download = name;
      a.click();
      globalThis.setTimeout(() => URL.revokeObjectURL(href), 30000);
      return r.status;
    },
    get light() {
      return globalThis.matchMedia("(prefers-color-scheme: light)").matches;
    },
    palette(colors, mode) {
      const root = document.documentElement;
      root.style.colorScheme = mode;
      root.style.setProperty("--ink", colors.text);
      root.style.setProperty("--hint", colors.textMuted);
      root.style.setProperty("--base", colors.surface);
    },
    get autoplay() {
      try {
        return globalThis.localStorage.getItem("aurral.player.autoplay") !== "false";
      } catch {
        return true;
      }
    },
    set autoplay(v) {
      try {
        globalThis.localStorage.setItem("aurral.player.autoplay", String(v));
      } catch {}
    },
    get leveling() {
      return player.leveling;
    },
    set leveling(enabled) {
      player.leveling = enabled;
    },
  },
);
const audio = document.createElement("audio");
const player = renderer(audio, () => token, receive);
document.body.append(audio);
const media = playback(audio, receive, headers);
const outputs = speakers(
  player.engine,
  (items, label) => devices.outputs(items, label),
  (text) => receive(18, 0, "notice\t" + text),
);
const devices = globalThis.AurralDevices.create({
  writer,
  send: (message) => realtime?.send(message),
  emit: (body) => receive(18, 0, body),
  refresh: outputs.refresh,
  speaker: outputs.choose,
  blocked: () => player.blocked,
  redraw: draw,
  async request(path, body) {
    const result = await fetchPage({ path, body });
    if (!result.ok) throw Error("Couldn’t load queue");
    return result.json();
  },
});
const form = document.querySelector("#login");
form.onsubmit = (e) => {
  e.preventDefault();
  receive(15, 0);
};
form.onkeydown = (e) => {
  e.stopPropagation();
  if (e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    form.requestSubmit();
  }
};
let setupControls;
function validateSetup() {
  if (form.dataset.mode !== "setup") return;
  const { username, password, confirm } = form.elements;
  const short = password.value.length > 0 && password.value.length < 8;
  const mismatch = confirm.value.length > 0 && password.value !== confirm.value;
  const complete =
    !!username.value.trim() && password.value.length >= 8 && password.value === confirm.value;
  password.setAttribute("aria-invalid", String(short));
  confirm.setAttribute("aria-invalid", String(mismatch));
  confirm.style.marginTop = (short ? 63 : 39) + "px";
  receive(16, Number(complete) + Number(short) * 2 + Number(mismatch) * 4);
}
form.oninput = validateSetup;
function mountEntry([mode, width, top, value = ""]) {
  const path = mode === "folder" || mode === "browse";
  if (mode !== form.dataset.mode || (mode === "browse" && value !== form.dataset.value)) {
    if (form.dataset.mode === "setup" && path) setupControls = Array.from(form.children);
    if (!path && mode !== "setup") setupControls = undefined;
    form.replaceChildren();
    form.dataset.mode = mode;
    form.dataset.value = value;
    form.hidden = !mode;
    if (!mode) return;
    const fields = {
      login: [
        ["username", "Username", "username"],
        ["password", "Password", "current-password"],
      ],
      setup: [
        ["username", "Username", "off", "admin"],
        ["password", "Password", "new-password"],
        ["confirm", "Confirm password", "new-password"],
      ],
      welcome: [["email", "Email address", "email"]],
      verify: [["code", "Verification code", "one-time-code"]],
      handle: [["handle", "Handle", "off"]],
      linked: [["username", "Username on this server", "off", value]],
      folder: [["folder", "Library folder", "off", value]],
      browse: [["folder", "Enter or choose a folder.", "off", value]],
    };
    if (mode === "setup" && setupControls) {
      form.append(...setupControls);
      setupControls = undefined;
      globalThis.queueMicrotask(validateSetup);
    } else
      for (const [name, placeholder, autocomplete, initial] of fields[mode]) {
        const input = document.createElement("input");
        input.type = ["password", "confirm"].includes(name)
          ? "password"
          : name === "email"
            ? "email"
            : "text";
        input.name = name;
        input.placeholder = placeholder;
        input.value = initial || "";
        if (name === "code") {
          input.inputMode = "numeric";
          input.maxLength = 6;
        }
        input.setAttribute("aria-label", placeholder);
        input.autocomplete = autocomplete;
        input.spellcheck = false;
        input.autocapitalize = "none";
        form.append(input);
      }
    document.title = mode === "login" ? "Sign in · Aurral" : "Setup · Aurral";
  }
  form.style.width = width + "px";
  form.style.top = top + "px";
}
let lead = 0,
  playingCover = 0;
globalThis.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
  if (ui) receive(13, 0);
});
let ui,
  send,
  buffer,
  scheduled = false,
  pending;
const capacity = 4 * 1024 * 1024;
const encoder = new TextEncoder(),
  decoder = new TextDecoder();
// Blood 0.0.20's browser host drops pointer modifiers and secondary clicks.
export function pointerMods(event) {
  return (
    Number(event.metaKey) |
    (Number(event.shiftKey) << 1) |
    (Number(event.altKey) << 2) |
    (Number(event.ctrlKey) << 3) |
    (Number(event.button === 2) << 16)
  );
}
function draw() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    send();
  });
}
function receive(event, value, body = "") {
  if (ui.dead) return;
  const bytes = encoder.encode(body);
  const { e, handle } = ui;
  const ptr = bytes.length ? e.blood_alloc(bytes.length, 16) : buffer;
  try {
    if (bytes.length) new Uint8Array(e.memory.buffer, ptr, bytes.length).set(bytes);
    e.au_receive(handle, event, value, ptr, bytes.length);
  } finally {
    if (bytes.length) e.blood_free(ptr, bytes.length);
  }
  draw();
}
async function fetchPage(target, signal) {
  if (typeof target === "string") return fetch("/api" + target, { headers, signal });
  return fetch("/api" + target.path, {
    headers: { ...headers, "Content-Type": "application/json" },
    signal,
    method: "POST",
    body: JSON.stringify(target.body),
  });
}
async function aux(args) {
  const pages = globalThis.AurralPages;
  const response = await fetchPage(pages.request(args));
  if (!response.ok) throw Error("Request failed");
  receive(8, 0, pages.present(args, await response.json()));
}
async function load(args) {
  navigate(args);
  media.syncTitle();
  args.pop();
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  try {
    if (args[5]) await new Promise((resolve) => setTimeout(resolve, 180));
    if (controller.signal.aborted) return;
    const page = globalThis.AurralPages;
    const path = page.request(args);
    if (!path) {
      receive(1, 0, "0\tlist");
      return;
    }
    const r = await fetchPage(path, controller.signal);
    if (r.status === 401) {
      sessionStorage.removeItem("queue");
      sessionStorage.removeItem("eden");
      location.reload();
    }
    if (!r.ok) throw Error("Request failed");
    const result = page.present(args, await r.json());
    if (controller === pending) receive(1, 0, result);
  } catch {
    if (!controller.signal.aborted) receive(1, 0, "error");
  }
}
async function favorite([liked, key]) {
  const id = encodeURIComponent(key).replaceAll("%3A", ":");
  const r = await fetch("/api/library/favorites", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [id], starred: liked === "false" }),
  });
  receive(4, Number(r.ok));
}
async function write(args) {
  const { path, body, confirm, method = "POST" } = globalThis.AurralPages.write(args.join("\t"));
  const r = await fetch("/api" + path, {
    method,
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (path.startsWith("/play-events")) return;
  if (!r.ok) {
    receive(5, 0);
    return;
  }
  if (confirm) await waitForChange(confirm);
  if (path === "/playlists/static-playlists") {
    const { queued, playlistId } = await r.json();
    if (queued && playlistId) await waitForPlaylist(playlistId);
  }
  receive(5, 1);
}
async function waitForChange(change) {
  for (const delay of [100, 200, 400, 800, 1600, 3200]) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    const r = await fetchPage(change.path);
    if (r.ok && globalThis.AurralPages.confirmed(change, await r.json())) return;
  }
  throw Error("Playlist change unconfirmed");
}
async function waitForPlaylist(id) {
  for (const delay of [100, 200, 400, 800, 1600]) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    const r = await fetch("/api/playlists/status", { headers });
    if (!r.ok) continue;
    if ((await r.json()).staticPlaylists.some((p) => p.id === id)) return;
  }
  throw Error("Playlist creation unconfirmed");
}
globalThis.addEventListener("pagehide", () => {
  const data = sessionStorage.getItem("queue");
  if (!data || !audio.currentSrc || audio.paused) return;
  const newline = data.indexOf("\n");
  if (newline < 0) return;
  const fields = data.slice(0, newline).split("\t");
  const path = data.split("\n")[Number(fields[0]) + 1]?.split("\t")[10];
  if (!path || new URL(audio.currentSrc).pathname !== "/api" + path) return;
  fields[2] = String(Math.round(player.engine.getPosition() * 1000));
  sessionStorage.setItem("queue", fields.join("\t") + data.slice(newline));
});
async function logout() {
  media.update(["clear"]);
  realtime?.close();
  player.engine.unload();
  sessionStorage.removeItem("writer");
  sessionStorage.removeItem("queue");
  sessionStorage.removeItem("eden");
  try {
    await fetch("/api/auth/logout", { method: "POST", headers });
  } finally {
    location.replace("/");
  }
}
function handleCommand([name, ...args]) {
  if (name === "client") void dispatch(args.join("\t")).then((reply) => receive(10, 0, reply));
  if (name === "settings") setSettings(args[0]);
  if (name === "entry") mountEntry(args);
  if (name === "external") openLink(args[0]);
  if (name === "debounce") globalThis.setTimeout(draw, 301);
  if (name === "wake") globalThis.setTimeout(draw, 8001);
  if (name === "copy") void copyText(args[0]).catch(() => {});
  if (name === "accent") playingCover = Number(args[0]);
  if (name === "tint") lead = Number(args[0]);
  if (name === "media") media.update(args);
  if (name === "logout") void logout();
  if (name === "report") void write(args).catch(() => {});
  if (name === "write") void write(args).catch(() => receive(5, 0));
  if (name === "aux") void aux(args).catch(() => receive(8, 0, "error"));
  if (name === "load") void load(args);
  if (name === "star") void favorite(args).catch(() => receive(4, 0));
  if (name === "play") player.start(args);
  if (name === "control") player.control(args);
  if (name === "audio") player.options(args);
  if (name === "screen") screen.change(args);
}
const stage = document.querySelector("#stage");
const reduced = globalThis.matchMedia("(prefers-reduced-motion: reduce)");
const screen = fullscreen(
  player.engine,
  stage,
  (message) => receive(18, 0, message),
  draw,
  reduced,
);
let stageTimer,
  lastTick = 0;
function paintStage() {
  globalThis.clearTimeout(stageTimer);
  if (ui.dead) return;
  const { e, handle } = ui;
  const now = performance.now();
  const step = lastTick && !reduced.matches ? Math.min(0.1, (now - lastTick) / 1000) : 0;
  const status = e.au_scene(
    handle,
    step,
    Math.round(player.engine.getPosition() * 1000),
    buffer,
    256000,
  );
  stage.hidden = !status;
  lastTick = status === 2 ? now : 0;
  if (!status) return;
  if (status >= 3) {
    screen.paint(status - 3);
    if (!reduced.matches) stageTimer = globalThis.setTimeout(paintStage, 1000 / 30);
    return;
  }
  // The host resizes all canvases to device pixels. This one is a fixed-resolution texture.
  if (stage.width !== 320 || stage.height !== 200) {
    stage.width = 320;
    stage.height = 200;
  }
  const bytes = new Uint8ClampedArray(e.memory.buffer, buffer, 256000);
  stage.getContext("2d").putImageData(new globalThis.ImageData(bytes, 320, 200), 0, 0);
  if (status === 2 && !reduced.matches) stageTimer = globalThis.setTimeout(paintStage, 1000 / 30);
}
export function afterFrame(window, frame, redraw) {
  ui = window;
  send = redraw;
  paint(frame, headers, draw);
  if (playingCover) {
    const sample = wash(playingCover);
    if (sample) {
      receive(12, playingCover, sample.split("\t")[2]);
      playingCover = 0;
    }
  }
  if (lead) {
    const rgb = wash(lead);
    if (rgb) {
      receive(9, lead, String(rgb));
      lead = 0;
    }
  }
  const { e, handle } = ui;
  if (!buffer) {
    buffer = e.blood_alloc(capacity, 16);
    const saved = sessionStorage.getItem("queue");
    if (saved) receive(7, 0, saved);
    connect(receive);
    if (globalThis.signInFailure) receive(15, 1);
    screen.start();
    void outputs.start();
    globalThis.setInterval(() => {
      if (!ui.dead) devices.tick();
    }, 200);
    realtime = subscribe(
      () => token,
      (event) => {
        if (event.type === "connected") devices.connected();
        if (event.type === "disconnected") devices.disconnected();
        if (event.channel === "player-connect") devices.receive(event);
        if (
          event.type === "reconnected" ||
          (event.type === "play_queue_changed" && event.changedBy !== writer)
        )
          receive(14, 0);
      },
    );
  }
  for (const input of document.querySelectorAll("#access input"))
    input.placeholder = input.ariaLabel;
  paintStage();
  const length = e.au_command(
    handle,
    BigInt(Math.floor(performance.now() * 1e6)),
    buffer,
    capacity,
  );
  if (!length) return;
  const cmd = decoder.decode(new Uint8Array(e.memory.buffer, buffer, length));
  if (cmd.startsWith("store\t")) {
    const snapshot = cmd.slice(6);
    sessionStorage.setItem("queue", snapshot);
    devices.update(snapshot);
  } else if (cmd.startsWith("device\t")) devices.command(cmd.slice(7));
  else handleCommand(cmd.split("\t"));
  draw();
}
