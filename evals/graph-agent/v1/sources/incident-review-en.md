Incident review: checkout timeouts
Root cause: the payment gateway client reused an expired connection.
Fix: the client now validates connection age before every charge.
Result: timeout rate fell from 2.4% to 0.1% within a day.
Follow-up: add a connection-age alert.
