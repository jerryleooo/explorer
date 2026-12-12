import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from "react-router";
import { resolveLanding } from "../src/capture/landing";
import { parseViewState } from "../src/domain/viewState";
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

export function App() {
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
 * in the URL, so no view-state key is added. #61 S4 changes only the branch for a workspace that already has nodes.
 */
function Landing() {
  const location = useLocation();
  const { graph, graphError } = useStore();
  const resolution = resolveLanding({ intent: parseViewState(location.search).intent, graphLoaded: Boolean(graph), graphError });
  if (resolution === "loading") return <main className="page"><p className="muted">Loading…</p></main>;
  if (resolution === "home-focus-code") return <Navigate to="/" state={{ focus: "agent-code" }} replace />;
  return <HomePage />;
}

function ProposalRedirect() {
  const { proposalId } = useParams();
  return <Navigate to={`/map?view=diff&compare=input:${proposalId ?? ""}&layer=all&mode=diff`} replace />;
}

function Notice() {
  const { notice, setNotice } = useStore();
  if (!notice) return null;
  return (
    <div className="notice" role="status">
      <span>{notice}</span>
      <button className="btn ghost small" onClick={() => setNotice(null)}>
        Dismiss
      </button>
    </div>
  );
}
