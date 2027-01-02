-- Office work only (native Windows with no Linux feature): the workstation runs business agents on an API key, with no
-- files, no shell and no code work. Set by WorkstationPaired (mode) and WorkstationModeChanged (the runner's hello).
ALTER TABLE workstations ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'full' CHECK (mode IN ('full', 'office'));
ALTER TABLE workstations ADD COLUMN IF NOT EXISTS office_reason text;
