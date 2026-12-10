# Agent harness reliability

Me: Question: Why do long agent runs fail more often than short ones?
- Me: Hypothesis: Tool errors compound because the harness retries without fresh context
  - Assistant: Evidence: A replay of 12 failed runs with a fresh-context retry recovered 9 of them
  - Assistant: Experiment: Re-run the 40 logged runs with retries that re-read the task state
