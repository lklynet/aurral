import { XMLParser } from "fast-xml-parser";

const parser = new XMLParser({
  removeNSPrefix: true,
  parseTagValue: false,
  ignoreAttributes: true,
});

export const SONOS_NAMESPACE = "http://www.sonos.com/Services/1.1";

const escapeXml = (value: unknown) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export type XmlValue = string | number | boolean | null | undefined | XmlValue[] | XmlObject;
export type XmlObject = { [name: string]: XmlValue };

export function toXml(name: string, value: XmlValue): string {
  if (value == null) return "";
  if (Array.isArray(value)) return value.map((entry) => toXml(name, entry)).join("");
  if (typeof value !== "object") return `<${name}>${escapeXml(value)}</${name}>`;
  const children = Object.entries(value)
    .map(([key, entry]) => toXml(key, entry))
    .join("");
  return `<${name}>${children}</${name}>`;
}

const entriesOf = (value: object) =>
  Object.keys(value).map((key): [string, unknown] => {
    const entry: unknown = Reflect.get(value, key);
    return [key, entry];
  });

export type SoapRequest = { method: string; token: string; params: Record<string, string> };

export function parseSoapRequest(xml: string): SoapRequest | null {
  let envelope: unknown;
  try {
    envelope = parser.parse(xml);
  } catch {
    return null;
  }
  const root = (envelope as { Envelope?: { Header?: unknown; Body?: unknown } } | null)?.Envelope;
  const body = root?.Body;
  if (!body || typeof body !== "object") return null;
  const [method, rawParams]: [string?, unknown?] = entriesOf(body)[0] ?? [];
  if (!method) return null;
  const params: Record<string, string> = {};
  if (rawParams && typeof rawParams === "object") {
    for (const [key, value] of entriesOf(rawParams)) {
      if (typeof value === "string") params[key] = value;
    }
  }
  const header = root?.Header as { credentials?: { loginToken?: { token?: unknown } } } | undefined;
  const token = header?.credentials?.loginToken?.token;
  return { method, token: typeof token === "string" ? token : "", params };
}

const envelope = (body: string) =>
  `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${body}</soap:Body></soap:Envelope>`;

export const soapResponse = (method: string, result: XmlObject) =>
  envelope(
    `<${method}Response xmlns="${SONOS_NAMESPACE}">${Object.entries(result)
      .map(([key, value]) => toXml(key, value))
      .join("")}</${method}Response>`,
  );

export const soapFault = (code: string, message: string, detail?: XmlObject) =>
  envelope(
    `<soap:Fault><faultcode>${escapeXml(code)}</faultcode><faultstring>${escapeXml(message)}</faultstring>${
      detail
        ? `<detail xmlns:ns="${SONOS_NAMESPACE}">${Object.entries(detail)
            .map(([key, value]) => toXml(key, value))
            .join("")}</detail>`
        : ""
    }</soap:Fault>`,
  );
