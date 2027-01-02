const releases = "https://github.com/lklynet/aurral/releases";
const api = "https://api.github.com/repos/lklynet/aurral/releases";
const primary = document.getElementById("primary");
const send = document.getElementById("send");
const build = document.getElementById("build");
const releaseLink = document.getElementById("release");
const compose = document.querySelector("[data-compose]");
const install = document.querySelector("[data-install]");
const copies = document.querySelectorAll(".copy");
const systems = document.querySelectorAll(".systems button");
const channels = document.querySelectorAll("[data-channel]");
const options = document.querySelector(".options");

function detectSystem() {
  const platform = navigator.userAgentData?.platform || navigator.platform;
  const agent = navigator.userAgent;
  if (
    /Android|iPhone|iPad|iPod/i.test(agent) ||
    (/Mac/i.test(platform) && navigator.maxTouchPoints > 1)
  )
    return "mobile";
  if (/Mac/i.test(platform)) return "macos";
  if (/Win/i.test(platform)) return "windows";
  if (/Linux/i.test(platform) && !agent.includes("CrOS")) return "linux";
  return null;
}

const device = detectSystem();
if (device) {
  if (device === "mobile") {
    primary.hidden = true;
    send.hidden = false;
    document.getElementById("try").hidden = false;
    document.getElementById("have").hidden = false;
    build.textContent = "Free for macOS, Windows and Linux";
    document.querySelector(".getpage p").textContent =
      "Aurral installs on your computer. Send yourself the link and set it up there.";
  } else {
    const icon = document.querySelector(`.systems [aria-controls="${device}"] svg`);
    const armLinux =
      device === "linux" && /arm64|aarch64/i.test(navigator.platform + " " + navigator.userAgent);
    const installer = document
      .getElementById(device)
      .querySelector(armLinux ? '[data-primary][data-cpu="ARM64"]' : "[data-primary]");
    primary.textContent = "Download for " + installer.dataset.primary;
    primary.dataset.asset = installer.dataset.asset;
    primary.dataset.cpu = installer.dataset.cpu;
    primary.dataset.format = installer.querySelector("strong").textContent.trim();
    primary.prepend(icon.cloneNode(true));
  }
}

send.addEventListener("click", async () => {
  const url = "https://aurral.org/download";
  const label = send.querySelector("span");
  try {
    await navigator.share({ title: "Get Aurral", url });
    return;
  } catch (error) {
    if (error.name === "AbortError") return;
  }
  // Browsers without a share menu land here too.
  try {
    await navigator.clipboard.writeText(url);
    label.textContent = "Link copied";
  } catch {
    label.textContent = "Open aurral.org/download";
  }
});

function selectSystem(id) {
  for (const button of systems) {
    const panel = document.getElementById(button.getAttribute("aria-controls"));
    button.setAttribute("aria-pressed", String(panel.id === id));
    panel.hidden = panel.id !== id;
  }
  document.querySelector(".heading .toggle").hidden = id === "mobile";
  document.querySelector(".version").hidden = id === "mobile";
}
function openSystem() {
  const id = location.hash.slice(1);
  const linked = Array.from(systems).some((button) => button.getAttribute("aria-controls") === id);
  selectSystem(linked ? id : device || "macos");
  if (linked) options.scrollIntoView();
}
for (const button of systems) {
  button.addEventListener("click", () => {
    const id = button.getAttribute("aria-controls");
    history.replaceState(null, "", "#" + id);
    selectSystem(id);
  });
}
window.addEventListener("hashchange", openSystem);
openSystem();

function nightlyRelease(list) {
  return (
    list.find((r) => !r.draft && r.prerelease && /-nightly\.\d{8}\.\d+$/.test(r.tag_name)) ??
    list.find((r) => !r.draft && r.tag_name === "nightly")
  );
}

async function loadRelease(channel) {
  const nightly = channel === "nightly";
  const key = nightly ? "aurral:download-nightly:v2" : "aurral:download-stable:v1";
  try {
    const cached = JSON.parse(sessionStorage.getItem(key));
    if (cached && Date.now() - cached.at < 600000) return cached.data;
  } catch {}
  const response = await fetch(api + (nightly ? "?per_page=20" : "/latest"));
  if (!response.ok) return null;
  const data = await response.json();
  const release = nightly ? nightlyRelease(data) : data;
  if (release) {
    try {
      sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), data: release }));
    } catch {}
  }
  return release;
}

let channel;
const cache = new Map();
function showRelease(release) {
  const nightly = channel === "nightly";
  releaseLink.href = release?.html_url || (nightly ? releases : releases + "/latest");
  releaseLink.textContent =
    release?.tag_name || (nightly ? "Nightly builds" : "Latest stable release");
  for (const link of document.querySelectorAll("[data-asset]")) {
    const asset = release?.assets?.find((file) => file.name.endsWith("-" + link.dataset.asset));
    link.href = asset?.browser_download_url || releaseLink.href;
  }
  showInstall(release);
}

function showInstall(release) {
  const nightly = channel === "nightly";
  const version = release?.tag_name.slice(1) ?? "<nightly version>";
  install.textContent = install.textContent.replace(
    /\| .*/,
    nightly ? `| AURRAL_VERSION=${version} sh` : "| sh",
  );
  // npm only has stable versions.
  document.getElementById("npx").hidden = nightly;
}

// Releases before 3.6.0 have no server.
function showServerTab(release) {
  const tab = document.querySelector('[aria-controls="server"]');
  tab.hidden = release && !release.assets.some((file) => file.name.startsWith("aurral-server-"));
  if (tab.hidden && tab.getAttribute("aria-pressed") === "true") selectSystem(device || "macos");
}

function selectChannel(value) {
  channel = value;
  const nightly = value === "nightly";
  for (const button of channels)
    button.setAttribute("aria-pressed", String(button.dataset.channel === value));
  compose.textContent = compose.textContent.replace(
    /aurral:(latest|nightly)/,
    "aurral:" + (nightly ? "nightly" : "latest"),
  );
  for (const copy of copies) copy.textContent = "Copy";
  if (primary.dataset.asset) {
    build.textContent = [
      primary.dataset.cpu,
      nightly ? "Nightly" : "Stable",
      primary.dataset.format,
    ].join(" · ");
  }
  showRelease(null);
  if (!cache.has(value))
    cache.set(
      value,
      loadRelease(value).catch(() => null),
    );
  cache.get(value).then((release) => {
    if (channel === value) {
      showRelease(release);
      showServerTab(release);
    }
    if (!release) cache.delete(value);
  });
}
for (const button of channels) {
  button.addEventListener("click", () => {
    const url = new URL(location.href);
    url.searchParams.set("channel", button.dataset.channel);
    history.replaceState(null, "", url);
    selectChannel(button.dataset.channel);
  });
}
selectChannel(
  new URLSearchParams(location.search).get("channel") === "nightly" ? "nightly" : "stable",
);

for (const copy of copies) {
  let reset;
  copy.hidden = !navigator.clipboard;
  copy.addEventListener("click", async () => {
    clearTimeout(reset);
    try {
      const code = copy.closest("section").querySelector("code");
      await navigator.clipboard.writeText(code.textContent);
      copy.textContent = "Copied";
    } catch {
      copy.textContent = "Select and copy manually";
    }
    reset = setTimeout(() => {
      copy.textContent = "Copy";
    }, 2000);
  });
}
