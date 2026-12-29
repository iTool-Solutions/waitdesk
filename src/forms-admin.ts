// Admin API for generic forms and their submissions. Auth and the CSRF guard run in admin.ts first.
import { readCustomFields } from "./custom-fields";
import { alertEmail, RECEIPT_DEFAULTS, receiptEmail, sendEmail } from "./email";
import { RESERVED_KEYS, STANDARD_FIELDS, WAITLIST_SLUG, type FieldRule, type StandardField } from "./forms";
import { baseUrl } from "./guard";
import { formSnippet } from "./snippet";
import { clip, json, log, normalizeEmail, type Form, type Product } from "./util";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const STATUSES = ["new", "read", "archived", "spam"] as const;
export const MAX_IDS = 90; // D1 allows 100 bound parameters per query

async function productId(env: Env, slug: unknown): Promise<number | null> {
  const s = clip(slug, 40);
  if (!s) return null;
  const row = await env.DB.prepare("SELECT id FROM products WHERE slug = ?").bind(s).first<{ id: number }>();
  return row?.id ?? null;
}

async function formFromQuery(url: URL, env: Env): Promise<Form | null> {
  const pid = await productId(env, url.searchParams.get("product"));
  const slug = clip(url.searchParams.get("form"), 40);
  if (!pid || !slug) return null;
  return env.DB.prepare("SELECT * FROM forms WHERE product_id = ? AND slug = ?").bind(pid, slug).first<Form>();
}

function validUrl(v: unknown): string | null {
  const s = clip(v, 500);
  if (!s) return null;
  try { return new URL(s).protocol.startsWith("http") ? s : null; } catch { return null; }
}

/** GET /admin/api/forms?product=… */
export async function listForms(url: URL, env: Env): Promise<Response> {
  const pid = await productId(env, url.searchParams.get("product"));
  if (!pid) return json({ error: "unknown product" }, 404);
  const { results } = await env.DB.prepare(
    `SELECT f.*,
       COALESCE(SUM(s.status = 'new'), 0) AS new_count,
       COUNT(s.id)                        AS total_count
     FROM forms f LEFT JOIN form_submissions s ON s.form_id = f.id
     WHERE f.product_id = ? GROUP BY f.id ORDER BY f.kind = 'waitlist' DESC, f.created_at`,
  ).bind(pid).all<Record<string, unknown>>();
  // The waitlist's numbers come from signups.
  const counts = await env.DB.prepare(
    `SELECT COALESCE(SUM(status = 'confirmed'), 0) AS confirmed, COALESCE(SUM(status = 'pending'), 0) AS pending
     FROM signups WHERE product_id = ?`,
  ).bind(pid).first<{ confirmed: number; pending: number }>();
  for (const f of results) if (f.kind === "waitlist") Object.assign(f, counts);
  return json({ forms: results, receipt_defaults: RECEIPT_DEFAULTS, standard_fields: STANDARD_FIELDS });
}

/** POST /admin/api/forms: create or update a form, keyed by product + slug. */
export async function upsertForm(req: Request, env: Env): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) return json({ error: "invalid_json" }, 400);

  const pid = await productId(env, b.product);
  if (!pid) return json({ error: "unknown product" }, 404);
  const slug = clip(b.slug, 40);
  if (!slug || !SLUG_RE.test(slug)) return json({ error: "slug must be 2-40 chars: a-z, 0-9, -" }, 400);
  const name = clip(b.name, 80);
  if (!name) return json({ error: "name required" }, 400);

  const rawFields = b.fields && typeof b.fields === "object" && !Array.isArray(b.fields) ? b.fields as Record<string, unknown> : {};
  const fields: Partial<Record<StandardField, FieldRule>> = {};
  for (const [k, v] of Object.entries(rawFields)) {
    if (!(STANDARD_FIELDS as readonly string[]).includes(k)) return json({ error: `unknown standard field: ${k}. Use ${STANDARD_FIELDS.join(", ")}` }, 400);
    if (v !== "required" && v !== "optional") return json({ error: `fields.${k} must be "required" or "optional"` }, 400);
    fields[k as StandardField] = v;
  }

  // Left out = keep what's saved, so callers that don't know about custom fields can't wipe them.
  let customFields: string | null = null;
  if (b.custom_fields !== undefined) {
    const parsed = readCustomFields(b.custom_fields, RESERVED_KEYS);
    if ("error" in parsed) return json({ error: parsed.error }, 400);
    customFields = JSON.stringify(parsed.value);
  }

  const notifyRaw = Array.isArray(b.notify_to) ? b.notify_to : [];
  const notify = notifyRaw.map((x) => normalizeEmail(x));
  if (notify.length > 10 || notify.some((x) => !x)) return json({ error: "notify_to must be a list of up to 10 email addresses" }, 400);

  // The waitlist row holds settings only: it has its own emails and the address is the signup itself.
  const isWaitlist = slug === WAITLIST_SLUG;
  if (isWaitlist !== (b.kind === "waitlist")) {
    return json({ error: isWaitlist ? 'The slug "waitlist" is reserved for the product\'s waitlist. Pick another slug.' : "Only the waitlist can have kind waitlist" }, 400);
  }
  if (isWaitlist) delete fields.email;
  const sendReceipt = !isWaitlist && b.send_receipt !== false;
  if (sendReceipt) {
    if (!env.TURNSTILE_SECRET) {
      return json({ error: "Confirmation emails need Turnstile. Set TURNSTILE_SECRET, or send send_receipt: false." }, 400);
    }
    fields.email = "required"; // can't confirm without an address
  }

  const receiptSubject = typeof b.receipt_subject === "string" ? b.receipt_subject.replace(/\s+/g, " ").trim().slice(0, 150) || null : null;
  const receiptBody = typeof b.receipt_body === "string" ? b.receipt_body.replace(/\r\n/g, "\n").trim().slice(0, 2000) || null : null;

  const row = await env.DB.prepare(
    `INSERT INTO forms (product_id, slug, name, active, fields, notify_to, send_receipt, receipt_subject, receipt_body, success_redirect_url, kind, alerts_enabled, custom_fields)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, COALESCE(?13, '[]'))
     ON CONFLICT (product_id, slug) DO UPDATE SET
       name = ?3, active = ?4, fields = ?5, notify_to = ?6, send_receipt = ?7,
       receipt_subject = ?8, receipt_body = ?9, success_redirect_url = ?10, alerts_enabled = ?12,
       custom_fields = COALESCE(?13, custom_fields)
     RETURNING *`,
  ).bind(
    pid, slug, name, b.active === false ? 0 : 1, JSON.stringify(fields), JSON.stringify(notify),
    sendReceipt ? 1 : 0, receiptSubject, receiptBody, validUrl(b.success_redirect_url),
    isWaitlist ? "waitlist" : "form", b.alerts_enabled === false ? 0 : 1, customFields,
  ).first<Form>();

  log("info", "admin.form_saved", { form: slug });
  return json({ ok: true, form: row });
}

/** GET /admin/api/forms/snippet?product=…&form=…: HTML to paste into a page, with the form's saved fields. */
export async function getSnippet(req: Request, url: URL, env: Env): Promise<Response> {
  const form = await formFromQuery(url, env);
  if (!form) return json({ error: "unknown form" }, 404);
  return json({ html: formSnippet(form, clip(url.searchParams.get("product"), 40)!, baseUrl(env, req)) });
}

function parseJsonColumn(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { return null; }
}

/** GET /admin/api/submissions?product=…&form=…&status=… */
export async function listSubmissions(url: URL, env: Env): Promise<Response> {
  const form = await formFromQuery(url, env);
  if (!form) return json({ error: "unknown form" }, 404);
  const status = url.searchParams.get("status");
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 100));
  const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
  const byStatus = status && (STATUSES as readonly string[]).includes(status);
  const { results } = await env.DB.prepare(
    `SELECT id, email, name, data, meta, status, created_at FROM form_submissions
     WHERE form_id = ? ${byStatus ? "AND status = ?" : ""} ORDER BY id DESC LIMIT ? OFFSET ?`,
  ).bind(...(byStatus ? [form.id, status, limit, offset] : [form.id, limit, offset])).all<Record<string, unknown>>();
  const submissions = results.map((r) => ({ ...r, data: parseJsonColumn(r.data), meta: parseJsonColumn(r.meta) }));
  return json({ submissions, limit, offset });
}

export function readIds(b: Record<string, unknown> | null): number[] | null {
  const ids = Array.isArray(b?.ids) ? b!.ids : [];
  if (!ids.length || ids.length > MAX_IDS || !ids.every((x) => Number.isInteger(x) && (x as number) > 0)) return null;
  return ids as number[];
}

/** POST /admin/api/submissions/status { ids: [...], status } */
export async function setSubmissionStatus(req: Request, env: Env): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const ids = readIds(b);
  if (!ids) return json({ error: `ids must be a list of 1 to ${MAX_IDS} submission ids` }, 400);
  const status = b?.status;
  if (typeof status !== "string" || !(STATUSES as readonly string[]).includes(status)) {
    return json({ error: `status must be one of ${STATUSES.join(", ")}` }, 400);
  }
  const res = await env.DB.prepare(
    `UPDATE form_submissions SET status = ? WHERE id IN (${ids.map(() => "?").join(", ")})`,
  ).bind(status, ...ids).run();
  return json({ ok: true, updated: res.meta.changes });
}

/** POST /admin/api/submissions/delete { ids: [...] }: permanent. */
export async function deleteSubmissions(req: Request, env: Env): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const ids = readIds(b);
  if (!ids) return json({ error: `ids must be a list of 1 to ${MAX_IDS} submission ids` }, 400);
  const res = await env.DB.prepare(
    `DELETE FROM form_submissions WHERE id IN (${ids.map(() => "?").join(", ")})`,
  ).bind(...ids).run();
  log("info", "admin.submissions_deleted", { count: res.meta.changes });
  return json({ ok: true, deleted: res.meta.changes });
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = Array.isArray(v) ? v.map(String).join("; ") : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // avoid spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** GET /admin/api/submissions/export?product=…&form=…&status=…: one column per field key seen in that form. */
export async function exportSubmissions(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  const form = await formFromQuery(url, env);
  if (!form) return json({ error: "unknown form" }, 404);
  const status = url.searchParams.get("status");
  const byStatus = status && (STATUSES as readonly string[]).includes(status);

  const { results: keyRows } = await env.DB.prepare(
    "SELECT DISTINCT j.key AS k FROM form_submissions s, json_each(s.data) j WHERE s.form_id = ? ORDER BY j.key",
  ).bind(form.id).all<{ k: string }>();
  const fixed = ["id", "status", "created_at"];
  const keys = keyRows.map((r) => r.k);
  const header = [...fixed, ...keys.map((k) => (fixed.includes(k) ? `data.${k}` : k))];

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const pump = async () => {
    try {
      await writer.write(enc.encode(header.map(csvCell).join(",") + "\n"));
      let lastId = 0;
      for (;;) {
        const { results } = await env.DB.prepare(
          `SELECT id, status, created_at, data FROM form_submissions
           WHERE form_id = ? ${byStatus ? "AND status = ?" : ""} AND id > ? ORDER BY id LIMIT 1000`,
        ).bind(...(byStatus ? [form.id, status, lastId] : [form.id, lastId])).all<{ id: number; status: string; created_at: string; data: string }>();
        if (!results.length) break;
        const lines = results.map((r) => {
          const d = (parseJsonColumn(r.data) ?? {}) as Record<string, unknown>;
          return [r.id, r.status, r.created_at, ...keys.map((k) => d[k])].map(csvCell).join(",");
        });
        await writer.write(enc.encode(lines.join("\n") + "\n"));
        lastId = results[results.length - 1].id;
      }
      await writer.close();
    } catch (e) {
      log("error", "admin.form_export_failed", { error: String(e) });
      await writer.abort(e);
    }
  };
  ctx.waitUntil(pump());

  const name = `${url.searchParams.get("product")}-${form.slug}-${byStatus ? status : "all"}.csv`;
  return new Response(readable, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"` },
  });
}

/** POST /admin/api/forms/preview: renders the confirmation email from unsaved form settings. */
export async function previewReceipt(req: Request, env: Env): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) return json({ error: "invalid_json" }, 400);
  const p = await env.DB.prepare("SELECT * FROM products WHERE slug = ?").bind(clip(b.product, 40)).first<Product>();
  if (!p) return json({ error: "unknown product" }, 404);
  const f = {
    id: 0, product_id: p.id, slug: clip(b.slug, 40) ?? "form", name: clip(b.name, 80) ?? "Contact", active: 1,
    fields: "{}", custom_fields: "[]", notify_to: "[]", send_receipt: 1, success_redirect_url: null, created_at: "", kind: "form", alerts_enabled: 1,
    receipt_subject: clip(b.receipt_subject, 150), receipt_body: typeof b.receipt_body === "string" ? b.receipt_body.slice(0, 2000) : null,
  } satisfies Form;
  const msg = receiptEmail(p, f, "you@example.com", "Jane");
  return json({ subject: msg.subject, html: msg.html, text: msg.text });
}

/** POST /admin/api/forms/test-email: sends the saved confirmation email and a sample team alert to one address. */
export async function sendFormTest(req: Request, url: URL, env: Env): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const to = normalizeEmail(b?.to);
  if (!to) return json({ error: "Enter a valid recipient email" }, 400);
  const p = await env.DB.prepare("SELECT * FROM products WHERE slug = ?").bind(clip(b?.product, 40)).first<Product>();
  if (!p) return json({ error: "unknown product" }, 404);
  const f = await env.DB.prepare("SELECT * FROM forms WHERE product_id = ? AND slug = ?").bind(p.id, clip(b?.form, 40)).first<Form>();
  if (!f) return json({ error: "Save the form first" }, 404);
  const sample = { id: 0, email: "jane@example.com", name: "Jane Doe", data: { name: "Jane Doe", email: "jane@example.com", description: "This is a sample submission." }, meta: { page: p.site_url ?? "https://example.com" } };
  const messages = [alertEmail(p, f, to, sample, `${url.origin}/admin`), receiptEmail(p, f, to, "Jane")];
  const results = [];
  for (const m of messages) {
    m.subject = `[Test] ${m.subject}`;
    results.push(await sendEmail(env, p, m));
  }
  const dryRun = env.SES_DRY_RUN === "true" || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY;
  if (results.every(Boolean)) return json({ ok: true, dry_run: dryRun });
  return json({ error: "SES rejected the email. Check the Worker logs (email.ses_failed) for the reason." }, 502);
}
