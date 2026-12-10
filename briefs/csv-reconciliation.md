# CSV reconciliation command

Our finance team needs a command-line tool to compare two UTF-8 CSV exports. Take the expected file path first and the observed file path second. Both files contain a header with `reference` and `amount` columns. Compare records by their exact reference and compare amounts as decimal values. Support standard CSV quoting, including references containing commas.

Print a CSV report with the columns `reference`, `status`, `expected_amount`, and `observed_amount`. Include only discrepancies and sort them by reference in ordinary string order. Use the status `missing` for expected references absent from the observed file, `unexpected` for observed references absent from the expected file, and `amount_mismatch` when both files contain the reference and the amounts differ. Leave absent amounts blank. A comparison with no differences prints only the report header.

If either file has a missing required column, a blank reference, a malformed amount, or a duplicate reference, print a diagnostic to standard error and exit with status 2 without printing a report. For a duplicate, identify the file, the reference, and the starting physical line numbers of both records. A valid comparison exits with status 0, including when discrepancies are present.

For example, a reference of `INV,42` with amounts of 10.0 and 10.00 should match. If that reference appears only in the expected file, the report must quote it and mark it `missing`.
