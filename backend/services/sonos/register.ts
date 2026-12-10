const CUSTOM_SD_PORT = 1400;
const TIMEOUT_MS = 8000;

export const SERVICE_NAME = "Aurral";
// Sonos reserves 240-254 for services you add yourself.
export const SERVICE_ID = 246;

const csrfFrom = (html: string) => {
  const input = /<input\b[^>]*\bname=["']csrfToken["'][^>]*>/i.exec(html)?.[0];
  return input ? /\bvalue=["']([^"']+)["']/i.exec(input)?.[1] : undefined;
};

export async function registerWithSpeaker(host: string, baseUrl: string) {
  const customSd = `http://${host}:${CUSTOM_SD_PORT}/customsd`;
  const signal = () => AbortSignal.timeout(TIMEOUT_MS);
  const page = await fetch(customSd, { signal: signal() });
  const csrfToken = csrfFrom(await page.text());
  if (!page.ok || !csrfToken) throw new Error("That speaker did not offer the custom service form");
  const form = new URLSearchParams({
    csrfToken,
    sid: String(SERVICE_ID),
    name: SERVICE_NAME,
    uri: `${baseUrl}/sonos/ws`,
    secureUri: `${baseUrl}/sonos/ws`,
    pollInterval: "1200",
    authType: "AppLink",
    stringsVersion: "1",
    stringsUri: `${baseUrl}/sonos/strings.xml`,
    presentationMapVersion: "1",
    presentationMapUri: `${baseUrl}/sonos/presentationMap.xml`,
    containerType: "MService",
  });
  for (const cap of ["search", "logging"]) form.append("caps", cap);
  const response = await fetch(customSd, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
    signal: signal(),
  });
  if (!response.ok) throw new Error(`The speaker rejected the service (HTTP ${response.status})`);
}
