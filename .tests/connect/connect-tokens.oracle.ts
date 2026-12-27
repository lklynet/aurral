/**
 * This oracle owns base64url round-trip encoding, Ed25519 Connect token
 * signing and verification, and LAN hint normalization in
 * `lib/connectTokens.ts`.
 *
 * ```ts
 * fromBase64Url(toBase64Url(bytes))                   // → identical bytes (including empty)
 * verifyConnectToken(token, [pub], parser, { nowMs }) // → payload iff valid sig, exp > iat, within 30s skew
 * signConnectToken({ ...priv, kid: "" }, payload)     // → throws (same validation as string key)
 * normalizeLanHints(normalizeLanHints(hints))         // → identical array (idempotent, <= 8 entries)
 * ```
 *
 * Why did an already-expired token (`exp < iat`) pass verification and an
 * empty `Uint8Array` fail base64url round-trip? `verifyConnectToken` checked
 * `exp` and `iat` against `now ± 30s` independently without checking
 * `exp > iat`, `fromBase64Url` rejected `""`, `signConnectToken` skipped JWK
 * validation on object keys, and `normalizeLanHints` checked the raw input
 * length (`<= 128`) without checking `url.origin.length <= 128` after punycode
 * expansion.
 *
 * Three moving parts govern the contract: exact base64url byte round-tripping,
 * Ed25519 JWS verification (header/key match, cryptographic signature,
 * `exp > iat`, 30s clock skew, issuer/audience match), and idempotent LAN
 * origin filtering (protocol, no credentials/query/hash/subpath, canonical
 * origin `<= 128`, deduped and capped at 8).
 *
 * For every byte array (including empty), `fromBase64Url(toBase64Url(bytes))`
 * returns equal bytes; strings with non-base64url characters or length
 * `4k + 1` return `null` (`lib/connectTokens.ts`; Decision by Lee (GitHub
 * lklynet) via Sol review, 2026-12-04).
 *
 * For every Ed25519 keypair and valid payload (`TunnelTicket`,
 * `AuthAssertion`, `FriendLibraryToken`), `verifyConnectToken` returns the
 * payload iff the signature is intact, the header has `alg: "EdDSA"`, a `JWT`
 * type and a `kid` that matches a provided public key,
 * `exp > iat`, `exp > floor(nowMs/1000) - 30`, `iat <= floor(nowMs/1000) + 30`,
 * and non-empty `expectedIss`/`expectedAud` match; tampering with header,
 * payload, or decoded signature bytes returns `null`; invalid private keys
 * (string or object) throw in `signConnectToken` (`lib/connectTokens.ts`;
 * Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04). A good
 * signature doesn't excuse a wrong or missing header field (Decision by Lee
 * (GitHub lklynet), 2026-12-26).
 *
 * For every array of LAN hint strings, `normalizeLanHints` keeps only
 * `http:`/`https:` URLs whose parsed URL has no username, password, search,
 * hash, or non-root pathname and whose trimmed input and canonical `origin`
 * are `<= 128` chars, deduplicates by `origin` in first-seen order, caps at 8,
 * and is idempotent (`lib/connectTokens.ts`; Decision by Lee (GitHub lklynet)
 * via Sol review, 2026-12-04).
 *
 * The models compute expected results directly from byte equality, timing
 * inequalities, and `URL` parsing without calling `lib/connectTokens.ts`.
 * Limits: empty `expectedIss` / `expectedAud` strings are treated as omitted.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import {
  fromBase64Url,
  generateEd25519KeyPair,
  normalizeLanHints,
  parseAuthAssertion,
  parseConnectJwks,
  parseConnectPrivateJwk,
  parseConnectPublicJwk,
  parseEd25519PrivateJwk,
  parseFriendLibraryToken,
  parseTunnelTicket,
  signConnectToken,
  toBase64Url,
  verifyConnectToken,
  type ConnectPrivateJwk,
  type ConnectPublicJwk,
} from "../../lib/connectTokens.ts";

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

// --- Law 1: Base64url round-trip ---

type B64History =
  | { kind: "bytes"; data: ReadonlyArray<number> }
  | { kind: "invalid"; text: string };

const b64Arb: fc.Arbitrary<B64History> = fc.oneof(
  fc.record({
    kind: fc.constant("bytes" as const),
    data: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 0, maxLength: 64 }),
  }),
  fc.record({
    kind: fc.constant("invalid" as const),
    text: fc.constantFrom("A", "AAAAA", "ab+c", "ab/c", "ab==", "ab c"),
  }),
);

oracleProperty({
  id: "connect-base64url-roundtrip",
  owns: ["lib/connectTokens.ts#toBase64Url", "lib/connectTokens.ts#fromBase64Url"],
  law: {
    statement:
      "For every Uint8Array (including empty), fromBase64Url(toBase64Url(bytes)) equals bytes; strings with non-base64url characters or length 4k + 1 return null.",
    authority: "lib/connectTokens.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Byte arrays up to 64 bytes.",
  },
  histories: {
    arbitrary: b64Arb,
    runs: 100,
    fixedSeeds: [20261204],
    states: ["empty-bytes", "invalid-len-mod-4", "invalid-chars"],
    constructed: [
      {
        name: "empty-bytes-roundtrip",
        enters: ["empty-bytes"],
        build: (): B64History => ({ kind: "bytes", data: [] }),
      },
      {
        name: "invalid-length-mod-4-rejected",
        enters: ["invalid-len-mod-4"],
        build: (): B64History => ({ kind: "invalid", text: "A" }),
      },
      {
        name: "invalid-chars-rejected",
        enters: ["invalid-chars"],
        build: (): B64History => ({ kind: "invalid", text: "ab+c" }),
      },
    ],
  },
  model: (h) => (h.kind === "bytes" ? [...h.data] : null),
  reached: (h) => {
    if (h.kind === "bytes" && h.data.length === 0) return ["empty-bytes"];
    if (h.kind === "invalid" && h.text.length % 4 === 1) return ["invalid-len-mod-4"];
    if (h.kind === "invalid") return ["invalid-chars"];
    return [];
  },
  driver: (h, observe) => {
    try {
      if (h.kind === "bytes") {
        const encoded = toBase64Url(new Uint8Array(h.data));
        const decoded = fromBase64Url(encoded);
        observe("out", decoded ? [...decoded] : null);
      } else {
        const decoded = fromBase64Url(h.text);
        observe("out", decoded ? [...decoded] : null);
      }
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "base64url");
    return differs("out", "base64url", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "empty-returning-null-rejected",
      law: "base64url",
      history: { constructed: "empty-bytes-roundtrip" },
      corrupt: (trace) =>
        trace.map((obs) => (obs.checkpoint === "out" ? { ...obs, value: null } : obs)),
    },
  ],
});

// --- Law 2: Sign & verify lifecycle ---

let cachedPair: { privateJwk: ConnectPrivateJwk; publicJwk: ConnectPublicJwk } | null = null;
async function getKeyPair() {
  cachedPair ??= await generateEd25519KeyPair();
  return cachedPair;
}

type TokenHistory = {
  tokenKind: "tunnel" | "auth" | "friend";
  iatDelta: number;
  expDelta: number;
  tamper: "none" | "sig" | "payload" | "alg" | "typ" | "no-kid" | "wrong-kid";
  expectIss: "omitted" | "matching" | "other";
  expectAud: "omitted" | "matching" | "other";
  clock: "fixed" | "system";
  badObjectKey: boolean;
};

const tokenHistoryFields = {
  tokenKind: fc.constantFrom("tunnel" as const, "auth" as const, "friend" as const),
  iatDelta: fc.integer({ min: -40, max: 40 }),
  expDelta: fc.integer({ min: -40, max: 80 }),
  tamper: fc.constantFrom(
    "none" as const,
    "sig" as const,
    "payload" as const,
    "alg" as const,
    "typ" as const,
    "no-kid" as const,
    "wrong-kid" as const,
  ),
  expectIss: fc.constantFrom("omitted" as const, "matching" as const, "other" as const),
  expectAud: fc.constantFrom("omitted" as const, "matching" as const, "other" as const),
  clock: fc.constant("fixed" as const),
  badObjectKey: fc.boolean(),
};

const tokenHistoryArb: fc.Arbitrary<TokenHistory> = fc.oneof(
  { weight: 9, arbitrary: fc.record(tokenHistoryFields) },
  {
    weight: 1,
    // Real time moves during a run, so these histories stay far from every boundary.
    arbitrary: fc.record({
      ...tokenHistoryFields,
      iatDelta: fc.constant(0),
      expDelta: fc.constant(60),
      clock: fc.constant("system" as const),
    }),
  },
);

const NOW_SEC = 1_700_000_000;

const VALID_TOKEN: TokenHistory = {
  tokenKind: "tunnel",
  iatDelta: 0,
  expDelta: 60,
  tamper: "none",
  expectIss: "matching",
  expectAud: "matching",
  clock: "fixed",
  badObjectKey: false,
};

/** Signs outside `signConnectToken`, so a wrong header can carry a good signature. */
async function signWithHeader(privateJwk: ConnectPrivateJwk, header: object, payload: object) {
  const encode = (value: object) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
  const input = `${encode(header)}.${encode(payload)}`;
  const { kty, crv, x, d } = privateJwk;
  const key = await crypto.subtle.importKey("jwk", { kty, crv, x, d }, "Ed25519", false, ["sign"]);
  const signature = await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(input));
  return `${input}.${toBase64Url(new Uint8Array(signature))}`;
}

oracleProperty({
  id: "connect-token-sign-and-verify",
  owns: [
    "lib/connectTokens.ts#signConnectToken",
    "lib/connectTokens.ts#verifyConnectToken",
    "lib/connectTokens.ts#parseTunnelTicket",
    "lib/connectTokens.ts#parseAuthAssertion",
    "lib/connectTokens.ts#parseFriendLibraryToken",
    "lib/connectTokens.ts#parseConnectPrivateJwk",
    "lib/connectTokens.ts#parseConnectPublicJwk",
    "lib/connectTokens.ts#parseConnectJwks",
    "lib/connectTokens.ts#parseEd25519PrivateJwk",
  ],
  law: {
    statement:
      "For every Ed25519 keypair and valid token payload, verifyConnectToken returns the payload iff signature is intact, the header has alg EdDSA, a JWT type and a matching kid, exp > iat, exp > now - 30, iat <= now + 30, and expectedIss/expectedAud match; tampering returns null; invalid object or string private keys throw in signConnectToken.",
    authority:
      "lib/connectTokens.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04; header rule by Lee (GitHub lklynet), 2026-12-26",
    limits: "Empty expectedIss/expectedAud treated as omitted.",
  },
  histories: {
    arbitrary: tokenHistoryArb,
    runs: 50,
    fixedSeeds: [20261204],
    states: [
      "exp-before-iat-rejected",
      "bad-object-key-throws",
      "tampered-sig-rejected",
      "resigned-header-rejected",
      "other-party-rejected",
      "exp-equals-iat-rejected",
      "expired-within-skew-verified",
      "expired-at-skew-rejected",
      "iat-at-skew-verified",
      "iat-past-skew-rejected",
      "system-clock-verified",
      "valid-verified",
    ],
    constructed: [
      {
        name: "exp-before-iat-within-skew-rejected",
        enters: ["exp-before-iat-rejected"],
        build: (): TokenHistory => ({
          tokenKind: "friend",
          iatDelta: 10,
          expDelta: -10,
          tamper: "none",
          expectIss: "matching",
          expectAud: "matching",
          clock: "fixed",
          badObjectKey: false,
        }),
      },
      {
        name: "bad-object-key-rejected-by-sign",
        enters: ["bad-object-key-throws"],
        build: (): TokenHistory => ({
          tokenKind: "tunnel",
          iatDelta: 0,
          expDelta: 60,
          tamper: "none",
          expectIss: "matching",
          expectAud: "matching",
          clock: "fixed",
          badObjectKey: true,
        }),
      },
      {
        name: "tampered-signature-rejected",
        enters: ["tampered-sig-rejected"],
        build: (): TokenHistory => ({
          tokenKind: "auth",
          iatDelta: 0,
          expDelta: 60,
          tamper: "sig",
          expectIss: "matching",
          expectAud: "matching",
          clock: "fixed",
          badObjectKey: false,
        }),
      },
      {
        name: "valid-token-verified",
        enters: ["valid-verified"],
        build: () => VALID_TOKEN,
      },
      {
        name: "resigned-wrong-alg-rejected",
        enters: ["resigned-header-rejected"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, tamper: "alg" }),
      },
      {
        name: "resigned-missing-typ-rejected",
        enters: ["resigned-header-rejected"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, tamper: "typ" }),
      },
      {
        name: "resigned-missing-kid-rejected",
        enters: ["resigned-header-rejected"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, tamper: "no-kid" }),
      },
      {
        name: "expired-within-skew-verified",
        enters: ["expired-within-skew-verified"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, iatDelta: -40, expDelta: -29 }),
      },
      {
        name: "expired-at-skew-rejected",
        enters: ["expired-at-skew-rejected"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, iatDelta: -40, expDelta: -30 }),
      },
      {
        name: "other-issuer-rejected",
        enters: ["other-party-rejected"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, expectIss: "other" }),
      },
      {
        name: "other-audience-rejected",
        enters: ["other-party-rejected"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, expectAud: "other" }),
      },
      {
        name: "exp-equal-to-iat-rejected",
        enters: ["exp-equals-iat-rejected"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, expDelta: 0 }),
      },
      {
        name: "iat-exactly-at-skew-verified",
        enters: ["iat-at-skew-verified"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, iatDelta: 30 }),
      },
      {
        name: "iat-one-second-past-skew-rejected",
        enters: ["iat-past-skew-rejected"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, iatDelta: 31 }),
      },
      {
        name: "system-clock-used-without-now",
        enters: ["system-clock-verified"],
        build: (): TokenHistory => ({ ...VALID_TOKEN, clock: "system" }),
      },
    ],
  },
  model: (h) => {
    if (h.badObjectKey) return { signThrew: true, verified: false };
    const iat = NOW_SEC + h.iatDelta;
    const exp = NOW_SEC + h.expDelta;
    const valid =
      h.tamper === "none" &&
      h.expectIss !== "other" &&
      h.expectAud !== "other" &&
      exp > iat &&
      exp > NOW_SEC - 30 &&
      iat <= NOW_SEC + 30;
    return { signThrew: false, verified: valid };
  },
  reached: (h) => {
    const states: Array<string> = [];
    if (h.badObjectKey) states.push("bad-object-key-throws");
    else {
      const iat = NOW_SEC + h.iatDelta;
      const exp = NOW_SEC + h.expDelta;
      if (h.tamper === "none" && exp <= iat && exp > NOW_SEC - 30 && iat <= NOW_SEC + 30) {
        states.push("exp-before-iat-rejected");
      }
      if (h.tamper === "sig") states.push("tampered-sig-rejected");
      if (h.tamper === "alg" || h.tamper === "typ" || h.tamper === "no-kid")
        states.push("resigned-header-rejected");
      const otherParty = h.expectIss === "other" || h.expectAud === "other";
      if (h.tamper === "none" && exp > iat && exp > NOW_SEC - 30) {
        if (iat > NOW_SEC + 30) states.push("iat-past-skew-rejected");
        else if (otherParty) states.push("other-party-rejected");
        else {
          states.push("valid-verified");
          if (exp < NOW_SEC) states.push("expired-within-skew-verified");
          if (iat === NOW_SEC + 30) states.push("iat-at-skew-verified");
          if (h.clock === "system") states.push("system-clock-verified");
        }
      }
      if (h.tamper === "none" && exp > iat && exp === NOW_SEC - 30) {
        states.push("expired-at-skew-rejected");
      }
      if (h.tamper === "none" && exp === iat) states.push("exp-equals-iat-rejected");
    }
    return states;
  },
  driver: async (h, observe) => {
    try {
      const { privateJwk, publicJwk } = await getKeyPair();
      parseConnectPublicJwk(publicJwk);
      parseConnectPrivateJwk(privateJwk);
      parseConnectJwks({ keys: [publicJwk] });
      await parseEd25519PrivateJwk(JSON.stringify(privateJwk));

      const nowSec = h.clock === "system" ? Math.floor(Date.now() / 1000) : NOW_SEC;
      const iat = nowSec + h.iatDelta;
      const exp = nowSec + h.expDelta;
      const payload =
        h.tokenKind === "tunnel"
          ? {
              typ: "aurral-connect-tunnel" as const,
              iss: "https://aurral.org",
              aud: "aurral-relay" as const,
              sub: "srv-1",
              slug: "my-home",
              connectOrigin: "https://my-home.aurral.dev",
              iat,
              exp,
            }
          : h.tokenKind === "auth"
            ? {
                typ: "aurral-connect-auth" as const,
                iss: "https://aurral.org",
                aud: "srv-1",
                sub: "usr-1",
                handle: "lee",
                jti: "jti-12345678",
                iat,
                exp,
                auth_time: nowSec - 5,
              }
            : {
                typ: "aurral-friend-library" as const,
                iss: "https://aurral.org",
                aud: "srv-1",
                sub: "usr-1",
                grantId: "grant-1",
                iat,
                exp,
              };

      if (h.badObjectKey) {
        let signThrew = false;
        try {
          await signConnectToken({ ...privateJwk, kid: "" }, payload);
        } catch {
          signThrew = true;
        }
        observe("out", { signThrew, verified: false });
        return;
      }

      let token = await signConnectToken(privateJwk, payload);
      if (h.tamper === "sig") {
        const [hdr, pay, sig] = token.split(".");
        const bytes = fromBase64Url(sig!)!;
        bytes[0] = bytes[0]! ^ 0xff;
        token = `${hdr}.${pay}.${toBase64Url(bytes)}`;
      } else if (h.tamper === "payload") {
        const [hdr, , sig] = token.split(".");
        const alt = toBase64Url(
          new TextEncoder().encode(JSON.stringify({ ...payload, sub: "evil" })),
        );
        token = `${hdr}.${alt}.${sig}`;
      } else if (h.tamper === "alg" || h.tamper === "typ" || h.tamper === "no-kid") {
        const header = { alg: "EdDSA", typ: "JWT", kid: publicJwk.kid };
        const changed = {
          alg: { alg: "Ed25519" },
          typ: { typ: undefined },
          "no-kid": { kid: undefined },
        };
        token = await signWithHeader(privateJwk, { ...header, ...changed[h.tamper] }, payload);
      }

      const keys = h.tamper === "wrong-kid" ? [{ ...publicJwk, kid: "other-kid" }] : [publicJwk];
      const opts = {
        ...(h.clock === "fixed" && { nowMs: NOW_SEC * 1000 }),
        ...(h.expectIss !== "omitted" && {
          expectedIss: h.expectIss === "matching" ? payload.iss : "https://other.example",
        }),
        ...(h.expectAud !== "omitted" && {
          expectedAud: h.expectAud === "matching" ? payload.aud : "other-audience",
        }),
      };
      const verified =
        h.tokenKind === "tunnel"
          ? await verifyConnectToken(token, keys, parseTunnelTicket, opts)
          : h.tokenKind === "auth"
            ? await verifyConnectToken(token, keys, parseAuthAssertion, opts)
            : await verifyConnectToken(token, keys, parseFriendLibraryToken, opts);
      observe("out", { signThrew: false, verified: verified !== null });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "token-verify");
    return differs("out", "token-verify", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "exp-before-iat-accepted-rejected",
      law: "token-verify",
      history: { constructed: "exp-before-iat-within-skew-rejected" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" ? { ...obs, value: { signThrew: false, verified: true } } : obs,
        ),
    },
  ],
});

// --- Law 3: normalizeLanHints ---

const LONG_IDNA_HINT = `https://${"ü".repeat(25)}.${"ü".repeat(25)}.${"ü".repeat(25)}.com`;

const LAN_HINT_POOL = [
  "http://192.168.1.5:3001/",
  "http://192.168.1.5:3001",
  "https://home.example.com:443/",
  "https://home.example.com",
  "http://[::1]:3001/",
  "http://192.168.1.5:3001/sub",
  "http://user:pass@192.168.1.5:3001",
  "http://192.168.1.5:3001/?a=1",
  "http://192.168.1.5:3001/#frag",
  "ftp://192.168.1.5:3001",
  "not-a-url",
  "",
  LONG_IDNA_HINT,
  "http://10.0.0.1:3001",
  "http://10.0.0.2:3001",
  "http://10.0.0.3:3001",
  "http://10.0.0.4:3001",
  "http://10.0.0.5:3001",
  "http://10.0.0.6:3001",
  "http://10.0.0.7:3001",
  "http://10.0.0.8:3001",
  "http://10.0.0.9:3001",
] as const;

const lanHintsArb = fc.array(fc.constantFrom(...LAN_HINT_POOL), { minLength: 0, maxLength: 14 });

oracleProperty({
  id: "connect-lan-hints",
  owns: ["lib/connectTokens.ts#normalizeLanHints"],
  law: {
    statement:
      "For every array of LAN hints, normalizeLanHints keeps only http/https origins without userinfo, query, hash, or non-root path and with trimmed input and canonical origin <= 128 chars, deduplicates in order, caps at 8, and is idempotent.",
    authority: "lib/connectTokens.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "URL parsing per WHATWG URL.",
  },
  histories: {
    arbitrary: lanHintsArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: ["idna-origin-too-long", "capped-at-8"],
    constructed: [
      {
        name: "punycode-expansion-stays-idempotent",
        enters: ["idna-origin-too-long"],
        build: () => [LONG_IDNA_HINT, "http://192.168.1.5:3001/"],
      },
      {
        name: "more-than-8-origins-capped",
        enters: ["capped-at-8"],
        build: () => [
          "http://10.0.0.1:3001",
          "http://10.0.0.2:3001",
          "http://10.0.0.3:3001",
          "http://10.0.0.4:3001",
          "http://10.0.0.5:3001",
          "http://10.0.0.6:3001",
          "http://10.0.0.7:3001",
          "http://10.0.0.8:3001",
          "http://10.0.0.9:3001",
        ],
      },
    ],
  },
  model: (hints) => {
    const seen = new Set<string>();
    const out: Array<string> = [];
    for (const raw of hints) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.length > 128) continue;
      let url: URL;
      try {
        url = new URL(trimmed);
      } catch {
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (url.username || url.password || url.search || url.hash) continue;
      if (url.pathname && url.pathname !== "/") continue;
      if (url.origin.length > 128) continue;
      if (seen.has(url.origin)) continue;
      seen.add(url.origin);
      out.push(url.origin);
      if (out.length >= 8) break;
    }
    return { once: out, twice: out };
  },
  reached: (hints) => {
    const states: Array<string> = [];
    if (hints.includes(LONG_IDNA_HINT)) states.push("idna-origin-too-long");
    if (hints.length >= 9) states.push("capped-at-8");
    return states;
  },
  driver: (hints, observe) => {
    try {
      const once = normalizeLanHints(hints);
      const twice = normalizeLanHints(once);
      observe("out", { once, twice });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_hints, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "lan-hints");
    return differs("out", "lan-hints", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "non-idempotent-lan-hints-rejected",
      law: "lan-hints",
      history: { constructed: "punycode-expansion-stays-idempotent" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), once: ["bad"] } }
            : obs,
        ),
    },
  ],
});
