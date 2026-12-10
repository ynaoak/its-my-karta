CREATE TABLE IF NOT EXISTS set_request_hits (
 key TEXT NOT NULL,
 at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS set_request_hits_key_at ON set_request_hits (key, at);
CREATE INDEX IF NOT EXISTS set_request_hits_at ON set_request_hits (at);
