import { confirmEmail, sendEmail, welcomeEmail } from "./email";
import {
  clip, escapeHtml, hashIp, json, log, normalizeEmail, parseOrigins, randomCode,
  signToken, simplePage, verifyToken, type Product, type Signup,
} from "./util";

const MAX_SIGNUPS_PER_IP_PER_10_MIN = 5;
const RESEND_AFTER_MINUTES = 10;

function baseUrl(env: Env, req: Request): string {
  return (env.PUBLIC_BASE_URL || new URL(req.url).origin).replace(/\/$/, "");
}

function shareUrl(p: Product, code: string): string | null {
  if (!p.site_url) return null;
  return `${p.site_url}${p.site_url.includes("?") ? "&" : "?"}ref=${code}`;
}

export async function getProduct(env: Env, slug: string | null): Promise<Product | null> {
  if (!slug) return null;
  return env.DB.prepare("SELECT * FROM products WHERE slug = ?").bind(slug).first<Product>();
}

export async function position(env: Env, p: Product, signupId: number): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) + 1 AS pos FROM signups s,
       (SELECT id - referral_count * ?1 AS score FROM signups WHERE id = ?2) me
     WHERE s.product_id = ?3 AND s.status != 'unsubscribed' AND (s.id - s.referral_count * ?1) < me.score`,
  ).bind(p.referral_boost, signupId, p.id).first<{ pos: number }>();
  return row?.pos ?? 1;
}

/** Is this origin allowed by any product? Used for CORS preflight, where no body is available. */
export async function originKnown(env: Env, origin: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS ok FROM products, json_each(products.allowed_origins) WHERE json_each.value = ? LIMIT 1",
  ).bind(origin).first();
  return !!row;
}

export function corsHeaders(origin: string): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const ct = req.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    const v = await req.json().catch(() => ({}));
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  }
  if (ct.includes("form")) {
    const fd = await req.formData();
    const out: Record<string, unknown> = {};
    fd.forEach((v, k) => { if (typeof v === "string") out[k] = v; });
    return out;
  }
  return {};
}

async function verifyTurnstile(env: Env, token: unknown, ip: string | null): Promise<boolean> {
  if (!env.TURNSTILE_SECRET) return true; // Turnstile not configured
  if (typeof token !== "string" || !token) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const data = (await res.json().catch(() => ({}))) as { success?: boolean };
  return data.success === true;
}

async function sendConfirm(env: Env, req: Request, p: Product, s: { id: number; email: string }): Promise<void> {
  const base = baseUrl(env, req);
  const confirmUrl = `${base}/confirm?t=${await signToken(env.TOKEN_SECRET, "confirm", s.id)}`;
  const unsubUrl = `${base}/unsubscribe?t=${await signToken(env.TOKEN_SECRET, "unsub", s.id)}`;
  if (await sendEmail(env, p, confirmEmail(p, s.email, confirmUrl, unsubUrl))) {
    await env.DB.prepare("UPDATE signups SET confirm_sent_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
      .bind(s.id).run();
  }
}

async function sendWelcome(env: Env, req: Request, p: Product, s: { id: number; email: string; ref_code: string }): Promise<void> {
  const unsubUrl = `${baseUrl(env, req)}/unsubscribe?t=${await signToken(env.TOKEN_SECRET, "unsub", s.id)}`;
  const pos = await position(env, p, s.id);
  await sendEmail(env, p, welcomeEmail(p, s.email, pos, shareUrl(p, s.ref_code), unsubUrl));
}

/** Marks a signup confirmed (once) and credits whoever referred it. Returns true if it changed. */
async function markConfirmed(env: Env, id: number): Promise<boolean> {
  const row = await env.DB.prepare(
    `UPDATE signups SET status = 'confirmed', confirmed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
     WHERE id = ? AND status = 'pending' RETURNING referred_by`,
  ).bind(id).first<{ referred_by: number | null }>();
  if (!row) return false;
  if (row.referred_by) {
    await env.DB.prepare("UPDATE signups SET referral_count = referral_count + 1 WHERE id = ?").bind(row.referred_by).run();
  }
  return true;
}

export async function handleJoin(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const body = await readBody(req);
  const origin = req.headers.get("origin");
  const wantsHtml = (req.headers.get("accept") || "").includes("text/html") && !origin?.startsWith("null");

  const product = await getProduct(env, clip(body.product ?? url.searchParams.get("product"), 64));
  if (!product) return json({ ok: false, error: "unknown_product" }, 404);

  const origins = parseOrigins(product);
  if (!origin || !origins.includes(origin)) {
    log("warn", "join.origin_rejected", { product: product.slug, origin });
    return json({ ok: false, error: "origin_not_allowed" }, 403);
  }
  const cors = corsHeaders(origin);

  const respond = (data: Record<string, unknown>, status = 200): Response => {
    if (wantsHtml && status === 200) {
      const target = product.site_url || origin;
      const sep = target.includes("?") ? "&" : "?";
      return Response.redirect(`${target}${sep}waitlist=${data.status ?? "pending"}`, 303);
    }
    return json(data, status, cors);
  };

  // Honeypot: bots fill hidden fields. Pretend success.
  if (clip(body.website)) return respond({ ok: true, status: "pending" });

  const email = normalizeEmail(body.email);
  if (!email) return json({ ok: false, error: "invalid_email" }, 400, cors);

  const ip = req.headers.get("cf-connecting-ip");
  if (!(await verifyTurnstile(env, body["cf-turnstile-response"] ?? body.turnstile, ip))) {
    return json({ ok: false, error: "verification_failed" }, 400, cors);
  }

  const ipHash = await hashIp(env.TOKEN_SECRET, ip);
  if (ipHash) {
    const recent = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM signups WHERE ip_hash = ? AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-10 minutes')",
    ).bind(ipHash).first<{ n: number }>();
    if ((recent?.n ?? 0) >= MAX_SIGNUPS_PER_IP_PER_10_MIN) return json({ ok: false, error: "rate_limited" }, 429, cors);
  }

  const existing = await env.DB.prepare("SELECT * FROM signups WHERE product_id = ? AND email = ?")
    .bind(product.id, email).first<Signup>();

  if (existing) {
    if (existing.status === "confirmed") return respond({ ok: true, status: "confirmed" });
    if (existing.status === "unsubscribed") {
      // Re-joining is fresh consent: back to pending, confirm again.
      await env.DB.prepare("UPDATE signups SET status = 'pending', unsubscribed_at = NULL WHERE id = ?").bind(existing.id).run();
      ctx.waitUntil(sendConfirm(env, req, product, existing));
      return respond({ ok: true, status: "pending" });
    }
    const last = existing.confirm_sent_at ? Date.parse(existing.confirm_sent_at) : 0;
    if (Date.now() - last > RESEND_AFTER_MINUTES * 60_000) ctx.waitUntil(sendConfirm(env, req, product, existing));
    return respond({ ok: true, status: "pending" });
  }

  let referredBy: number | null = null;
  const ref = clip(body.ref, 16);
  if (ref) {
    const r = await env.DB.prepare("SELECT id FROM signups WHERE ref_code = ? AND product_id = ?")
      .bind(ref, product.id).first<{ id: number }>();
    referredBy = r?.id ?? null;
  }

  const refCode = randomCode();
  const inserted = await env.DB.prepare(
    `INSERT INTO signups (product_id, email, ref_code, referred_by, source, utm_source, utm_medium, utm_campaign, ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (product_id, email) DO NOTHING
     RETURNING id`,
  ).bind(
    product.id, email, refCode, referredBy, clip(body.source),
    clip(body.utm_source), clip(body.utm_medium), clip(body.utm_campaign), ipHash,
  ).first<{ id: number }>();

  if (!inserted) return respond({ ok: true, status: "pending" }); // lost a race with a duplicate submit
  const signup = { id: inserted.id, email, ref_code: refCode };

  let status: "pending" | "confirmed" = "pending";
  if (product.double_opt_in) {
    ctx.waitUntil(sendConfirm(env, req, product, signup));
  } else {
    await markConfirmed(env, signup.id);
    status = "confirmed";
    ctx.waitUntil(sendWelcome(env, req, product, signup));
  }

  log("info", "join.created", { product: product.slug, status, referred: !!referredBy });
  return respond({
    ok: true,
    status,
    position: await position(env, product, signup.id),
    ref_code: refCode,
    share_url: shareUrl(product, refCode),
  });
}

export async function handleConfirm(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const id = await verifyToken(env.TOKEN_SECRET, "confirm", new URL(req.url).searchParams.get("t"));
  if (!id) return simplePage("Link not valid", "<p>This confirmation link is invalid or incomplete.</p>");

  const s = await env.DB.prepare("SELECT * FROM signups WHERE id = ?").bind(id).first<Signup>();
  if (!s) return simplePage("Link not valid", "<p>We couldn't find this signup.</p>");
  const p = (await env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(s.product_id).first<Product>())!;

  if (s.status === "unsubscribed") {
    return simplePage("You unsubscribed", `<p>This address was removed from the ${escapeHtml(p.name)} waitlist. Join again from the website if you change your mind.</p>`);
  }

  if (await markConfirmed(env, s.id)) ctx.waitUntil(sendWelcome(env, req, p, s));

  const pos = await position(env, p, s.id);
  if (p.confirm_redirect_url) {
    const sep = p.confirm_redirect_url.includes("?") ? "&" : "?";
    return Response.redirect(`${p.confirm_redirect_url}${sep}waitlist=confirmed&position=${pos}&ref=${s.ref_code}`, 303);
  }
  const share = shareUrl(p, s.ref_code);
  return simplePage(
    `You're on the ${p.name} waitlist`,
    `<p>Confirmed. You're <strong>#${pos}</strong>.</p>${
      share ? `<p>Share your link to move up ${p.referral_boost} places per friend who confirms:</p><p><code>${escapeHtml(share)}</code></p>` : ""
    }`,
  );
}

export async function handleUnsubscribe(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const token = url.searchParams.get("t");
  const id = await verifyToken(env.TOKEN_SECRET, "unsub", token);
  if (!id) return simplePage("Link not valid", "<p>This unsubscribe link is invalid or incomplete.</p>");

  const row = await env.DB.prepare(
    "SELECT s.status, p.name FROM signups s JOIN products p ON p.id = s.product_id WHERE s.id = ?",
  ).bind(id).first<{ status: string; name: string }>();
  if (!row) return simplePage("Link not valid", "<p>We couldn't find this signup.</p>");

  // GET shows a button so link scanners in mail clients can't unsubscribe people by prefetching.
  if (req.method === "GET") {
    if (row.status === "unsubscribed") return simplePage("Already unsubscribed", `<p>You won't get more emails about ${escapeHtml(row.name)}.</p>`);
    return simplePage(
      `Unsubscribe from ${row.name}?`,
      `<p>You'll be removed from the waitlist and won't get further emails.</p>
<form method="post" action="/unsubscribe?t=${encodeURIComponent(token!)}"><button type="submit">Unsubscribe</button></form>`,
    );
  }

  // POST: from the button above or from a mail client's one-click (RFC 8058) request.
  await env.DB.prepare(
    "UPDATE signups SET status = 'unsubscribed', unsubscribed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND status != 'unsubscribed'",
  ).bind(id).run();
  log("info", "unsubscribe", { id });
  return simplePage("Unsubscribed", `<p>Done. You won't get more emails about ${escapeHtml(row.name)}.</p>`);
}
