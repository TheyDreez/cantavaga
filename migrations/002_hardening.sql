-- Garante que alertas sempre tenham alert_day preenchido (alinhado ao indice vz_alert_daily)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'vz_outbox_alert_day_required'
  ) THEN
    ALTER TABLE vz_outbox
      ADD CONSTRAINT vz_outbox_alert_day_required
      CHECK (delivery_kind <> 'alert' OR alert_day IS NOT NULL);
  END IF;
END $$;

-- Indice para evitar full table scan no prune de seen_jobs
CREATE INDEX IF NOT EXISTS seen_jobs_created_at_idx ON seen_jobs (created_at DESC);

-- Indice para acelerar a checagem diaria de alertas enviados/pendentes
CREATE INDEX IF NOT EXISTS vz_outbox_alert_lookup_idx
  ON vz_outbox (destination_id, alert_day)
  WHERE delivery_kind = 'alert' AND status <> 'failed';
