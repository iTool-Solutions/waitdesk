-- Per-product email branding and copy. NULL means "use the built-in default".
-- Text fields support placeholders: {{product}}, {{position}}, {{share_url}}, {{referral_boost}}
ALTER TABLE products ADD COLUMN brand_color        TEXT; -- e.g. #4f46e5, used for the button
ALTER TABLE products ADD COLUMN logo_url           TEXT; -- https image shown above the email
ALTER TABLE products ADD COLUMN confirm_subject    TEXT;
ALTER TABLE products ADD COLUMN confirm_heading    TEXT;
ALTER TABLE products ADD COLUMN confirm_body       TEXT;
ALTER TABLE products ADD COLUMN confirm_button     TEXT;
ALTER TABLE products ADD COLUMN welcome_subject    TEXT;
ALTER TABLE products ADD COLUMN welcome_heading    TEXT;
ALTER TABLE products ADD COLUMN welcome_body       TEXT;
ALTER TABLE products ADD COLUMN welcome_share_text TEXT; -- shown above the share link (only when the product has a landing page URL)
ALTER TABLE products ADD COLUMN footer_text        TEXT; -- e.g. company name and postal address
