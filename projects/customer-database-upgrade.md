# Customer database upgrade

Please add an upgrade command for the SQLite customer database used by our desktop app. In schema version 1, the customers table contains an integer ID, a full name, and a nullable email. In version 2, add a required status field and set it to `active` for existing customers. Keep every ID, full name, and email exactly as stored, including null email values.

The app's existing customer list must remain readable before and after an upgrade. While reading version 1, treat all customers as active. Upgrade the schema and its SQLite user version together in one transaction. If the upgrade fails, the database must still open as version 1 with its original records. A second upgrade on a version 2 database must succeed without writing any customer records, including records whose statuses have since changed. Report an error on an unrecognized schema version.

For example, an existing customer with ID 42, name `Lee Ramos`, and a null email should still have ID 42, the same name, and a null email after upgrading, with status `active`.
