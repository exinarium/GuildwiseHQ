-- Ledger entries written through a public API key (a key's Desk answer) carry the key as outside content: shown as
-- untrusted to agents and never counted as evidence. Null for everything a person or agent wrote.
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS outside jsonb;
