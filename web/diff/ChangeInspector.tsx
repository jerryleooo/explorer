import { useMessages } from "../messages";
import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import { mergedIntoOf, type DiffViewModel, type EntityState, type LayeredChange } from "../../src/domain/diffView";
import {
  EDGE_TYPES,
  NODE_STATUSES,
  NODE_TYPES,
  type DiffEntry,
  type EdgeType,
  type MergeCandidate,
  type MergeConflictConfirmation,
  type NodeStatus,
  type PatchOperation,
  type PerspectiveView,
  type ProposalView,
} from "../../src/domain/types";
import { attributionConflict } from "../../src/domain/attribution";
import { formatPerspective } from "../labels";
import type { EditOperationInput } from "../../src/domain/repository";
import { AUTHORSHIP_LABEL, EDGE_TYPE_LABEL, GENERATION_LABEL, NODE_TYPE_LABEL, STATUS_LABEL, formatClaimAttribution } from "../labels";
import { changeMeta, changeSubject, nodeTitle, showValue, type ReviewOp } from "./format";
import type { Review } from "./useReview";

interface Quote {
  sourceId: string;
  lineStart: number | null;
  lineEnd: number | null;
  quote: string | null;
}

function quotesOf(change: DiffEntry): Quote[] {
  const found: Quote[] = [];
  for (const locator of [change.after, change.before]) {
    if (!locator) continue;
    if ("anchors" in locator) found.push(...locator.anchors);
    if ("anchorId" in locator) found.push(locator);
  }
  const provenance = change.attribution?.provenance;
  if (provenance?.sourceId) {
    found.push({
      sourceId: provenance.sourceId,
      lineStart: provenance.anchor?.lineStart ?? null,
      lineEnd: provenance.anchor?.lineEnd ?? null,
      quote: provenance.anchor?.quote ?? null,
    });
  }
  const seen = new Set<string>();
  // Draft previews can leave an anchor's source id empty; the entry's own provenance names it.
  const sourced = found.map((q) => (q.sourceId ? q : { ...q, sourceId: provenance?.sourceId ?? "" })).filter((q) => q.sourceId);
  const unique = sourced.filter((q) => {
    const key = `${q.sourceId}|${q.lineStart}|${q.quote}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // A bare source link adds nothing next to the same source's quoted anchor.
  return unique.filter((q) => q.quote || !unique.some((other) => other.sourceId === q.sourceId && other.quote));
}

function Quotes({ quotes }: { quotes: Quote[] }) {
  const m = useMessages();
  return (
    <>
      {quotes.map((q, i) => (
        <div className="anchor" key={i}>
          {q.quote && <blockquote>{q.quote}</blockquote>}
          <Link to={`/sources/${q.sourceId}${q.lineStart != null ? `?lines=${q.lineStart}-${q.lineEnd ?? q.lineStart}` : ""}`}>
            {m.openSourceLine(q.lineStart)}
          </Link>
        </div>
      ))}
    </>
  );
}

function Fields({ change }: { change: DiffEntry }) {
  const m = useMessages();
  if (change.fields.length === 0) return null;
  const others = change.interleavedChanges ?? [];
  return (
    <ul className="plain field-diffs" aria-label={m.fieldChanges}>
      {change.fields.map((field) => (
        <li key={field.field}>
          <span className="field-name">{field.field}</span>
          {field.composed === false && field.segments ? (
            // The chain broke: another input or edit wrote in between, so show each segment as it was.
            <>
              {field.segments.map((segment) => (
                <div key={segment.seq}>
                  <del>{showValue(segment.before)}</del> → <ins>{showValue(segment.after)}</ins> <span className="muted">(r{segment.seq})</span>
                </div>
              ))}
              {others.filter((o) => o.fields.includes(field.field)).map((o) => (
                <div key={o.revisionChangeId} className="muted small">{m.alsoChangedByR(o.seq)}</div>
              ))}
            </>
          ) : (
            <div>
              <del>{showValue(field.before)}</del> → <ins>{showValue(field.after)}</ins>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function EditOperationForm({ op, proposal, disabled, onSubmit, onCancel }: {
  op: PatchOperation;
  proposal: ProposalView;
  disabled: boolean;
  onSubmit: (input: EditOperationInput) => void;
  onCancel: () => void;
}) {
  const m = useMessages();
  const body = op.op;
  const draftNode = body.kind === "add_node" ? proposal.graph.nodes.find((n) => n.id === body.nodeId) : undefined;
  const draftEdge = body.kind === "add_edge" ? proposal.graph.edges.find((e) => e.id === body.edgeId) : undefined;
  const initial: Record<string, string> =
    body.kind === "add_node"
      ? { title: draftNode?.title ?? "", body: draftNode?.body ?? "" }
      : body.kind === "add_edge"
        ? { type: draftEdge?.type ?? "led_to" }
        : body.kind === "set_status"
          ? { status: body.status, stopNote: body.stopNote ?? "" }
          : body.kind === "update_node"
            ? Object.fromEntries(
                Object.entries(body.set)
                  .filter(([key]) => ["type", "title", "body", "domain", "status", "stopNote"].includes(key))
                  .map(([key, value]) => [key, String(value ?? "")]),
              )
            : {};
  const [form, setForm] = useState(initial);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (body.kind === "add_node") onSubmit({ node: { title: form.title, body: form.body } });
    else if (body.kind === "add_edge") onSubmit({ edge: { type: form.type as EdgeType } });
    else if (body.kind === "set_status") onSubmit({ op: { status: form.status as NodeStatus, stopNote: form.stopNote || null } });
    else if (body.kind === "update_node") onSubmit({ op: { set: { ...body.set, ...form } } as EditOperationInput["op"] });
  };

  const options = (key: string): ReadonlyArray<readonly [string, string]> | null => {
    if (key === "type") {
      return body.kind === "add_edge"
        ? EDGE_TYPES.map((t) => [t, EDGE_TYPE_LABEL[t]] as const)
        : NODE_TYPES.map((t) => [t, NODE_TYPE_LABEL[t]] as const);
    }
    return key === "status" ? NODE_STATUSES.map((s) => [s, STATUS_LABEL[s]] as const) : null;
  };

  return (
    <form className="stack edit-op" onSubmit={submit} aria-label={m.editOperation}>
      {Object.keys(initial).map((key) => (
        <label className="field" key={key}>
          <span>{key}</span>
          {options(key) ? (
            <select value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })}>
              {options(key)!.map(([value, text]) => (
                <option key={value} value={value}>{text}</option>
              ))}
            </select>
          ) : (
            <textarea rows={key === "body" ? 3 : 2} value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
          )}
        </label>
      ))}
      <div className="row">
        <button type="submit" className="btn small primary" disabled={disabled}>{m.saveEdit}</button>
        <button type="button" className="btn small ghost" onClick={onCancel}>{m.cancel}</button>
      </div>
    </form>
  );
}

const EDITABLE = new Set(["add_node", "add_edge", "update_node", "set_status"]);

export interface ReviewContext {
  proposal: ProposalView;
  ops: ReviewOp[];
  review: Review;
}

/** Actions for the still-unresolved operations among `opIds`. */
function OperationActions({ opIds, context }: { opIds: string[]; context: ReviewContext }) {
  const m = useMessages();
  const [editing, setEditing] = useState<string | null>(null);
  const open = context.ops.filter((o) => opIds.includes(o.op.id));
  if (open.length === 0) return null;
  const approvable = open.filter((o) => !o.blocked).map((o) => o.op.id);
  const { review } = context;
  return (
    <div className="op-actions">
      <div className="row wrap">
        {approvable.length > 0 && (
          <button type="button" className="btn small primary" disabled={review.busy} onClick={() => review.accept(approvable)}>{m.accept}</button>
        )}
        <button type="button" className="btn small" disabled={review.busy} onClick={() => review.reject(open.map((o) => o.op.id))}>{m.reject}</button>
        {open
          .filter((o) => EDITABLE.has(o.op.op.kind))
          .map((o) => (
            <button key={o.op.id} type="button" className="btn small ghost" onClick={() => setEditing(o.op.id)}>
              {m.editOp(open.length > 1 ? o.label : "").trim()}
            </button>
          ))}
      </div>
      {editing && (
        <EditOperationForm
          key={editing}
          op={open.find((o) => o.op.id === editing)!.op}
          proposal={context.proposal}
          disabled={review.busy}
          onCancel={() => setEditing(null)}
          onSubmit={(input) => {
            setEditing(null);
            review.edit(editing, input);
          }}
        />
      )}
    </div>
  );
}

function OperationFacts({ opIds, context }: { opIds: string[]; context: ReviewContext | null }) {
  const m = useMessages();
  if (opIds.length === 0) return null;
  const operations = context?.proposal.operations ?? [];
  const label = (id: string) => context?.ops.find((o) => o.op.id === id)?.label ?? operations.find((o) => o.id === id)?.op.kind ?? id;
  const dependencies = [...new Set(operations.filter((o) => opIds.includes(o.id)).flatMap((o) => o.dependsOn))].filter((id) => !opIds.includes(id));
  const dependents = operations.filter((o) => !opIds.includes(o.id) && o.dependsOn.some((id) => opIds.includes(id))).map((o) => o.id);
  const edited = operations.filter((o) => opIds.includes(o.id) && o.decision?.editedFrom !== undefined);
  return (
    <>
      <dt>{m.operationTerm}</dt>
      <dd>
        {opIds.map((id) => {
          const operation = operations.find((o) => o.id === id);
          return (
            <div key={id}>
              {operation ? `${operation.op.kind} · ${operation.status} · ` : ""}
              <code>{id}</code>
            </div>
          );
        })}
      </dd>
      {edited.map((o) => (
        <FactRow key={o.id} term={m.editedFrom} value={showValue(o.decision!.editedFrom)} />
      ))}
      {dependencies.length > 0 && <FactRow term={m.dependsOn} value={dependencies.map(label).join("; ")} />}
      {dependents.length > 0 && <FactRow term={m.requiredBy} value={dependents.map(label).join("; ")} />}
    </>
  );
}

function FactRow({ term, value }: { term: string; value: string }) {
  return (
    <>
      <dt>{term}</dt>
      <dd>{value}</dd>
    </>
  );
}

function ChangeCard({ item, model, context, current }: {
  item: LayeredChange;
  model: DiffViewModel;
  context: ReviewContext | null;
  current: boolean;
}) {
  const m = useMessages();
  const { change } = item;
  const meta = changeMeta(item);
  const attribution = change.attribution;
  const claim = attribution?.claimAttribution ?? (change.after && "claimAttribution" in change.after ? change.after.claimAttribution : undefined);
  const seqs = [...new Set(change.transitions.map((t) => t.seq))];
  const also = [...new Set([...(change.interleavedChanges ?? []), ...(change.supersededBy ?? [])].map((w) => w.seq))];
  const survivor = mergedIntoOf(change);
  const pointed = model.changes.filter((c) => change.repointedEdgeChangeIds?.includes(c.change.changeId));
  return (
    <section className={`change-card${current ? " current" : ""}`} data-testid="change-card" data-change-id={change.changeId} aria-current={current || undefined}>
      <h4>
        <span aria-hidden="true">{meta.glyph}</span> {meta.label}{" "}
        <span className={item.draft ? "draft-badge" : "tag"}>{item.draft ? m.layerDraft : m.layerAcceptedWord}</span>
      </h4>
      <p className="small">{changeSubject(model, item)}</p>
      {survivor && (
        <p className="small">
          {m.mergedIntoStrong} <strong>{nodeTitle(model, survivor)}</strong>.
          {pointed.length > 0 && ` ${m.repointed(pointed.map((c) => changeSubject(model, c)).join("; "))}`}
        </p>
      )}
      <Fields change={change} />
      <dl className="facts">
        <OperationFacts opIds={change.opIds} context={context} />
        {attribution && <FactRow term={m.authorship} value={AUTHORSHIP_LABEL[attribution.authorship]} />}
        {attribution && <FactRow term={m.generation} value={GENERATION_LABEL[attribution.generationType]} />}
        {claim && <FactRow term={m.perspective} value={formatClaimAttribution(claim)} />}
        <FactRow term={m.approval} value={item.draft ? m.approvalPendingNotAccepted : m.layerAcceptedWord} />
        {!item.draft && seqs.length > 0 && <FactRow term={m.revisionsTerm} value={seqs.map((s) => m.revN(s)).join(", ")} />}
        {also.length > 0 && <FactRow term={m.alsoChangedByTerm} value={also.map((s) => m.revN(s)).join(", ")} />}
      </dl>
      <Quotes quotes={quotesOf(change)} />
      {item.draft && context && item.layer === "pending" && <OperationActions opIds={change.opIds} context={context} />}
    </section>
  );
}

/** What changed about the selected entity. Ghosts are historical and read-only. */
export function ChangeInspector(props: {
  model: DiffViewModel;
  selection: { kind: "node" | "edge"; id: string };
  state: EntityState;
  currentChange: string | undefined;
  context: ReviewContext | null;
}) {
  const m = useMessages();
  const { model, selection, state, currentChange, context } = props;
  const edge = selection.kind === "edge" ? model.union.edges.find((e) => e.id === selection.id) : undefined;
  const node = selection.kind === "node" ? model.union.nodes.find((n) => n.id === selection.id) : undefined;
  const title = node
    ? node.title
    : edge
      ? `${nodeTitle(model, edge.sourceId)} — ${EDGE_TYPE_LABEL[edge.type]} → ${nodeTitle(model, edge.targetId)}`
      : selection.id;
  const removal = state.changes.find((c) => c.change.kind === "removed" || c.change.kind === "merged");
  const removedSeq = removal?.change.transitions.at(-1)?.seq;
  return (
    <div className="inspector change-inspector" data-testid="change-inspector">
      <h3>{title}</h3>
      {state.ghost && (
        <p className="ghost-note" role="note">
          {removal?.draft
            ? m.draftRemovalNote
            : m.removedInRev(removedSeq ?? "?")}
        </p>
      )}
      {state.historicalOnly && <p className="ghost-note">{m.notPartOfAfter}</p>}
      {node?.body && <p className="small">{node.body}</p>}
      {state.changes.length === 0 && <p className="muted small">{m.unchangedInComparison}</p>}
      {state.changes.map((item) => (
        <ChangeCard key={item.change.changeId} item={item} model={model} context={context} current={item.change.changeId === currentChange} />
      ))}
    </div>
  );
}

/** A blocked or conflicting operation, which has no effective change on the canvas. */
export function OperationInspector({ reviewOp, context }: { reviewOp: ReviewOp; context: ReviewContext }) {
  const m = useMessages();
  const { op, label, blocked } = reviewOp;
  const body = op.op;
  const quote = body.kind === "attach_source" && body.anchor ? [{ sourceId: body.sourceId, ...body.anchor }] : [];
  return (
    <div className="inspector change-inspector" data-testid="operation-inspector">
      <h3>{label}</h3>
      <p className="blocked-note">
        <span aria-hidden="true">{op.status === "conflict" ? "!" : "⊘"}</span> {op.status === "conflict" ? m.conflictWord : m.blockedWord}: {blocked ?? "—"}
      </p>
      <dl className="facts">
        <OperationFacts opIds={[op.id]} context={context} />
        {op.conflict && <FactRow term={m.changedInTerm} value={op.conflict.changedInSeq != null ? m.revN(op.conflict.changedInSeq) : "—"} />}
        {op.conflict && <FactRow term={m.expectedTerm} value={showValue(op.conflict.before)} />}
        {op.conflict && <FactRow term={m.foundTerm} value={showValue(op.conflict.after)} />}
      </dl>
      <Quotes quotes={quote} />
      <div className="row wrap">
        <button type="button" className="btn small" disabled={context.review.busy} onClick={() => context.review.reject([op.id])}>{m.reject}</button>
        <button type="button" className="btn small ghost" disabled={context.review.busy} onClick={context.review.refreshReview}>{m.refreshReReview}</button>
      </div>
      {EDITABLE.has(body.kind) && <EditOperationForm op={op} proposal={context.proposal} disabled={context.review.busy} onCancel={() => undefined} onSubmit={(input) => context.review.edit(op.id, input)} />}
    </div>
  );
}

export function MergeCandidates(props: {
  candidates: MergeCandidate[];
  nameOf: (id: string) => string;
  onSelect: (id: string) => void;
  disabled: boolean;
  /** The perspectives of the new claim and the existing node, so a cross-perspective candidate is never merged silently. */
  perspectivesOf?: (candidate: MergeCandidate) => { proposed: PerspectiveView; existing: PerspectiveView } | null;
  onResolve: (candidate: MergeCandidate, decision: "merge" | "keep", confirm?: MergeConflictConfirmation) => void;
}) {
  const m = useMessages();
  const [confirming, setConfirming] = useState<string | null>(null);
  if (props.candidates.length === 0) return null;
  return (
    <section className="merges">
      <h3>{m.possibleMerges}</h3>
      {props.candidates.map((c) => {
        const key = `${c.proposedNodeId}-${c.existingNodeId}`;
        const views = props.perspectivesOf?.(c) ?? null;
        const differs = views !== null && attributionConflict(views.proposed, views.existing);
        return (
          <div key={key} className="merge" data-testid={differs ? "merge-candidate-conflict" : "merge-candidate"}>
            <div className="small muted">{m.mergeNew}</div>
            <button type="button" className="link" onClick={() => props.onSelect(c.proposedNodeId)}>{props.nameOf(c.proposedNodeId)}</button>
            <div className="small muted">{m.mergeExisting(Math.round(c.likelihood * 100))}</div>
            <div>{props.nameOf(c.existingNodeId)}</div>
            {c.reason && <div className="small muted">{c.reason}</div>}
            {differs && views && (
              <div className="small" role="note">
                <strong>{m.differentPerspectives}</strong> {formatPerspective(views.proposed)} vs {formatPerspective(views.existing)}
              </div>
            )}
            {differs && views && confirming === key ? (
              <div className="stack" role="alertdialog" aria-label={m.attachAnywayDialog}>
                <span className="small">{m.attachExplain}</span>
                <div className="row">
                  <button
                    type="button"
                    className="btn small primary"
                    disabled={props.disabled}
                    onClick={() => {
                      setConfirming(null);
                      props.onResolve(c, "merge", { fromId: c.proposedNodeId, intoId: c.existingNodeId, from: views.proposed, into: views.existing });
                    }}
                  >
                    {m.confirmAttach}
                  </button>
                  <button type="button" className="btn ghost small" onClick={() => setConfirming(null)}>{m.cancel}</button>
                </div>
              </div>
            ) : differs ? (
              <div className="row">
                <button type="button" className="btn small primary" disabled={props.disabled} onClick={() => props.onResolve(c, "keep")}>{m.keepSeparate}</button>
                <button type="button" className="btn ghost small" disabled={props.disabled} onClick={() => setConfirming(key)}>{m.attachAnywayEllipsis}</button>
              </div>
            ) : (
              <div className="row">
                <button type="button" className="btn small" disabled={props.disabled} onClick={() => props.onResolve(c, "merge")}>{m.merge}</button>
                <button type="button" className="btn ghost small" disabled={props.disabled} onClick={() => props.onResolve(c, "keep")}>{m.keepSeparate}</button>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
