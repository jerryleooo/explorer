# Agent harness reliability

Question: Why do long agent runs fail more often than short ones?
- Hypothesis: Tool errors compound because the harness retries without fresh context
  - Evidence: In 40 logged runs, 31 of the failures followed a retried tool call
- Hypothesis: Context windows fill with stale tool output
Next: Compare failure rates with and without truncating tool output
