const NOTICE_MS = 3 * 24 * 60 * 60 * 1000;

type Connect = { available: boolean; enabled: boolean; state: string };
type Trial = { status: string; currentPeriodEnd: number | null };

export const isConnectOn = (connect: Connect | undefined) =>
  Boolean(connect?.available && connect.enabled);

// Turning Connect off keeps its address, so a saved one means this server already tried it.
export const canOfferConnect = (
  connect: (Pick<Connect, "available" | "enabled"> & { slug: string | null }) | undefined,
) => Boolean(connect?.available && !connect.enabled && !connect.slug);

export function connectTrialNotice(
  connect: Connect | undefined,
  trial: Trial | null | undefined,
  now = Date.now(),
) {
  if (!isConnectOn(connect) || trial?.status !== "trial" || !trial.currentPeriodEnd) return null;
  const end = trial.currentPeriodEnd;
  const key = `aurral:connect-trial:${end}`;
  if (end <= now) {
    if (connect?.state !== "subscription_required") return null;
    return { key: `${key}:ended`, title: "Connect is offline", detail: "Your trial ended" };
  }
  if (end - now > NOTICE_MS) return null;
  const date = new Date(end).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return { key: `${key}:ending`, title: `Trial ends ${date}`, detail: "Keep Aurral Connect" };
}
