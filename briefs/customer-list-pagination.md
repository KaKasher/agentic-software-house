# Customer list pagination

Please fix cursor handling for our customer listing endpoint. Clients that follow the next cursor currently see the final customer from the previous page twice. Continue the next page immediately after the last returned customer in the endpoint's existing ID order. Include a next cursor only when another page exists.

Keep the route, response fields, default page size, and existing error response for invalid limits and cursors. Customers must be returned once each when following valid cursors through an unchanged dataset. A valid request for an empty collection should return an empty page and no next cursor.

For a dataset with customer IDs 1, 2, and 3 and a page size of 2, the first request should return IDs 1 and 2 with a next cursor. Following it should return ID 3 with no next cursor.
