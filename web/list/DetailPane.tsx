import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from "react";
import { Link } from "react-router";
import { EDGE_TYPES, LEVELS, NODE_STATUSES, NODE_TYPES, type EdgeType, type NodeStatus, type NodeType } from "../../src/domain/types";
import type { ProjectionEdge, ProjectionEntity, ProjectionEvidence, ProjectionIdentity, ProjectionResponse } from "../../src/projection/contract";
import { api } from "../api";
import { commands } from "../commands";
import { useMessages } from "../messages";
import { useStore } from "../store";
import { EDGE_TYPE_LABEL, LEVEL_LABEL, NODE_TYPE_LABEL, STATUS_LABEL } from "../labels";
import { useRead, type Params } from "./useProjection";

export interface DetailPaneProps {
  workspaceId: string;
  cmp: Params;
  version: number;
  selectedId: string | null;
  identity: ProjectionIdentity | undefined;
  /** Entities already on screen: the candidates for a relation or a merge. */
  known: ProjectionEntity[];
  reload: () => Promise<void>;
  onSelect: (id: string | null) => void;
  mapHref: (id: string) => string;
}

type Confirm =
  | { kind: "delete" }
  /** `into` is the survivor's version and relations as read when the merge was picked; undefined while loading. */
  | { kind: "merge"; intoId: string; intoTitle: string; into?: { updatedAt: string; relations: string } };

const percent = (value: number | null) => (value === null ? "" : String(Math.round(value * 100)));

/** The selected entity from the shared read model, with the manual editing commands when the view is current. */
export function DetailPane(props: DetailPaneProps) {
  const m = useMessages();
  const { workspaceId, cmp, version, selectedId, identity, known, reload, onSelect } = props;
  const read = useRead(workspaceId, selectedId ? { scope: "detail", focus: selectedId, ...cmp } : null, version);
  const data = read.data;
  const detail = data?.detail;
  const entity = detail?.entity;
  const comparison = identity?.comparison ?? null;
  const live = identity ? identity.revisionSeq === identity.headSeq : false;
  const canEdit = Boolean(entity && entity.state === "accepted" && live && !(comparison && identity?.mode === "before"));

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<{ type: NodeType; domain: string; title: string; body: string; status: NodeStatus; stopNote: string; confidence: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [more, setMore] = useState<ProjectionEvidence[]>([]);
  const [moreCursor, setMoreCursor] = useState<string | null | undefined>(undefined);
  // The rest of a long note and of a high-degree entity's connections, one capped page at a time (§8.4).
  const [moreBody, setMoreBody] = useState("");
  const [bodyCursor, setBodyCursor] = useState<string | null | undefined>(undefined);
  const [moreEdges, setMoreEdges] = useState<ProjectionEdge[]>([]);
  const [moreStubs, setMoreStubs] = useState<Array<{ id: string; title: string }>>([]);
  const [edgeCursor, setEdgeCursor] = useState<string | null | undefined>(undefined);

  // A refusal stays on screen through the reload it triggers; it clears when another entity is selected.
  useEffect(() => setError(null), [selectedId]);
  useEffect(() => {
    setConfirm(null);
    setMore([]);
    setMoreCursor(undefined);
    setMoreBody("");
    setBodyCursor(undefined);
    setMoreEdges([]);
    setMoreStubs([]);
    setEdgeCursor(undefined);
  }, [selectedId, version]);
  useEffect(() => {
    if (!detail || !entity) return setForm(null);
    setForm({ type: entity.type, domain: entity.domain, title: entity.title, body: detail.body.text, status: entity.status, stopNote: detail.stopNote ?? "", confidence: percent(detail.confidence) });
  }, [detail, entity]);

  const run = async (action: () => Promise<unknown>, after?: () => void): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await action();
      after?.();
      await reload();
      return true;
    } catch (e) {
      setError((e as Error).message);
      // A refused write (for example a 409) means the screen is stale: show what is true now.
      await reload().catch(() => undefined);
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!selectedId) return <p className="muted" data-testid="detail-empty">{m.selectEntityHint}</p>;
  if (read.error && !data) return <p className="danger-text" role="alert">{read.error}</p>;
  if (!data) return <p className="muted">{m.loading}</p>;
  if (data.target && !data.target.available) {
    return (
      <div data-testid="detail-missing" role="status">
        <p>
          {m.notInComparison(comparison ? comparison.label : "")}
        </p>
        <button type="button" className="btn small" onClick={() => onSelect(null)}>{m.clearSelection}</button>
      </div>
    );
  }
  if (!detail || !entity || !form) return <p className="muted">{m.loading}</p>;

  const fullBody = detail.body.text + moreBody;
  const bodyComplete = detail.body.offset === 0 && fullBody.length >= detail.body.total;
  const bodyNext = bodyCursor === undefined ? (data.page.sections?.body ?? null) : bodyCursor;
  const connections = [...data.edges, ...moreEdges];
  const edgeNext = edgeCursor === undefined ? (data.page.sections?.edges ?? null) : edgeCursor;
  const titles = new Map<string, string>([...data.entities, ...data.stubs, ...moreStubs].map((e) => [e.id, e.title]));
  const evidence = [...(data.evidence ?? []), ...more];
  const evidenceNext = moreCursor === undefined ? (data.page.sections?.evidence ?? null) : moreCursor;

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    const patch: Parameters<typeof commands.editNode>[1] = {};
    if (form.type !== entity.type) patch.type = form.type;
    if (form.domain !== entity.domain) patch.domain = form.domain;
    if (form.title !== entity.title) patch.title = form.title;
    if (bodyComplete && form.body !== fullBody) patch.body = form.body;
    if (form.status !== entity.status) patch.status = form.status;
    if (form.stopNote !== (detail.stopNote ?? "")) patch.stopNote = form.stopNote === "" ? null : form.stopNote;
    if (form.confidence !== percent(detail.confidence)) patch.confidence = form.confidence === "" ? null : Number(form.confidence) / 100;
    if (Object.keys(patch).length === 0) return;
    await run(() => commands.editNode(entity.id, { ...patch, expectedUpdatedAt: detail.updatedAt }));
  };
  const cancel = () => {
    setError(null);
    setForm({ type: entity.type, domain: entity.domain, title: entity.title, body: fullBody, status: entity.status, stopNote: detail.stopNote ?? "", confidence: percent(detail.confidence) });
  };
  const onFormKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") cancel();
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void save();
  };
  const dirty = form.type !== entity.type || form.domain !== entity.domain || form.title !== entity.title || (bodyComplete && form.body !== fullBody) || form.status !== entity.status || form.stopNote !== (detail.stopNote ?? "") || form.confidence !== percent(detail.confidence);

  const loadSection = async (section: "body" | "edges", cursor: string) => {
    try {
      const page: ProjectionResponse = await api.projection(workspaceId, { scope: "detail", focus: entity.id, ...cmp, cursor });
      if (section === "body") {
        const text = page.detail?.body.text ?? "";
        setMoreBody((now) => now + text);
        setBodyCursor(page.page.sections?.body ?? null);
        // The note is read-only until it is whole; once it is, the editor starts from all of it.
        setForm((now) => (now && now.body === fullBody ? { ...now, body: fullBody + text } : now));
      } else {
        setMoreEdges((now) => [...now, ...page.edges]);
        setMoreStubs((now) => [...now, ...page.stubs]);
        setEdgeCursor(page.page.sections?.edges ?? null);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const pickMerge = async (intoId: string, intoTitle: string) => {
    setConfirm({ kind: "merge", intoId, intoTitle });
    try {
      const page: ProjectionResponse = await api.projection(workspaceId, { scope: "detail", focus: intoId, ...cmp });
      const survivor = page.detail;
      if (!survivor) throw new Error("the merge target is no longer in this view");
      // Title and version come from the same read, so the dialog names exactly what the write is checked against.
      // A result for a pick that was cancelled or replaced is ignored.
      setConfirm((now) =>
        now?.kind === "merge" && now.intoId === intoId
          ? { ...now, intoTitle: survivor.entity.title, into: { updatedAt: survivor.updatedAt, relations: survivor.impact.relationsDigest } }
          : now,
      );
    } catch (e) {
      setConfirm((now) => (now?.kind === "merge" && now.intoId === intoId ? null : now));
      setError((e as Error).message);
    }
  };

  const loadMoreEvidence = async () => {
    if (!evidenceNext) return;
    try {
      const page: ProjectionResponse = await api.projection(workspaceId, { scope: "detail", focus: entity.id, ...cmp, cursor: evidenceNext });
      setMore((now) => [...now, ...(page.evidence ?? [])]);
      setMoreCursor(page.page.sections?.evidence ?? null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <article className="clist-detail" data-testid="detail" data-entity={entity.id}>
      <header>
        <h2 className="clist-detail-title">{entity.title}</h2>
        <div className="row wrap">
          <span className="clist-type" style={{ color: `var(--t-${entity.type})` }}>● {NODE_TYPE_LABEL[entity.type]}</span>
          <span className="clist-badge">{STATUS_LABEL[entity.status]}</span>
          {entity.state !== "accepted" && <span className={`clist-badge state-${entity.state}`}>{entity.state === "draft" ? m.stateDraft : m.stateHistorical}</span>}
          {entity.change && <span className="clist-badge change">{entity.change.status}{entity.change.draft ? m.pendingParen : ""}</span>}
          <span className="muted small">{entity.domain || m.unassigned}</span>
          <Link className="btn ghost small" to={props.mapHref(entity.id)}>{m.openInMap}</Link>
        </div>
      </header>

      {!canEdit && (
        <p className="muted small" role="status" data-testid="read-only">
          {entity.state === "draft"
            ? m.draftReadOnly
            : m.viewReadOnly}
        </p>
      )}

      {detail.frontier && (
        <section aria-label={m.frontier} className="clist-frontier">
          <strong>{m.frontier}</strong>
          <div className="small">
            {detail.frontier.potential && <>{m.potentialLevelSp(LEVEL_LABEL[detail.frontier.potential as keyof typeof LEVEL_LABEL])} · </>}
            {detail.frontier.uncertainty && <>{m.uncertaintyLevelSp(LEVEL_LABEL[detail.frontier.uncertainty as keyof typeof LEVEL_LABEL])}</>}
          </div>
          {detail.frontier.nextAction && <div data-testid="next-action">{m.nextColon(detail.frontier.nextAction)}</div>}
          {detail.frontier.blockedBy && <div className="small">{m.blockedByLine(detail.frontier.blockedBy)}</div>}
        </section>
      )}

      {detail.stopNote && <p className="small">{m.stopNote(detail.stopNote)}</p>}
      {detail.confidence !== null && <p className="small muted">{m.confidencePct(percent(detail.confidence))}</p>}
      {fullBody && (
        <div className="clist-body" data-testid="body">
          {fullBody}
          {!bodyComplete && (
            <p className="muted small">
              {m.showingFirstChars(fullBody.length, detail.body.total)}{" "}
              {bodyNext && <button type="button" className="btn small" onClick={() => void loadSection("body", bodyNext)}>{m.loadRestOfNote}</button>}
            </p>
          )}
        </div>
      )}

      <section aria-label={m.evidenceSection}>
        <h3>{m.evidenceHeading(detail.impact.evidence)}</h3>
        {evidence.length === 0 && <p className="muted small">{m.noSourceEvidence}</p>}
        <ul className="clist-evidence">
          {evidence.map((item) => (
            <li key={item.id} data-testid={`evidence-${item.id}`}>
              {item.quote && <blockquote>{item.quote}{item.quoteTruncated ? "…" : ""}</blockquote>}
              <span className="muted small">
                {item.state !== "accepted" && <span className={`clist-badge state-${item.state}`}>{item.state === "draft" ? m.stateDraft : m.stateHistorical} </span>}
                {item.sourceName ?? m.unreadableSource} · {item.claimOrigin}{item.speaker ? ` (${item.speaker})` : ""}
                {item.lineStart !== null && m.linesSuffix(item.lineStart, item.lineEnd)}{" "}
                {item.sourceName && <Link to={`/sources/${item.sourceId}${item.lineStart !== null ? `?lines=${item.lineStart}-${item.lineEnd}` : ""}`}>{m.openSourceArrow}</Link>}
              </span>
            </li>
          ))}
        </ul>
        {evidenceNext && <button type="button" className="btn small" onClick={() => void loadMoreEvidence()}>{m.loadMoreEvidence}</button>}
      </section>

      <section aria-label={m.connectionsSection}>
        <h3>{m.connectionsHeading(data.totals.edges)}</h3>
        {connections.length === 0 && <p className="muted small">{m.noConnections}</p>}
        <ul className="clist-conns">
          {connections.map((edge) => {
            const outgoing = edge.sourceId === entity.id;
            const otherId = outgoing ? edge.targetId : edge.sourceId;
            return (
              <li key={edge.id} className="row" data-testid={`conn-${edge.id}`}>
                <span aria-hidden>{outgoing ? "→" : "←"}</span>
                {canEdit && edge.state === "accepted" ? (
                  <select aria-label={m.relationTypeTo(titles.get(otherId) ?? otherId)} value={edge.type} disabled={busy} onChange={(e) => void run(() => commands.retype(edge.id, e.target.value as EdgeType, edge.type))}>
                    {EDGE_TYPES.map((t) => <option key={t} value={t}>{EDGE_TYPE_LABEL[t]}</option>)}
                  </select>
                ) : (
                  <em>{EDGE_TYPE_LABEL[edge.type]}</em>
                )}
                <button type="button" className="linklike grow" onClick={() => onSelect(otherId)}>{titles.get(otherId) ?? otherId}</button>
                {edge.state !== "accepted" && <span className={`clist-badge state-${edge.state}`}>{edge.state === "draft" ? m.stateDraft : m.stateHistorical}</span>}
                {canEdit && edge.state === "accepted" && (
                  <button type="button" className="btn ghost small" disabled={busy} aria-label={m.removeRelationTo(titles.get(otherId) ?? otherId)} onClick={() => void run(() => commands.disconnect(edge.id))}>
                    {m.remove}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {edgeNext && <button type="button" className="btn small" onClick={() => void loadSection("edges", edgeNext)}>{m.showMoreConnections(connections.length, data.totals.edges)}</button>}
      </section>

      {canEdit && (
        <>
          <section aria-label={m.edit}>
            <h3>{m.edit}</h3>
            {/* noValidate: the server is the one validator, and its message is what the reader sees. */}
            <form onSubmit={save} onKeyDown={onFormKey} className="stack" data-testid="edit-form" noValidate>
              <div className="row">
                <select aria-label={m.typeField} value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as NodeType })}>
                  {NODE_TYPES.map((t) => <option key={t} value={t}>{NODE_TYPE_LABEL[t]}</option>)}
                </select>
                <input aria-label={m.domain} placeholder={m.domain} value={form.domain} onChange={(e) => setForm({ ...form, domain: e.target.value })} />
              </div>
              <textarea aria-label={m.title} rows={2} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
              <textarea aria-label={m.notes} rows={4} value={form.body} disabled={!bodyComplete} onChange={(e) => setForm({ ...form, body: e.target.value })} />
              <div className="row">
                <select aria-label={m.statusField} value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as NodeStatus })}>
                  {NODE_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
                </select>
                <input aria-label={m.confidencePercentAria} type="number" min={0} max={100} placeholder={m.confidencePctPh} value={form.confidence} onChange={(e) => setForm({ ...form, confidence: e.target.value })} />
              </div>
              {form.status !== "open" && <input aria-label={m.stopNoteAria} placeholder={m.whyStoppedPh} value={form.stopNote} onChange={(e) => setForm({ ...form, stopNote: e.target.value })} />}
              <div className="row">
                <button type="submit" className="btn primary small" disabled={busy || !dirty}>{m.save}</button>
                <button type="button" className="btn ghost small" disabled={!dirty} onClick={cancel}>{m.cancel}</button>
              </div>
            </form>
          </section>

          <FrontierEditor entity={entity} detail={detail} busy={busy} run={run} />
          <BranchForm parent={entity} busy={busy} run={run} onCreated={onSelect} />
          <RelationForm self={entity} known={known} busy={busy} run={run} />
          <EvidenceForm node={entity} updatedAt={detail.updatedAt} busy={busy} run={run} />

          <section aria-label={m.mergeOrDelete} className="clist-danger">
            <h3>{m.mergeOrDelete}</h3>
            <MergePicker self={entity} known={known} busy={busy} onPick={pickMerge} />
            <button type="button" className="btn danger small" disabled={busy} onClick={() => setConfirm({ kind: "delete" })}>{m.deleteEllipsis}</button>
          </section>

          {confirm && (
            <div role="alertdialog" aria-label={m.confirmImpact} className="clist-confirm" tabIndex={-1} data-testid="impact-dialog" onKeyDown={(e) => e.key === "Escape" && setConfirm(null)}>
              <strong>{confirm.kind === "delete" ? m.confirmDeleteQ(entity.title) : m.confirmMergeQ(entity.title, confirm.intoTitle)}</strong>
              <ul className="small" data-testid="impact-list">
                <li>{m.connectionsAffected(detail.impact.edges)}</li>
                {detail.impact.incidentEdges.map((edge) => (
                  <li key={edge.id}>{edge.direction === "out" ? "→" : "←"} {EDGE_TYPE_LABEL[edge.type]} {edge.otherTitle}</li>
                ))}
                <li>{detail.impact.frontier ? (confirm.kind === "delete" ? m.frontierRemoved : m.frontierFolded) : m.noOpenFrontierLine}</li>
                <li>{m.evidenceImpact(detail.impact.evidence, confirm.kind === "delete")}</li>
              </ul>
              <div className="row">
                <button
                  type="button"
                  className="btn danger small"
                  // Remounts once the survivor's version has loaded, so the focus lands on the enabled button.
                  key={confirm.kind === "merge" && !confirm.into ? "loading" : "ready"}
                  disabled={busy || (confirm.kind === "merge" && !confirm.into)}
                  autoFocus
                  onClick={() =>
                    void run(
                      () =>
                        confirm.kind === "delete"
                          ? commands.deleteNode(entity.id, { updatedAt: detail.updatedAt, relations: detail.impact.relationsDigest })
                          : commands.mergeNode(entity.id, confirm.intoId, undefined, {
                              updatedAt: detail.updatedAt,
                              relations: detail.impact.relationsDigest,
                              intoUpdatedAt: confirm.into!.updatedAt,
                              intoRelations: confirm.into!.relations,
                            }),
                      () => {
                        setConfirm(null);
                        onSelect(confirm.kind === "merge" ? confirm.intoId : null);
                      },
                    )
                  }
                >
                  {confirm.kind === "delete" ? m.deleteBtn : m.mergeBtn}
                </button>
                <button type="button" className="btn ghost small" onClick={() => setConfirm(null)}>{m.cancel}</button>
              </div>
            </div>
          )}
        </>
      )}
      {error && <p className="danger-text" role="alert" data-testid="command-error">{error}</p>}
    </article>
  );
}

type Run = (action: () => Promise<unknown>, after?: () => void) => Promise<boolean>;

function FrontierEditor({ entity, detail, busy, run }: { entity: ProjectionEntity; detail: NonNullable<ProjectionResponse["detail"]>; busy: boolean; run: Run }) {
  const m = useMessages();
  const f = detail.frontier;
  const [potential, setPotential] = useState(f?.potential ?? "medium");
  const [uncertainty, setUncertainty] = useState(f?.uncertainty ?? "medium");
  const [nextAction, setNextAction] = useState(f?.nextAction ?? "");
  useEffect(() => {
    setPotential(f?.potential ?? "medium");
    setUncertainty(f?.uncertainty ?? "medium");
    setNextAction(f?.nextAction ?? "");
  }, [f?.potential, f?.uncertainty, f?.nextAction, entity.id]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(() => commands.markFrontier(entity.id, { potential: potential as (typeof LEVELS)[number], uncertainty: uncertainty as (typeof LEVELS)[number], nextAction: nextAction || null }));
  };
  return (
    <section aria-label={m.frontierEditing}>
      <h3>{f ? m.frontier : m.markAsFrontier}</h3>
      <form onSubmit={submit} className="stack" data-testid="frontier-form">
        <div className="row">
          <select aria-label={m.potentialAria} value={potential} onChange={(e) => setPotential(e.target.value as typeof potential)}>
            {LEVELS.map((l) => <option key={l} value={l}>{m.potentialLevelSp(LEVEL_LABEL[l])}</option>)}
          </select>
          <select aria-label={m.uncertaintyAria} value={uncertainty} onChange={(e) => setUncertainty(e.target.value as typeof uncertainty)}>
            {LEVELS.map((l) => <option key={l} value={l}>{m.uncertaintyLevelSp(LEVEL_LABEL[l])}</option>)}
          </select>
        </div>
        <input aria-label={m.nextActionAria} placeholder={m.nextActionPh} value={nextAction} onChange={(e) => setNextAction(e.target.value)} />
        <div className="row">
          <button type="submit" className="btn small" disabled={busy}>{f ? m.saveFrontier : m.markAsFrontier}</button>
          {f && <button type="button" className="btn ghost small" disabled={busy} onClick={() => void run(() => commands.resolveFrontier(entity.id))}>{m.resolve}</button>}
        </div>
      </form>
    </section>
  );
}

function BranchForm({ parent, busy, run, onCreated }: { parent: ProjectionEntity; busy: boolean; run: Run; onCreated: (id: string) => void }) {
  const m = useMessages();
  const [type, setType] = useState<NodeType>("hypothesis");
  const [title, setTitle] = useState("");
  const [edgeType, setEdgeType] = useState<EdgeType>("led_to");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    let id: string | undefined;
    const ok = await run(async () => {
      id = (await commands.branch(parent.id, { type, title, domain: parent.domain, edgeType })).node.id;
    });
    if (ok && id) {
      setTitle("");
      onCreated(id);
    }
  };
  return (
    <section aria-label={m.branchSection}>
      <h3>{m.branchFromHere}</h3>
      <form onSubmit={submit} className="stack" data-testid="branch-form">
        <div className="row">
          <select aria-label={m.branchType} value={type} onChange={(e) => setType(e.target.value as NodeType)}>
            {NODE_TYPES.map((t) => <option key={t} value={t}>{NODE_TYPE_LABEL[t]}</option>)}
          </select>
          <select aria-label={m.branchRelation} value={edgeType} onChange={(e) => setEdgeType(e.target.value as EdgeType)}>
            {EDGE_TYPES.map((t) => <option key={t} value={t}>{EDGE_TYPE_LABEL[t]}</option>)}
          </select>
        </div>
        <input aria-label={m.branchTitleAria} placeholder={m.branchTitlePh} value={title} onChange={(e) => setTitle(e.target.value)} />
        <button type="submit" className="btn small" disabled={busy || !title.trim()}>{m.addBranch}</button>
      </form>
    </section>
  );
}

function TargetPicker({ self, known, label, value, onChange }: { self: ProjectionEntity; known: ProjectionEntity[]; label: string; value: string; onChange: (id: string) => void }) {
  const m = useMessages();
  const [query, setQuery] = useState("");
  const options = useMemo(() => {
    const q = query.trim().toLowerCase();
    return known.filter((e) => e.id !== self.id && (!q || e.title.toLowerCase().includes(q))).slice(0, 40);
  }, [known, query, self.id]);
  return (
    <div className="stack">
      <input aria-label={m.filterSuffix(label)} placeholder={m.filterLoadedPh} value={query} onChange={(e) => setQuery(e.target.value)} />
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{m.choose}</option>
        {options.map((e) => <option key={e.id} value={e.id}>{e.title}</option>)}
      </select>
    </div>
  );
}

function RelationForm({ self, known, busy, run }: { self: ProjectionEntity; known: ProjectionEntity[]; busy: boolean; run: Run }) {
  const m = useMessages();
  const [targetId, setTargetId] = useState("");
  const [type, setType] = useState<EdgeType>("supports");
  return (
    <section aria-label={m.addRelationSection}>
      <h3>{m.addRelationHeading}</h3>
      <form
        className="stack"
        data-testid="relation-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => commands.connect({ sourceId: self.id, targetId, type }), () => setTargetId(""));
        }}
      >
        <select aria-label={m.relationType} value={type} onChange={(e) => setType(e.target.value as EdgeType)}>
          {EDGE_TYPES.map((t) => <option key={t} value={t}>{EDGE_TYPE_LABEL[t]}</option>)}
        </select>
        <TargetPicker self={self} known={known} label={m.relationTarget} value={targetId} onChange={setTargetId} />
        <button type="submit" className="btn small" disabled={busy || !targetId}>{m.addRelationHeading}</button>
      </form>
    </section>
  );
}

/** Attaches a source excerpt: one manual revision, verified by the server against the source text. */
function EvidenceForm({ node, updatedAt, busy, run }: { node: ProjectionEntity; updatedAt: string; busy: boolean; run: Run }) {
  const { sources } = useStore();
  const m = useMessages();
  const [sourceId, setSourceId] = useState("");
  const [lineStart, setLineStart] = useState("1");
  const [lineEnd, setLineEnd] = useState("1");
  const [quote, setQuote] = useState("");
  if (sources.length === 0) return null;
  const valid = sourceId !== "" && quote.trim() !== "" && Number(lineStart) >= 1 && Number(lineEnd) >= Number(lineStart);
  return (
    <section aria-label={m.attachEvidence}>
      <h3>{m.attachEvidence}</h3>
      <form
        className="stack"
        data-testid="evidence-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(
            () => commands.attachEvidence(node.id, { sourceId, lineStart: Number(lineStart), lineEnd: Number(lineEnd), quote, expectedUpdatedAt: updatedAt }),
            () => setQuote(""),
          );
        }}
      >
        <select aria-label={m.evidenceSource} value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
          <option value="">{m.chooseSource}</option>
          {sources.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <div className="row">
          <input aria-label={m.evidenceFirstLine} type="number" min={1} value={lineStart} onChange={(e) => setLineStart(e.target.value)} />
          <input aria-label={m.evidenceLastLine} type="number" min={1} value={lineEnd} onChange={(e) => setLineEnd(e.target.value)} />
        </div>
        <textarea aria-label={m.evidenceQuote} rows={2} value={quote} placeholder={m.quoteFromLines} onChange={(e) => setQuote(e.target.value)} />
        <button type="submit" className="btn small" disabled={busy || !valid}>{m.attachEvidence}</button>
      </form>
    </section>
  );
}

function MergePicker({ self, known, busy, onPick }: { self: ProjectionEntity; known: ProjectionEntity[]; busy: boolean; onPick: (id: string, title: string) => void | Promise<void> }) {
  const m = useMessages();
  const [target, setTarget] = useState("");
  return (
    <div className="stack">
      <TargetPicker self={self} known={known} label={m.mergeInto} value={target} onChange={setTarget} />
      <button type="button" className="btn small" disabled={busy || !target} onClick={() => onPick(target, known.find((e) => e.id === target)?.title ?? target)}>
        {m.mergeEllipsis}
      </button>
    </div>
  );
}
