-- 0.4.0: an uncertain Codex turn (interrupted_unknown) is never replayed automatically. An operator records
-- how it was resolved; the run stays non-replayable. Additive only: older releases ignore these columns.
ALTER TABLE codex_runtime_runs ADD COLUMN reconciled_at_ms INTEGER;
ALTER TABLE codex_runtime_runs ADD COLUMN reconciled_by TEXT;
ALTER TABLE codex_runtime_runs ADD COLUMN reconciliation_outcome TEXT;
ALTER TABLE codex_runtime_runs ADD COLUMN reconciliation_note TEXT;
