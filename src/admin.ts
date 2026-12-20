import { createRemoteJWKSet, jwtVerify } from "jose";
import { clip, json, log, normalizeEmail, safeEqual, type Product } from "./util";
import { ADMIN_HTML } from "./admin-page";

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

async function upsertProduct(req: Request, env: Env): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) return json({ error: "invalid_json" }, 400);

  const slug = clip(b.slug, 40);
  const name = clip(b.name, 80);
  const from = clip(b.from_email, 200);
  if (!slug || !SLUG_RE.test(slug)) return json({ error: "slug must be 2-40 chars: a-z, 0-9, -" }, 400);
  if (!name) return json({ error: "name required" }, 400);
  const fromAddr = from?.match(/<([^>]+)>/)?.[1] ?? from;
  if (!from || !normalizeEmail(fromAddr)) return json({ error: 'from_email must look like "Name <hello@domain.com>"' }, 400);

  const origins = Array.isArray(b.allowed_origins) ? b.allowed_origins : [];
  if (!origins.every(validOrigin)) return json({ error: "allowed_origins must be origins like https://example.com" }, 400);

  const replyTo = clip(b.reply_to, 200);
  if (replyTo && !normalizeEmail(replyTo)) return json({ error: "reply_to must be an email address" }, 400);

  const boost = Number.isInteger(b.referral_boost) ? Math.max(0, Math.min(1000, b.referral_boost as number)) : 5;

  const row = await env.DB.prepare(
    `INSERT INTO products (slug, name, from_email, reply_to, site_url, allowed_origins, confirm_redirect_url, ses_config_set, double_opt_in, referral_boost)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT (slug) DO UPDATE SET name = ?2, from_email = ?3, reply_to = ?4, site_url = ?5, allowed_origins = ?6,
       confirm_redirect_url = ?7, ses_config_set = ?8, double_opt_in = ?9, referral_boost = ?10
     RETURNING *`,
  ).bind(
    slug, name, from, replyTo, validUrl(b.site_url), JSON.stringify(origins),
    validUrl(b.confirm_redirect_url), clip(b.ses_config_set, 64), b.double_opt_in === false ? 0 : 1, boost,
  ).first<Product>();

  log("info", "admin.product_saved", { slug });
  return json({ ok: true, product: row });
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

const SIGNUP_COLS = "s.id, s.email, s.status, s.ref_code, s.referral_count, s.source, s.utm_source, s.utm_medium, s.utm_campaign, s.created_at, s.confirmed_at, s.unsubscribed_at";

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
  ).bind(...f.binds, limit, offset).all();
  return json({ signups: results, limit, offset });
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // avoid spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function exportCsv(url: URL, env: Env, ctx: ExecutionContext): Response {
  const f = signupFilter(url);
  if (!f) return json({ error: "product required" }, 400);
  const cols = ["id", "email", "status", "ref_code", "referral_count", "source", "utm_source", "utm_medium", "utm_campaign", "created_at", "confirmed_at", "unsubscribed_at"];
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();

  const pump = async () => {
    try {
      await writer.write(enc.encode(cols.join(",") + "\n"));
      let lastId = 0;
      for (;;) {
        const { results } = await env.DB.prepare(
          `SELECT ${SIGNUP_COLS} FROM signups s JOIN products p ON p.id = s.product_id
           WHERE ${f.where} AND s.id > ? ORDER BY s.id LIMIT 1000`,
        ).bind(...f.binds, lastId).all<Record<string, unknown>>();
        if (!results.length) break;
        await writer.write(enc.encode(results.map((r) => cols.map((c) => csvCell(r[c])).join(",")).join("\n") + "\n"));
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
  if (path === "/admin/api/export" && req.method === "GET") return exportCsv(url, env, ctx);
  return json({ error: "not_found" }, 404);
}
