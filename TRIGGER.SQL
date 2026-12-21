CREATE OR REPLACE FUNCTION fn_limpiar_bot_logs()
RETURNS TRIGGER AS $$
BEGIN
  DELETE FROM "BotLog"
  WHERE id IN (
    SELECT id
    FROM "BotLog"
    WHERE bot_id = NEW.bot_id
    ORDER BY creado_en DESC
    OFFSET 500
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_limpiar_bot_logs ON "BotLog";

CREATE TRIGGER trg_limpiar_bot_logs
AFTER INSERT ON "BotLog"
FOR EACH ROW
EXECUTE FUNCTION fn_limpiar_bot_logs();