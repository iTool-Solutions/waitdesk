-- The waitlist shows up as a form ("kind" = waitlist) next to the other forms. Its row holds only
-- settings (on/off, extra field rules, team alerts); signups, positions and referrals stay in `signups`.
ALTER TABLE forms ADD COLUMN kind TEXT NOT NULL DEFAULT 'form' CHECK (kind IN ('form', 'waitlist'));
CREATE UNIQUE INDEX idx_forms_one_waitlist ON forms(product_id) WHERE kind = 'waitlist';

-- Team alerts can be switched off without losing the addresses.
ALTER TABLE forms ADD COLUMN alerts_enabled INTEGER NOT NULL DEFAULT 1;

-- Extra fields a signup sent beyond its email (company, role, use case, ...). Updated when they join again.
ALTER TABLE signups ADD COLUMN extra TEXT CHECK (extra IS NULL OR json_valid(extra));

-- "waitlist" is now reserved. A regular form that already used that slug keeps its submissions under a new slug.
UPDATE forms SET slug = 'waitlist-form-' || id WHERE slug = 'waitlist' AND kind = 'form';

-- Every existing product gets its waitlist row. Alerts start off; the waitlist has its own emails.
INSERT OR IGNORE INTO forms (product_id, slug, name, kind, fields, send_receipt, alerts_enabled)
SELECT id, 'waitlist', 'Waitlist', 'waitlist', '{"email":"required"}', 0, 0 FROM products;
