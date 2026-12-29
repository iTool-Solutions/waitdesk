// Generic forms: POST /submit stores any form's fields as one JSON object per submission.
import { checkCustomValue, parseCustomFields, type CustomField } from "./custom-fields";
import { alertEmail, receiptEmail, sendEmail } from "./email";
import { baseUrl, corsHeaders, readBody, verifyTurnstile, wantsHtml } from "./guard";
import { getProduct, handleJoin } from "./public";
import { clip, hashIp, json, log, normalizeEmail, parseOrigins, type Form, type Product, type Signup } from "./util";

const MAX_BODY_BYTES = 32 * 1024;
const MAX_FIELDS = 50;
const MAX_STRING = 5000;
const MAX_ARRAY_ITEMS = 20;
const MAX_ARRAY_ITEM = 500;
const MAX_META_BYTES = 2048;
const MAX_SUBMISSIONS_PER_IP_PER_10_MIN = 5;
const DUPLICATE_WINDOW_MINUTES = 10;
const RECEIPT_WINDOW_MINUTES = 60;

const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Built-in fields with their own checks. Any other key is a custom field, typed if the form defines it. */
export const STANDARD_FIELDS = ["name", "email", "phone", "subject", "company", "description"] as const;
export type StandardField = (typeof STANDARD_FIELDS)[number];
export type FieldRule = "required" | "optional";

const STRING_LIMITS: Record<string, number> = { name: 120, subject: 200, company: 120, description: MAX_STRING, message: MAX_STRING };

/** Top-level names in a plain HTML form post that are not form fields. */
const RESERVED = new Set(["product", "form", "website", "cf-turnstile-response", "turnstile", "source", "utm_source", "utm_medium", "utm_campaign"]);
/** Keys an admin can't give a custom field: they already mean something in /submit or /join. */
export const RESERVED_KEYS: ReadonlySet<string> = new Set([...RESERVED, ...STANDARD_FIELDS, "message", "ref"]);
const META_FROM_BODY = ["source", "utm_source", "utm_medium", "utm_campaign"] as const;

export function parseFieldRules(raw: string): Partial<Record<StandardField, FieldRule>> {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<Record<StandardField, FieldRule>> = {};
    for (const f of STANDARD_FIELDS) if (v[f] === "required" || v[f] === "optional") out[f] = v[f] as FieldRule;
    return out;
  } catch {
    return {};
  }
}

function validPhone(s: string): boolean {
  return /^[0-9+\-(). ]{6,20}$/.test(s) && (s.match(/\d/g)?.length ?? 0) >= 6;
}

function cleanString(v: string): string {
  return v.replace(/\r\n?/g, "\n").trim();
}

type Cleaned =
  | { ok: true; data: Record<string, unknown>; email: string | null; name: string | null }
  | { ok: false; fields: string[]; reason: string };

/** Applies the hard limits, the standard and custom field checks and the form's required fields. */
export function validateData(
  raw: unknown, rules: Partial<Record<StandardField, FieldRule>>, requireEmail: boolean, custom: CustomField[] = [],
): Cleaned {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, fields: [], reason: "data must be an object" };
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_FIELDS) return { ok: false, fields: [], reason: `at most ${MAX_FIELDS} fields` };

  const data: Record<string, unknown> = {};
  const bad: string[] = [];
  let email: string | null = null;
  const defs = new Map(custom.map((f) => [f.key, f]));

  for (const [key, value] of entries) {
    if (!KEY_RE.test(key)) { bad.push(key.slice(0, 64)); continue; }
    if (key === "cf-turnstile-response") continue; // the widget's hidden input, sent along by pages that post every input
    const def = defs.get(key);
    if (def) {
      const v = checkCustomValue(def, value);
      if (v === null) bad.push(key);
      else if (v !== undefined) data[key] = v;
      continue;
    }
    if (value === null || value === undefined) continue;

    if (typeof value === "string") {
      const s = cleanString(value);
      if (!s) continue; // empty inputs are treated as not filled in
      if (key === "email") {
        email = normalizeEmail(s);
        if (!email) { bad.push(key); continue; }
        data[key] = email;
        continue;
      }
      if (key === "phone" && !validPhone(s)) { bad.push(key); continue; }
      if (s.length > (STRING_LIMITS[key] ?? MAX_STRING)) { bad.push(key); continue; }
      data[key] = s;
    } else if (typeof value === "number" || typeof value === "boolean") {
      if ((STANDARD_FIELDS as readonly string[]).includes(key) || key === "message") { bad.push(key); continue; }
      if (typeof value === "number" && !Number.isFinite(value)) { bad.push(key); continue; }
      data[key] = value;
    } else if (Array.isArray(value)) {
      if ((STANDARD_FIELDS as readonly string[]).includes(key) || key === "message") { bad.push(key); continue; }
      if (value.length > MAX_ARRAY_ITEMS || !value.every((x) => typeof x === "string" && x.length <= MAX_ARRAY_ITEM)) {
        bad.push(key);
        continue;
      }
      const items = (value as string[]).map(cleanString).filter(Boolean);
      if (items.length) data[key] = items;
    } else {
      bad.push(key); // nested objects are not allowed
    }
  }

  const required = STANDARD_FIELDS.filter((f) => rules[f] === "required" || (f === "email" && requireEmail));
  for (const f of required) {
    const present = f === "description" ? data.description !== undefined || data.message !== undefined : data[f] !== undefined;
    if (!present && !bad.includes(f)) bad.push(f);
  }
  for (const f of custom) if (f.required && !Object.hasOwn(data, f.key) && !bad.includes(f.key)) bad.push(f.key);

  if (bad.length) return { ok: false, fields: bad, reason: "invalid or missing fields" };
  if (JSON.stringify(data).length > MAX_BODY_BYTES) return { ok: false, fields: [], reason: "data too large" };
  const name = typeof data.name === "string" ? data.name : null;
  return { ok: true, data, email, name };
}

/** Page details (URL, source, UTM). String values only, capped at 2 KB in total. */
function cleanMeta(raw: unknown, body: Record<string, unknown>, referer: string | null): Record<string, string> | null {
  const out: Record<string, string> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const s = clip(v, 500);
      if (KEY_RE.test(k) && s) out[k] = s;
    }
  }
  for (const k of META_FROM_BODY) {
    const s = clip(body[k], 120);
    if (s && !out[k]) out[k] = s;
  }
  if (!out.page && referer) {
    const s = clip(referer, 500);
    if (s) out.page = s;
  }
  while (Object.keys(out).length && JSON.stringify(out).length > MAX_META_BYTES) delete out[Object.keys(out).pop()!];
  return Object.keys(out).length ? out : null;
}

export const WAITLIST_SLUG = "waitlist";

export async function getForm(env: Env, productId: number, slug: string | null): Promise<Form | null> {
  if (!slug) return null;
  return env.DB.prepare("SELECT * FROM forms WHERE product_id = ? AND slug = ?").bind(productId, slug).first<Form>();
}

export function parseList(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

async function notify(
  env: Env, req: Request, p: Product, f: Form,
  s: { id: number; email: string | null; name: string | null; data: Record<string, unknown>; meta: Record<string, string> | null },
): Promise<void> {
  const adminUrl = `${baseUrl(env, req)}/admin#/products/${encodeURIComponent(p.slug)}/forms/${encodeURIComponent(f.slug)}`;
  for (const to of f.alerts_enabled ? parseList(f.notify_to) : []) {
    await sendEmail(env, p, alertEmail(p, f, to, s, adminUrl));
  }

  if (!f.send_receipt || !s.email) return;
  if (!env.TURNSTILE_SECRET) {
    // Without Turnstile a bot could use the form to send mail to strangers.
    log("warn", "form.receipt_skipped_no_turnstile", { product: p.slug, form: f.slug });
    return;
  }
  // Claim the hourly slot in one statement, so overlapping submissions can't both send or both skip.
  const claimed = await env.DB.prepare(
    `UPDATE form_submissions SET receipt_sent_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
     WHERE id = ?1 AND NOT EXISTS (
       SELECT 1 FROM form_submissions
       WHERE form_id = ?2 AND email = ?3 AND receipt_sent_at > strftime('%Y-%m-%dT%H:%M:%fZ','now', ?4)
     ) RETURNING id`,
  ).bind(s.id, f.id, s.email, `-${RECEIPT_WINDOW_MINUTES} minutes`).first<{ id: number }>();
  if (!claimed) return; // at most one confirmation per address per form per hour
  if (!(await sendEmail(env, p, receiptEmail(p, f, s.email, s.name)))) {
    // Free the slot so the next submission can try again.
    await env.DB.prepare("UPDATE form_submissions SET receipt_sent_at = NULL WHERE id = ?").bind(s.id).run();
  }
}

export async function handleSubmit(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) return json({ ok: false, error: "payload_too_large" }, 413);
  const raw = await req.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) return json({ ok: false, error: "payload_too_large" }, 413);
  const isJson = (req.headers.get("content-type") || "").includes("application/json");
  const body = await readBody(new Request(req.url, { method: "POST", headers: req.headers, body: raw }));
  const origin = req.headers.get("origin");
  const html = wantsHtml(req);

  const product = await getProduct(env, clip(body.product, 64));
  if (!product) return json({ ok: false, error: "unknown_product" }, 404);

  if (!origin || !parseOrigins(product).includes(origin)) {
    log("warn", "submit.origin_rejected", { product: product.slug, origin });
    return json({ ok: false, error: "origin_not_allowed" }, 403);
  }
  const cors = corsHeaders(origin);

  const form = await getForm(env, product.id, clip(body.form, 64));
  if (!form) return json({ ok: false, error: "unknown_form" }, 404, cors);
  if (!form.active) return json({ ok: false, error: "form_inactive" }, 410, cors);

  // The waitlist is a form too: run the signup flow, with data.email as the address and the rest as extra fields.
  if (form.kind === "waitlist") {
    if (!isJson) return handleJoin(req, env, ctx, body);
    const data = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? { ...(body.data as Record<string, unknown>) } : {};
    const email = data.email ?? body.email;
    delete data.email;
    return handleJoin(req, env, ctx, { ...body, email, data });
  }

  const respond = (id: number | null): Response => {
    if (html) {
      const target = form.success_redirect_url || product.site_url || origin;
      const sep = target.includes("?") ? "&" : "?";
      return Response.redirect(`${target}${sep}form=${encodeURIComponent(form.slug)}&submitted=1`, 303);
    }
    return json(id === null ? { ok: true } : { ok: true, id }, 200, cors);
  };

  // Honeypot: bots fill hidden fields. Pretend success, store nothing.
  if (clip(body.website) || Array.isArray(body.website)) return respond(null);

  const ip = req.headers.get("cf-connecting-ip");
  if (!(await verifyTurnstile(env, body["cf-turnstile-response"] ?? body.turnstile, ip))) {
    return json({ ok: false, error: "verification_failed" }, 400, cors);
  }

  const ipHash = await hashIp(env.TOKEN_SECRET, ip);
  if (ipHash) {
    const recent = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM form_submissions WHERE ip_hash = ? AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-10 minutes')",
    ).bind(ipHash).first<{ n: number }>();
    if ((recent?.n ?? 0) >= MAX_SUBMISSIONS_PER_IP_PER_10_MIN) return json({ ok: false, error: "rate_limited" }, 429, cors);
  }

  // JSON clients send { data: {...} }. Plain HTML form posts can't nest, so every non-reserved field is data.
  const rawData = isJson
    ? body.data
    : Object.fromEntries(Object.entries(body).filter(([k]) => !RESERVED.has(k)));
  const cleaned = validateData(rawData, parseFieldRules(form.fields), !!form.send_receipt, parseCustomFields(form.custom_fields));
  if (!cleaned.ok) return json({ ok: false, error: "invalid_data", fields: cleaned.fields, reason: cleaned.reason }, 400, cors);

  const meta = cleanMeta(isJson ? body.meta : null, body, req.headers.get("referer"));
  const dataJson = JSON.stringify(cleaned.data);

  // Double-clicks and retries: the same content within a few minutes is stored once.
  const dup = await env.DB.prepare(
    `SELECT id FROM form_submissions WHERE form_id = ? AND data = ?
     AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ','now', ?) LIMIT 1`,
  ).bind(form.id, dataJson, `-${DUPLICATE_WINDOW_MINUTES} minutes`).first<{ id: number }>();
  if (dup) return respond(dup.id);

  const row = await env.DB.prepare(
    `INSERT INTO form_submissions (form_id, email, name, data, meta, ip_hash) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
  ).bind(form.id, cleaned.email, cleaned.name, dataJson, meta ? JSON.stringify(meta) : null, ipHash).first<{ id: number }>();
  if (!row) return json({ ok: false, error: "internal_error" }, 500, cors);

  ctx.waitUntil(
    notify(env, req, product, form, { id: row.id, email: cleaned.email, name: cleaned.name, data: cleaned.data, meta })
      .catch((e) => log("error", "form.notify_failed", { error: e instanceof Error ? e.message : String(e) })),
  );
  log("info", "submit.created", { product: product.slug, form: form.slug });
  return respond(row.id);
}

/** Team alert for a confirmed waitlist signup, when the product's waitlist has alerts switched on. */
export async function notifyWaitlistSignup(env: Env, req: Request, p: Product, signupId: number): Promise<void> {
  const f = await getForm(env, p.id, WAITLIST_SLUG);
  if (!f || !f.alerts_enabled || !parseList(f.notify_to).length) return;
  const s = await env.DB.prepare("SELECT * FROM signups WHERE id = ?").bind(signupId).first<Signup & { source: string | null; utm_source: string | null; utm_medium: string | null; utm_campaign: string | null }>();
  if (!s) return;
  let extra: Record<string, unknown> = {};
  try { extra = s.extra ? JSON.parse(s.extra) : {}; } catch { /* ignore */ }
  const meta: Record<string, string> = {};
  for (const k of ["source", "utm_source", "utm_medium", "utm_campaign"] as const) if (s[k]) meta[k] = s[k]!;
  const adminUrl = `${baseUrl(env, req)}/admin#/products/${encodeURIComponent(p.slug)}/forms/${WAITLIST_SLUG}`;
  const name = typeof extra.name === "string" ? extra.name : null;
  for (const to of parseList(f.notify_to)) {
    await sendEmail(env, p, alertEmail(p, f, to, { id: s.id, email: s.email, name, data: { email: s.email, ...extra }, meta: Object.keys(meta).length ? meta : null }, adminUrl));
  }
}
