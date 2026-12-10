-- Efficiency Analysis P2. Source snapshots are identified by their reconciled load.
CREATE TABLE IF NOT EXISTS bw_dso.dso_state_function_year (
  state_code TEXT NOT NULL,
  function_code TEXT NOT NULL,
  year INTEGER NOT NULL,
  measure TEXT NOT NULL,
  amount NUMERIC NOT NULL,
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history ON DELETE RESTRICT,
  PRIMARY KEY (state_code, function_code, year, measure, load_history_id)
);

CREATE TABLE IF NOT EXISTS bw_dso.dso_state_population_year (
  state_code TEXT NOT NULL,
  year INTEGER NOT NULL,
  population BIGINT NOT NULL CHECK (population > 0),
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history ON DELETE RESTRICT,
  PRIMARY KEY (state_code, year, load_history_id)
);

CREATE TABLE IF NOT EXISTS bw_dso.dso_state_need_year (
  state_code TEXT NOT NULL,
  year INTEGER NOT NULL,
  driver_code TEXT NOT NULL,
  value NUMERIC NOT NULL,
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history ON DELETE RESTRICT,
  PRIMARY KEY (state_code, year, driver_code, load_history_id)
);

CREATE TABLE IF NOT EXISTS bw_dso.dso_price_index_year (
  year INTEGER NOT NULL,
  index_code TEXT NOT NULL,
  index_value NUMERIC NOT NULL CHECK (index_value > 0),
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history ON DELETE RESTRICT,
  PRIMARY KEY (year, index_code, load_history_id)
);

CREATE TABLE IF NOT EXISTS bw_dso.dso_single_audit_auditee (
  state_code TEXT NOT NULL,
  auditee_ein TEXT NOT NULL,
  audit_year INTEGER NOT NULL,
  organization_label TEXT,
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history ON DELETE RESTRICT,
  PRIMARY KEY (state_code, auditee_ein, audit_year, load_history_id)
);

CREATE TABLE IF NOT EXISTS bw_dso.dso_single_audit_finding (
  state_code TEXT NOT NULL,
  auditee_ein TEXT NOT NULL,
  audit_year INTEGER NOT NULL,
  aln TEXT NOT NULL,
  finding_ref TEXT NOT NULL,
  repeat_flag BOOLEAN,
  prior_finding_ref TEXT,
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history ON DELETE RESTRICT,
  PRIMARY KEY (state_code, auditee_ein, audit_year, aln, finding_ref, load_history_id)
);

CREATE TABLE IF NOT EXISTS bw_dso.dso_state_spending_month (
  state_code TEXT NOT NULL,
  agency_code TEXT NOT NULL,
  fiscal_year INTEGER NOT NULL,
  fiscal_month INTEGER NOT NULL,
  object_class TEXT NOT NULL,
  amount NUMERIC NOT NULL,
  payment_count BIGINT NOT NULL CHECK (payment_count >= 11),
  last_week_amount NUMERIC,
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history ON DELETE RESTRICT,
  PRIMARY KEY (state_code, agency_code, fiscal_year, fiscal_month, object_class, load_history_id)
);

CREATE TABLE IF NOT EXISTS bw_dso.dso_state_payment_band_year (
  state_code TEXT NOT NULL,
  agency_code TEXT NOT NULL,
  fiscal_year INTEGER NOT NULL,
  band_lower NUMERIC NOT NULL,
  band_upper NUMERIC NOT NULL,
  payment_count BIGINT NOT NULL CHECK (payment_count >= 11),
  CHECK (band_upper > band_lower),
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history ON DELETE RESTRICT,
  PRIMARY KEY (state_code, agency_code, fiscal_year, band_lower, band_upper, load_history_id)
);

CREATE TABLE IF NOT EXISTS bw_dso.dso_state_contract_version (
  state_code TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  version TEXT NOT NULL,
  agency_code TEXT,
  procurement_method TEXT,
  amendment_number INTEGER,
  renewal_number INTEGER,
  original_value NUMERIC,
  current_value NUMERIC,
  start_date DATE,
  end_date DATE,
  vendor_label TEXT,
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history ON DELETE RESTRICT,
  PRIMARY KEY (state_code, contract_id, version, load_history_id)
);

ALTER TABLE bw_dso.dso_state_spending_month ADD COLUMN IF NOT EXISTS last_week_payment_count BIGINT CHECK (last_week_payment_count = 0 OR last_week_payment_count >= 11);
ALTER TABLE bw_dso.dso_state_contract_version ADD COLUMN IF NOT EXISTS procurement_authority TEXT;
