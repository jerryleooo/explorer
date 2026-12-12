---
name: Prefer integration tests
description: Integration tests over mocks for the database layer
metadata:
  type: feedback
  node_type: memory
  modified: 2026-11-30
  originSessionId: 00000000-0000-4000-8000-000000000000
---
Prefer integration tests that hit a real database.

**Why:** a past mock hid a broken migration.

**How to apply:** when adding a data-layer change, write the test against the dev database first.
