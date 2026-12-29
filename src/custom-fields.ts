// Typed fields an admin adds to a form beyond the standard ones (forms.custom_fields).
import { normalizeEmail } from "./util";

export const CUSTOM_FIELD_TYPES = ["email", "text", "textarea", "select", "multiselect", "date"] as const;
export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

export interface CustomField {
  key: string;      // name in the submitted data; stays the same when the label changes
  label: string;
  type: CustomFieldType;
  required: boolean;
  options?: string[]; // select and multiselect only
}

export const MAX_CUSTOM_FIELDS = 40;
export const MAX_OPTIONS = 50;
export const MAX_OPTION = 200;
const MAX_TEXT = 500;
const MAX_TEXTAREA = 5000;

/** An input with one of these names hides the form method or property the snippets call (form.elements, form.reset(), ...). */
const FORM_DOM_NAMES = new Set(["elements", "reset", "checkvalidity", "reportvalidity", "queryselector", "queryselectorall", "addeventlistener"]);

const KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export const hasOptions = (t: CustomFieldType): boolean => t === "select" || t === "multiselect";

/** Reads the stored column. Undefined (before migration 0006 has run) means no custom fields. */
export function parseCustomFields(raw: string | undefined | null): CustomField[] {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Checks definitions sent by the admin. `reserved` holds keys that already mean something else. */
export function readCustomFields(raw: unknown, reserved: ReadonlySet<string>): { error: string } | { value: CustomField[] } {
  if (!Array.isArray(raw)) return { error: "custom_fields must be a list" };
  if (raw.length > MAX_CUSTOM_FIELDS) return { error: `A form can have at most ${MAX_CUSTOM_FIELDS} custom fields` };
  const value: CustomField[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const f = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const label = typeof f.label === "string" ? f.label.replace(/\s+/g, " ").trim() : "";
    if (!label || label.length > 120) return { error: "Every custom field needs a label of up to 120 characters" };
    const key = typeof f.key === "string" ? f.key.trim() : "";
    if (!KEY_RE.test(key)) return { error: `"${label}": the key must start with a letter and use only letters, digits, - and _ (up to 64)` };
    if (reserved.has(key.toLowerCase()) || FORM_DOM_NAMES.has(key.toLowerCase()) || key in Object.prototype) return { error: `"${label}": the key "${key}" is reserved. Pick another one.` };
    if (seen.has(key)) return { error: `Two custom fields use the key "${key}"` };
    seen.add(key);
    const type = f.type as CustomFieldType;
    if (!CUSTOM_FIELD_TYPES.includes(type)) return { error: `"${label}": type must be one of ${CUSTOM_FIELD_TYPES.join(", ")}` };
    const field: CustomField = { key, label, type, required: f.required === true };
    if (hasOptions(type)) {
      const list = Array.isArray(f.options) ? f.options : [];
      if (!list.every((o): o is string => typeof o === "string")) return { error: `"${label}": options must be text` };
      const options = [...new Set(list.map((o) => o.replace(/\s+/g, " ").trim()).filter(Boolean))];
      if (!options.length) return { error: `"${label}": add at least one option` };
      if (options.length > MAX_OPTIONS || options.some((o) => o.length > MAX_OPTION)) {
        return { error: `"${label}": use at most ${MAX_OPTIONS} options of up to ${MAX_OPTION} characters` };
      }
      field.options = options;
    }
    value.push(field);
  }
  return { value };
}

function isRealDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Checks one submitted value. `undefined` = left empty, `null` = not valid for the field's type. */
export function checkCustomValue(f: CustomField, raw: unknown): string | string[] | undefined | null {
  if (raw === undefined || raw === null) return undefined;

  if (f.type === "multiselect") {
    // A plain HTML form sends a single choice as a string, several as a list.
    const list = Array.isArray(raw) ? raw : [raw];
    if (!list.every((x): x is string => typeof x === "string")) return null;
    const picked = [...new Set(list.map((x) => x.trim()).filter(Boolean))];
    if (!picked.length) return undefined;
    return picked.every((x) => f.options?.includes(x)) ? picked : null;
  }

  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const s = String(raw).replace(/\r\n?/g, "\n").trim();
  if (!s) return undefined;
  switch (f.type) {
    case "email": return normalizeEmail(s);
    case "text": return s.length <= MAX_TEXT ? s.replace(/\s*\n\s*/g, " ") : null;
    case "textarea": return s.length <= MAX_TEXTAREA ? s : null;
    case "select": return f.options?.includes(s) ? s : null;
    case "date": return isRealDate(s) ? s : null;
    default: return null;
  }
}

/** Key → label, for showing entries and alerts. */
export function customLabels(raw: string | undefined | null): Map<string, string> {
  return new Map(parseCustomFields(raw).map((f) => [f.key, f.label]));
}
