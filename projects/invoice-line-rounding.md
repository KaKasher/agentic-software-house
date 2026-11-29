# Invoice line rounding

Please fix the line total calculation in our billing library. Our invoice previews and exports should agree on the cent amount for each line. Multiply the decimal unit price by the integer quantity at full precision and round the result once to two decimal places. Round ties away from zero. Calculate the invoice total by adding the rounded line totals.

Keep the current billing function signatures and output formats. Preserve support for signed prices and continue to return zero for a line with zero quantity.

Three units priced at 1.005 must produce a line total of 3.02. A single credit priced at −1.005 must produce −1.01. An invoice containing both lines must total 2.01.
