# Test fixtures - real data only

All fixtures in this directory must be **real data**: exported from production, captured from a real ingest run, or from the specified external data sources. Do not add hand-crafted or mock data.

- **real-normalized-home-loan-row.json** - One valid normalized home loan row (e.g. from CDR ingest or production export). Used by normalize-quality tests.
- **real-savings-tier-bounds.json** - Product, date and balance fields captured on 2026-12-16 from [scheduled savings results](https://www.australianrates.com/api/savings-rates/latest-all?cache_bust=1&source_mode=scheduled&limit=5000). Includes the two Great Southern Business+ Saver bands, a shared key with different bounds at Bank of Melbourne and the ING and Suncorp open tiers.
- **real-normalized-savings-row.json** - One valid normalized savings row. Used by normalize-savings tests.
- **real-normalized-td-row.json** - One valid normalized term-deposit row. Used by normalize-savings tests.
- **real-lender-rate-page-no-rates.html** - Real lender page HTML where the parser should find no rate rows (e.g. LVR/disclaimer content). Capture from lender seed_rate_urls.
- **real-lender-rate-page-with-rates.html** - Real lender page HTML where the parser should find at least one home-loan rate. Capture from lender seed_rate_urls.
- **real-amp-mortgage-variables.json** - Real AMP home-loan variable payload excerpt captured from `https://www.amp.com.au/graphql/execute.json/amp-2024/variables` on 2026-03-09. Used by AMP fallback parsing regression tests.
- **real-westpac-mortgage-detail.json** - Real CDR mortgage detail payload excerpt captured from Westpac on 2026-03-09. Used by mortgage-detail parsing regression tests.
- **real-westpac-savings-gap-lender-dataset-row.json** - Lender_dataset_runs-shaped snapshot from production coverage-gap output for Westpac savings (2026-03-25 run, detail_processing_incomplete). Used by run-reconciliation force-finalize E2E tests.
- **historical-quality/** - Real production D1 slice for the historical-quality audit integration path. Generated with `node scripts/export-historical-quality-fixture.js --db australianrates_api --remote`. Keep the `.sql.gz` artifact and the `.manifest.json` in sync.

To refresh fixtures from production or a real run, use your project's export/ingest tooling and save the output here.
