# Log duration filter

Please extend the log analysis command's existing `--min-duration` option so support staff can enter durations such as `90s` and `1m30s` alongside existing bare integer seconds. Keep the current default when the option is omitted. The filter should include events whose duration equals the threshold.

Accept a nonnegative whole number of seconds, minutes with an `m` suffix, seconds with an `s` suffix, and a minutes component followed by a seconds component. In the combined form, require the seconds component to be below 60. Reject negative numbers, fractions, whitespace inside a duration, and reversed or repeated units. Invalid input should use the existing argument-error format and exit with status 2.

Update the command help to show the accepted forms. A 90-second event must be included with `--min-duration 90`, `--min-duration 90s`, and `--min-duration 1m30s`. The value `1m90s` must produce an argument error.
