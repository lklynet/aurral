const TUNNEL_ORIGIN = /^https:\/\/[a-z0-9-]+\.(?:trycloudflare\.com|aurral\.dev)$/;
// The last label starts with a letter, so an IP address never matches.
const DOMAIN_ORIGIN =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PRIVATE_SUFFIX = /\.(?:local|localhost|internal|lan|home|arpa|test|invalid|onion)$/;
const MAX_ORIGIN_LENGTH = 261;

export const isTunnelOrigin = (value: string) => TUNNEL_ORIGIN.test(value);

// An address guests can reach a server's shares at: a tunnel, Aurral Connect or the server's own domain.
export const isShareOrigin = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= MAX_ORIGIN_LENGTH &&
  DOMAIN_ORIGIN.test(value) &&
  !PRIVATE_SUFFIX.test(value);
