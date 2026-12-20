-- Products: one row per product / idea that collects a waitlist
CREATE TABLE products (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  slug                 TEXT    NOT NULL UNIQUE,
  name                 TEXT    NOT NULL,
  from_email           TEXT    NOT NULL,             -- e.g. "LinkMinds <hello@linkminds.app>" (domain verified in SES)
  reply_to             TEXT,
  site_url             TEXT,                         -- landing page, used for share links
  allowed_origins      TEXT    NOT NULL DEFAULT '[]', -- JSON array of origins allowed to post signups
  confirm_redirect_url TEXT,                         -- where to send people after they click confirm
  ses_config_set       TEXT,                         -- optional SES configuration set per product
  double_opt_in        INTEGER NOT NULL DEFAULT 1,
  referral_boost       INTEGER NOT NULL DEFAULT 5,   -- places moved up per confirmed referral
  created_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Signups: one row per email per product
CREATE TABLE signups (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id       INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  email            TEXT    NOT NULL,
  status           TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','unsubscribed')),
  ref_code         TEXT    NOT NULL UNIQUE,
  referred_by      INTEGER REFERENCES signups(id),
  referral_count   INTEGER NOT NULL DEFAULT 0,
  source           TEXT,
  utm_source       TEXT,
  utm_medium       TEXT,
  utm_campaign     TEXT,
  ip_hash          TEXT,
  confirm_sent_at  TEXT,
  confirmed_at     TEXT,
  unsubscribed_at  TEXT,
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (product_id, email)
);

CREATE INDEX idx_signups_product_status ON signups(product_id, status);
CREATE INDEX idx_signups_ip_created     ON signups(ip_hash, created_at);
