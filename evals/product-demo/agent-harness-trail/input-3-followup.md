# Agent harness reliability

Question: Why do long agent runs fail more often than short ones?
- Hypothesis: Context windows fill with stale tool output
  - Finding: Truncating tool output to 2,000 characters cut failures from 31 to 12 in the 40 logged runs
