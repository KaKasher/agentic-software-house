# Webhook Delivery Inspector

Create a developer tool for receiving and inspecting webhook deliveries locally. Give each user a unique endpoint, record request method, headers, body and receipt time, and show a searchable chronological list with a detail view. Support JSON and plain-text payloads, retain binary payloads as downloadable files, and allow a saved request to be replayed to a user-specified destination with selected headers redacted or replaced. Show replay status and response details without hiding connection failures or timeouts.

Set reasonable configurable limits on payload size and retention, reject oversized requests clearly, and avoid exposing secrets in logs. Deliver the application, configuration and setup instructions, plus tests for malformed JSON, repeated deliveries and replay failures. Include a short explanation of how replay destinations are restricted to prevent unsafe network access.
