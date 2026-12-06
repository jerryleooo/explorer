-- Record intellectual origin on sources and claim-level attribution on nodes.
-- Existing records default to 'unknown' so legacy material is never misattributed as personal thinking.
ALTER TABLE sources ADD COLUMN origin TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE nodes ADD COLUMN claim_origin TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE nodes ADD COLUMN claim_speaker TEXT;
ALTER TABLE nodes ADD COLUMN claim_evidence TEXT;
