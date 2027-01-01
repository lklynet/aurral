const LOOPBACK = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/**
 * Where a phone signs in with a pairing code, or null when it can't reach this server.
 *
 * The web app at `appOrigin` only reaches HTTPS servers. Everywhere else, the server has its own
 * page for it.
 */
export function phoneSignInLink({
  address,
  connectUrl,
  appOrigin,
  hosted,
  hasPairPage,
}: {
  address: string;
  connectUrl?: string | null;
  appOrigin?: string | null;
  hosted: boolean;
  hasPairPage: boolean;
}) {
  const inWebApp = connectUrl ?? (hosted && address.startsWith("https:") ? address : null);
  if (inWebApp && appOrigin) return (code: string) => `${appOrigin}/pair#${code}.${inWebApp}`;
  if (!hasPairPage || LOOPBACK.test(new URL(address).hostname)) return null;
  return (code: string) => `${address}/pair#${code}`;
}
