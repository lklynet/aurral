const DEFAULT_EMAIL_FROM = "Aurral <noreply@aurral.org>";
const SYNTHETIC_EMAIL_DOMAIN = "users.aurral.org";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DISPLAY_FROM = /^([^<>]+?)\s*<([^<>\s@]+@[^<>\s@]+)>$/;

export type EmailAddress = {
  name: string;
  email: string;
};

export type OutboundEmail = {
  from: string | EmailAddress;
  to: string;
  subject: string;
  text: string;
  html: string;
};

export type EmailBinding = {
  send(message: OutboundEmail): Promise<{ messageId: string }>;
};

export type EmailEnv = {
  EMAIL?: EmailBinding;
  EMAIL_FROM?: string;
};

export type EmailConfig = {
  binding: EmailBinding | null;
  from: string | EmailAddress;
};

const clean = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

function parseFrom(raw: string): string | EmailAddress {
  const match = DISPLAY_FROM.exec(raw.trim());
  const name = match?.[1]?.trim();
  const email = match?.[2]?.trim();
  if (!name || !email) return raw.trim();
  return { name, email };
}

export function emailConfig(env: EmailEnv): EmailConfig {
  return {
    binding: env.EMAIL ?? null,
    from: parseFrom(clean(env.EMAIL_FROM) ?? DEFAULT_EMAIL_FROM),
  };
}

export function isEmailSignInConfigured(env: EmailEnv): boolean {
  return emailConfig(env).binding !== null;
}

export function isSyntheticIdentityEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at < 0) return false;
  const domain = normalized.slice(at + 1);
  return domain === SYNTHETIC_EMAIL_DOMAIN || domain.endsWith(`.${SYNTHETIC_EMAIL_DOMAIN}`);
}

export function normalizeSignInEmail(input: string): string | null {
  const email = input.trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) return null;
  const at = email.lastIndexOf("@");
  const domain = email.slice(at + 1);
  if (domain === SYNTHETIC_EMAIL_DOMAIN || domain.endsWith(`.${SYNTHETIC_EMAIL_DOMAIN}`)) {
    return null;
  }
  return email;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function sendMagicLinkEmail(
  config: EmailConfig,
  params: { to: string; url: string },
): Promise<void> {
  if (!config.binding) throw new Error("email_unconfigured");
  const safeUrl = escapeHtml(params.url);
  await config.binding.send({
    from: config.from,
    to: params.to,
    subject: "Sign in to aurral.org",
    text: `Open this link to sign in to aurral.org:\n\n${params.url}\n\nThis link expires in 15 minutes and can only be used once. If you didn't ask for it, you can ignore this email.`,
    html: `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#000;color:#fff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:14px;line-height:1.5">
    <div style="max-width:400px;margin:0 auto">
      <p style="margin:0 0 16px;font-size:17px;font-weight:600">Aurral</p>
      <p style="margin:0 0 20px;color:#b4b4b4">Select the button below to sign in to aurral.org. This link expires in 15 minutes and can only be used once.</p>
      <p style="margin:0 0 20px">
        <a href="${safeUrl}" style="display:inline-block;padding:11px 18px;border-radius:6px;background:#fff;color:#000;font-weight:600;text-decoration:none">Sign in to aurral.org</a>
      </p>
      <p style="margin:0;color:#737373;font-size:12px">If you didn't ask for this email, you can ignore it.</p>
    </div>
  </body>
</html>`,
  });
}

export async function sendEmailOtpEmail(
  config: EmailConfig,
  params: { to: string; code: string },
): Promise<void> {
  if (!config.binding) throw new Error("email_unconfigured");
  const formatted = `${params.code.slice(0, 3)} ${params.code.slice(3)}`;
  const safeFormatted = escapeHtml(formatted);
  await config.binding.send({
    from: config.from,
    to: params.to,
    subject: `${formatted} is your Aurral sign-in code`,
    text: `Your Aurral sign-in code is: ${formatted}\n\nThis code expires in 10 minutes and can only be used once. If you didn't ask for it, you can ignore this email.`,
    html: `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#000;color:#fff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:14px;line-height:1.5">
    <div style="max-width:400px;margin:0 auto">
      <p style="margin:0 0 16px;font-size:17px;font-weight:600">Aurral</p>
      <p style="margin:0 0 16px;color:#b4b4b4">Enter this code in Aurral to finish signing in. It expires in 10 minutes.</p>
      <p style="margin:0 0 20px;padding:14px 16px;border-radius:8px;background:#151515;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:28px;font-weight:700;letter-spacing:0.18em;text-align:center;color:#fff">${safeFormatted}</p>
      <p style="margin:0;color:#737373;font-size:12px">If you didn't ask for this code, you can ignore this email.</p>
    </div>
  </body>
</html>`,
  });
}
