-- Deleting a signup looks up who it referred; without this index each delete scans the whole table.
CREATE INDEX idx_signups_referred_by ON signups(referred_by);
