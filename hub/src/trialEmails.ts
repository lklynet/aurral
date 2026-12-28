import { emailConfig, isSyntheticIdentityEmail, type OutboundEmail } from "./email.ts";
import type { Bindings } from "./index.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOTICE_MS = 3 * DAY_MS;

type TrialRow = {
  account_id: string;
  email: string;
  max_servers: number;
  current_period_end: number;
  slug: string;
};

type TrialEmail = Pick<OutboundEmail, "subject" | "text" | "html">;

const FOOTER =
  "You're getting this because you started an Aurral Connect trial. Turn off Connect in your server's settings to stop these emails.";

function layout(subject: string, paragraphs: string[], action: string, url: string): TrialEmail {
  return {
    subject,
    text: [...paragraphs, `${action}: ${url}`, FOOTER].join("\n\n"),
    html: `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#000;color:#fff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:14px;line-height:1.5">
    <div style="max-width:400px;margin:0 auto">
      <p style="margin:0 0 16px;font-size:17px;font-weight:600">Aurral</p>
      ${paragraphs.map((text) => `<p style="margin:0 0 16px;color:#b4b4b4">${text}</p>`).join("\n      ")}
      <p style="margin:0 0 20px">
        <a href="${url}" style="display:inline-block;padding:11px 18px;border-radius:6px;background:#fff;color:#000;font-weight:600;text-decoration:none">${action}</a>
      </p>
      <p style="margin:0;color:#737373;font-size:12px">${FOOTER}</p>
    </div>
  </body>
</html>`,
  };
}

function trialEmail(trial: TrialRow, ended: boolean, env: Bindings): TrialEmail {
  const address = `${trial.slug}.${env.CONNECT_DOMAIN ?? "aurral.dev"}`;
  const url = `${env.HUB_ORIGIN}/account`;
  const price = `$5/month or $50/year for up to ${trial.max_servers} servers and everyone on them`;
  if (ended) {
    return layout(
      "Your Aurral Connect trial has ended",
      [
        `${address} is offline, but we've saved the address for you. Subscribe and it comes back by itself. It's ${price}.`,
        "Aurral still works at home. This is our last email about your trial.",
      ],
      "Bring it back",
      url,
    );
  }
  const date = new Date(trial.current_period_end).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
  return layout(
    `Your Aurral Connect trial ends ${date}`,
    [
      `After that, ${address} goes offline and you won't be able to use it to listen away from home. Subscribe to keep it for ${price}.`,
      "If you don't want it, you don't have to do anything. You won't be charged, and Aurral keeps working at home.",
    ],
    "Keep Aurral Connect",
    url,
  );
}

export async function sendTrialEmails(env: Bindings, now = Date.now()) {
  const { binding, from } = emailConfig(env);
  if (!binding) return;

  // The window on ended trials keeps the first run from emailing people about old ones.
  const { results } = await env.DB.prepare(
    `SELECT e.account_id, a.email, e.max_servers, e.current_period_end, sl.slug,
            MIN(s.created_at)
     FROM connect_entitlements e
     JOIN accounts a ON a.id = e.account_id
     JOIN connect_servers s ON s.owner_account_id = e.account_id
     JOIN connect_slugs sl ON sl.instance_id = s.instance_id
     WHERE e.status = 'trial'
       AND e.polar_subscription_id IS NULL
       AND e.current_period_end BETWEEN ?1 AND ?2
     GROUP BY e.account_id`,
  )
    .bind(now - NOTICE_MS, now + NOTICE_MS)
    .all<TrialRow>();

  let failed = 0;
  for (const trial of results) {
    if (isSyntheticIdentityEmail(trial.email)) continue;
    const ended = trial.current_period_end <= now;
    const kind = ended ? "ended" : "ending";
    const claim = await env.DB.prepare(
      "INSERT OR IGNORE INTO connect_trial_emails (account_id, kind, sent_at) VALUES (?, ?, ?)",
    )
      .bind(trial.account_id, kind, now)
      .run();
    if (!claim.meta.changes) continue;
    try {
      await binding.send({ from, to: trial.email, ...trialEmail(trial, ended, env) });
    } catch {
      failed += 1;
      await env.DB.prepare("DELETE FROM connect_trial_emails WHERE account_id = ? AND kind = ?")
        .bind(trial.account_id, kind)
        .run();
    }
  }
  if (failed) throw new Error(`${failed} trial emails failed`);
}
