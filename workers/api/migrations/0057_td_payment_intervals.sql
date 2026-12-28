-- Expand the D1 payment constraint. Preserve row IDs, every original value,
-- quarantine fields and the existing series keys. No historical relabelling.
CREATE TABLE historical_term_deposit_rates_expanded (
  bank_name TEXT NOT NULL,
  collection_date TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  product_code TEXT,
  series_key TEXT,
  term_months INTEGER NOT NULL,
  interest_rate REAL NOT NULL,
  deposit_tier TEXT NOT NULL DEFAULT 'all',
  min_deposit REAL,
  max_deposit REAL,
  interest_payment TEXT NOT NULL DEFAULT 'at_maturity' CHECK (interest_payment IN ('at_maturity', 'monthly', 'quarterly', 'annually', 'semi_annually', 'fortnightly', 'four_weekly', 'unknown', 'conflicting')),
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
  run_source TEXT NOT NULL DEFAULT 'scheduled' CHECK (run_source IN ('scheduled', 'manual')), quarantine_reason TEXT, quarantined_at TEXT,
  UNIQUE(bank_name, collection_date, product_id, term_months, deposit_tier, interest_payment)
);

INSERT INTO historical_term_deposit_rates_expanded (rowid, bank_name, collection_date, product_id, product_name, product_code, series_key, term_months, interest_rate, deposit_tier, min_deposit, max_deposit, interest_payment, source_url, product_url, published_at, cdr_product_detail_hash, data_quality_flag, confidence_score, retrieval_type, parsed_at, fetch_event_id, run_id, run_source, quarantine_reason, quarantined_at)
SELECT rowid, bank_name, collection_date, product_id, product_name, product_code, series_key, term_months, interest_rate, deposit_tier, min_deposit, max_deposit, interest_payment, source_url, product_url, published_at, cdr_product_detail_hash, data_quality_flag, confidence_score, retrieval_type, parsed_at, fetch_event_id, run_id, run_source, quarantine_reason, quarantined_at FROM historical_term_deposit_rates;

DROP VIEW vw_latest_td_rates;

DROP VIEW vw_td_timeseries;

DROP TABLE historical_term_deposit_rates;

ALTER TABLE historical_term_deposit_rates_expanded RENAME TO historical_term_deposit_rates;

CREATE INDEX idx_td_collection_date ON historical_term_deposit_rates(collection_date);

CREATE INDEX idx_td_bank_date ON historical_term_deposit_rates(bank_name, collection_date DESC);

CREATE INDEX idx_td_product ON historical_term_deposit_rates(product_id, term_months, deposit_tier, interest_payment);

CREATE INDEX idx_td_run_source ON historical_term_deposit_rates(run_source, collection_date DESC);

CREATE INDEX idx_td_search ON historical_term_deposit_rates(run_source, collection_date DESC, bank_name, term_months, deposit_tier, interest_payment);

CREATE INDEX idx_historical_td_rates_series_key ON historical_term_deposit_rates(series_key, collection_date DESC, parsed_at DESC);

CREATE INDEX idx_historical_td_rates_retrieval_date ON historical_term_deposit_rates(retrieval_type, collection_date DESC);

CREATE INDEX idx_historical_td_rates_cdr_detail_hash ON historical_term_deposit_rates(cdr_product_detail_hash);

CREATE VIEW vw_latest_td_rates AS
WITH ranked AS (
  SELECT
    *,
    bank_name || '|' || product_id || '|' || term_months || '|' || deposit_tier || '|' || interest_payment AS product_key,
    ROW_NUMBER() OVER (
      PARTITION BY bank_name, product_id, term_months, deposit_tier, interest_payment
      ORDER BY collection_date DESC, parsed_at DESC
    ) AS row_num
  FROM historical_term_deposit_rates
)
SELECT
  bank_name,
  collection_date,
  product_id,
  product_name,
  term_months,
  interest_rate,
  deposit_tier,
  min_deposit,
  max_deposit,
  interest_payment,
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

CREATE VIEW vw_td_timeseries AS
SELECT
  collection_date,
  bank_name,
  product_id,
  product_name,
  term_months,
  interest_rate,
  deposit_tier,
  min_deposit,
  max_deposit,
  interest_payment,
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
  bank_name || '|' || product_id || '|' || term_months || '|' || deposit_tier || '|' || interest_payment AS product_key
FROM historical_term_deposit_rates;

CREATE TRIGGER check_td_rates_insert
BEFORE INSERT ON historical_term_deposit_rates
BEGIN
  SELECT RAISE(ABORT, 'interest_rate out of bounds')
  WHERE NEW.interest_rate < 0 OR NEW.interest_rate > 15;
  SELECT RAISE(ABORT, 'term_months out of bounds')
  WHERE NEW.term_months < 1 OR NEW.term_months > 120;
  SELECT RAISE(ABORT, 'min_deposit out of bounds')
  WHERE NEW.min_deposit IS NOT NULL AND NEW.min_deposit < 0;
  SELECT RAISE(ABORT, 'max_deposit out of bounds')
  WHERE NEW.max_deposit IS NOT NULL AND NEW.max_deposit < 0;
  SELECT RAISE(ABORT, 'collection_date invalid')
  WHERE NEW.collection_date NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';
END;

CREATE TRIGGER check_td_rates_update
BEFORE UPDATE ON historical_term_deposit_rates
BEGIN
  SELECT RAISE(ABORT, 'interest_rate out of bounds')
  WHERE NEW.interest_rate < 0 OR NEW.interest_rate > 15;
  SELECT RAISE(ABORT, 'term_months out of bounds')
  WHERE NEW.term_months < 1 OR NEW.term_months > 120;
  SELECT RAISE(ABORT, 'min_deposit out of bounds')
  WHERE NEW.min_deposit IS NOT NULL AND NEW.min_deposit < 0;
  SELECT RAISE(ABORT, 'max_deposit out of bounds')
  WHERE NEW.max_deposit IS NOT NULL AND NEW.max_deposit < 0;
  SELECT RAISE(ABORT, 'collection_date invalid')
  WHERE NEW.collection_date NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';
END;

CREATE TRIGGER check_td_rates_series_key_insert
BEFORE INSERT ON historical_term_deposit_rates
BEGIN
  SELECT RAISE(ABORT, 'series_key missing')
  WHERE NEW.series_key IS NULL OR TRIM(NEW.series_key) = '';
  SELECT RAISE(ABORT, 'series_key mismatch')
  WHERE NEW.series_key != (
    NEW.bank_name || '|' || NEW.product_id || '|' || CAST(NEW.term_months AS TEXT) || '|' ||
    NEW.deposit_tier || '|' || NEW.interest_payment
  );
END;

CREATE TRIGGER check_td_rates_series_key_update
BEFORE UPDATE ON historical_term_deposit_rates
BEGIN
  SELECT RAISE(ABORT, 'series_key missing')
  WHERE NEW.series_key IS NULL OR TRIM(NEW.series_key) = '';
  SELECT RAISE(ABORT, 'series_key mismatch')
  WHERE NEW.series_key != (
    NEW.bank_name || '|' || NEW.product_id || '|' || CAST(NEW.term_months AS TEXT) || '|' ||
    NEW.deposit_tier || '|' || NEW.interest_payment
  );
END;

CREATE INDEX idx_htd_quarantine_reason
  ON historical_term_deposit_rates(quarantine_reason, collection_date DESC, series_key);
