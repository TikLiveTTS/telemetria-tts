-- Identificador que pone la app a cada evento: un reintento no lo duplica.
-- Los clientes anteriores no lo envian y quedan en NULL (sin deduplicar).
ALTER TABLE events ADD COLUMN IF NOT EXISTS event_id UUID;
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_machine_event_id
  ON events (machine_id, event_id) WHERE event_id IS NOT NULL;
