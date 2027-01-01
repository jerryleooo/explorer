import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Link } from "react-router";
import { useDirtyGuard } from "../shell/ShellContext";
import { Disclosure, NodeReader } from "./NodeReader";
import {
  CLAIM_ORIGINS,
  EDGE_TYPES,
  LEVELS,
  NODE_STATUSES,
  NODE_TYPES,
  type EdgeType,
  type ExplorationEdge,
  type ExplorationNode,
  type Graph,
  type Level,
  type NodeRevision,
  type NodeStatus,
  type NodeType,
  type Source,
} from "../../src/domain/types";
import { attributionConflict, attributionViolation, describeMergedAnchor, originallyExtractedAs, perspectiveOf } from "../../src/domain/attribution";
import { formatPerspective } from "../labels";
import type { KeptSeparatePair } from "../../src/domain/repository";
import { api } from "../api";
import { SourceDetailRows } from "./SourceDetails";
import {
  AUTHORSHIP_LABEL,
  CLAIM_ORIGIN_LABEL,
  EDGE_TYPE_LABEL,
  GENERATION_LABEL,
  LEVEL_LABEL,
  NODE_TYPE_LABEL,
  SOURCE_ORIGIN_LABEL,
  STATUS_LABEL,
  authorshipMark,
  formatClaimAttribution,
  relativeTime,
} from "../labels";
import { useMessages } from "../messages";
import { useStore } from "../store";

export type Mutate = <T>(fn: () => Promise<T>) => Promise<T | undefined>;

/** A request from outside the panel (the node's right-click menu) to open one of its forms. */
export interface InspectorRequest {
  nodeId: string;
  form: "edit" | "branch";
}

interface NodeInspectorProps {
  node: ExplorationNode;
  graph: Graph;
  mutate: Mutate;
  onSelectNode: (id: string) => void;
  onCenterNode?: (id: string) => void;
  onAcceptNode?: (id: string) => void;
  onExploreNext?: (id: string) => void;
  onAddDocument?: (id: string) => void;
  /** Focus the map on this node (the HUD's Focus). */
  onFocusNode?: (id: string) => void;
  /** Fold this node's branch in focus mode (the HUD's old Collapse). */
  onCollapseNode?: (id: string) => void;
  exploreBusy?: boolean;
  onDeleted: () => void;
  request?: InspectorRequest | null;
  onRequestHandled?: () => void;
}

/** §6: a node opens as a reader; Edit opens the form, Cancel or Esc returns (asking first if there are unsaved changes). */
export function NodeInspector({ node, graph, mutate, onSelectNode, onCenterNode, onAcceptNode, onExploreNext, onAddDocument, onFocusNode, onCollapseNode, exploreBusy, onDeleted, request, onRequestHandled }: NodeInspectorProps) {
  const { sources } = useStore();
  const m = useMessages();
  const [editing, setEditing] = useState(false);
  const [reveal, setReveal] = useState({ branch: 0, frontier: 0 });
  // Keyboard users: leaving the editor puts focus back on the button that opened it.
  const leftEditor = useRef(false);
  useEffect(() => {
    if (editing) {
      leftEditor.current = true;
    } else if (leftEditor.current) {
      leftEditor.current = false;
      document.querySelector<HTMLElement>('[data-testid="node-reader"] [data-action="edit"]')?.focus();
    }
  }, [editing]);
  const [form, setForm] = useState(() => formOf(node));
  // Reset only when the node's own form fields change, not whenever the graph reloads and hands over a new object for the same
  // content (a layout write, a frontier toggle, a refresh): that used to throw away what the reader was typing.
  const saved = JSON.stringify(formOf(node));
  useEffect(() => setForm(formOf(node)), [saved]); // eslint-disable-line react-hooks/exhaustive-deps -- formOf(node) is what `saved` encodes
  const dirty = JSON.stringify(form) !== JSON.stringify(formOf(node));
  useDirtyGuard(dirty);
  const source = node.provenance.sourceId ? sources.find((s) => s.id === node.provenance.sourceId) : undefined;

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    await mutate(() =>
      api.updateNode(node.id, {
        type: form.type,
        title: form.title,
        body: form.body,
        domain: form.domain,
        status: form.status,
        stopNote: form.status === "open" ? null : form.stopNote || null,
        confidence: form.confidence === "" ? null : Number(form.confidence) / 100,
      }),
    );
  };
  const saveOnCmdEnter = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save();
  };

  const remove = async () => {
    if (!confirm(m.confirmDeleteNode(node.title))) return;
    await mutate(() => api.deleteNode(node.id));
    onDeleted();
  };

  const closeEditor = () => {
    if (dirty && !confirm(m.discardChanges)) return;
    setForm(formOf(node));
    setEditing(false);
  };

  useEffect(() => {
    if (request?.nodeId !== node.id) return;
    onRequestHandled?.();
    if (request.form === "edit") {
      setEditing(true);
      return;
    }
    if (editing) {
      if (dirty && !confirm(m.discardChanges)) return;
      setForm(formOf(node));
      leftEditor.current = false; // focus goes to the new branch's title, not back to Edit
      setEditing(false);
    }
    setReveal((r) => ({ ...r, branch: r.branch + 1 }));
  }, [request]); // eslint-disable-line react-hooks/exhaustive-deps -- once per request

  const more = (
    <>
      <Disclosure id="connections" title={m.rdConnections}>
        <Connections node={node} graph={graph} mutate={mutate} onSelectNode={onSelectNode} />
      </Disclosure>
      <Disclosure id="frontier" title={m.rdFrontierDetails} reveal={reveal.frontier}>
        <FrontierSection node={node} mutate={mutate} />
      </Disclosure>
      <Disclosure id="branch" title={m.rdAddBranch} reveal={reveal.branch}>
        <AddChild node={node} mutate={mutate} onCreated={onSelectNode} />
      </Disclosure>
      <Disclosure id="provenance" title={m.rdProvenance}>
        <ProvenanceSection node={node} source={source} mutate={mutate} />
      </Disclosure>
      <Disclosure id="duplicates" title={m.rdDuplicates}>
        <MakeMyOwnVersion node={node} mutate={mutate} onCreated={onSelectNode} />
        <KeptSeparate node={node} mutate={mutate} onSelectNode={onSelectNode} />
        <MergeInto node={node} graph={graph} mutate={mutate} onMerged={onSelectNode} />
      </Disclosure>
      <Disclosure id="position" title={m.rdPosition}>
        <SpatialSection node={node} mutate={mutate} />
      </Disclosure>
      <Disclosure id="history" title={m.rdHistory}>
        <Revisions node={node} />
      </Disclosure>
      <Disclosure id="delete" title={node.proposalId !== null ? m.rejectSuggestion : m.rdDelete}>
        <button className="btn danger ghost" type="button" onClick={remove}>{node.proposalId !== null ? m.rejectSuggestion : m.deleteNode}</button>
      </Disclosure>
    </>
  );

  if (!editing) {
    return (
      <NodeReader
        node={node}
        source={source}
        more={more}
        onEdit={() => setEditing(true)}
        onAddBranch={() => setReveal((r) => ({ ...r, branch: r.branch + 1 }))}
        onEditFrontier={() => setReveal((r) => ({ ...r, frontier: r.frontier + 1 }))}
        onMarkFrontier={() => void mutate(() => api.setFrontier(node.id, {}))}
        onClearFrontier={() => void mutate(() => api.clearFrontier(node.id))}
        onFocus={onFocusNode ? () => onFocusNode(node.id) : undefined}
        onCenter={onCenterNode ? () => onCenterNode(node.id) : undefined}
        onExplore={onExploreNext ? () => onExploreNext(node.id) : undefined}
        onAddDocument={onAddDocument ? () => onAddDocument(node.id) : undefined}
        onCollapse={onCollapseNode ? () => onCollapseNode(node.id) : undefined}
        exploreBusy={exploreBusy}
        draftActions={
          node.proposalId !== null && onAcceptNode ? (
            <div className="row">
              <button className="btn primary" type="button" onClick={() => onAcceptNode(node.id)}>{m.acceptNode}</button>
            </div>
          ) : undefined
        }
      />
    );
  }

  return (
    <div className="inspector" data-testid="node-editor" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); closeEditor(); } }}>
      <div className="row inspector-head">
        <strong className="grow">{m.editNode}</strong>
        <span className="muted small" data-testid="frontier-state">{m.frontierState(!!node.frontier)}</span>
      </div>
      <form onSubmit={save} onKeyDown={saveOnCmdEnter} className="stack">
        <div className="row">
          <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as NodeType })} aria-label={m.nodeType}>
            {NODE_TYPES.map((t) => (
              <option key={t} value={t}>{NODE_TYPE_LABEL[t]}</option>
            ))}
          </select>
          <input value={form.domain} onChange={(e) => setForm({ ...form, domain: e.target.value })} placeholder={m.domain} aria-label={m.domain} />
        </div>
        <textarea className="title-input" rows={2} autoFocus value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} aria-label={m.title} />
        <textarea rows={4} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} placeholder={m.notesPlaceholder} aria-label={m.notes} />
        <label className="field">
          <span>{m.explorationState}</span>
          <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as NodeStatus })}>
            {NODE_STATUSES.map((s) => (
              <option key={s} value={s}>{STATUS_LABEL[s]}</option>
            ))}
          </select>
        </label>
        {form.status !== "open" && (
          <label className="field">
            <span>{m.whyStopped}</span>
            <textarea rows={2} value={form.stopNote} onChange={(e) => setForm({ ...form, stopNote: e.target.value })} />
          </label>
        )}
        <label className="field">
          <span>{m.confidence} {form.confidence === "" ? "—" : `${form.confidence}%`}</span>
          <input type="range" min={0} max={100} step={5} value={form.confidence === "" ? 50 : form.confidence} onChange={(e) => setForm({ ...form, confidence: e.target.value })} />
        </label>
        <div className="row">
          <button className="btn primary" type="submit" disabled={!dirty}>{m.save}</button>
          {dirty && <button className="btn ghost" type="button" onClick={() => setForm(formOf(node))}>{m.revert}</button>}
          <button className="btn ghost" type="button" onClick={closeEditor}>{m.cancel}</button>
          <span className="hint">⌘↵</span>
        </div>
      </form>
    </div>
  );
}

function formOf(node: ExplorationNode) {
  return {
    type: node.type,
    title: node.title,
    body: node.body,
    domain: node.domain,
    status: node.status,
    stopNote: node.stopNote ?? "",
    confidence: node.confidence == null ? "" : String(Math.round(node.confidence * 100)),
  };
}

function frontierFormOf(node: ExplorationNode) {
  return {
    potential: node.frontier?.potential ?? "",
    uncertainty: node.frontier?.uncertainty ?? "",
    nextAction: node.frontier?.nextAction ?? "",
    blockedBy: node.frontier?.blockedBy ?? "",
    reopenCondition: node.frontier?.reopenCondition ?? "",
  };
}

function FrontierSection({ node, mutate }: { node: ExplorationNode; mutate: Mutate }) {
  const m = useMessages();
  const [form, setForm] = useState(() => frontierFormOf(node));
  const savedFrontier = JSON.stringify(frontierFormOf(node));
  useEffect(() => setForm(frontierFormOf(node)), [savedFrontier]); // eslint-disable-line react-hooks/exhaustive-deps -- same: reset on content, not identity
  const f = node.frontier;
  const level = (v: string) => (v === "" ? null : (v as Level));
  const payload = () => ({
    potential: level(form.potential),
    uncertainty: level(form.uncertainty),
    nextAction: form.nextAction,
    blockedBy: form.blockedBy,
    reopenCondition: form.reopenCondition,
  });

  return (
    <section className="section">
      <div className="section-head">
        <h3>{m.frontier}</h3>
        <label className="switch">
          <input
            type="checkbox"
            checked={Boolean(f)}
            onChange={() => mutate(() => (f ? api.clearFrontier(node.id) : api.setFrontier(node.id, {})))}
          />
          <span>{f ? m.on : m.off}</span>
        </label>
      </div>
      {f && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void mutate(() => api.setFrontier(node.id, payload()));
          }}
        >
          <p className="muted small">
            {f.generationType === "ai_generated" ? m.frontierSuggestedAi : f.authorship === "ai" ? m.frontierExtractedAi : m.frontierCreatedByYou}
            {!f.approvedByHuman && m.pendingReviewSuffix}{m.lastExploredAgo(relativeTime(f.lastExploredAt))}
          </p>
          <div className="row">
            {(["potential", "uncertainty"] as const).map((key) => (
              <label key={key} className="field">
                <span>{key === "potential" ? m.potential : m.uncertainty}</span>
                <select value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })}>
                  <option value="">—</option>
                  {LEVELS.map((l) => (
                    <option key={l} value={l}>{LEVEL_LABEL[l]}</option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <input data-autofocus value={form.nextAction} onChange={(e) => setForm({ ...form, nextAction: e.target.value })} placeholder={m.nextActionPlaceholder} />
          <input value={form.blockedBy} onChange={(e) => setForm({ ...form, blockedBy: e.target.value })} placeholder={m.blockedByPlaceholder} />
          <input value={form.reopenCondition} onChange={(e) => setForm({ ...form, reopenCondition: e.target.value })} placeholder={m.reopenPlaceholder} />
          <div className="row">
            <button className="btn" type="submit">{m.saveFrontier}</button>
            <button className="btn ghost" type="button" onClick={() => mutate(() => api.setFrontier(node.id, { ...payload(), touch: true }))}>
              {m.markExploredNow}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function AddChild({ node, mutate, onCreated }: { node: ExplorationNode; mutate: Mutate; onCreated: (id: string) => void }) {
  const m = useMessages();
  const [title, setTitle] = useState("");
  const [type, setType] = useState<NodeType>("hypothesis");
  const [edgeType, setEdgeType] = useState<EdgeType>("led_to");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    const created = await mutate(() => api.createNode({ type, title, parent: { nodeId: node.id, edgeType } }));
    if (created) {
      setTitle("");
      onCreated(created.node.id);
    }
  };
  return (
    <section className="section">
      <h3>{m.addBranch}</h3>
      <form className="stack" onSubmit={submit}>
        <div className="row">
          <select value={edgeType} onChange={(e) => setEdgeType(e.target.value as EdgeType)} aria-label={m.relation}>
            {EDGE_TYPES.map((t) => (
              <option key={t} value={t}>{EDGE_TYPE_LABEL[t]}</option>
            ))}
          </select>
          <select value={type} onChange={(e) => setType(e.target.value as NodeType)} aria-label={m.newNodeType}>
            {NODE_TYPES.map((t) => (
              <option key={t} value={t}>{NODE_TYPE_LABEL[t]}</option>
            ))}
          </select>
        </div>
        <input id="quick-add-title" data-autofocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={m.newNodeTitlePlaceholder} />
      </form>
    </section>
  );
}

function SpatialSection({ node, mutate }: { node: ExplorationNode; mutate: Mutate }) {
  const m = useMessages();
  const coords = node.x != null && node.y != null ? `X ${Math.round(node.x)} · Y ${Math.round(node.y)}` : m.autoLayout;
  return (
    <section className="section">
      <div className="section-head">
        <h3>{m.position}</h3>
        <button
          className={`btn small${node.pinned ? " primary" : " ghost"}`}
          type="button"
          disabled={!node.pinned && (node.x == null || node.y == null)}
          title={node.x == null || node.y == null ? m.lockTitle : undefined}
          onClick={() => void mutate(() => api.updateNode(node.id, { pinned: !node.pinned }))}
        >
          {node.pinned ? m.locked : m.lockPosition}
        </button>
      </div>
      <p className="muted small" style={{ margin: "4px 0 0" }}>{coords}</p>
    </section>
  );
}

function Connections({
  node,
  graph,
  mutate,
  onSelectNode,
}: {
  node: ExplorationNode;
  graph: Graph;
  mutate: Mutate;
  onSelectNode: (id: string) => void;
}) {
  const m = useMessages();
  const [targetId, setTargetId] = useState("");
  const [edgeType, setEdgeType] = useState<EdgeType>("led_to");
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const incoming = graph.edges.filter((e) => e.targetId === node.id);
  const outgoing = graph.edges.filter((e) => e.sourceId === node.id);
  const candidates = graph.nodes.filter((n) => n.id !== node.id);

  const item = (e: ExplorationEdge, otherId: string, arrow: string) => {
    const other = byId.get(otherId);
    return (
      <li key={e.id} className="connection-row">
        <span className="muted small">{arrow}</span>
        <select
          className="edge-inline-select"
          value={e.type}
          aria-label={m.relationType}
          onChange={(ev) => void mutate(() => api.updateEdge(e.id, ev.target.value as EdgeType))}
        >
          {EDGE_TYPES.map((t) => (
            <option key={t} value={t}>{EDGE_TYPE_LABEL[t]}</option>
          ))}
        </select>
        {other ? (
          <button className="link grow truncate" type="button" onClick={() => onSelectNode(other.id)} title={other.title}>
            {other.title}
          </button>
        ) : (
          <span className="muted grow">{m.outsideView}</span>
        )}
        <button
          className="btn ghost small"
          type="button"
          title={m.removeRelation}
          onClick={() => void mutate(() => api.deleteEdge(e.id))}
        >
          ×
        </button>
      </li>
    );
  };

  return (
    <section className="section">
      <h3>{m.connections(incoming.length + outgoing.length)}</h3>
      {incoming.length + outgoing.length > 0 && (
        <ul className="plain connection-list">
          {incoming.map((e) => item(e, e.sourceId, "←"))}
          {outgoing.map((e) => item(e, e.targetId, "→"))}
        </ul>
      )}
      {candidates.length > 0 && (
        <form
          className="stack"
          style={{ marginTop: 8 }}
          onSubmit={async (ev) => {
            ev.preventDefault();
            if (!targetId) return;
            await mutate(() => api.createEdge({ sourceId: node.id, targetId, type: edgeType }));
            setTargetId("");
          }}
        >
          <div className="row">
            <select value={edgeType} onChange={(ev) => setEdgeType(ev.target.value as EdgeType)} aria-label={m.linkType}>
              {EDGE_TYPES.map((t) => (
                <option key={t} value={t}>{EDGE_TYPE_LABEL[t]}</option>
              ))}
            </select>
            <select value={targetId} onChange={(ev) => setTargetId(ev.target.value)} aria-label={m.targetNode}>
              <option value="">{m.linkToNode}</option>
              {candidates.map((n) => (
                <option key={n.id} value={n.id}>{n.title}</option>
              ))}
            </select>
          </div>
          <button className="btn small" type="submit" disabled={!targetId}>{m.addRelation}</button>
        </form>
      )}
    </section>
  );
}

export function ProvenanceSection({ node, source, mutate }: { node: ExplorationNode; source?: Source; mutate?: Mutate }) {
  const m = useMessages();
  const p = node.provenance;
  const anchor = p.anchor;
  const mergedAnchor = describeMergedAnchor(node);

  return (
    <section className="section">
      <h3>{m.provenance}</h3>
      <dl className="facts">
        <dt>{m.perspective}</dt>
        <dd>
          {formatClaimAttribution(node.claimAttribution)}
          {node.claimAttribution.evidence && <div className="muted small">{node.claimAttribution.evidence}</div>}
          {mutate && <PerspectiveCorrection node={node} mutate={mutate} />}
        </dd>
        {source && (
          <>
            <dt>{m.sourceOriginTerm}</dt>
            <dd>{SOURCE_ORIGIN_LABEL[source.origin]}</dd>
            <SourceDetailRows source={source} />
          </>
        )}
        <dt>{m.createdBy}</dt>
        <dd>{AUTHORSHIP_LABEL[node.authorship]} {authorshipMark(node.authorship)}</dd>
        <dt>{m.generation}</dt>
        <dd>{GENERATION_LABEL[p.generationType]}</dd>
        {p.capabilityId && (
          <>
            <dt>{m.capability}</dt>
            <dd>{p.capabilityId}@{p.capabilityVersion}</dd>
          </>
        )}
        {p.model && (
          <>
            <dt>{m.model}</dt>
            <dd>{p.model}</dd>
          </>
        )}
        <dt>{m.approval}</dt>
        <dd>{node.approvedByHuman ? m.approvedByYou(node.approvedAt ? new Date(node.approvedAt).toLocaleString() : null) : m.pendingReview}</dd>
      </dl>
      {p.sourceId && (
        <div className="anchor">
          {mergedAnchor && (
            <>
              <div className="small"><strong>{mergedAnchor.heading}</strong></div>
              <p className="muted small" style={{ margin: "2px 0 6px" }}>{mergedAnchor.note}</p>
            </>
          )}
          {anchor && <blockquote>{anchor.quote}</blockquote>}
          <Link to={`/sources/${p.sourceId}${anchor ? `?lines=${anchor.lineStart}-${anchor.lineEnd}` : ""}`}>
            {m.openSource(anchor ? m.linesRange(anchor.lineStart, anchor.lineEnd) : null)}
          </Link>
        </div>
      )}
    </section>
  );
}

/** Corrects whose perspective a node expresses; the original extraction stays visible in the audit trail. */
function PerspectiveCorrection({ node, mutate }: { node: ExplorationNode; mutate: Mutate }) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [origin, setOrigin] = useState(node.claimAttribution.origin);
  const [speaker, setSpeaker] = useState(node.claimAttribution.speaker ?? "");
  const [reason, setReason] = useState("");
  const [original, setOriginal] = useState<ReturnType<typeof originallyExtractedAs>>(null);
  const attribution = node.claimAttribution;
  useEffect(() => {
    setOrigin(attribution.origin);
    setSpeaker(attribution.speaker ?? "");
  }, [attribution.origin, attribution.speaker]);
  useEffect(() => {
    if (attribution.basis !== "human" || node.proposalId !== null) {
      setOriginal(null);
      return;
    }
    let live = true;
    api.events({ entityId: node.id }).then((events) => live && setOriginal(originallyExtractedAs(events)), () => undefined);
    return () => {
      live = false;
    };
  }, [node.id, node.proposalId, attribution.basis, node.updatedAt]);

  const personalBlocked = attributionViolation(node.provenance.generationType, { origin: "personal" });
  const changed = origin !== attribution.origin || speaker.trim() !== (attribution.speaker ?? "");
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const done = await mutate(() =>
      api.updateNode(node.id, {
        claimAttribution: { origin, speaker: speaker.trim() || null },
        attributionReason: reason.trim() || undefined,
        expectedAttribution: { origin: attribution.origin, speaker: attribution.speaker },
      }),
    );
    if (done) {
      setOpen(false);
      setReason("");
    }
  };

  return (
    <>
      {original && <div className="muted small">{m.originallyExtractedAs} {formatClaimAttribution(original)}</div>}
      {!open ? (
        <button className="link small" type="button" onClick={() => setOpen(true)}>
          {m.correct}
        </button>
      ) : (
        <form className="stack perspective-correction" onSubmit={save} aria-label={m.correctPerspective}>
          <label className="field">
            <span>{m.whosePerspective}</span>
            <select value={origin} onChange={(e) => setOrigin(e.target.value as typeof origin)}>
              {CLAIM_ORIGINS.map((o) => (
                <option key={o} value={o} disabled={o === "personal" && personalBlocked !== null} title={o === "personal" ? (personalBlocked ?? undefined) : undefined}>
                  {CLAIM_ORIGIN_LABEL[o]}
                </option>
              ))}
            </select>
          </label>
          {personalBlocked && <p className="muted small">{personalBlocked}</p>}
          <input value={speaker} onChange={(e) => setSpeaker(e.target.value)} placeholder={m.speakerPlaceholder} aria-label={m.speaker} maxLength={120} />
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={m.reasonPlaceholder} aria-label={m.reason} maxLength={280} />
          <div className="row">
            <button className="btn small primary" type="submit" disabled={!changed}>{m.save}</button>
            <button className="btn small ghost" type="button" onClick={() => setOpen(false)}>{m.cancel}</button>
          </div>
        </form>
      )}
    </>
  );
}

function MergeInto({ node, graph, mutate, onMerged }: { node: ExplorationNode; graph: Graph; mutate: Mutate; onMerged: (id: string) => void }) {
  const m = useMessages();
  const [target, setTarget] = useState("");
  const [confirming, setConfirming] = useState(false);
  const options = graph.nodes.filter((n) => n.id !== node.id);
  if (options.length === 0) return null;
  const into = options.find((n) => n.id === target);
  const from = perspectiveOf(node.claimAttribution);
  const intoView = into ? perspectiveOf(into.claimAttribution) : null;
  const differs = intoView !== null && attributionConflict(from, intoView);
  const doMerge = async (confirm?: Parameters<typeof api.mergeNode>[2]) => {
    const merged = await mutate(() => api.mergeNode(node.id, target, confirm));
    setConfirming(false);
    if (merged) onMerged(merged.id);
  };
  return (
    <section className="section">
      <h3>{m.mergeDuplicate}</h3>
      <div className="row">
        <select
          value={target}
          onChange={(e) => {
            setTarget(e.target.value);
            setConfirming(false);
          }}
          aria-label={m.mergeInto}
        >
          <option value="">{m.mergeThisInto}</option>
          {options.map((n) => (
            <option key={n.id} value={n.id}>{n.title}</option>
          ))}
        </select>
        <button className="btn" disabled={!target} onClick={() => (differs ? setConfirming(true) : void doMerge())}>
          {m.merge}
        </button>
      </div>
      {differs && intoView && (
        <p className="small" role="note">
          <strong>{m.differentPerspectives}</strong> {formatPerspective(from)} vs {formatPerspective(intoView)}
        </p>
      )}
      {confirming && differs && intoView && (
        <div className="stack" role="alertdialog" aria-label={m.mergeAcrossPerspectives}>
          <span className="small">{m.mergeBlendWarning}</span>
          <div className="row">
            <button className="btn primary small" type="button" onClick={() => void doMerge({ fromId: node.id, intoId: target, from, into: intoView })}>
              {m.mergeAnyway}
            </button>
            <button className="btn ghost small" type="button" onClick={() => setConfirming(false)}>{m.cancel}</button>
          </div>
        </div>
      )}
    </section>
  );
}

/** A claim that is not mine stays untouched; the user writes their own stance beneath it (S4). */
function MakeMyOwnVersion({ node, mutate, onCreated }: { node: ExplorationNode; mutate: Mutate; onCreated: (id: string) => void }) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<NodeType>(node.type);
  const [title, setTitle] = useState(node.title);
  if (node.claimAttribution.origin === "personal" || node.proposalId !== null) return null;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    const created = await mutate(() =>
      api.createNode({
        type,
        title,
        domain: node.domain,
        claimAttribution: { origin: "personal" },
        parent: { nodeId: node.id, edgeType: "derived_from" },
      }),
    );
    if (created) {
      setOpen(false);
      onCreated(created.node.id);
    }
  };
  return (
    <section className="section">
      <h3>{m.myOwnVersion}</h3>
      {!open ? (
        <button
          className="btn small"
          type="button"
          onClick={() => {
            setType(node.type);
            setTitle(node.title);
            setOpen(true);
          }}
        >
          {m.makeMyOwnVersion}
        </button>
      ) : (
        <form className="stack" onSubmit={submit}>
          <span className="small muted">{m.myVersionHint}</span>
          <select value={type} onChange={(e) => setType(e.target.value as NodeType)} aria-label={m.myVersionType}>
            {NODE_TYPES.map((t) => (
              <option key={t} value={t}>{NODE_TYPE_LABEL[t]}</option>
            ))}
          </select>
          <textarea rows={2} value={title} onChange={(e) => setTitle(e.target.value)} aria-label={m.myVersionTitle} />
          <div className="row">
            <button className="btn primary small" type="submit" disabled={!title.trim()}>{m.saveMyVersion}</button>
            <button className="btn ghost small" type="button" onClick={() => setOpen(false)}>{m.cancel}</button>
          </div>
        </form>
      )}
    </section>
  );
}

const LINK_AS: EdgeType[] = ["contradicts", "supports", "similar_to"];

/** Pairs a review kept apart (or a rejected merge), offered once both nodes are on the map. */
function KeptSeparate({ node, mutate, onSelectNode }: { node: ExplorationNode; mutate: Mutate; onSelectNode: (id: string) => void }) {
  const m = useMessages();
  const [pairs, setPairs] = useState<KeptSeparatePair[]>([]);
  const [linked, setLinked] = useState<Record<string, EdgeType>>({});
  useEffect(() => {
    let live = true;
    if (node.proposalId !== null) {
      setPairs([]);
      return;
    }
    api.keptSeparate(node.id).then((p) => live && setPairs(p), () => undefined);
    return () => {
      live = false;
    };
  }, [node.id, node.updatedAt, node.proposalId]);
  if (pairs.length === 0) return null;
  return (
    <section className="section">
      <h3>{m.keptSeparate}</h3>
      {pairs.map((pair) => (
        <div key={pair.otherNodeId} className="stack">
          <span className="small">
            {m.keptSeparateFrom}{" "}
            <button type="button" className="link" onClick={() => onSelectNode(pair.otherNodeId)}>{pair.otherTitle}</button>
            {pair.otherAttribution && <span className="muted"> ({formatPerspective(pair.otherAttribution)})</span>}
          </span>
          <div className="row">
            <span className="small muted">{m.linkAs}</span>
            {LINK_AS.map((edgeType) => (
              <button
                key={edgeType}
                type="button"
                className={`btn small ${linked[pair.otherNodeId] === edgeType ? "primary" : "ghost"}`}
                onClick={async () => {
                  const edge = await mutate(() => api.createEdge({ sourceId: node.id, targetId: pair.otherNodeId, type: edgeType }));
                  if (edge) setLinked((now) => ({ ...now, [pair.otherNodeId]: edgeType }));
                }}
              >
                {EDGE_TYPE_LABEL[edgeType]}
              </button>
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}

function Revisions({ node }: { node: ExplorationNode }) {
  const m = useMessages();
  const [revisions, setRevisions] = useState<NodeRevision[]>([]);
  useEffect(() => {
    let live = true;
    api.revisions(node.id).then((r) => live && setRevisions(r), () => undefined);
    return () => {
      live = false;
    };
  }, [node.id, node.updatedAt]);
  if (revisions.length === 0) return null;
  return (
    <section className="section">
      <h3>{m.history}</h3>
      <ol className="plain revisions">
        {revisions.map((r, i) => (
          <li key={r.id}>
            <span className="muted">
              v{i + 1} · {r.actorType === "ai" ? `✦ ${GENERATION_LABEL[r.generationType]}` : i === 0 ? GENERATION_LABEL[r.generationType] : m.youEdited} ·{" "}
              {relativeTime(r.createdAt)}
            </span>
            <div>{r.content.title}</div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** §6: an edge reads first (relation, endpoints, who made it); Edit opens the relation type, Delete stays one action away. */
export function EdgeInspector({ edge, graph, mutate, onDeleted }: { edge: ExplorationEdge; graph: Graph; mutate: Mutate; onDeleted: () => void }) {
  const m = useMessages();
  const [editing, setEditing] = useState(false);
  const title = (id: string) => graph.nodes.find((n) => n.id === id)?.title ?? "?";
  return (
    <div className="inspector" data-testid="edge-reader" onKeyDown={(e) => { if (e.key === "Escape" && editing) { e.stopPropagation(); setEditing(false); } }}>
      <h3>{m.relationHeading}</h3>
      <p>
        <strong>{title(edge.sourceId)}</strong>
        <br />
        {editing ? (
          <select value={edge.type} onChange={(e) => mutate(() => api.updateEdge(edge.id, e.target.value as EdgeType))} aria-label={m.relationType}>
            {EDGE_TYPES.map((t) => (
              <option key={t} value={t}>{EDGE_TYPE_LABEL[t]}</option>
            ))}
          </select>
        ) : (
          <span>{EDGE_TYPE_LABEL[edge.type]}</span>
        )}
        <br />
        <strong>{title(edge.targetId)}</strong>
      </p>
      <dl className="facts">
        <dt>{m.createdBy}</dt>
        <dd>{edge.authorship === "ai" ? m.aiInferredRelation : m.you}</dd>
        {edge.provenance.capabilityId && (
          <>
            <dt>{m.capability}</dt>
            <dd>{edge.provenance.capabilityId}@{edge.provenance.capabilityVersion}</dd>
          </>
        )}
        <dt>{m.approval}</dt>
        <dd>{edge.approvedByHuman ? m.acceptedByYou : m.pendingReview}</dd>
      </dl>
      {edge.provenance.sourceId && <Link to={`/sources/${edge.provenance.sourceId}`}>{m.openSourceArrow}</Link>}
      <div className="row">
        <button className="btn small primary" type="button" onClick={() => setEditing((v) => !v)} aria-pressed={editing}>
          {editing ? m.done : m.edit}
        </button>
        <button
          className="btn danger ghost"
          onClick={async () => {
            await mutate(() => api.deleteEdge(edge.id));
            onDeleted();
          }}
        >
          {m.deleteRelation}
        </button>
      </div>
    </div>
  );
}
