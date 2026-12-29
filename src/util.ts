export interface Product {
  id: number;
  slug: string;
  name: string;
  from_email: string;
  reply_to: string | null;
  site_url: string | null;
  allowed_origins: string;
  confirm_redirect_url: string | null;
  ses_config_set: string | null;
  double_opt_in: number;
  referral_boost: number;
  brand_color: string | null;
  logo_url: string | null;
  confirm_subject: string | null;
  confirm_heading: string | null;
  confirm_body: string | null;
  confirm_button: string | null;
  welcome_subject: string | null;
  welcome_heading: string | null;
  welcome_body: string | null;
  welcome_share_text: string | null;
  footer_text: string | null;
}

export interface Form {
  id: number;
  product_id: number;
  slug: string;
  name: string;
  active: number;
  fields: string;     // JSON: {"email":"required","phone":"optional"}
  custom_fields: string; // JSON: CustomField[], see custom-fields.ts
  notify_to: string;  // JSON array of addresses
  send_receipt: number;
  receipt_subject: string | null;
  receipt_body: string | null;
  success_redirect_url: string | null;
  kind: "form" | "waitlist";
  alerts_enabled: number;
  created_at: string;
}

export interface Signup {
  id: number;
  product_id: number;
  email: string;
  status: "pending" | "confirmed" | "unsubscribed";
  ref_code: string;
  referred_by: number | null;
  referral_count: number;
  confirm_sent_at: string | null;
  extra: string | null;
}

const enc = new TextEncoder();

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

export function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY" },
  });
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function simplePage(title: string, message: string): Response {
  return html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 20px;color:#1a1a1a;line-height:1.5}
h1{font-size:1.4rem}button{font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#1a1a1a;color:#fff;cursor:pointer}</style>
</head><body><h1>${escapeHtml(title)}</h1>${message}</body></html>`);
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const e = raw.trim().toLowerCase();
  if (e.length > 254 || !EMAIL_RE.test(e)) return null;
  return e;
}

export function clip(v: unknown, max = 120): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

const B32 = "abcdefghjkmnpqrstuvwxyz23456789";
export function randomCode(len = 8): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => B32[b % B32.length]).join("");
}

function b64url(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Signed token for confirm/unsubscribe links: "<id>.<sig>" */
export async function signToken(secret: string, action: string, id: number): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(`${action}:${id}`));
  return `${id}.${b64url(sig)}`;
}

export async function verifyToken(secret: string, action: string, token: string | null): Promise<number | null> {
  if (!token) return null;
  const m = /^(\d+)\.([A-Za-z0-9_-]+)$/.exec(token);
  if (!m) return null;
  const id = Number(m[1]);
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64url(m[2]), enc.encode(`${action}:${id}`));
    return ok ? id : null;
  } catch {
    return null;
  }
}

export async function hashIp(secret: string, ip: string | null): Promise<string | null> {
  if (!ip) return null;
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(`ip:${ip}`));
  return b64url(sig).slice(0, 22);
}

/** Constant-time string comparison via SHA-256 digests (equal length). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

export function parseOrigins(p: Product): string[] {
  try {
    const v = JSON.parse(p.allowed_origins);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export function log(level: "info" | "warn" | "error", msg: string, extra: Record<string, unknown> = {}): void {
  console[level === "info" ? "log" : level](JSON.stringify({ level, msg, ...extra }));
}
