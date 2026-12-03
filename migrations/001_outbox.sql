CREATE TABLE IF NOT EXISTS seen_jobs (
  nano_id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS vz_jobs (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{12}$'),
  job_key text NOT NULL UNIQUE,
  card text NOT NULL CHECK (length(card) BETWEEN 1 AND 3200)
);

CREATE TABLE IF NOT EXISTS vz_alerts (
  jid text PRIMARY KEY,
  enabled boolean NOT NULL,
  terms text NOT NULL DEFAULT '',
  consent_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS vz_saved (
  jid text NOT NULL,
  job_id text NOT NULL REFERENCES vz_jobs(id),
  saved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (jid, job_id)
);

CREATE TABLE IF NOT EXISTS vz_reports (
  jid text NOT NULL,
  job_id text NOT NULL REFERENCES vz_jobs(id),
  reason text NOT NULL CHECK (reason IN ('fechou', 'pais', 'duplicada', 'suspeita')),
  reported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (jid, job_id, reason)
);

CREATE TABLE IF NOT EXISTS vz_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  destination_id text NOT NULL,
  job_key text NOT NULL,
  delivery_kind text NOT NULL CHECK (delivery_kind IN ('group', 'alert')),
  vacancy_url text NOT NULL,
  payload text NOT NULL CHECK (length(payload) BETWEEN 1 AND 3200),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'unknown', 'failed')),
  claim_token uuid,
  lease_until timestamptz,
  provider_id text,
  last_error text,
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '3 hours',
  sent_at timestamptz,
  alert_day date,
  UNIQUE (destination_id, job_key, delivery_kind)
);

CREATE UNIQUE INDEX IF NOT EXISTS vz_alert_daily ON vz_outbox (destination_id, alert_day) WHERE delivery_kind = 'alert' AND status <> 'failed';
CREATE INDEX IF NOT EXISTS vz_outbox_ready ON vz_outbox (id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS vz_outbox_leases ON vz_outbox (lease_until) WHERE status = 'sending';
