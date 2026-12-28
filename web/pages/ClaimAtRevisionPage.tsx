import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import type { Graph } from "../../src/domain/types";
import { api } from "../api";
import { STRINGS, useLang } from "../conversation/i18n";
import { getMessages } from "../messages";
import { NODE_TYPE_LABEL } from "../labels";

/**
 * A claim as it stood at the revision an answer was grounded on, so a claim that was edited or removed since is not mistaken
 * for what the answer quoted. Reads only; the current map is shown as a link, never substituted.
 */
export function ClaimAtRevisionPage() {
  const { nodeId = "", seq = "" } = useParams();
  const navigate = useNavigate();
  const [lang] = useLang();
  const t = STRINGS[lang];
  const revision = Number(seq);
  const [state, setState] = useState<{ then: Graph; now: Graph } | { error: string } | null>(null);

  useEffect(() => {
    let live = true;
    if (!Number.isInteger(revision) || revision < 0) {
      setState({ error: getMessages().unknownRevision });
      return;
    }
    Promise.all([api.graphAt(revision), api.graph()]).then(
      ([then, now]) => live && setState({ then, now }),
      (e: Error) => live && setState({ error: e.message }),
    );
    return () => {
      live = false;
    };
  }, [revision]);

  if (!state) return <main className="page"><p className="muted">…</p></main>;
  if ("error" in state) return <main className="page"><p role="alert">{state.error}</p></main>;
  const then = state.then.nodes.find((n) => n.id === nodeId);
  const now = state.now.nodes.find((n) => n.id === nodeId);
  if (!then) {
    return (
      <main className="page" data-testid="claim-at-revision">
        <button className="btn ghost small" onClick={() => navigate(-1)}>←</button>
        <p>{t.claimNowGone}</p>
        {now && <Link to={`/graph/${nodeId}`}>{t.openCurrentClaim}</Link>}
      </main>
    );
  }
  const changed = !now ? "gone" : now.title !== then.title || now.body !== then.body || now.type !== then.type ? "changed" : "same";
  return (
    <main className="page" data-testid="claim-at-revision" data-now={changed}>
      <button className="btn ghost small" onClick={() => navigate(-1)}>←</button>
      <p className="small muted">{t.claimAsQuoted(revision)}</p>
      <h2>{then.title}</h2>
      <p className="small muted">{NODE_TYPE_LABEL[then.type]}</p>
      {then.body && <p style={{ whiteSpace: "pre-wrap" }}>{then.body}</p>}
      <p className={changed === "same" ? "small muted" : "notice small"} role="status" data-testid="claim-now">
        {changed === "gone" ? t.claimNowGone : changed === "changed" ? t.claimNowChanged : t.claimNowSame}
      </p>
      {now && <Link to={`/graph/${nodeId}`}>{t.openCurrentClaim}</Link>}
    </main>
  );
}
