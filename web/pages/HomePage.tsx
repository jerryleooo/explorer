import { CaptureBadge } from "../diff/CaptureBadge";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { countDescendants, indexGraph } from "../../src/domain/graph";
import { frontiersOf, groupByDomain, sortFrontiers, type FrontierNode, type FrontierSort } from "../../src/domain/frontier";
import { NODE_TYPES, type NodeType } from "../../src/domain/types";
import { api } from "../api";
import { EmptyState, FirstRunChecklist } from "../components/FirstRun";
import { CapturePanel } from "../components/CapturePanel";
import { FirstMemoryCard } from "../onboarding/FirstMemoryCard";
import { ImportPanel } from "../components/ImportPanel";
import { ArrivalBanner } from "../diff/ArrivalBanner";
import { WhatsChangedCard } from "../diff/WhatsChanged";
import { LEVEL_LABEL, NODE_TYPE_LABEL, STATUS_LABEL, relativeTime } from "../labels";
import { getMessages, useMessages } from "../messages";
import { focusCaptureTarget } from "../focusTarget";
import { useStore } from "../store";

type FrontierFilter = "all" | "actionable" | "blocked" | "ai";

export function HomePage() {
  const { graph, proposals, graphError, retryLoad, captureApi } = useStore();
  const m = useMessages();
  useFocusRequest(Boolean(graph) || Boolean(graphError), captureApi !== null);
  const [sort, setSort] = useState<FrontierSort>("priority");
  const [filter, setFilter] = useState<FrontierFilter>("all");

  const domains = useMemo(() => [...new Set((graph?.nodes ?? []).map((n) => n.domain).filter(Boolean))].sort(), [graph]);
  const frontiers = useMemo(() => frontiersOf(graph?.nodes ?? []), [graph]);
  const hero = sortFrontiers(frontiers, "priority")[0];
  const others = useMemo(() => {
    const isBlocked = (n: FrontierNode) => n.status === "blocked" || Boolean(n.frontier.blockedBy);
    const kept = frontiers.filter((n) => {
      if (n.id === hero?.id) return false;
      if (filter === "actionable") return !isBlocked(n);
      if (filter === "blocked") return isBlocked(n);
      if (filter === "ai") return n.frontier.authorship !== "human";
      return true;
    });
    return groupByDomain(sortFrontiers(kept, sort));
  }, [frontiers, hero, filter, sort]);

  if (!graph && graphError) {
    return (
      <main className="page home">
        <section role="alert" className="stack">
          <p>{m.couldNotLoadMap(graphError)}</p>
          <div className="row"><button className="btn primary" type="button" onClick={retryLoad}>{m.retry}</button></div>
        </section>
        <CapturePanel />
      </main>
    );
  }
  if (!graph) return <main className="page"><p className="muted">{m.loading}</p></main>;

  const noMap = graph.nodes.length === 0;
  return (
    <main className="page home">
      {noMap && <FirstMemoryCard />}
      <ArrivalBanner />
      {noMap && proposals.length === 0 && <EmptyState />}
      <FirstRunChecklist />
      <ImportPanel domains={domains} showCapture={!noMap} />

      {proposals.length > 0 && (
        <section>
          <h2>{m.waitingForReview}</h2>
          <ul className="cards">
            {proposals.map((p) => (
              <li key={p.id}>
                <Link to={`/proposals/${p.id}`} className="proposal-row">
                  <span className="draft-badge">{m.proposedGraph}</span>
                  <span className="grow">{p.sourceName}</span>
                  {p.capture && <CaptureBadge clientName={p.capture.clientName} />}
                  <span className="muted small">{p.domain || "—"} · {relativeTime(p.createdAt)}</span>
                  <span>{m.reviewArrow}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <WhatsChangedCard />

      {hero ? (
        <section>
          <h2>{m.continueExploring}</h2>
          <HeroCard node={hero} />
        </section>
      ) : graph.nodes.length > 0 ? (
        <section className="empty">
          <h2>{m.noOpenFrontiers}</h2>
          <p className="muted">{m.noOpenFrontiersHint}</p>
        </section>
      ) : null}

      {frontiers.length > 1 && (
        <section>
          <div className="section-head">
            <h2>{m.otherFrontiers}</h2>
            <div className="row">
              <select value={filter} onChange={(e) => setFilter(e.target.value as FrontierFilter)} aria-label={m.filterFrontiers}>
                <option value="all">{m.filterAll}</option>
                <option value="actionable">{m.filterActionable}</option>
                <option value="blocked">{m.filterBlocked}</option>
                <option value="ai">{m.filterAi}</option>
              </select>
              <select value={sort} onChange={(e) => setSort(e.target.value as FrontierSort)} aria-label={m.sortFrontiers}>
                <option value="priority">{m.sortPriority}</option>
                <option value="freshness">{m.sortFreshness}</option>
                <option value="stale">{m.sortStale}</option>
                <option value="potential">{m.sortPotential}</option>
                <option value="uncertainty">{m.sortUncertainty}</option>
              </select>
            </div>
          </div>
          {others.map((group) => (
            <div key={group.domain} className="domain-group">
              <h3>{group.domain}</h3>
              <ul className="frontier-list">
                {group.nodes.map((n) => (
                  <FrontierRow key={n.id} node={n} />
                ))}
              </ul>
            </div>
          ))}
          {others.length === 0 && <p className="muted">{m.nothingMatchesFilter}</p>}
        </section>
      )}

      {graph.nodes.length > 0 && <Explorations />}
      <NewExploration domains={domains} />
    </main>
  );
}

/**
 * `Landing` hands over `{ focus: "agent-code" }` (#95 E2). Focus the code box when it exists, otherwise **Upload a capture file**,
 * otherwise nothing; it never throws. The request is consumed so a reload shows plain Home.
 */
function useFocusRequest(graphSettled: boolean, capabilitiesKnown: boolean) {
  const location = useLocation();
  const navigate = useNavigate();
  const wanted = (location.state as { focus?: string } | null)?.focus === "agent-code";
  useEffect(() => {
    if (!wanted || !graphSettled || !capabilitiesKnown) return;
    const frame = requestAnimationFrame(() => {
      focusCaptureTarget();
      navigate(location.pathname, { replace: true, state: null });
    });
    return () => cancelAnimationFrame(frame);
  }, [wanted, graphSettled, capabilitiesKnown, navigate, location.pathname]);
}

function stoppedBecause(n: FrontierNode): string | null {
  return n.stopNote || (n.frontier.blockedBy ? getMessages().blockedBy(n.frontier.blockedBy) : null) || (n.status !== "open" ? STATUS_LABEL[n.status] : null);
}

function HeroCard({ node }: { node: FrontierNode }) {
  const navigate = useNavigate();
  const m = useMessages();
  const reason = stoppedBecause(node);
  return (
    <article className="hero">
      <div className="hero-meta">
        <span className={`type-chip type-${node.type}`}>{NODE_TYPE_LABEL[node.type]}</span>
        {node.domain && <span className="muted">{node.domain}</span>}
        {node.frontier.authorship !== "human" && <span className="ai-tag">✦ {node.frontier.generationType === "ai_generated" ? m.suggestedByAi : m.aiExtracted}</span>}
      </div>
      <h3 className="hero-title">{node.title}</h3>
      <dl className="hero-facts">
        <dt>{m.lastExplored}</dt>
        <dd>{relativeTime(node.frontier.lastExploredAt)}</dd>
        {reason && (
          <>
            <dt>{m.stoppedBecause}</dt>
            <dd>{reason}</dd>
          </>
        )}
        {node.frontier.nextAction && (
          <>
            <dt>{m.nextStep}</dt>
            <dd>{node.frontier.nextAction}</dd>
          </>
        )}
        {node.frontier.reopenCondition && (
          <>
            <dt>{m.reopenWhen}</dt>
            <dd>{node.frontier.reopenCondition}</dd>
          </>
        )}
      </dl>
      <button className="btn primary" onClick={() => navigate(`/graph/${node.id}`)} autoFocus>
        {m.continueBtn}
      </button>
    </article>
  );
}

function FrontierRow({ node }: { node: FrontierNode }) {
  const f = node.frontier;
  const m = useMessages();
  const reason = stoppedBecause(node);
  return (
    <li>
      <Link to={`/graph/${node.id}`} className="frontier-row">
        <span className="grow">
          <span className="frontier-title">{node.title}</span>
          <span className="muted small">
            {f.nextAction ? m.nextPrefix(f.nextAction) : reason ?? NODE_TYPE_LABEL[node.type]}
            {f.authorship !== "human" && m.aiSuggestedNotExplored}
          </span>
        </span>
        {f.potential && <span className={`level level-${f.potential}`}>{m.potentialLevel(LEVEL_LABEL[f.potential])}</span>}
        {f.uncertainty && <span className="level">{m.uncertaintyLevel(LEVEL_LABEL[f.uncertainty])}</span>}
        {node.status !== "open" && <span className={`status status-${node.status}`}>{STATUS_LABEL[node.status]}</span>}
        <span className="muted small nowrap">{relativeTime(f.lastExploredAt)}</span>
      </Link>
    </li>
  );
}

/** Zoomed-out view: one line per exploration root, grouped by domain. */
function Explorations() {
  const { graph } = useStore();
  const m = useMessages();
  const roots = useMemo(() => {
    if (!graph) return [];
    const index = indexGraph(graph);
    return graph.nodes.filter((n) => (index.incoming.get(n.id) ?? []).length === 0);
  }, [graph]);
  if (!graph || roots.length === 0) return null;
  return (
    <section>
      <h2>{m.explorations}</h2>
      {groupByDomain(roots).map((group) => (
        <div key={group.domain} className="domain-group">
          <h3>{group.domain}</h3>
          <ul className="plain explorations">
            {group.nodes.map((n) => (
              <li key={n.id}>
                <Link to={`/graph/${n.id}`}>{n.title}</Link> <span className="muted small">[{m.nodesCount(countDescendants(graph, n.id) + 1)}]</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

function NewExploration({ domains }: { domains: string[] }) {
  const { mutate } = useStore();
  const m = useMessages();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [domain, setDomain] = useState("");
  const [type, setType] = useState<NodeType>("question");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const created = await mutate(() => api.createNode({ type, title, domain }));
    if (created) navigate(`/graph/${created.node.id}`);
  };

  if (!open) {
    return (
      <p className="manual">
        <button className="link" onClick={() => setOpen(true)}>{m.startByHandLink}</button>
      </p>
    );
  }
  return (
    <section>
      <h2>{m.startByHand}</h2>
      <form className="row wrap" onSubmit={submit}>
        <select value={type} onChange={(e) => setType(e.target.value as NodeType)} aria-label={m.typeLabel}>
          {NODE_TYPES.map((t) => (
            <option key={t} value={t}>{NODE_TYPE_LABEL[t]}</option>
          ))}
        </select>
        <input className="grow" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={m.newTitlePlaceholder} />
        <input list="domain-options-manual" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder={m.domainPlaceholder} />
        <button className="btn primary" disabled={!title.trim()}>{m.create}</button>
      </form>
      <datalist id="domain-options-manual">
        {domains.map((d) => (
          <option key={d} value={d} />
        ))}
      </datalist>
    </section>
  );
}
