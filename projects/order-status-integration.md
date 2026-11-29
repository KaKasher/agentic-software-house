# Order Status Integration

Create an order status integration for a small online retailer. Import orders from a CSV file and accept shipment updates through a documented HTTP endpoint. Match updates by order reference, display each order's current status and tracking information, and keep a chronological event history. Repeated updates with the same event identifier must not create duplicate events. Reject unknown order references and invalid status transitions with actionable errors, while retaining a record of rejected updates for staff review.

Provide a searchable dashboard, a retry action for corrected rejected updates, authentication for the endpoint and a sample request and CSV file. Deliver the application, configuration and setup instructions, and tests covering duplicate and out-of-order updates, unknown orders and retries. No connection to a live carrier is required.
