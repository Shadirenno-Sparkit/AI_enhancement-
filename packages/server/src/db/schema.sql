-- ─────────────────────────────────────────────────────────────────────────────
-- AI Enhancement App — metadata store (Technical Specification §4.7, §7)
--
-- Every user-owned table carries user_id and every read path filters on it:
-- per-user isolation (BR-S2) is enforced in SQL, not just in the handlers.
-- ─────────────────────────────────────────────────────────────────────────────

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  user_id       TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  preferences   TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);

CREATE TABLE IF NOT EXISTS jobs (
  job_id         TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  url            TEXT NOT NULL,
  normalized_url TEXT NOT NULL,
  -- hash(user_id + normalized_url): folds a duplicate share into the first job.
  idempotency_key TEXT NOT NULL,
  shared_text    TEXT,
  note           TEXT,
  platform       TEXT NOT NULL,
  state          TEXT NOT NULL,
  status_message TEXT,
  failure_code   TEXT,
  required_action TEXT,
  title          TEXT,
  capture_source TEXT NOT NULL DEFAULT 'api',
  folder_name    TEXT,
  cost_asr_seconds  REAL NOT NULL DEFAULT 0,
  cost_model_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd          REAL NOT NULL DEFAULT 0,
  attempts       INTEGER NOT NULL DEFAULT 0,
  input_kind    TEXT NOT NULL DEFAULT 'link',
  body_text     TEXT,
  triage_verdict TEXT,
  value_score   REAL,
  domains       TEXT NOT NULL DEFAULT '[]',
  intent        TEXT NOT NULL DEFAULT 'default',
  stage_costs   TEXT NOT NULL DEFAULT '{}',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_jobs_user_created ON jobs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state);

-- Durable work queue. A row per unit of pipeline work; the worker leases rows
-- with a visibility timeout so a crashed worker's job becomes runnable again.
CREATE TABLE IF NOT EXISTS job_queue (
  queue_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id       TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,           -- 'process' | 'implement'
  payload      TEXT NOT NULL DEFAULT '{}',
  status       TEXT NOT NULL DEFAULT 'pending', -- pending | leased | done | failed
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  run_after    TEXT NOT NULL,
  leased_until TEXT,
  lease_owner  TEXT,
  last_error   TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_queue_ready ON job_queue(status, run_after);
CREATE INDEX IF NOT EXISTS idx_queue_job ON job_queue(job_id);

CREATE TABLE IF NOT EXISTS insight_sources (
  insight_source_id TEXT PRIMARY KEY,
  job_id            TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  segments          TEXT NOT NULL,
  post_description  TEXT,
  language          TEXT NOT NULL DEFAULT 'en',
  duration_sec      REAL,
  overall_confidence REAL NOT NULL DEFAULT 0,
  low_confidence    INTEGER NOT NULL DEFAULT 0,
  methods_used      TEXT NOT NULL DEFAULT '[]',
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_src_job ON insight_sources(job_id);

-- Content-addressed cache. The application hashes user_id with the normalized
-- URL so authenticated/private extraction never crosses tenant boundaries.
CREATE TABLE IF NOT EXISTS extraction_cache (
  content_hash TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  payload      TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS specs (
  spec_id       TEXT PRIMARY KEY,
  job_id        TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  summary       TEXT NOT NULL,
  technical_spec TEXT NOT NULL,
  no_actionable_items INTEGER NOT NULL DEFAULT 0,
  domains       TEXT NOT NULL DEFAULT '[]',
  proposed_facts TEXT NOT NULL DEFAULT '[]',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_specs_job ON specs(job_id);

CREATE TABLE IF NOT EXISTS spec_items (
  item_id       TEXT PRIMARY KEY,
  spec_id       TEXT NOT NULL REFERENCES specs(spec_id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  ordinal       INTEGER NOT NULL,
  title         TEXT NOT NULL,
  type          TEXT NOT NULL,
  why           TEXT NOT NULL,
  proposed_method TEXT NOT NULL,
  prerequisites TEXT NOT NULL DEFAULT '[]',
  missing_prerequisites TEXT NOT NULL DEFAULT '[]',
  effort        TEXT NOT NULL,
  impact        TEXT NOT NULL,
  risk_tier     TEXT NOT NULL,
  scopes        TEXT NOT NULL DEFAULT '[]',
  requires_browser INTEGER NOT NULL DEFAULT 0,
  parameters    TEXT NOT NULL DEFAULT '{}',
  source_segments TEXT NOT NULL DEFAULT '[]',
  duplicate_of_item_id TEXT,
  domain         TEXT NOT NULL DEFAULT 'ai_workflow',
  personalized_on TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_items_spec ON spec_items(spec_id, ordinal);

CREATE TABLE IF NOT EXISTS decisions (
  decision_id TEXT PRIMARY KEY,
  spec_id     TEXT NOT NULL REFERENCES specs(spec_id) ON DELETE CASCADE,
  item_id     TEXT NOT NULL REFERENCES spec_items(item_id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  decision    TEXT NOT NULL,
  edits       TEXT,
  decided_at  TEXT NOT NULL
);
-- One current decision per item; re-deciding replaces it (history lives in audit_log).
CREATE UNIQUE INDEX IF NOT EXISTS idx_decision_item ON decisions(item_id);
CREATE INDEX IF NOT EXISTS idx_decision_user ON decisions(user_id, decided_at DESC);

CREATE TABLE IF NOT EXISTS runs (
  run_id      TEXT PRIMARY KEY,
  spec_id     TEXT NOT NULL REFERENCES specs(spec_id) ON DELETE CASCADE,
  job_id      TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  status      TEXT NOT NULL,
  dry_run     INTEGER NOT NULL DEFAULT 0,
  items       TEXT NOT NULL DEFAULT '[]',
  actions     TEXT NOT NULL DEFAULT '[]',
  confirmed_item_ids TEXT NOT NULL DEFAULT '[]',
  overall     TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_spec ON runs(spec_id);
CREATE INDEX IF NOT EXISTS idx_runs_user ON runs(user_id, started_at DESC);

-- Recurring / deferred work registered by schedule_task items (BR-I5).
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  task_id     TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  item_id     TEXT,
  name        TEXT NOT NULL,
  cron        TEXT NOT NULL,
  timezone    TEXT NOT NULL DEFAULT 'UTC',
  action      TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT,
  last_run_at TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sched_user ON scheduled_tasks(user_id);

CREATE TABLE IF NOT EXISTS connectors (
  connector_id TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,
  label        TEXT NOT NULL,
  -- Encrypted at rest with a key derived from JWT_SECRET; never returned by the API.
  secret_enc   TEXT,
  scopes       TEXT NOT NULL DEFAULT '[]',
  created_at   TEXT NOT NULL,
  UNIQUE (user_id, kind)
);

-- Immutable record of every autonomous action and security-relevant event
-- (BR-I4, spec §4.7 Audit Log). Append-only by convention; never updated.
CREATE TABLE IF NOT EXISTS audit_log (
  audit_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT,
  job_id     TEXT,
  run_id     TEXT,
  item_id    TEXT,
  event      TEXT NOT NULL,
  scope      TEXT,
  detail     TEXT,
  at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_run ON audit_log(run_id);

-- Per-user, per-day spend roll-up backing the budget ceilings (spec §15).
CREATE TABLE IF NOT EXISTS usage_daily (
  user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  day         TEXT NOT NULL,
  usd         REAL NOT NULL DEFAULT 0,
  asr_seconds REAL NOT NULL DEFAULT 0,
  model_tokens INTEGER NOT NULL DEFAULT 0,
  jobs        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  endpoint   TEXT NOT NULL,
  keys       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, endpoint)
);

CREATE TABLE IF NOT EXISTS notifications (
  notification_id TEXT PRIMARY KEY,
  user_id   TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  job_id    TEXT,
  kind      TEXT NOT NULL,
  title     TEXT NOT NULL,
  body      TEXT NOT NULL,
  read      INTEGER NOT NULL DEFAULT 0,
  -- Set when the notification was held back by quiet hours (BR value-add "quiet defaults").
  deferred_until TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────────────────────
-- Life context graph
--
-- What the app knows about the person it is working for. Every fact carries its
-- source and confidence, and inferred facts stay unconfirmed until the user
-- accepts them — the analyzer only ever reads confirmed rows, so the system
-- cannot quietly assemble a picture of someone they did not agree to.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS profile_facts (
  fact_id    TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  category   TEXT NOT NULL,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  detail     TEXT,
  source     TEXT NOT NULL DEFAULT 'user_stated',
  confidence REAL NOT NULL DEFAULT 1.0,
  confirmed  INTEGER NOT NULL DEFAULT 1,
  -- Set when the fact was proposed while analysing a capture.
  job_id     TEXT,
  evidence   TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- One value per key per user: re-stating a fact updates it rather than
  -- accumulating contradictory copies the analyzer would have to choose between.
  UNIQUE (user_id, key)
);
CREATE INDEX IF NOT EXISTS idx_facts_user ON profile_facts(user_id, category);
CREATE INDEX IF NOT EXISTS idx_facts_pending ON profile_facts(user_id, confirmed);

-- Routes through one capture. A spec with no pathway rows renders as a flat
-- item list, which is what a single-option capture produces.
CREATE TABLE IF NOT EXISTS pathways (
  pathway_id  TEXT PRIMARY KEY,
  spec_id     TEXT NOT NULL REFERENCES specs(spec_id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  ordinal     INTEGER NOT NULL,
  label       TEXT NOT NULL,
  stance      TEXT NOT NULL,
  rationale   TEXT NOT NULL,
  grounded_in_facts TEXT NOT NULL DEFAULT '[]',
  estimated_minutes INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  item_ids    TEXT NOT NULL DEFAULT '[]',
  recommended INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_pathways_spec ON pathways(spec_id, ordinal);

-- ─────────────────────────────────────────────────────────────────────────────
-- Skills (RS-1, RS-3, RS-6)
--
-- The skill files live on disk under the user's artifact root; these rows hold
-- what the install path needs: the safety classification, whether installing
-- was approved (bound to the exact SKILL.md hash the user saw), and where each
-- device reports the skill landed.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skills (
  user_id       TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  skill_md_hash TEXT,
  content_hash  TEXT,
  text_only     INTEGER NOT NULL DEFAULT 0,
  risk_reasons  TEXT NOT NULL DEFAULT '[]',
  -- Set to skill_md_hash when installing is approved; a changed SKILL.md
  -- therefore needs approving again.
  approved_hash TEXT,
  desired_state TEXT NOT NULL DEFAULT 'installed',
  job_id        TEXT,
  item_id       TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (user_id, name)
);

CREATE TABLE IF NOT EXISTS skill_installs (
  user_id        TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  status         TEXT NOT NULL,
  content_hash   TEXT,
  installed_path TEXT,
  backup_path    TEXT,
  detail         TEXT,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (user_id, name, device_id)
);
