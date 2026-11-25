-- Vincula cada instalacion/sesion con la cuenta real de servicio-cuentas
-- (users.id, uuid), ademas del machine_id anonimo que ya existia. Nullable:
-- la app sigue mandando telemetria igual sin sesion iniciada, y los installs
-- viejos quedan con account_id en NULL hasta su proximo envio.
ALTER TABLE installs ADD COLUMN account_id TEXT;
ALTER TABLE sessions ADD COLUMN account_id TEXT;

CREATE INDEX IF NOT EXISTS idx_installs_account ON installs (account_id) WHERE account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions (account_id) WHERE account_id IS NOT NULL;
