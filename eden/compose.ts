import { spawnSync } from "node:child_process";
import path from "node:path";
import { paths, PROJECT, REPO_ROOT, type Ports } from "./state.ts";

const COMPOSE_FILE = path.join(REPO_ROOT, "eden", "compose.yml");

function composeEnv(ports: Ports) {
  return {
    ...process.env,
    EDEN_REPO: REPO_ROOT,
    EDEN_LIBRARY: paths.library,
    EDEN_WORLD: paths.world,
    EDEN_LIDARR: paths.lidarr,
    EDEN_DOWNLOADS: paths.downloads,
    EDEN_UID: String(process.getuid?.() ?? 1000),
    EDEN_GID: String(process.getgid?.() ?? 1000),
    ...Object.fromEntries(
      Object.entries(ports).map(([name, port]) => [
        `EDEN_PORT_${name.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`,
        String(port),
      ]),
    ),
  };
}

// Docker does not publish ports on internal networks. Only this TCP forwarder
// joins a second network, so the services themselves have no internet route.
function forwarders(ports: Ports, containers: string[]) {
  const services: [string, number, number][] = [
    ["navidrome", ports.navidrome, 4533],
    ["jellyfin", ports.jellyfin, 8096],
    ["koito", ports.koito, 4110],
    ["gotify", ports.gotify, 80],
    ["webhook-sink", ports.webhookSink, 8080],
    ["oidc", ports.oidc, 8080],
    ["feishin", ports.feishin, 9180],
    ["airsonic", ports.airsonic, 80],
    ["world", ports.world, 8080],
    ["prowlarr", ports.prowlarr, 9696],
    ["lidarr", ports.lidarr, 8686],
    ["nzbget", ports.nzbget, 6789],
    ["sabnzbd", ports.sabnzbd, 8080],
    ["qbittorrent", ports.qbittorrent, ports.qbittorrent],
    ["slskd", ports.slskd, 5030],
  ];
  const targets = services.filter(([name]) => containers.includes(name));
  return JSON.stringify({
    services: {
      ports: {
        command: [
          "node",
          "eden/standins/ports.ts",
          ...targets.map(([name, port, inside]) => `${port}:${name}:${inside}`),
        ],
        ports: targets.map(([, port]) => `127.0.0.1:${port}:${port}`),
      },
    },
  });
}

export function compose(ports: Ports, containers: string[], args: string[], capture = false) {
  const result = spawnSync(
    "docker",
    ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, "-f", "-", ...args],
    {
      input: forwarders(ports, containers),
      stdio: capture ? "pipe" : ["pipe", "inherit", "inherit"],
      env: composeEnv(ports),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (result.error) throw new Error(`Docker Compose did not start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`docker compose ${args[0]} failed${capture ? `: ${result.stderr}` : ""}`);
  }
  return capture ? `${result.stdout}${result.stderr}` : "";
}
