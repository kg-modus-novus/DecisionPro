-- Efficiency Analysis P2. Versioned method slices retain candidate and claim
-- history. The latest succeeded load for each method is its active slice,
-- including a succeeded run with zero candidates.
INSERT INTO bw_ctl.source_system (from_sys_id, publisher, tos_grade, base_uri)
VALUES ('efficiency-analysis', 'DecisionPro', 'SAFE', '')
ON CONFLICT (from_sys_id) DO NOTHING;

INSERT INTO bw_ctl.data_request (data_request_id, from_sys_id, target_psa_prefix, load_class)
SELECT 'efficiency-screen-' || method, 'efficiency-analysis', 'efficiency', 'REAL'
FROM unnest(ARRAY['E01', 'E05', 'E06', 'E07', 'E14', 'E15']) AS methods(method)
ON CONFLICT (data_request_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS bw_dso.dso_efficiency_candidate (
  state_code TEXT NOT NULL CHECK (state_code IN ('KY', 'FL', 'WV')),
  method_code TEXT NOT NULL CHECK (method_code IN ('E01', 'E05', 'E06', 'E07', 'E14', 'E15')),
  subject_key TEXT NOT NULL,
  period TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status = 'detected'),
  as_of_date DATE NOT NULL,
  group_count INTEGER NOT NULL CHECK (group_count >= 11),
  figures JSONB NOT NULL CHECK (jsonb_typeof(figures) = 'object'),
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history(load_history_id) ON DELETE RESTRICT,
  PRIMARY KEY (load_history_id, method_code, state_code, subject_key, period)
);

CREATE TABLE IF NOT EXISTS bw_dso.dso_efficiency_candidate_claim (
  state_code TEXT NOT NULL,
  method_code TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  period TEXT NOT NULL,
  claim JSONB NOT NULL CHECK (jsonb_typeof(claim) = 'object'),
  load_history_id TEXT NOT NULL,
  PRIMARY KEY (load_history_id, method_code, state_code, subject_key, period),
  FOREIGN KEY (load_history_id, method_code, state_code, subject_key, period)
    REFERENCES bw_dso.dso_efficiency_candidate(load_history_id, method_code, state_code, subject_key, period)
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS bw_dso.dso_efficiency_screen_gap (
  state_code TEXT NOT NULL CHECK (state_code IN ('KY', 'FL', 'WV')),
  method_code TEXT NOT NULL CHECK (method_code IN ('E01', 'E05', 'E06', 'E07', 'E14', 'E15')),
  gap_code TEXT NOT NULL,
  reason TEXT NOT NULL,
  unblock_path TEXT NOT NULL,
  load_history_id TEXT NOT NULL REFERENCES bw_ctl.load_history(load_history_id) ON DELETE RESTRICT,
  PRIMARY KEY (load_history_id, method_code, state_code, gap_code)
);
