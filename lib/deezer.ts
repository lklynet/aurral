export const DEEZER_DOMAINS = ["deezer.com", "dzcdn.net"];

export function isDeezerHost(hostname: string) {
  const host = hostname.replace(/\.$/, "");
  return DEEZER_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function headersForHost(hostname: string, headers: Record<string, string>) {
  if (!isDeezerHost(hostname)) return headers;
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== "user-agent"),
  );
}
