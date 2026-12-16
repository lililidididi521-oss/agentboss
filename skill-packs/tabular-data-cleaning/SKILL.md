# Tabular Data Cleaning Skill Pack

1. Inspect source files first with `read_file` or `list_dir` to identify broken columns, duplicates, missing values, and mixed formats.
2. Apply explicit, reproducible cleaning rules: deduplicate keys, drop or normalize invalid rows, standardize numbers and ISO-8601 dates.
3. Produce valid RFC-4180 CSV and strict JSON strictly inside `writeScope` with zero empty headers, blank dirty cells, or `NaN`/`null` string artifacts.
4. Run deterministic validation checks with `run_command` to verify column counts, non-empty cells, and exact aggregate totals.
5. Reconcile all reported row counts and summary statistics against the final cleaned dataset before returning `SUBMITTED`; report `BLOCKED` if source data is corrupted beyond recovery.
