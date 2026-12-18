-- Autorizacion de un solo uso para reemplazar el secreto de una instalacion.
-- El secreto vigente no se borra: solo cambia al consumir el codigo. Se guarda
-- el hash del codigo, nunca el codigo.
CREATE TABLE IF NOT EXISTS ingest_recovery_grants (
  machine_id TEXT PRIMARY KEY REFERENCES installs(machine_id) ON DELETE CASCADE,
  code_hash  CHAR(64) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
