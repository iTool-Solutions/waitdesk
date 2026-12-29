# waitdesk

**Self-hosted waitlists for all your products, running on Cloudflare's edge.**

One small Cloudflare Worker collects signups for every product and idea you have. Each product gets its own sending domain, its own list and its own referral queue. Email goes out through Amazon SES from your own domains, with no per-domain limits or monthly plans.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/iTool-Solutions/waitdesk)

## Why

When you build several products, every one needs a waitlist, often before it has a backend, database or hosting. waitdesk gives all of them one backend:

- **Works with an idea and a static page.** Paste a form snippet into any landing page and you're collecting signups.
- **Many products, many domains.** Each product sends from its own verified domain, so sender reputation stays separate.
- **Cheap.** D1 and Workers fit the free tier at waitlist scale, and SES costs about $0.10 per 1,000 emails.
- **Your data.** Signups live in your own D1 database, and you can export them as CSV at any time.

## Features

- Double opt-in with signed confirmation links (can be turned off per product)
- Referral positions: "you're #142, share your link to move up." A referral counts only after the friend confirms.
- Welcome email with position and share link
- Per-product email branding and copy (logo, brand color, subjects, text, footer) with live preview and test sends
- One-click unsubscribe (RFC 8058 `List-Unsubscribe-Post`) plus a link-scanner-safe unsubscribe page
- Bot protection: Cloudflare Turnstile (optional), honeypot field and per-IP rate limiting
- Per-product allowed origins (CORS)
- UTM and source tracking
- Admin dashboard: products, signups, forms and a submissions inbox, each on its own screen; CSV export
- Generic forms (contact, feature requests, anything): fields posted as JSON, team alerts and confirmation emails
- Admin protected by Cloudflare Access, or by a password
- Works with `fetch()` and with plain HTML form posts (no JavaScript needed)

## Quick start

### Option A: Deploy button

Click **Deploy to Cloudflare** above. Cloudflare copies the repo to your GitHub account, creates the D1 database, runs the migrations and asks for the secrets. You can leave the AWS keys empty at first: emails are then written to the Worker logs instead of being sent.

### Option B: CLI

```bash
git clone https://github.com/iTool-Solutions/waitdesk && cd waitdesk
npm install
npx wrangler login

openssl rand -base64 32 | npx wrangler secret put TOKEN_SECRET
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put AWS_ACCESS_KEY_ID        # optional at first
npx wrangler secret put AWS_SECRET_ACCESS_KEY    # optional at first
npx wrangler secret put TURNSTILE_SECRET         # optional

npm run deploy   # deploys the Worker (creating the D1 database on first run), then applies migrations
```

Then open `https://<your-worker>/admin`, sign in with any username and your `ADMIN_TOKEN`, and add your first product.

**Custom domain (recommended):** add this to `wrangler.jsonc` and deploy again, then set `PUBLIC_BASE_URL` to the same URL in the dashboard:

```jsonc
"routes": [{ "pattern": "waitdesk.example.com", "custom_domain": true }]
```

## Configuration

All settings live in the Worker's dashboard (**Settings → Variables and Secrets**), not in `wrangler.jsonc`. `keep_vars` is on, so redeploys don't overwrite them. Every setting and its default is listed in [`.dev.vars.example`](.dev.vars.example).

- **Secrets** (type *Secret*): `TOKEN_SECRET`, `ADMIN_TOKEN`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `TURNSTILE_SECRET`
- **Settings** (type *Text*): `SES_REGION` (default `us-east-1`), `SES_DRY_RUN`, `PUBLIC_BASE_URL`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`

Always store AWS keys as **Secret**, never as Text: Text values are visible to anyone with dashboard access.

## Set up Amazon SES

Do this once per AWS account:

1. **Choose a region** and set `SES_REGION` to it. Domains, configuration sets and production access are all per region, so `SES_REGION` must match the region where you set them up.
2. **Request production access** (SES console → Account dashboard). Describe your use: opt-in product waitlists, double opt-in, one-click unsubscribe. Until it's approved, SES only delivers to addresses you have verified.
3. **Turn on the account-level suppression list** for bounces and complaints.
4. **Create an IAM user** for the Worker with only this permission:

```json
{
  "Version": "2012-10-17",
  "Statement": [{ "Effect": "Allow", "Action": "ses:SendEmail", "Resource": "*" }]
}
```

## Add a product

1. **Verify the domain in SES:** Identities → Create identity → Domain → Easy DKIM. Add the 3 CNAME records to your DNS. On Cloudflare DNS, keep them DNS-only (grey cloud).
2. **Set a custom MAIL FROM domain** on the identity (e.g. `mail.acme.com`) and add the MX and SPF records it shows. This aligns SPF for DMARC.
3. **Add a DMARC record:** TXT `_dmarc.acme.com` → `v=DMARC1; p=none; rua=mailto:you@example.com`.
4. **Optional:** create an SES configuration set per product for separate stats.
5. **In `/admin`,** add the product: slug, name, From address (e.g. `Acme <hello@acme.com>`), landing page URL and allowed origins.
6. **Paste [`snippets/form.html`](snippets/form.html) into your landing page** and set `WAITLIST_API` and `PRODUCT` (plus `TURNSTILE_SITE_KEY` if you use Turnstile).

## Customize emails per product

In `/admin`, open a product's settings and scroll to **Emails**:

- **Brand color:** used for the button and the email's top border. Text on the button switches between dark and light automatically for contrast.
- **Logo URL** (https): shown instead of the product name at the top.
- **Text:** subject, heading, message and button label for the confirmation email; subject, heading, message and share prompt for the welcome email; and a footer. For commercial email, put your company name and postal address in the footer.
- **Placeholders** work in every text field: `{{product}}`, `{{position}}`, `{{share_url}}`, `{{referral_boost}}`.
- **Formatting:** plain text only. Blank lines start new paragraphs, and URLs become links. HTML is shown as text, never rendered.
- **Defaults:** any empty field uses the built-in default, shown in grey as the field's placeholder.

The preview updates as you type. **Send test** emails both messages to any address, using the *saved* settings. With SES in sandbox mode, that address must be verified in SES.

## Extra waitlist fields

The waitlist is listed with a product's forms in `/admin` (type **Waitlist**). Its settings screen holds the waitlist-only options (on/off, double opt-in, referral boost, its emails) and lets it collect extra fields beyond the email:

```js
fetch("https://waitdesk.example.com/join", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ product: "acme", email: "jane@example.com", data: { company: "Acme Inc", role: "CTO" } }),
});
```

In a plain HTML form post, every field other than `product`, `email`, `ref`, `website`, `source`, `utm_*` and the Turnstile token is an extra field. Extra fields get the same checks as form fields. In the settings screen you can make standard fields required, add [custom fields](#custom-fields) and copy the finished signup form. When someone joins again, their answers are updated. `POST /submit` with `form: "waitlist"` (and the address in `data.email`) works too. Team alerts on confirmed signups can be switched on per product. When the waitlist is switched off, `/join` answers `form_inactive` (410).

To delete signups, use **Delete** on a row, or select several first. It is permanent: people behind them move up, people they referred stay on the list, and whoever referred them loses that referral credit. They can join again later.

## Forms (contact, feature requests, ...)

Besides waitlists, each product can have any number of forms. The page decides what fields a form has and posts them as one JSON object, so a new form needs no database changes. You can also define the fields in `/admin` and copy the finished form code from there.

1. **Create the form** in `/admin`: open a product, then **Forms → Add form**. Or use the API:

```json
{
  "product": "acme",
  "slug": "contact",
  "name": "Contact",
  "fields": { "name": "required", "phone": "optional", "description": "required" },
  "notify_to": ["team@acme.com"],
  "send_receipt": true
}
```

2. **Post submissions** from any page on the product's allowed origins. [`snippets/contact-form.html`](snippets/contact-form.html) is a ready-made contact form; or post JSON yourself:

```js
await fetch("https://waitdesk.example.com/submit", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    product: "acme",
    form: "contact",
    data: { name: "Jane", email: "jane@example.com", description: "Hi!", plan: ["pro"] },
    meta: { page: location.href },
    "cf-turnstile-response": turnstileToken,
  }),
});
// → { "ok": true, "id": 123 }
```

Plain HTML form posts work too: every field except `product`, `form`, `website` (the honeypot), `cf-turnstile-response`, `source` and `utm_*` goes into `data`, and the browser is redirected to the form's `success_redirect_url` (or the product's landing page) with `?form=contact&submitted=1`.

**Standard fields** get their own checks: `name` (up to 120 chars), `email` (valid address), `phone` (6 to 20 chars with at least 6 digits), `subject` (200), `company` (120) and `description` (5,000; `message` also counts). A form's `fields` setting marks which of them are `required` or `optional`. Any other key the form doesn't define is accepted as sent: a string up to 5,000 chars, a number, a boolean or a list of up to 20 short strings. Nested objects are rejected. A submission can have at most 50 fields and 32 KB.

### Custom fields

Under **Edit form → Add field** (or `custom_fields` in the API) you can add up to 40 fields of your own, on forms and on the waitlist:

| Type | API value | Accepts |
|---|---|---|
| Email | `email` | A valid address |
| Text, single line | `text` | Up to 500 chars |
| Text, multiple lines | `textarea` | Up to 5,000 chars |
| Dropdown, single select | `select` | One of `options` |
| Dropdown, multiple select | `multiselect` | A list of `options` |
| Date | `date` | A real date as `YYYY-MM-DD` |

```json
"custom_fields": [
  { "key": "team_size", "label": "Team size", "type": "select", "required": true, "options": ["1-10", "11-50", "51+"] },
  { "key": "start_date", "label": "Start date", "type": "date" }
]
```

`key` is the name the page sends, and `label` is what people see in the form, in `/admin` and in team alerts. Answers that don't fit the type, or a missing required field, are rejected with `invalid_data`. When you update a form through the API and leave `custom_fields` out, the saved ones are kept; send `[]` to remove them. Removing a field doesn't touch entries you already have.

After saving, the settings screen shows the form's HTML with all of its fields, ready to paste into your page. Copy it again whenever you change the fields: pages you already published don't update by themselves.

**Emails:**

- **Team alert** to each address in `notify_to`, listing every field, with Reply-To set to the submitter so you can answer from your inbox.
- **Confirmation to the submitter** (`send_receipt`, on by default). It needs Turnstile (`TURNSTILE_SECRET`), requires the `email` field, goes out at most once per address per form per hour, and never repeats what was typed, so the form can't be used to send spam. Set `receipt_subject` and `receipt_body` to change the text; placeholders: `{{product}}`, `{{form}}`, `{{name}}`.

Spam protection is the same as for signups: allowed origins, the `website` honeypot, Turnstile, and 5 submissions per IP per 10 minutes. The same content posted twice within 10 minutes is stored once.

Submissions show up in `/admin` under the form, as an inbox: open one to see every field, reply by email, mark it read, archived or spam, or delete it. Select several to act on them at once. Submissions are kept until you delete them.

## Protect /admin with Cloudflare Access (recommended)

1. In Zero Trust → Access → Applications, add a **Self-hosted** application for your waitdesk domain with the path `admin`. Allow only your own email.
2. In the dashboard, set `ACCESS_AUD` to the application's **AUD tag** and `ACCESS_TEAM_DOMAIN` to your team domain (e.g. `yourteam.cloudflareaccess.com`).

When both are set, waitdesk checks the Access JWT on every admin request and ignores `ADMIN_TOKEN`.

## API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/join` | Sign up. JSON or form fields: `product`, `email`; optional `ref`, `source`, `utm_source`, `utm_medium`, `utm_campaign`, `cf-turnstile-response`, and extra fields in `data` |
| `POST` | `/submit` | Submit a form. JSON `{ product, form, data, meta? }` or plain form fields |
| `GET` | `/confirm?t=…` | Confirmation link from the email |
| `GET` / `POST` | `/unsubscribe?t=…` | GET shows a confirm button; POST unsubscribes (also the one-click target) |
| `GET` | `/admin` | Dashboard |
| `GET` | `/admin/api/products` | Products with counts |
| `POST` | `/admin/api/products` | Create or update a product (JSON) |
| `GET` | `/admin/api/signups?product=…&status=…` | List signups |
| `POST` | `/admin/api/signups/delete` | Permanently delete signups by `ids` (up to 90) |
| `GET` | `/admin/api/export?product=…&status=…` | CSV export |
| `POST` | `/admin/api/preview` | Render an email from unsaved product settings (`type`: `confirm` or `welcome`) |
| `POST` | `/admin/api/test-email` | Send both emails to `to` using the saved settings for `slug` |
| `GET` | `/admin/api/forms?product=…` | Forms for a product, with new and total counts |
| `POST` | `/admin/api/forms` | Create or update a form (JSON) |
| `GET` | `/admin/api/forms/snippet?product=…&form=…` | Paste-ready HTML for a form, with its saved fields |
| `GET` | `/admin/api/submissions?product=…&form=…&status=…` | List submissions (`new`, `read`, `archived`, `spam`) |
| `POST` | `/admin/api/forms/preview` | Render a form's confirmation email from unsaved settings |
| `POST` | `/admin/api/forms/test-email` | Send a sample team alert and the confirmation to `to` |
| `POST` | `/admin/api/submissions/status` | Set `status` for `ids` |
| `POST` | `/admin/api/submissions/delete` | Permanently delete `ids` |
| `GET` | `/admin/api/submissions/export?product=…&form=…` | CSV export, one column per field |
| `GET` | `/health` | Health check |

Example `POST /join` response:

```json
{ "ok": true, "status": "pending", "position": 42, "ref_code": "k7mx2qpa", "share_url": "https://acme.com?ref=k7mx2qpa" }
```

Errors: `unknown_product` (404), `origin_not_allowed` (403), `invalid_email`, `verification_failed` (400), `rate_limited` (429).

`POST /submit` adds `unknown_form` (404), `form_inactive` (410), `payload_too_large` (413) and `invalid_data` (400, with a `fields` list of the keys that failed).

## How positions work

Each signup's score is `id − referral_count × referral_boost`, and lower scores rank first. `referral_boost` (default 5) is set per product. A referral is credited only when the referred person confirms their email, so fake signups don't move anyone up. Unsubscribed signups are left out of positions.

## Security notes

- Confirm and unsubscribe links are HMAC-signed with `TOKEN_SECRET` and verified in constant time.
- IP addresses are never stored. Rate limiting uses a keyed hash of the IP.
- Signups are accepted only from each product's allowed origins.
- Admin POSTs must be JSON and same-origin, which protects against CSRF when using Basic auth.
- CSV export escapes values that would otherwise run as spreadsheet formulas.
- The unsubscribe page needs a button press, so mail-security link scanners can't unsubscribe people. One-click POSTs from mail clients still work.

## Local development

```bash
cp .dev.vars.example .dev.vars   # leave AWS keys empty → emails are logged, not sent
npm run db:migrate:local
npm run dev
npm run check                    # regenerate types + typecheck
```

## Roadmap

- Broadcast emails to confirmed signups from `/admin` (launch announcements)
- SES bounce and complaint webhooks (SNS → Worker) to mark bad addresses in D1
- Optional webhooks to your app on confirm

Issues and pull requests are welcome. This is maintained as a side project, so responses may be slow.

## License

[MIT](LICENSE)
