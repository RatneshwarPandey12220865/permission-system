-- The changelog doubles as a transactional outbox: a change and its event are committed
-- atomically, and a relay publishes rows whose published_at is still NULL.
ALTER TABLE changelog ADD COLUMN published_at TIMESTAMPTZ;
CREATE INDEX changelog_unpublished_idx ON changelog (revision) WHERE published_at IS NULL;
