// Request checks shared by the public endpoints (/join and /submit).

export function baseUrl(env: Env, req: Request): string {
  return (env.PUBLIC_BASE_URL || new URL(req.url).origin).replace(/\/$/, "");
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

/** Reads a JSON, urlencoded or multipart body into a plain object. File parts are ignored. */
export async function readBody(req: Request): Promise<Record<string, unknown>> {
  const ct = req.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    const v = await req.json().catch(() => ({}));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  }
  if (ct.includes("form")) {
    const fd = await req.formData();
    const out: Record<string, unknown> = {};
    fd.forEach((v, k) => {
      if (typeof v !== "string") return;
      // Checkbox groups and multi-selects repeat a name: keep every value.
      const prev = out[k];
      out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
    });
    return out;
  }
  return {};
}

export async function verifyTurnstile(env: Env, token: unknown, ip: string | null): Promise<boolean> {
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

/** Does the browser want a redirect back to the page rather than JSON? (plain HTML form posts) */
export function wantsHtml(req: Request): boolean {
  const origin = req.headers.get("origin");
  return (req.headers.get("accept") || "").includes("text/html") && !origin?.startsWith("null");
}
