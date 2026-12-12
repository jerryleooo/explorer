import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from "react-router";
import { parseViewState, serializeViewState } from "../src/domain/viewState";
import { useLang } from "./conversation/i18n";
import { useMessages } from "./messages";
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

/** `/?intent=capture` is the deep link #42 uses; it opens Capture on the map. Plain `/` stays Home (D1 is decided in S6). */
function Landing() {
  const location = useLocation();
  if (parseViewState(location.search).intent === "capture") {
    return <Navigate to={{ pathname: "/map", search: serializeViewState({ view: "map", intent: "capture" }) }} replace />;
  }
  return <HomePage />;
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
