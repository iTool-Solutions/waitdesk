import { AwsClient } from "aws4fetch";
import { escapeHtml, log, type Product } from "./util";

export interface OutgoingEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  unsubscribeUrl: string;
}

/** Send through the Amazon SES v2 API. Returns true on success. */
export async function sendEmail(env: Env, product: Product, msg: OutgoingEmail): Promise<boolean> {
  if (env.SES_DRY_RUN === "true" || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    log("info", "email.dry_run", { product: product.slug, to: msg.to, subject: msg.subject, text: msg.text });
    return true;
  }

  const region = env.SES_REGION || "us-east-1";
  const aws = new AwsClient({
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    region,
    service: "ses",
  });

  const body: Record<string, unknown> = {
    FromEmailAddress: product.from_email,
    Destination: { ToAddresses: [msg.to] },
    Content: {
      Simple: {
        Subject: { Data: msg.subject, Charset: "UTF-8" },
        Body: {
          Html: { Data: msg.html, Charset: "UTF-8" },
          Text: { Data: msg.text, Charset: "UTF-8" },
        },
        Headers: [
          { Name: "List-Unsubscribe", Value: `<${msg.unsubscribeUrl}>` },
          { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
        ],
      },
    },
  };
  if (product.reply_to) body.ReplyToAddresses = [product.reply_to];
  if (product.ses_config_set) body.ConfigurationSetName = product.ses_config_set;

  const res = await aws.fetch(`https://email.${region}.amazonaws.com/v2/email/outbound-emails`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    log("error", "email.ses_failed", { product: product.slug, region, status: res.status, detail: (await res.text()).slice(0, 500) });
    return false;
  }
  log("info", "email.sent", { product: product.slug, subject: msg.subject });
  return true;
}

/** Built-in copy, used for any field a product leaves empty. */
export const EMAIL_DEFAULTS = {
  brand_color: "#1c1917",
  confirm_subject: "Confirm your spot on the {{product}} waitlist",
  confirm_heading: "One click to confirm",
  confirm_body: "Thanks for joining the {{product}} waitlist. Confirm your email so we can let you know when it's ready.",
  confirm_button: "Confirm my spot",
  welcome_subject: "You're on the {{product}} waitlist (#{{position}})",
  welcome_heading: "You're in. You're #{{position}}.",
  welcome_body: "We'll email you as soon as {{product}} is ready for you.",
  welcome_share_text: "Want earlier access? Share your link. Each friend who joins and confirms moves you up {{referral_boost}} places.",
  footer_text: "You're getting this because this address joined the {{product}} waitlist.",
} as const;

export const EMAIL_FIELDS = [
  "confirm_subject", "confirm_heading", "confirm_body", "confirm_button",
  "welcome_subject", "welcome_heading", "welcome_body", "welcome_share_text", "footer_text",
] as const;
type TextField = (typeof EMAIL_FIELDS)[number];

type Vars = { product: string; position: string; share_url: string; referral_boost: string };

function vars(p: Product, position: number | null, shareUrl: string | null): Vars {
  return {
    product: p.name,
    position: position === null ? "" : String(position),
    share_url: shareUrl ?? "",
    referral_boost: String(p.referral_boost),
  };
}

/** Fill {{placeholders}} in plain text. Unknown placeholders become empty. */
export function fill(template: string, v: Vars): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => (k in v ? v[k as keyof Vars] : ""));
}

function field(p: Product, f: TextField): string {
  const val = p[f];
  return val && val.trim() ? val : EMAIL_DEFAULTS[f];
}

/** Plain text → safe HTML: escape, link https URLs, blank lines = paragraphs, newlines = <br>. */
function richText(text: string, linkColor: string): string {
  return escapeHtml(text.trim())
    .split(/\n\s*\n/)
    .map((para) =>
      `<p style="line-height:1.6;margin:0 0 12px">${para
        .replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" style="color:${linkColor}">${u}</a>`)
        .replace(/\n/g, "<br>")}</p>`,
    )
    .join("");
}

function textColorFor(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const x = c / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? "#1c1917" : "#ffffff";
}

/** Brand colors that are too light for text on white fall back to dark links. */
function linkColor(brandHex: string): string {
  return textColorFor(brandHex) === "#ffffff" ? brandHex : "#1c1917";
}

function brand(p: Product): string {
  return p.brand_color && /^#[0-9a-f]{6}$/i.test(p.brand_color) ? p.brand_color : EMAIL_DEFAULTS.brand_color;
}

function layout(p: Product, v: Vars, inner: string, unsubscribeUrl: string): string {
  const color = brand(p);
  const header = p.logo_url
    ? `<img src="${escapeHtml(p.logo_url)}" alt="${escapeHtml(p.name)}" style="max-height:40px;max-width:200px;display:block;margin:0 0 24px;border:0">`
    : `<p style="font-size:14px;font-weight:600;margin:0 0 24px">${escapeHtml(p.name)}</p>`;
  const footer = escapeHtml(fill(field(p, "footer_text"), v)).replace(/\n/g, "<br>");
  return `<!doctype html><html><head><meta name="color-scheme" content="light"></head>
<body style="margin:0;background:#f5f5f4;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1c1917">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" style="max-width:520px;background:#fff;border-radius:12px;border-top:4px solid ${color}" cellpadding="0" cellspacing="0"><tr><td style="padding:32px">
${header}${inner}
</td></tr></table>
<p style="font-size:12px;line-height:1.5;color:#78716c;margin:16px 0 0;max-width:520px">${footer}<br>
<a href="${unsubscribeUrl}" style="color:#78716c">Unsubscribe</a></p>
</td></tr></table></body></html>`;
}

const heading = (t: string) => `<h1 style="font-size:20px;line-height:1.3;margin:0 0 12px">${escapeHtml(t)}</h1>`;

export function confirmEmail(p: Product, to: string, confirmUrl: string, unsubscribeUrl: string): OutgoingEmail {
  const v = vars(p, null, null);
  const color = brand(p);
  const subject = fill(field(p, "confirm_subject"), v).replace(/\s+/g, " ").trim();
  const body = fill(field(p, "confirm_body"), v);
  const label = fill(field(p, "confirm_button"), v);
  const inner = `${heading(fill(field(p, "confirm_heading"), v))}${richText(body, linkColor(color))}
<p style="margin:24px 0"><a href="${confirmUrl}" style="background:${color};color:${textColorFor(color)};text-decoration:none;padding:12px 20px;border-radius:8px;display:inline-block;font-weight:600">${escapeHtml(label)}</a></p>
<p style="font-size:13px;color:#78716c;line-height:1.5;margin:0">If you didn't sign up, ignore this email and you won't hear from us again.</p>`;
  return {
    to,
    unsubscribeUrl,
    subject,
    html: layout(p, v, inner, unsubscribeUrl),
    text: `${body.trim()}\n\n${label}: ${confirmUrl}\n\nIf you didn't sign up, ignore this email.\n\n${fill(field(p, "footer_text"), v)}\nUnsubscribe: ${unsubscribeUrl}`,
  };
}

export function welcomeEmail(p: Product, to: string, position: number, shareUrl: string | null, unsubscribeUrl: string): OutgoingEmail {
  const v = vars(p, position, shareUrl);
  const color = brand(p);
  const subject = fill(field(p, "welcome_subject"), v).replace(/\s+/g, " ").trim();
  const body = fill(field(p, "welcome_body"), v);
  const shareText = shareUrl ? fill(field(p, "welcome_share_text"), v) : "";
  const share = shareUrl
    ? `<div style="margin-top:20px">${richText(shareText, linkColor(color))}</div>
<p style="margin:0;padding:12px;background:#f5f5f4;border-radius:8px;font-family:monospace;font-size:13px;word-break:break-all"><a href="${escapeHtml(shareUrl)}" style="color:${linkColor(color)}">${escapeHtml(shareUrl)}</a></p>`
    : "";
  const inner = `${heading(fill(field(p, "welcome_heading"), v))}${richText(body, linkColor(color))}${share}`;
  return {
    to,
    unsubscribeUrl,
    subject,
    html: layout(p, v, inner, unsubscribeUrl),
    text: `${fill(field(p, "welcome_heading"), v)}\n\n${body.trim()}\n${shareUrl ? `\n${shareText.trim()}\n${shareUrl}\n` : ""}\n${fill(field(p, "footer_text"), v)}\nUnsubscribe: ${unsubscribeUrl}`,
  };
}
