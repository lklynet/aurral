// Use the shipping Connect client on the browser and Mac launcher. Neither
// provider tokens nor the callback verifier go through the Blood scene.
import {
  startHubEmailOtp,
  verifyHubEmailOtp,
  signInWithHubOAuthPopup,
  signInWithDesktop,
  claimHubHandle,
  approveConnectLink,
  readConnectSession,
} from "../../../frontend/src/hosted/connectAuth.ts";

export async function account(op, hubOrigin, fields, bridge) {
  const url = new URL(hubOrigin);
  if (
    url.origin !== hubOrigin ||
    !(url.protocol === "https:" || (url.hostname === "127.0.0.1" && url.protocol === "http:"))
  )
    return { error: "unavailable" };
  const result = async (outcome) => {
    if (!outcome.ok)
      return {
        error: outcome.error || outcome.reason || (outcome.cancelled ? "cancelled" : "failed"),
      };
    return { ok: true, handle: outcome.handle || outcome.session?.handle || "" };
  };
  if (op === "welcome") return result(await startHubEmailOtp(fields.email, hubOrigin));
  if (op === "verify")
    return result(
      await verifyHubEmailOtp(fields.email, fields.code, {
        hubOrigin,
        clientId: bridge ? "desktop" : "web",
      }),
    );
  if (["google", "github", "discord"].includes(op)) {
    return result(
      bridge
        ? await signInWithDesktop(bridge, { hubOrigin, provider: op })
        : await signInWithHubOAuthPopup(op, { hubOrigin }),
    );
  }
  const session = readConnectSession(hubOrigin);
  if (!session) return { error: "unauthorized" };
  if (op === "handle") return result(await claimHubHandle(session.token, fields.handle, hubOrigin));
  if (op === "approve")
    return result(await approveConnectLink(session.token, fields.code, hubOrigin));
  return { error: "unavailable" };
}
