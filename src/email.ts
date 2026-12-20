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

function layout(product: Product, inner: string, unsubscribeUrl: string): string {
  const name = escapeHtml(product.name);
  return `<!doctype html><html><body style="margin:0;background:#f5f5f4;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#1c1917">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" style="max-width:520px;background:#fff;border-radius:12px;padding:32px" cellpadding="0" cellspacing="0"><tr><td>
<p style="font-size:14px;font-weight:600;margin:0 0 24px">${name}</p>
${inner}
</td></tr></table>
<p style="font-size:12px;color:#78716c;margin:16px 0 0">You're getting this because this address joined the ${name} waitlist.
<a href="${unsubscribeUrl}" style="color:#78716c">Unsubscribe</a></p>
</td></tr></table></body></html>`;
}

const button = (url: string, label: string) =>
  `<p style="margin:24px 0"><a href="${url}" style="background:#1c1917;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;display:inline-block;font-weight:600">${label}</a></p>`;

export function confirmEmail(product: Product, to: string, confirmUrl: string, unsubscribeUrl: string): OutgoingEmail {
  const n = product.name;
  return {
    to,
    unsubscribeUrl,
    subject: `Confirm your spot on the ${n} waitlist`,
    html: layout(
      product,
      `<h1 style="font-size:20px;margin:0 0 12px">One click to confirm</h1>
<p style="line-height:1.6;margin:0">Thanks for joining the ${escapeHtml(n)} waitlist. Confirm your email so we can let you know when it's ready.</p>
${button(confirmUrl, "Confirm my spot")}
<p style="font-size:13px;color:#78716c;line-height:1.5;margin:0">If you didn't sign up, ignore this email and you won't hear from us again.</p>`,
      unsubscribeUrl,
    ),
    text: `Thanks for joining the ${n} waitlist.\n\nConfirm your spot: ${confirmUrl}\n\nIf you didn't sign up, ignore this email.\n\nUnsubscribe: ${unsubscribeUrl}`,
  };
}

export function welcomeEmail(
  product: Product,
  to: string,
  position: number,
  shareUrl: string | null,
  unsubscribeUrl: string,
): OutgoingEmail {
  const n = product.name;
  const share = shareUrl
    ? `<p style="line-height:1.6;margin:16px 0 0">Want earlier access? Share your link. Each friend who joins and confirms moves you up ${product.referral_boost} places.</p>
<p style="margin:12px 0 0;padding:12px;background:#f5f5f4;border-radius:8px;font-family:monospace;font-size:13px;word-break:break-all">${escapeHtml(shareUrl)}</p>`
    : "";
  return {
    to,
    unsubscribeUrl,
    subject: `You're on the ${n} waitlist (#${position})`,
    html: layout(
      product,
      `<h1 style="font-size:20px;margin:0 0 12px">You're in. You're #${position}.</h1>
<p style="line-height:1.6;margin:0">We'll email you as soon as ${escapeHtml(n)} is ready for you.</p>${share}`,
      unsubscribeUrl,
    ),
    text: `You're on the ${n} waitlist. Your position: #${position}.\n${shareUrl ? `\nShare your link to move up: ${shareUrl}\n` : ""}\nUnsubscribe: ${unsubscribeUrl}`,
  };
}
