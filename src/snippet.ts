// Paste-ready HTML for a form: a file from snippets/ with this form's inputs and settings filled in.
import CONTACT_SNIPPET from "../snippets/contact-form.html";
import WAITLIST_SNIPPET from "../snippets/form.html";
import { parseCustomFields, type CustomField } from "./custom-fields";
import { parseFieldRules, STANDARD_FIELDS, type StandardField } from "./forms";
import { escapeHtml, type Form } from "./util";

const STANDARD_INPUTS: Record<StandardField, { label: string; attrs: string }> = {
  name: { label: "Name", attrs: 'autocomplete="name" maxlength="120"' },
  email: { label: "Email", attrs: 'type="email" autocomplete="email"' },
  phone: { label: "Phone", attrs: 'type="tel" autocomplete="tel" maxlength="20"' },
  subject: { label: "Subject", attrs: 'maxlength="200"' },
  company: { label: "Company", attrs: 'autocomplete="organization" maxlength="120"' },
  description: { label: "Description", attrs: "" },
};

const mark = (label: string, required: boolean): string => escapeHtml(label) + (required ? " *" : "");

function customInput(f: CustomField): string {
  const name = `name="${escapeHtml(f.key)}"`;
  const req = f.required ? " required" : "";
  const label = mark(f.label, f.required);
  const wrap = (input: string) => `  <label>${label}\n    ${input}\n  </label>`;
  switch (f.type) {
    case "email": return wrap(`<input ${name} type="email"${req}>`);
    case "text": return wrap(`<input ${name} type="text" maxlength="500"${req}>`);
    case "textarea": return wrap(`<textarea ${name} rows="4" maxlength="5000"${req}></textarea>`);
    case "date": return wrap(`<input ${name} type="date"${req}>`);
    case "select": {
      const options = (f.options ?? []).map((o) => `\n      <option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join("");
      return wrap(`<select ${name}${req}>\n      <option value="">Choose…</option>${options}\n    </select>`);
    }
    case "multiselect": {
      const boxes = (f.options ?? [])
        .map((o) => `\n      <label><input type="checkbox" ${name} value="${escapeHtml(o)}"> ${escapeHtml(o)}</label>`).join("");
      return `  <div class="wd-multi" role="group" aria-label="${escapeHtml(f.label)}"${f.required ? " data-required" : ""}>${label}
    <details>
      <summary>Choose…</summary>${boxes}
    </details>
  </div>`;
    }
  }
}

function inputs(form: Form): string {
  const rules = parseFieldRules(form.fields);
  const standard = STANDARD_FIELDS
    .filter((k) => rules[k] && !(form.kind === "waitlist" && k === "email")) // the waitlist snippet has its own email input
    .map((k) => {
      const required = rules[k] === "required";
      const { label, attrs } = STANDARD_INPUTS[k];
      const all = `name="${k}"${attrs ? ` ${attrs}` : ""}${required ? " required" : ""}`;
      const input = k === "description" ? `<textarea ${all} rows="5" maxlength="5000"></textarea>` : `<input ${all}>`;
      return `  <label>${mark(label, required)}\n    ${input}\n  </label>`;
    });
  return [...standard, ...parseCustomFields(form.custom_fields).map(customInput)].join("\n");
}

export function formSnippet(form: Form, productSlug: string, apiBase: string): string {
  const constant = (src: string, name: string, value: string) =>
    src.replace(new RegExp(`(const ${name} = )"[^"]*"`), (_, head: string) => head + JSON.stringify(value));
  let out = form.kind === "waitlist" ? WAITLIST_SNIPPET : CONTACT_SNIPPET;
  out = out.replace(/[ \t]*<!-- fields:start[\s\S]*?fields:end -->\n/, () => { const h = inputs(form); return h ? `${h}\n` : ""; });
  out = constant(out, form.kind === "waitlist" ? "WAITLIST_API" : "WAITDESK_API", apiBase);
  out = constant(out, "PRODUCT", productSlug);
  return constant(out, "FORM", form.slug);
}
