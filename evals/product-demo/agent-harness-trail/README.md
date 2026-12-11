# Agent Harness research trail (synthetic)

Synthetic sample for the #29 activation acceptance (A0–A7). Written for this repository; it describes no real
person, project or conversation. Dedicated to the public domain under CC0 1.0.

| File | Used at | Notes |
| --- | --- | --- |
| `input-1-notes.md` | A1 | Personal notes; structural line prefixes (`Question:`, `Hypothesis:`, `Evidence:`, `Next:`) |
| `input-2-ai-conversation.md` | A2-structural | AI conversation; repeats one input-1 hypothesis verbatim with the same attribution, so the no-AI path attaches this source to the **existing** node and links new evidence to it |
| `input-3-followup.md` | A6 | Follow-up three weeks later |
| `contract/input-2-update-node.json` | A2-semantic | *Contract fixture — not a model run.* A hand-written typed patch (`update_node` on the input-1 hypothesis) submitted through the #6 typed-patch path |
| `demo-seed.json` | `pnpm demo` | Hand-authored starting map for the sample workspace (what a careful reader has after accepting input-1). Seeded as manual edits in a `demo-seed` session; matches input-1's structural output so input-2 attaches to it |
| `expected.md` | all | What each step must show |
