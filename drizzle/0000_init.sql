-- Initial setup migration (Stage 5, Step 5.1). Runs as credentialtrack_owner.
--
-- citext: case-insensitive text, used in Step 5.2 for emails and organization slugs
-- (so "Priya@Example.com" = "priya@example.com"). It is a "trusted" extension, so the
-- database owner can enable it without superuser rights.
CREATE EXTENSION IF NOT EXISTS citext;
