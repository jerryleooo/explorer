# Expected results

- **A0** Clean workspace: no nodes, empty-state copy on the map.
- **A1** Input-1 through the conversation composer (structural, no AI) → a draft with nothing in the accepted map; explicit accept → one `proposal` revision with ≥ 1 node (question, two hypotheses, evidence, frontier).
- **A2-structural** Input-2 → pending `attach_source` on the input-1 hypothesis "Tool errors compound…" and pending edges from new evidence/experiment to that **existing** node; nothing committed before accept; after accept the revision's changes touch the pre-existing node ID.
- **A2-semantic** Contract fixture → pending `update_node` on the same pre-existing ID; applied only after explicit accept. Labelled *contract fixture — not a model run*.
- **A3** In a review, one operation rejected and one edited before accept; the decisions are recorded.
- **A4** Manual node + manual edge (no AI) → manual revisions.
- **A5** The `Next:` line is a frontier with a next action; setting a next action is a revision.
- **A6** Cursor acked after A5; input-3 accepted later → since-last-visit shows only changes after the cursor; cursor moves only on explicit ack.
- **A7** Archive export validates (structural); restore into a clean instance is **pending #16 Phase B**.
