/**
 * This oracle owns private IP/hostname classification and public URL gating in
 * `lib/publicUrl.ts`.
 *
 * ```ts
 * isPrivateHostname("localhost.")            // → true (trailing DNS root dot blocked)
 * isPublicUrl("http://foo.localhost./admin") // → false
 * isPublicUrl("https://8.8.8.8/api")         // → true
 * isPrivateAddress("::ffff:8.8.8.8")         // → true (IPv4-mapped IPv6 blocked)
 * ```
 *
 * Why did `http://localhost./admin` pass `isPublicUrl`? `isPrivateHostname`
 * matched `localhost`, `.localhost`, `.local`, and `.home.arpa` without
 * stripping a single trailing DNS root dot.
 *
 * For every hostname and URL, `isPrivateHostname` strips brackets, lowercases,
 * strips one trailing root dot, and classifies empty strings, `localhost`,
 * `*.localhost`, `*.local`, `*.home.arpa`, and all private/reserved IPv4/IPv6
 * literals as private; `isPublicUrl` accepts only `http:` and `https:` URLs
 * whose hostname is not private (`lib/publicUrl.ts`; Decision by Lee (GitHub
 * lklynet) via Sol review, 2026-12-04).
 *
 * Limits: DNS resolution in `resolvePublicUrl` is not exercised against live
 * networks here.
 */

import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import { isPrivateAddress, isPrivateHostname, isPublicUrl } from "../../lib/publicUrl.ts";

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

type UrlCase = {
  id: string;
  host: string;
  url: string;
  expectedPrivateHost: boolean;
  expectedPublicUrl: boolean;
};

const URL_CASES: ReadonlyArray<UrlCase> = [
  {
    id: "localhost",
    host: "localhost",
    url: "http://localhost/admin",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "localhost-dot",
    host: "localhost.",
    url: "http://localhost./admin",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "sub-localhost-dot",
    host: "foo.localhost.",
    url: "http://foo.localhost.:8080/",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "mdns-local-dot",
    host: "printer.local.",
    url: "http://printer.local./",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "home-arpa-dot",
    host: "router.home.arpa.",
    url: "http://router.home.arpa./",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "loopback-v4",
    host: "127.0.0.1",
    url: "http://127.0.0.1/",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "rfc1918-10",
    host: "10.0.0.1",
    url: "http://10.0.0.1/",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "rfc1918-192",
    host: "192.168.1.5",
    url: "http://192.168.1.5/",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "link-local-v4",
    host: "169.254.169.254",
    url: "http://169.254.169.254/latest",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "loopback-v6",
    host: "[::1]",
    url: "http://[::1]/",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "mapped-v6",
    host: "[::ffff:8.8.8.8]",
    url: "http://[::ffff:8.8.8.8]/",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
  {
    id: "public-v4",
    host: "8.8.8.8",
    url: "https://8.8.8.8/dns",
    expectedPrivateHost: false,
    expectedPublicUrl: true,
  },
  {
    id: "public-domain",
    host: "aurral.org",
    url: "https://aurral.org/",
    expectedPrivateHost: false,
    expectedPublicUrl: true,
  },
  {
    id: "ftp-rejected",
    host: "aurral.org",
    url: "ftp://aurral.org/file",
    expectedPrivateHost: false,
    expectedPublicUrl: false,
  },
  {
    id: "empty-host",
    host: "",
    url: "not-a-url",
    expectedPrivateHost: true,
    expectedPublicUrl: false,
  },
];

oracleProperty({
  id: "public-url-ssrf-guard",
  owns: [
    "lib/publicUrl.ts#isPrivateAddress",
    "lib/publicUrl.ts#isPrivateHostname",
    "lib/publicUrl.ts#isPublicUrl",
  ],
  law: {
    statement:
      "For every hostname and URL, isPrivateHostname strips brackets and one trailing DNS root dot and blocks localhost, *.localhost, *.local, *.home.arpa, and all non-public IPv4/IPv6 addresses; isPublicUrl allows only http/https URLs with non-private hostnames.",
    authority: "lib/publicUrl.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "DNS resolution in resolvePublicUrl not mocked here.",
  },
  histories: {
    enumerated: URL_CASES,
    states: ["trailing-dot-private-blocked", "public-allowed", "non-http-blocked"],
  },
  label: (c) => c.id,
  model: (c) => ({
    privateHost: c.expectedPrivateHost,
    publicUrl: c.expectedPublicUrl,
    zoneIdPrivate: true,
  }),
  reached: (c) => {
    const states: Array<string> = [];
    if (c.host.endsWith(".") && c.expectedPrivateHost) states.push("trailing-dot-private-blocked");
    if (c.expectedPublicUrl) states.push("public-allowed");
    if (c.url.startsWith("ftp:")) states.push("non-http-blocked");
    return states;
  },
  driver: (c, observe) => {
    try {
      observe("out", {
        privateHost: isPrivateHostname(c.host),
        publicUrl: isPublicUrl(c.url),
        zoneIdPrivate: isPrivateAddress("fe80::1%eth0"),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_c, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "public-url");
    return differs("out", "public-url", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "localhost-dot-bypass-rejected",
      law: "public-url",
      history: { enumerated: 1 },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), publicUrl: true } }
            : obs,
        ),
    },
  ],
});
