import { createRemoteJWKSet, jwtVerify } from "jose";
import { clip, json, log, normalizeEmail, safeEqual, type Product } from "./util";
import ADMIN_HTML from "./admin-page.html";
import { confirmEmail, EMAIL_DEFAULTS, EMAIL_FIELDS, sendEmail, welcomeEmail } from "./email";
import {
  deleteSubmissions, exportSubmissions, getSnippet, listForms, listSubmissions, MAX_IDS, previewReceipt, readIds, sendFormTest,
  setSubmissionStatus, upsertForm,
} from "./forms-admin";

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null; // caches public keys only, no request state

type AuthResult = { ok: true } | { ok: false; response: Response };

async function authorize(req: Request, env: Env): Promise<AuthResult> {
  // Preferred: Cloudflare Access in front of /admin*
  if (env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
    const token = req.headers.get("cf-access-jwt-assertion");
    if (!token) return { ok: false, response: json({ error: "access_required" }, 401) };
    const issuer = `https://${env.ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, "")}`;
    jwks ??= createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    try {
      await jwtVerify(token, jwks, { issuer, audience: env.ACCESS_AUD });
      return { ok: true };
    } catch (e) {
      log("warn", "admin.access_jwt_invalid", { error: String(e) });
      return { ok: false, response: json({ error: "access_denied" }, 403) };
    }
  }

  // Fallback: ADMIN_TOKEN as Bearer token or Basic auth password
  if (!env.ADMIN_TOKEN) return { ok: false, response: json({ error: "admin_disabled" }, 503) };
  const h = req.headers.get("authorization") || "";
  let supplied = "";
  if (h.startsWith("Bearer ")) supplied = h.slice(7);
  else if (h.startsWith("Basic ")) {
    try { supplied = atob(h.slice(6)).split(":").slice(1).join(":"); } catch { /* ignore */ }
  }
  if (supplied && (await safeEqual(supplied, env.ADMIN_TOKEN))) return { ok: true };
  return {
    ok: false,
    response: new Response("Authentication required", {
      status: 401,
      headers: { "www-authenticate": 'Basic realm="waitlist admin", charset="UTF-8"' },
    }),
  };
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

function validOrigin(o: unknown): o is string {
  if (typeof o !== "string") return false;
  try {
    const u = new URL(o);
    return (u.protocol === "https:" || u.hostname === "localhost") && u.origin === o;
  } catch {
    return false;
  }
}

function validUrl(v: unknown): string | null {
  const s = clip(v, 500);
  if (!s) return null;
  try { return new URL(s).protocol.startsWith("http") ? s : null; } catch { return null; }
}

type ProductInput = Omit<Product, "id">;

const LIMITS: Record<(typeof EMAIL_FIELDS)[number], number> = {
  confirm_subject: 150, confirm_heading: 150, confirm_body: 2000, confirm_button: 40,
  welcome_subject: 150, welcome_heading: 150, welcome_body: 2000, welcome_share_text: 500, footer_text: 500,
};

/** Validates the product form. `forPreview` relaxes the fields that don't affect rendering. */
function parseProductInput(b: Record<string, unknown>, forPreview = false): { error: string } | { value: ProductInput } {
  const slug = clip(b.slug, 40) ?? (forPreview ? "preview" : null);
  const name = clip(b.name, 80);
  const from = clip(b.from_email, 200) ?? (forPreview ? "Preview <preview@example.com>" : null);
  if (!slug || !SLUG_RE.test(slug)) return { error: "slug must be 2-40 chars: a-z, 0-9, -" };
  if (!name) return { error: "name required" };
  const fromAddr = from?.match(/<([^>]+)>/)?.[1] ?? from;
  if (!from || !normalizeEmail(fromAddr)) return { error: 'from_email must look like "Name <hello@domain.com>"' };

  const origins = Array.isArray(b.allowed_origins) ? b.allowed_origins : [];
  if (!origins.every(validOrigin)) return { error: "allowed_origins must be origins like https://example.com" };

  const replyTo = clip(b.reply_to, 200);
  if (replyTo && !normalizeEmail(replyTo)) return { error: "reply_to must be an email address" };

  const brandColor = clip(b.brand_color, 7);
  if (brandColor && !/^#[0-9a-f]{6}$/i.test(brandColor)) return { error: "brand_color must be a hex color like #4f46e5" };

  const logo = clip(b.logo_url, 500);
  if (logo) {
    try { if (new URL(logo).protocol !== "https:") throw 0; } catch { return { error: "logo_url must be an https:// image URL" }; }
  }

  const email = Object.fromEntries(EMAIL_FIELDS.map((f) => {
    const v = typeof b[f] === "string" ? (b[f] as string).replace(/\r\n/g, "\n").trim().slice(0, LIMITS[f]) : "";
    return [f, v || null];
  })) as Record<(typeof EMAIL_FIELDS)[number], string | null>;

  return {
    value: {
      slug, name, from_email: from, reply_to: replyTo, site_url: validUrl(b.site_url),
      allowed_origins: JSON.stringify(origins), confirm_redirect_url: validUrl(b.confirm_redirect_url),
      ses_config_set: clip(b.ses_config_set, 64), double_opt_in: b.double_opt_in === false ? 0 : 1,
      referral_boost: Number.isInteger(b.referral_boost) ? Math.max(0, Math.min(1000, b.referral_boost as number)) : 5,
      brand_color: brandColor, logo_url: logo, ...email,
    },
  };
}

const PRODUCT_COLS = [
  "slug", "name", "from_email", "reply_to", "site_url", "allowed_origins", "confirm_redirect_url", "ses_config_set",
  "double_opt_in", "referral_boost", "brand_color", "logo_url", ...EMAIL_FIELDS,
] as const;

async function upsertProduct(req: Request, env: Env): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) return json({ error: "invalid_json" }, 400);
  const parsed = parseProductInput(b);
  if ("error" in parsed) return json({ error: parsed.error }, 400);
  const v = parsed.value;

  const placeholders = PRODUCT_COLS.map((_, i) => `?${i + 1}`).join(", ");
  const updates = PRODUCT_COLS.slice(1).map((c, i) => `${c} = ?${i + 2}`).join(", ");
  const row = await env.DB.prepare(
    `INSERT INTO products (${PRODUCT_COLS.join(", ")}) VALUES (${placeholders})
     ON CONFLICT (slug) DO UPDATE SET ${updates} RETURNING *`,
  ).bind(...PRODUCT_COLS.map((c) => v[c])).first<Product>();

  // Every product has a waitlist row in forms (on/off, extra fields, alerts).
  await env.DB.prepare(
    `INSERT OR IGNORE INTO forms (product_id, slug, name, kind, fields, send_receipt, alerts_enabled)
     VALUES (?, 'waitlist', 'Waitlist', 'waitlist', '{}', 0, 0)`,
  ).bind(row!.id).run();

  log("info", "admin.product_saved", { slug: v.slug });
  return json({ ok: true, product: row });
}

function sampleLinks(url: URL, p: ProductInput) {
  const base = url.origin;
  return {
    confirmUrl: `${base}/confirm?t=preview`,
    unsubscribeUrl: `${base}/unsubscribe?t=preview`,
    shareUrl: p.site_url ? `${p.site_url}${p.site_url.includes("?") ? "&" : "?"}ref=k7mx2qpa` : null,
  };
}

/** Renders an email from unsaved form values so the admin can preview it. */
async function previewEmail(req: Request, url: URL): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) return json({ error: "invalid_json" }, 400);
  const parsed = parseProductInput(b, true);
  if ("error" in parsed) return json({ error: parsed.error }, 400);
  const p = { id: 0, ...parsed.value };
  const l = sampleLinks(url, p);
  const msg = b.type === "welcome"
    ? welcomeEmail(p, "you@example.com", 42, l.shareUrl, l.unsubscribeUrl)
    : confirmEmail(p, "you@example.com", l.confirmUrl, l.unsubscribeUrl);
  return json({ subject: msg.subject, html: msg.html, text: msg.text });
}

/** Sends both emails, using the saved settings, to one address. */
async function sendTestEmails(req: Request, url: URL, env: Env): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const to = normalizeEmail(b?.to);
  if (!to) return json({ error: "Enter a valid recipient email" }, 400);
  const p = await env.DB.prepare("SELECT * FROM products WHERE slug = ?").bind(clip(b?.slug, 40)).first<Product>();
  if (!p) return json({ error: "Save the product first" }, 404);
  const l = sampleLinks(url, p);
  const results = [];
  for (const msg of [
    confirmEmail(p, to, l.confirmUrl, l.unsubscribeUrl),
    welcomeEmail(p, to, 42, l.shareUrl, l.unsubscribeUrl),
  ]) {
    msg.subject = `[Test] ${msg.subject}`;
    results.push(await sendEmail(env, p, msg));
  }
  const dryRun = env.SES_DRY_RUN === "true" || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY;
  if (results.every(Boolean)) return json({ ok: true, dry_run: dryRun });
  return json({ error: "SES rejected the email. Check the Worker logs (email.ses_failed) for the reason." }, 502);
}

async function listProducts(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT p.*,
       COALESCE(SUM(s.status = 'pending'), 0)      AS pending,
       COALESCE(SUM(s.status = 'confirmed'), 0)    AS confirmed,
       COALESCE(SUM(s.status = 'unsubscribed'), 0) AS unsubscribed,
       COALESCE(SUM(s.status = 'confirmed' AND s.confirmed_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')), 0) AS confirmed_7d
     FROM products p LEFT JOIN signups s ON s.product_id = p.id
     GROUP BY p.id ORDER BY p.created_at DESC`,
  ).all();
  return json({ products: results });
}

const SIGNUP_COLS = "s.id, s.email, s.status, s.ref_code, s.referral_count, s.source, s.utm_source, s.utm_medium, s.utm_campaign, s.created_at, s.confirmed_at, s.unsubscribed_at, s.extra";

function signupFilter(url: URL): { where: string; binds: unknown[] } | null {
  const slug = url.searchParams.get("product");
  if (!slug) return null;
  const status = url.searchParams.get("status");
  const binds: unknown[] = [slug];
  let where = "p.slug = ?";
  if (status && ["pending", "confirmed", "unsubscribed"].includes(status)) {
    where += " AND s.status = ?";
    binds.push(status);
  }
  return { where, binds };
}

async function listSignups(url: URL, env: Env): Promise<Response> {
  const f = signupFilter(url);
  if (!f) return json({ error: "product required" }, 400);
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 100));
  const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
  const { results } = await env.DB.prepare(
    `SELECT ${SIGNUP_COLS} FROM signups s JOIN products p ON p.id = s.product_id
     WHERE ${f.where} ORDER BY s.id DESC LIMIT ? OFFSET ?`,
  ).bind(...f.binds, limit, offset).all<Record<string, unknown>>();
  const signups = results.map((r) => {
    let extra: unknown = null;
    try { extra = typeof r.extra === "string" ? JSON.parse(r.extra) : null; } catch { /* ignore */ }
    return { ...r, extra };
  });
  return json({ signups, limit, offset });
}

/**
 * POST /admin/api/signups/delete { ids: [...] }: permanent. People the signup referred stay on the list
 * without a referrer, and whoever referred it loses the credit for it.
 */
async function deleteSignups(req: Request, env: Env): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const ids = readIds(b);
  if (!ids) return json({ error: `ids must be a list of 1 to ${MAX_IDS} signup ids` }, 400);
  const list = ids.map((_, i) => `?${i + 1}`).join(", ");
  const [, , res] = await env.DB.batch([
    // confirmed_at stays set after an unsubscribe, so it marks every signup that earned its referrer a credit.
    env.DB.prepare(
      `UPDATE signups SET referral_count = MAX(0, referral_count - (
         SELECT COUNT(*) FROM signups d WHERE d.referred_by = signups.id AND d.confirmed_at IS NOT NULL AND d.id IN (${list})))
       WHERE id IN (SELECT referred_by FROM signups WHERE id IN (${list}) AND confirmed_at IS NOT NULL)`,
    ).bind(...ids),
    env.DB.prepare(`UPDATE signups SET referred_by = NULL WHERE referred_by IN (${list})`).bind(...ids),
    env.DB.prepare(`DELETE FROM signups WHERE id IN (${list})`).bind(...ids),
  ]);
  log("info", "admin.signups_deleted", { count: res.meta.changes });
  return json({ ok: true, deleted: res.meta.changes });
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = Array.isArray(v) ? v.map(String).join("; ") : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // avoid spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function exportCsv(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  const f = signupFilter(url);
  if (!f) return json({ error: "product required" }, 400);
  const cols = ["id", "email", "status", "ref_code", "referral_count", "source", "utm_source", "utm_medium", "utm_campaign", "created_at", "confirmed_at", "unsubscribed_at"];
  // One column per extra field key seen on this product's signups.
  const { results: keyRows } = await env.DB.prepare(
    `SELECT DISTINCT j.key AS k FROM signups s JOIN products p ON p.id = s.product_id, json_each(s.extra) j
     WHERE p.slug = ? AND s.extra IS NOT NULL ORDER BY j.key`,
  ).bind(f.binds[0]).all<{ k: string }>();
  const extraKeys = keyRows.map((r) => r.k);
  const header = [...cols, ...extraKeys.map((k) => (cols.includes(k) ? `extra.${k}` : k))];
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();

  const pump = async () => {
    try {
      await writer.write(enc.encode(header.map(csvCell).join(",") + "\n"));
      let lastId = 0;
      for (;;) {
        const { results } = await env.DB.prepare(
          `SELECT ${SIGNUP_COLS} FROM signups s JOIN products p ON p.id = s.product_id
           WHERE ${f.where} AND s.id > ? ORDER BY s.id LIMIT 1000`,
        ).bind(...f.binds, lastId).all<Record<string, unknown>>();
        if (!results.length) break;
        const lines = results.map((r) => {
          let extra: Record<string, unknown> = {};
          try { extra = typeof r.extra === "string" ? JSON.parse(r.extra) : {}; } catch { /* ignore */ }
          return [...cols.map((c) => r[c]), ...extraKeys.map((k) => extra[k])].map(csvCell).join(",");
        });
        await writer.write(enc.encode(lines.join("\n") + "\n"));
        lastId = Number(results[results.length - 1].id);
      }
      await writer.close();
    } catch (e) {
      log("error", "admin.export_failed", { error: String(e) });
      await writer.abort(e);
    }
  };
  ctx.waitUntil(pump());

  const name = `${url.searchParams.get("product")}-${url.searchParams.get("status") || "all"}.csv`;
  return new Response(readable, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"` },
  });
}

export async function handleAdmin(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const auth = await authorize(req, env);
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const path = url.pathname;

  if (path === "/admin" || path === "/admin/") {
    return new Response(ADMIN_HTML, {
      headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "cache-control": "no-store" },
    });
  }

  if (req.method === "POST") {
    // CSRF guard: JSON-only and same-origin
    const origin = req.headers.get("origin");
    if (!(req.headers.get("content-type") || "").includes("application/json") || (origin && origin !== url.origin)) {
      return json({ error: "forbidden" }, 403);
    }
  }

  if (path === "/admin/api/products" && req.method === "GET") return listProducts(env);
  if (path === "/admin/api/products" && req.method === "POST") return upsertProduct(req, env);
  if (path === "/admin/api/signups" && req.method === "GET") return listSignups(url, env);
  if (path === "/admin/api/signups/delete" && req.method === "POST") return deleteSignups(req, env);
  if (path === "/admin/api/export" && req.method === "GET") return await exportCsv(url, env, ctx);
  if (path === "/admin/api/email-defaults" && req.method === "GET") return json(EMAIL_DEFAULTS);
  if (path === "/admin/api/preview" && req.method === "POST") return previewEmail(req, url);
  if (path === "/admin/api/test-email" && req.method === "POST") return sendTestEmails(req, url, env);
  if (path === "/admin/api/forms" && req.method === "GET") return listForms(url, env);
  if (path === "/admin/api/forms" && req.method === "POST") return upsertForm(req, env);
  if (path === "/admin/api/forms/snippet" && req.method === "GET") return getSnippet(req, url, env);
  if (path === "/admin/api/forms/preview" && req.method === "POST") return previewReceipt(req, env);
  if (path === "/admin/api/forms/test-email" && req.method === "POST") return sendFormTest(req, url, env);
  if (path === "/admin/api/submissions" && req.method === "GET") return listSubmissions(url, env);
  if (path === "/admin/api/submissions/status" && req.method === "POST") return setSubmissionStatus(req, env);
  if (path === "/admin/api/submissions/delete" && req.method === "POST") return deleteSubmissions(req, env);
  if (path === "/admin/api/submissions/export" && req.method === "GET") return exportSubmissions(url, env, ctx);
  return json({ error: "not_found" }, 404);
}
