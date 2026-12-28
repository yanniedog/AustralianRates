-- Extend the existing LVR filter keys without reclassifying retained observations.
-- SQLite requires rebuilding the table to extend the CHECK constraint.
DROP VIEW IF EXISTS vw_latest_rates;
DROP VIEW IF EXISTS vw_rate_timeseries;

CREATE TABLE historical_loan_rates_expanded (
  bank_name TEXT NOT NULL,
  collection_date TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  product_code TEXT,
  series_key TEXT,
  security_purpose TEXT NOT NULL CHECK (security_purpose IN ('owner_occupied', 'investment')),
  repayment_type TEXT NOT NULL CHECK (repayment_type IN ('principal_and_interest', 'interest_only')),
  rate_structure TEXT NOT NULL CHECK (rate_structure IN ('variable', 'fixed_1yr', 'fixed_2yr', 'fixed_3yr', 'fixed_4yr', 'fixed_5yr')),
  lvr_tier TEXT NOT NULL CHECK (
    lvr_tier IN (
      'lvr_unspecified',
      'lvr_standard_reference',
      'lvr_=60%',
      'lvr_60-70%',
      'lvr_70-80%',
      'lvr_80-85%',
      'lvr_85-90%',
      'lvr_90-95%',
      'lvr_0-50%',
      'lvr_50-60%',
      'lvr_0-70%',
      'lvr_0-80%',
      'lvr_0-90%',
      'lvr_0-95%',
      'lvr_0-100%',
      'lvr_80-95%',
      'lvr_95-100%',
      'lvr_60-80%',
      'lvr_80-90%'
    )
  ),
  feature_set TEXT NOT NULL CHECK (feature_set IN ('basic', 'premium')),
  interest_rate REAL NOT NULL,
  comparison_rate REAL,
  annual_fee REAL,
  source_url TEXT NOT NULL,
  product_url TEXT,
  published_at TEXT,
  cdr_product_detail_hash TEXT,
  data_quality_flag TEXT NOT NULL DEFAULT 'ok',
  confidence_score REAL NOT NULL DEFAULT 1.0 CHECK (confidence_score >= 0 AND confidence_score <= 1),
  retrieval_type TEXT NOT NULL DEFAULT 'present_scrape_same_date',
  parsed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fetch_event_id INTEGER,
  run_id TEXT,
  run_source TEXT NOT NULL DEFAULT 'scheduled' CHECK (run_source IN ('scheduled', 'manual')),
  has_offset_account INTEGER CHECK (has_offset_account IN (0, 1) OR has_offset_account IS NULL),
  is_removed INTEGER NOT NULL DEFAULT 0 CHECK (is_removed IN (0, 1)),
  removed_at TEXT,
  quarantine_reason TEXT,
  quarantined_at TEXT,
  UNIQUE(bank_name, collection_date, product_id, security_purpose, repayment_type, lvr_tier, rate_structure)
);

-- Some installations predate the two removal columns. SQLite gives the
-- original columns precedence and disambiguates duplicate aliases in a
-- subquery. Use defaults only on installations where those names were absent.
INSERT INTO historical_loan_rates_expanded (
  rowid, bank_name, collection_date, product_id, product_name,
  product_code, series_key, security_purpose, repayment_type, rate_structure,
  lvr_tier, feature_set, interest_rate, comparison_rate, annual_fee,
  source_url, product_url, published_at, cdr_product_detail_hash, data_quality_flag,
  confidence_score, retrieval_type, parsed_at, fetch_event_id, run_id,
  run_source, has_offset_account, is_removed, removed_at, quarantine_reason,
  quarantined_at
)
SELECT
  original_rowid, bank_name, collection_date, product_id, product_name,
  product_code, series_key, security_purpose, repayment_type, rate_structure,
  lvr_tier, feature_set, interest_rate, comparison_rate, annual_fee,
  source_url, product_url, published_at, cdr_product_detail_hash, data_quality_flag,
  confidence_score, retrieval_type, parsed_at, fetch_event_id, run_id,
  run_source, has_offset_account, is_removed, removed_at, quarantine_reason,
  quarantined_at
FROM (
  SELECT h.rowid AS original_rowid, h.*, 0 AS is_removed, NULL AS removed_at
  FROM historical_loan_rates AS h
);

DROP TABLE historical_loan_rates;
ALTER TABLE historical_loan_rates_expanded RENAME TO historical_loan_rates;

CREATE INDEX IF NOT EXISTS idx_historical_loan_rates_collection_date
  ON historical_loan_rates(collection_date);
CREATE INDEX IF NOT EXISTS idx_historical_loan_rates_bank_date
  ON historical_loan_rates(bank_name, collection_date DESC);
CREATE INDEX IF NOT EXISTS idx_historical_loan_rates_product
  ON historical_loan_rates(product_id, rate_structure, lvr_tier);
CREATE INDEX IF NOT EXISTS idx_historical_loan_rates_run_source
  ON historical_loan_rates(run_source, collection_date DESC);
CREATE INDEX IF NOT EXISTS idx_historical_loan_rates_series_key
  ON historical_loan_rates(series_key, collection_date DESC, parsed_at DESC);
CREATE INDEX IF NOT EXISTS idx_historical_loan_rates_retrieval_date
  ON historical_loan_rates(retrieval_type, collection_date DESC);
CREATE INDEX IF NOT EXISTS idx_historical_loan_rates_search
  ON historical_loan_rates(run_source, collection_date DESC, bank_name, security_purpose, repayment_type, rate_structure, lvr_tier, feature_set);
CREATE INDEX IF NOT EXISTS idx_historical_loan_rates_latest_key
  ON historical_loan_rates(bank_name, product_id, security_purpose, repayment_type, lvr_tier, rate_structure, collection_date DESC, parsed_at DESC);
CREATE INDEX IF NOT EXISTS idx_historical_loan_rates_cdr_detail_hash
  ON historical_loan_rates(cdr_product_detail_hash);
CREATE INDEX IF NOT EXISTS idx_historical_loan_rates_offset_account
  ON historical_loan_rates(has_offset_account, collection_date DESC);

CREATE VIEW vw_latest_rates AS
WITH ranked AS (
  SELECT
    *,
    bank_name || '|' || product_id || '|' || security_purpose || '|' || repayment_type || '|' || lvr_tier || '|' || rate_structure AS product_key,
    ROW_NUMBER() OVER (
      PARTITION BY bank_name, product_id, security_purpose, repayment_type, lvr_tier, rate_structure
      ORDER BY collection_date DESC, parsed_at DESC
    ) AS row_num
  FROM historical_loan_rates
)
SELECT
  bank_name,
  collection_date,
  product_id,
  product_name,
  security_purpose,
  repayment_type,
  rate_structure,
  lvr_tier,
  feature_set,
  has_offset_account,
  interest_rate,
  comparison_rate,
  annual_fee,
  source_url,
  product_url,
  published_at,
  cdr_product_detail_hash,
  data_quality_flag,
  confidence_score,
  retrieval_type,
  parsed_at,
  run_id,
  run_source,
  product_key
FROM ranked
WHERE row_num = 1;

CREATE VIEW vw_rate_timeseries AS
SELECT
  collection_date,
  bank_name,
  product_id,
  product_name,
  security_purpose,
  repayment_type,
  lvr_tier,
  rate_structure,
  feature_set,
  has_offset_account,
  interest_rate,
  comparison_rate,
  annual_fee,
  source_url,
  product_url,
  published_at,
  cdr_product_detail_hash,
  data_quality_flag,
  confidence_score,
  retrieval_type,
  parsed_at,
  run_id,
  run_source,
  bank_name || '|' || product_id || '|' || security_purpose || '|' || repayment_type || '|' || lvr_tier || '|' || rate_structure AS product_key
FROM historical_loan_rates;

CREATE INDEX idx_hlr_quarantine_reason
  ON historical_loan_rates(quarantine_reason, collection_date DESC, series_key);

-- Restore the four guards from 0054 after SQLite drops the old table.
CREATE TRIGGER IF NOT EXISTS check_loan_rates_insert
BEFORE INSERT ON historical_loan_rates
BEGIN
  SELECT RAISE(ABORT, 'interest_rate out of bounds')
  WHERE NEW.interest_rate < 0.5 OR NEW.interest_rate > 25;
  SELECT RAISE(ABORT, 'comparison_rate out of bounds')
  WHERE NEW.comparison_rate IS NOT NULL AND (NEW.comparison_rate < 0.5 OR NEW.comparison_rate > 30);
  SELECT RAISE(ABORT, 'annual_fee out of bounds')
  WHERE NEW.annual_fee IS NOT NULL AND (NEW.annual_fee < 0 OR NEW.annual_fee > 10000);
  SELECT RAISE(ABORT, 'collection_date invalid')
  WHERE NEW.collection_date NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';
END;

CREATE TRIGGER IF NOT EXISTS check_loan_rates_update
BEFORE UPDATE ON historical_loan_rates
BEGIN
  SELECT RAISE(ABORT, 'interest_rate out of bounds')
  WHERE NEW.interest_rate < 0.5 OR NEW.interest_rate > 25;
  SELECT RAISE(ABORT, 'comparison_rate out of bounds')
  WHERE NEW.comparison_rate IS NOT NULL AND (NEW.comparison_rate < 0.5 OR NEW.comparison_rate > 30);
  SELECT RAISE(ABORT, 'annual_fee out of bounds')
  WHERE NEW.annual_fee IS NOT NULL AND (NEW.annual_fee < 0 OR NEW.annual_fee > 10000);
  SELECT RAISE(ABORT, 'collection_date invalid')
  WHERE NEW.collection_date NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';
END;

CREATE TRIGGER IF NOT EXISTS check_loan_rates_series_key_insert
BEFORE INSERT ON historical_loan_rates
BEGIN
  SELECT RAISE(ABORT, 'series_key missing')
  WHERE NEW.series_key IS NULL OR TRIM(NEW.series_key) = '';
  SELECT RAISE(ABORT, 'series_key mismatch')
  WHERE NEW.series_key != (
    NEW.bank_name || '|' || NEW.product_id || '|' || NEW.security_purpose || '|' ||
    NEW.repayment_type || '|' || NEW.lvr_tier || '|' || NEW.rate_structure
  );
END;

CREATE TRIGGER IF NOT EXISTS check_loan_rates_series_key_update
BEFORE UPDATE ON historical_loan_rates
BEGIN
  SELECT RAISE(ABORT, 'series_key missing')
  WHERE NEW.series_key IS NULL OR TRIM(NEW.series_key) = '';
  SELECT RAISE(ABORT, 'series_key mismatch')
  WHERE NEW.series_key != (
    NEW.bank_name || '|' || NEW.product_id || '|' || NEW.security_purpose || '|' ||
    NEW.repayment_type || '|' || NEW.lvr_tier || '|' || NEW.rate_structure
  );
END;
