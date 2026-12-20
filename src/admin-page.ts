export const ADMIN_HTML = /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Waitdesk</title>
<style>
  :root{--fg:#1c1917;--muted:#78716c;--line:#e7e5e4;--bg:#fafaf9;--accent:#1c1917}
  *{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,-apple-system,sans-serif;color:var(--fg);background:var(--bg)}
  main{max-width:1100px;margin:0 auto;padding:32px 20px}
  h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 12px}.muted{color:var(--muted)}
  table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:10px;overflow:hidden}
  th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:top}
  th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);background:#f5f5f4}
  td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
  tr.click{cursor:pointer}tr.click:hover td{background:#f5f5f4}tr.sel td{background:#f0efed}
  button,.btn{font:inherit;padding:7px 14px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer;text-decoration:none;display:inline-block}
  button.ghost,.btn.ghost{background:#fff;color:var(--fg);border-color:var(--line)}
  form.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;background:#fff;border:1px solid var(--line);border-radius:10px;padding:16px}
  label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted)}
  input,select,textarea{font:inherit;color:var(--fg);padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:#fff}
  .full{grid-column:1/-1}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .pill{font-size:12px;padding:2px 8px;border-radius:99px;background:#f5f5f4}
  .pill.confirmed{background:#dcfce7;color:#166534}.pill.pending{background:#fef9c3;color:#854d0e}.pill.unsubscribed{background:#fee2e2;color:#991b1b}
  #msg{min-height:20px;margin-top:8px}
</style></head>
<body><main>
  <h1>Waitdesk</h1><p class="muted">Signups across all products. Click a product to see its list.</p>

  <table id="products"><thead><tr>
    <th>Product</th><th class="num">Confirmed</th><th class="num">Last 7 days</th><th class="num">Pending</th><th class="num">Unsubscribed</th><th></th>
  </tr></thead><tbody></tbody></table>

  <section id="detail" hidden>
    <h2 id="detail-title"></h2>
    <div class="row" style="margin-bottom:12px">
      <select id="status-filter"><option value="">All statuses</option><option>confirmed</option><option>pending</option><option>unsubscribed</option></select>
      <a id="export" class="btn ghost" href="#">Export CSV</a>
      <button class="ghost" id="edit-btn" type="button">Edit settings</button>
    </div>
    <table id="signups"><thead><tr>
      <th>Email</th><th>Status</th><th class="num">Referrals</th><th>Source</th><th>Joined</th>
    </tr></thead><tbody></tbody></table>
    <div class="row" style="margin-top:10px"><button class="ghost" id="more" type="button" hidden>Load more</button></div>
  </section>

  <h2 id="form-title">Add a product</h2>
  <form class="grid" id="product-form">
    <label>Slug (used in the form)<input name="slug" required pattern="[a-z0-9][a-z0-9-]{1,39}" placeholder="acme"></label>
    <label>Name<input name="name" required placeholder="Acme"></label>
    <label>From address (domain verified in SES)<input name="from_email" required placeholder="Acme &lt;hello@acme.com&gt;"></label>
    <label>Reply-to (optional)<input name="reply_to" type="email" placeholder="you@example.com"></label>
    <label>Landing page URL (used for share links)<input name="site_url" type="url" placeholder="https://acme.com"></label>
    <label>After-confirm redirect (optional)<input name="confirm_redirect_url" type="url" placeholder="https://acme.com/thanks"></label>
    <label class="full">Allowed origins, one per line (sites allowed to post signups)<textarea name="allowed_origins" rows="2" placeholder="https://acme.com&#10;https://www.acme.com"></textarea></label>
    <label>SES configuration set (optional)<input name="ses_config_set" placeholder="acme"></label>
    <label>Referral boost (places per confirmed referral)<input name="referral_boost" type="number" min="0" max="1000" value="5"></label>
    <label class="full" style="flex-direction:row;align-items:center;gap:8px;color:var(--fg)"><input name="double_opt_in" type="checkbox" checked> Require email confirmation (double opt-in, recommended)</label>
    <div class="full row"><button type="submit">Save product</button><button type="reset" class="ghost" id="reset-btn">Clear</button></div>
    <div class="full" id="msg"></div>
  </form>
</main>
<script>
const $ = (s) => document.querySelector(s);
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
let products = [], current = null, offset = 0;

async function api(path, opts) {
  const r = await fetch(path, { credentials: "same-origin", ...opts });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

async function loadProducts() {
  products = (await api("/admin/api/products")).products;
  const tb = $("#products tbody"); tb.replaceChildren();
  if (!products.length) { const tr = el("tr"); const td = el("td", "No products yet. Add one below."); td.colSpan = 6; td.className = "muted"; tr.append(td); tb.append(tr); return; }
  for (const p of products) {
    const tr = el("tr", undefined, "click" + (current && current.slug === p.slug ? " sel" : ""));
    const name = el("td"); name.append(el("strong", p.name), el("div", p.slug, "muted"));
    tr.append(name, el("td", p.confirmed, "num"), el("td", p.confirmed_7d, "num"), el("td", p.pending, "num"), el("td", p.unsubscribed, "num"), el("td", p.site_url || "", "muted"));
    tr.onclick = () => select(p);
    tb.append(tr);
  }
}

function select(p) { current = p; offset = 0; $("#detail").hidden = false; $("#detail-title").textContent = p.name; loadProducts(); loadSignups(true); }

async function loadSignups(reset) {
  if (reset) { offset = 0; $("#signups tbody").replaceChildren(); }
  const st = $("#status-filter").value;
  const q = new URLSearchParams({ product: current.slug, limit: "100", offset: String(offset) });
  if (st) q.set("status", st);
  $("#export").href = "/admin/api/export?" + new URLSearchParams({ product: current.slug, ...(st ? { status: st } : {}) });
  const { signups } = await api("/admin/api/signups?" + q);
  const tb = $("#signups tbody");
  for (const s of signups) {
    const tr = el("tr"); const stc = el("td"); stc.append(el("span", s.status, "pill " + s.status));
    tr.append(el("td", s.email), stc, el("td", s.referral_count, "num"), el("td", [s.source, s.utm_source].filter(Boolean).join(" / ")), el("td", (s.created_at || "").slice(0, 16).replace("T", " ")));
    tb.append(tr);
  }
  if (reset && !signups.length) { const tr = el("tr"); const td = el("td", "No signups yet.", "muted"); td.colSpan = 5; tr.append(td); tb.append(tr); }
  offset += signups.length;
  $("#more").hidden = signups.length < 100;
}

function fillForm(p) {
  const f = $("#product-form");
  for (const k of ["slug","name","from_email","reply_to","site_url","confirm_redirect_url","ses_config_set","referral_boost"]) f.elements[k].value = p[k] ?? "";
  f.elements.allowed_origins.value = JSON.parse(p.allowed_origins || "[]").join("\\n");
  f.elements.double_opt_in.checked = !!p.double_opt_in;
  $("#form-title").textContent = "Edit " + p.name;
  f.scrollIntoView({ behavior: "smooth" });
}

$("#status-filter").onchange = () => loadSignups(true);
$("#more").onclick = () => loadSignups(false);
$("#edit-btn").onclick = () => current && fillForm(current);
$("#reset-btn").onclick = () => { $("#form-title").textContent = "Add a product"; $("#msg").textContent = ""; };

$("#product-form").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target, msg = $("#msg");
  const body = {
    slug: f.slug.value.trim(), name: f.name.value.trim(), from_email: f.from_email.value.trim(),
    reply_to: f.reply_to.value.trim(), site_url: f.site_url.value.trim(), confirm_redirect_url: f.confirm_redirect_url.value.trim(),
    ses_config_set: f.ses_config_set.value.trim(), referral_boost: Number(f.referral_boost.value || 5),
    double_opt_in: f.double_opt_in.checked,
    allowed_origins: f.allowed_origins.value.split(/\\s+/).map((s) => s.trim().replace(/\\/$/, "")).filter(Boolean),
  };
  try {
    await api("/admin/api/products", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    msg.textContent = "Saved " + body.name + ".";
    await loadProducts();
  } catch (err) { msg.textContent = "Couldn't save: " + err.message; }
};

loadProducts().catch((e) => { $("#msg").textContent = "Couldn't load: " + e.message; });
</script>
</body></html>`;
