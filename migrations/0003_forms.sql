-- Generic forms (contact, feature requests, ...). Each form belongs to a product and reuses its
-- allowed origins, From address and branding. Submissions store the form's fields as one JSON object.
CREATE TABLE forms (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id           INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  slug                 TEXT    NOT NULL,                          -- e.g. contact, feature-request
  name                 TEXT    NOT NULL,                          -- shown in admin and emails
  active               INTEGER NOT NULL DEFAULT 1,                -- 0 = reject new submissions
  fields               TEXT    NOT NULL DEFAULT '{"email":"required"}'
                       CHECK (json_valid(fields)),                -- standard fields used: {"name":"required","phone":"optional"}
  notify_to            TEXT    NOT NULL DEFAULT '[]'
                       CHECK (json_valid(notify_to)),             -- JSON array of addresses that get a team alert
  send_receipt         INTEGER NOT NULL DEFAULT 1,                -- email the submitter a confirmation
  receipt_subject      TEXT,                                      -- NULL = built-in default
  receipt_body         TEXT,
  success_redirect_url TEXT,                                      -- where plain HTML form posts land
  created_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (product_id, slug)
);

CREATE TABLE form_submissions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  form_id    INTEGER NOT NULL REFERENCES forms(id) ON DELETE CASCADE,
  email      TEXT,                                                -- copied out of data, normalized
  name       TEXT,                                                -- copied out of data, for the inbox list
  data       TEXT    NOT NULL CHECK (json_valid(data)),           -- what the person typed
  meta       TEXT    CHECK (meta IS NULL OR json_valid(meta)),    -- what the page added: page URL, source, UTM
  status     TEXT    NOT NULL DEFAULT 'new' CHECK (status IN ('new','read','archived','spam')),
  ip_hash    TEXT,
  receipt_sent_at TEXT,                                           -- when the submitter was sent a confirmation
  created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX idx_fs_form_created ON form_submissions(form_id, created_at);
CREATE INDEX idx_fs_form_status  ON form_submissions(form_id, status);
CREATE INDEX idx_fs_form_email   ON form_submissions(form_id, email, receipt_sent_at);
CREATE INDEX idx_fs_ip_created   ON form_submissions(ip_hash, created_at);
