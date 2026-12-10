-- Public FAC record identifiers, withhold optional fields from other sources.
ALTER TABLE bw_dso.dso_single_audit_auditee ADD COLUMN IF NOT EXISTS report_id TEXT;
ALTER TABLE bw_dso.dso_single_audit_finding ADD COLUMN IF NOT EXISTS report_id TEXT;
ALTER TABLE bw_dso.dso_single_audit_finding ADD COLUMN IF NOT EXISTS requirement_code TEXT;
