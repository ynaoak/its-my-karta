CREATE TABLE IF NOT EXISTS set_requests (
 id TEXT PRIMARY KEY,
 email TEXT NOT NULL UNIQUE CHECK(length(email) <= 254),
 plan TEXT NOT NULL CHECK(plan IN ('set', 'speaker', 'undecided')),
 sets TEXT NOT NULL CHECK(sets IN ('1', '2-5', '6+')),
 use_case TEXT NOT NULL CHECK(use_case IN ('family', 'streamer', 'school', 'event', 'other')),
 message TEXT CHECK(message IS NULL OR length(message) <= 500),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
