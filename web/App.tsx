import { BrowserRouter, Link, Navigate, Route, Routes, useParams } from "react-router";
import { DemoBanner } from "./components/FirstRun";
import { SearchBox } from "./components/SearchBox";
import { SessionControl } from "./components/SessionControl";
import { GraphPage } from "./pages/GraphPage";
import { ListPage } from "./list/ListPage";
import { HomePage } from "./pages/HomePage";
import { DataPage } from "./interchange/DataPage";
import { ClaimAtRevisionPage } from "./pages/ClaimAtRevisionPage";
import { SourcePage } from "./pages/SourcePage";
import { StoreProvider, useStore } from "./store";

export function App() {
  return (
    <StoreProvider>
      <BrowserRouter>
        <div className="app">
          <header className="topbar">
            <Link to="/" className="brand">
              <span className="brand-mark" aria-hidden>◇</span> Explorer
            </Link>
            <Link to="/map" className="btn ghost small">
              Map
            </Link>
            <Link to="/list" className="btn ghost small">
              List
            </Link>
            <SearchBox />
            <div className="topbar-right">
              <SessionControl />
              <Link className="btn ghost" to="/data">
                Import / Export
              </Link>
            </div>
          </header>
          <DemoBanner />
          <Notice />
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/list" element={<ListPage />} />
            <Route path="/data" element={<DataPage />} />
            <Route path="/map" element={<GraphPage />} />
            <Route path="/map/:domain" element={<GraphPage />} />
            <Route path="/graph/:nodeId" element={<GraphPage />} />
            <Route path="/proposals/:proposalId" element={<ProposalRedirect />} />
            <Route path="/sources/:sourceId" element={<SourcePage />} />
            <Route path="/claims/:nodeId/at/:seq" element={<ClaimAtRevisionPage />} />
          </Routes>
        </div>
      </BrowserRouter>
    </StoreProvider>
  );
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
