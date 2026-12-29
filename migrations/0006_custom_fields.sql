-- Fields the admin adds to a form beyond the standard ones, in display order:
-- [{"key":"team_size","label":"Team size","type":"select","required":true,"options":["1-10","11-50"]}]
ALTER TABLE forms ADD COLUMN custom_fields TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(custom_fields));
