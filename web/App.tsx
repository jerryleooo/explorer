import { useEffect, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from "react-router";
import { resolveCaptureLink, resolveLanding, type CaptureLinkTarget } from "../src/capture/landing";
import { ApiError, api } from "./api";
import { parseViewState } from "../src/domain/viewState";
import { useLang } from "./conversation/i18n";
import { useMessages } from "./messages";
import { AuthorizePage } from "./connect/AuthorizePage";
import { isAuthorizePath } from "./connect/authorize";
import { DemoBanner } from "./components/FirstRun";
import { GraphPage } from "./pages/GraphPage";
import { ListPage } from "./list/ListPage";
import { HomePage } from "./pages/HomePage";
import { DataPage } from "./interchange/DataPage";
import { ClaimAtRevisionPage } from "./pages/ClaimAtRevisionPage";
import { SourcePage } from "./pages/SourcePage";
import { Shell } from "./shell/Shell";
import { ShellProvider } from "./shell/ShellContext";
import { TopBar } from "./shell/TopBar";
import { StoreProvider, useStore } from "./store";

/**
 * The tree is NOT remounted on a language change (that would drop unsaved edits and capture input). Label maps and formatters read
 * the active language at call time, so the root subscribing here re-renders everything below it in place; memoised values that
 * bake in text depend on `useMessages()`.
 */
export function App() {
  useLang();
  return <AppRoot />;
}

function AppRoot() {
  // #110 §8.1: the approval page stands alone, without the store, the top bar or the map shell, and nothing redirects away from it.
  if (isAuthorizePath(window.location.pathname)) return <AuthorizePage />;
  return (
    <StoreProvider>
      <BrowserRouter>
        <ShellProvider>
          <div className="app">
            <TopBar />
            <DemoBanner />
            <Notice />
            <Routes>
              <Route path="/" element={<Landing />} />
              <Route path="/data" element={<DataPage />} />
              <Route element={<Shell />}>
                <Route path="/list" element={<ListPage />} />
                <Route path="/map" element={<GraphPage />} />
                <Route path="/map/:domain" element={<GraphPage />} />
                <Route path="/graph/:nodeId" element={<GraphPage />} />
              </Route>
              <Route path="/proposals/:proposalId" element={<ProposalRedirect />} />
              <Route path="/sources/:sourceId" element={<SourcePage />} />
              <Route path="/claims/:nodeId/at/:seq" element={<ClaimAtRevisionPage />} />
            </Routes>
          </div>
        </ShellProvider>
      </BrowserRouter>
    </StoreProvider>
  );
}

/**
 * `/?intent=capture` is the deep link #42's `verificationUri` uses, and its job is the code box (#95 E2). It waits for the graph,
 * then goes to Home with router state `{ focus: "agent-code" }` (`replace`, so Back does not loop); Home focuses the code box,
 * or **Upload a capture file** when agent capture is off. A failed graph load resolves the same way: Home shows the error with
 * Retry and still renders the code box, because approving a device request needs no graph. The state lives in router state, not
 * in the URL, so no view-state key is added. With at least one node it goes to `/map?intent=capture` and Capture opens on From an agent (#61 S4).
 */
function Landing() {
  const m = useMessages();
  const location = useLocation();
  const { graph, graphError } = useStore();
  const captureId = new URLSearchParams(location.search).get("capture");
  const resolution = resolveLanding({ intent: parseViewState(location.search).intent, graphLoaded: Boolean(graph), graphError, nodeCount: graph?.nodes.length ?? 0, captureId });
  if (resolution === "capture-lookup") return <CaptureLookup captureId={captureId!} nodeCount={graph?.nodes.length ?? 0} loaded={Boolean(graph)} />;
  if (resolution === "loading") return <main className="page"><p className="muted">{m.loading}</p></main>;
  if (resolution === "map-capture-agent") return <Navigate to="/map?intent=capture" state={{ captureTab: "agent", focus: "agent-code" }} replace />;
  if (resolution === "home-focus-code") return <Navigate to="/" state={{ focus: "agent-code" }} replace />;
  return <HomePage />;
}

/** #110 B3: `/?intent=capture&capture=<id>` opens that capture's Graph Diff when it is ready (spec §8). Fails soft to the plain capture landing. */
function CaptureLookup({ captureId, nodeCount, loaded }: { captureId: string; nodeCount: number; loaded: boolean }) {
  const m = useMessages();
  const { setNotice } = useStore();
  const [target, setTarget] = useState<CaptureLinkTarget | "not-found" | "failed" | null>(null);
  useEffect(() => {
    let live = true;
    api
      .capture(captureId)
      .then(({ capture }) => live && setTarget(resolveCaptureLink(capture, nodeCount)))
      .catch((e) => live && setTarget(e instanceof ApiError && e.status === 404 ? "not-found" : "failed"));
    return () => {
      live = false;
    };
    // The lookup is by id; the node count only picks between two landings once the capture is known.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [captureId]);
  useEffect(() => {
    if (target === "not-found") setNotice(m.captureLinkNotFound);
    else if (target === "failed") setNotice(m.captureLinkFailed);
  }, [target]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!target) return <main className="page"><p className="muted">{m.loading}</p></main>;
  if (target === "not-found" || target === "failed")
    return loaded && nodeCount > 0 ? <Navigate to="/map?intent=capture" state={{ captureTab: "agent", focus: "agent-code" }} replace /> : <Navigate to="/" state={{ focus: "agent-code" }} replace />;
  if (target.kind === "diff") return <Navigate to={`/map?view=diff&compare=input:${target.proposalId}&layer=all&mode=diff`} replace />;
  if (target.kind === "map") return <Navigate to="/map" replace />;
  if (target.kind === "recent") return <Navigate to="/map?intent=capture" state={{ captureTab: "agent", highlightCapture: target.captureId }} replace />;
  return <Navigate to="/" state={{ highlightCapture: target.captureId }} replace />;
}

function ProposalRedirect() {
  const { proposalId } = useParams();
  return <Navigate to={`/map?view=diff&compare=input:${proposalId ?? ""}&layer=all&mode=diff`} replace />;
}

function Notice() {
  const { notice, setNotice } = useStore();
  const m = useMessages();
  if (!notice) return null;
  return (
    <div className="notice" role="status">
      <span>{notice}</span>
      <button className="btn ghost small" onClick={() => setNotice(null)}>
        {m.dismiss}
      </button>
    </div>
  );
}
