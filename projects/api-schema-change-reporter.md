# Api Schema Change Reporter

Create a command-line tool that compares two OpenAPI descriptions and produces a human-readable compatibility report. Identify added and removed paths and methods, changed parameters and required fields, and changes to response status codes or schemas. Classify potentially breaking changes separately from additions, include the affected operation and a short explanation, and offer both Markdown and JSON output. Resolve local references and report unsupported or unresolved references with their location instead of silently omitting them.

The command should return a distinct exit status when breaking changes are found and a different one for invalid input. Deliver the tool, usage documentation, example specifications and tests for nested schema changes, missing references and semantically equivalent reordered input. Do not require access to a running API.
