-- An item held off the owner's Desk for Ada because of the involvement level: what it is held as (the kind or section 3 sub-kind).
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS held_for text;
