import type { D1Database } from "@cloudflare/workers-types/index.ts";
import { parseEd25519PrivateJwk } from "../../lib/connectTokens.ts";
import { issueSupporterKey, SUPPORTER_PUBLIC_KEY } from "../../lib/supporterKey.ts";
import { emailConfig, type EmailEnv } from "./email.ts";

export async function deliverSupporterKey(
  env: EmailEnv & { DB: D1Database; CONNECT_SIGNING_KEY?: string },
  order: { orderId: string; email: string },
) {
  const issuer = await parseEd25519PrivateJwk(env.CONNECT_SIGNING_KEY ?? "");
  const { binding, from } = emailConfig(env);
  if (!binding || !issuer || issuer.publicJwk.x !== SUPPORTER_PUBLIC_KEY) return false;

  const db = env.DB;
  const now = Date.now();
  const claim = await db
    .prepare(
      `INSERT INTO supporter_orders (order_id, claimed_at) VALUES (?, ?)
     ON CONFLICT(order_id) DO UPDATE SET claimed_at = excluded.claimed_at
     WHERE sent_at IS NULL AND claimed_at < ?`,
    )
    .bind(order.orderId, now, now - 60_000)
    .run();
  if (!claim.meta.changes) {
    const sent = await db
      .prepare("SELECT sent_at FROM supporter_orders WHERE order_id = ?")
      .bind(order.orderId)
      .first<number>("sent_at");
    return sent != null;
  }

  try {
    const key = await issueSupporterKey(issuer.privateJwk, order.orderId);
    const instructions =
      "In Aurral, open Settings → System → About → Enter supporter key as a server admin. Paste the whole key to give everyone on your server a gold record.";
    const keep = "Save this email in case you reinstall Aurral. Your key never expires.";
    await binding.send({
      from,
      to: order.email,
      subject: "Your Aurral Supporter key",
      text: `Thanks for supporting Aurral!\n\n${key}\n\n${instructions}\n\n${keep}\n\nLee`,
      html: `<p>Thanks for supporting Aurral!</p><p><code style="overflow-wrap:anywhere">${key}</code></p><p>${instructions}</p><p>${keep}</p><p>Lee</p>`,
    });
  } catch {
    await db
      .prepare(
        "DELETE FROM supporter_orders WHERE order_id = ? AND claimed_at = ? AND sent_at IS NULL",
      )
      .bind(order.orderId, now)
      .run();
    return false;
  }

  await db
    .prepare("UPDATE supporter_orders SET sent_at = ? WHERE order_id = ?")
    .bind(Date.now(), order.orderId)
    .run();
  return true;
}
