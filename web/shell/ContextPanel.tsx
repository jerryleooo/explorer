import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ConversationPanel } from "../conversation/ConversationPanel";
import { useLocation, useNavigate } from "react-router";
import { CapturePanel } from "../components/CapturePanel";
import { focusCaptureTarget } from "../focusTarget";
import { serializeViewState } from "../../src/domain/viewState";
import { useViewState } from "../diff/useViewState";
import { useMessages } from "../messages";
import { useShell } from "./ShellContext";
import { PANEL_MAX, PANEL_MIN } from "./shellState";
import { useOverlay } from "./useOverlay";

/**
 * §3.1 Context panel: ONE right-side region, closed by default, holding exactly one of Node or Capture.
 *
 * The conversation composer is mounted here, once, for the whole life of the shell route (P6). Closing the panel or
 * changing intent hides it (`hidden` + `inert`); it is never unmounted, so a draft, an attachment or a turn in flight
 * survives, and a remount can never resubmit a turn.
 */
export function ContextPanel() {
  const shell = useShell();
  const m = useMessages();
  const [, update] = useViewState();
  const navigate = useNavigate();
  const ref = useRef<HTMLElement>(null);
  const { content, panelOpen, mode, surface } = shell;
  // Docked from 1280 px beside the map or the Diff workspace; an overlay below that and always over the List, whose
  // own panes keep their width.
  const overlay = panelOpen && (mode !== "docked" || surface === "list");
  // An overlay in Review starts below the comparison and review bars, so it never covers a decision control.
  const [overlayTop, setOverlayTop] = useState(0);
  useLayoutEffect(() => {
    if (!overlay || surface !== "diff") {
      setOverlayTop(0);
      return;
    }
    const measure = () => {
      const bar = document.querySelector<HTMLElement>(".workspace.diff-workspace > .toolbar");
      const host = ref.current?.parentElement;
      setOverlayTop(bar && host ? Math.max(0, bar.getBoundingClientRect().bottom - host.getBoundingClientRect().top) : 0);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [overlay, surface]);
  const close = () => (content === "capture" ? shell.closeCapture() : shell.closeNodePanel());
  useOverlay(ref, overlay, close);

  // Capture has two tabs (§7). Paste / upload is the composer, mounted once and only hidden; From an agent is mounted on first
  // use and then kept, so a half-typed code survives a tab switch.
  const location = useLocation();
  const [tab, setTab] = useState<"paste" | "agent">("paste");
  const [agentSeen, setAgentSeen] = useState(false);
  const request = (location.state as { captureTab?: string; focus?: string; highlightCapture?: string } | null) ?? null;
  const wantsAgent = content === "capture" && request?.captureTab === "agent";
  const chooseTab = (next: "paste" | "agent") => {
    setTab(next);
    if (next === "agent") setAgentSeen(true);
  };
  // Tabs pattern: arrow keys move between tabs, and only the selected tab is in the tab order.
  const onTabKey = (e: ReactKeyboardEvent) => {
    const order = ["paste", "agent"] as const;
    const at = order.indexOf(tab);
    let next: (typeof order)[number] | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") next = order[(at + 1) % order.length] ?? null;
    else if (e.key === "Home") next = order[0] ?? null;
    else if (e.key === "End") next = order[order.length - 1] ?? null;
    if (!next) return;
    e.preventDefault();
    chooseTab(next);
    document.getElementById(`capture-tab-${next}`)?.focus();
  };

  // Opening Capture puts the cursor in the composer, unless the deep link asked for the agent tab (then the code box, below).
  // With the agent tab already showing, the composer is inert: focus the tab's own target instead of losing focus.
  useEffect(() => {
    if (content !== "capture" || wantsAgent) return;
    if (tab === "agent") focusCaptureTarget(ref.current ?? document);
    else document.getElementById("convo-text")?.focus({ preventScroll: true });
    // Only when Capture opens; switching tabs by hand keeps focus on the tab button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, wantsAgent]);

  // `Landing` hands over { captureTab: "agent", focus: "agent-code" } (#95 E2). Open the tab, focus the code box (or Upload a
  // capture file when agent capture is off, else nothing), then consume the request so a reload shows the plain panel.
  useEffect(() => {
    if (!wantsAgent) return;
    chooseTab("agent");
    const frame = requestAnimationFrame(() => {
      focusCaptureTarget(ref.current ?? document);
      navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: request?.highlightCapture ? { highlightCapture: request.highlightCapture } : null });
    });
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsAgent]);

  const startResize = (e: ReactPointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = shell.panelWidth;
    const move = (ev: PointerEvent) => shell.setPanelWidth(startW + (startX - ev.clientX));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const onResizeKey = (e: ReactKeyboardEvent) => {
    if (e.key === "ArrowLeft") shell.setPanelWidth(shell.panelWidth + 20);
    else if (e.key === "ArrowRight") shell.setPanelWidth(shell.panelWidth - 20);
    else return;
    e.preventDefault();
  };

  const title = content === "capture" ? m.panelCapture : m.panelDetails;
  const docked = panelOpen && !overlay;
  return (
    <section
      ref={ref}
      className={`shell-panel${docked ? " docked" : ""}${overlay ? " overlay" : ""}${mode === "mobile" ? " mobile" : ""}`}
      data-shell="context-panel"
      data-content={content}
      hidden={!panelOpen}
      // Hidden panels keep their React state but are out of the tab order and the accessibility tree.
      inert={!panelOpen}
      role={overlay ? "dialog" : "region"}
      aria-modal={overlay ? "true" : undefined}
      aria-label={title}
      tabIndex={-1}
      style={docked ? { width: shell.panelWidth } : overlay && overlayTop > 0 ? { top: overlayTop } : undefined}
      onKeyDown={(e) => {
        if (!overlay && e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          close();
        }
      }}
    >
      {docked && (
        <div
          className="shell-panel-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label={m.resizePanel}
          aria-valuemin={PANEL_MIN}
          aria-valuemax={PANEL_MAX}
          aria-valuenow={shell.panelWidth}
          tabIndex={0}
          onPointerDown={startResize}
          onKeyDown={onResizeKey}
        />
      )}
      <header className="shell-panel-head">
        <strong>{title}</strong>
        <button type="button" className="btn ghost small" onClick={close} aria-label={mode === "mobile" ? m.backToMapAria : m.closePanel(title)} data-testid="panel-close">
          {mode === "mobile" ? m.backToMap : "×"}
        </button>
      </header>
      <div className="shell-panel-pane" hidden={content !== "capture"} inert={content !== "capture"} data-testid="capture-pane">
        <div className="capture-tabs" role="tablist" aria-label={m.captureTabsAria}>
          {(["paste", "agent"] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`capture-tab-${id}`}
              aria-selected={tab === id}
              aria-controls={`capture-tabpanel-${id}`}
              tabIndex={tab === id ? 0 : -1}
              onKeyDown={onTabKey}
              className={`btn ghost small${tab === id ? " active" : ""}`}
              onClick={() => chooseTab(id)}
            >
              {id === "paste" ? m.captureTabPaste : m.captureTabAgent}
            </button>
          ))}
        </div>
        <div id="capture-tabpanel-paste" role="tabpanel" aria-labelledby="capture-tab-paste" hidden={tab !== "paste"} inert={tab !== "paste"} className="capture-tabpanel">
        <ConversationPanel
          contextCandidate={shell.contextCandidate}
          onReview={(id) => {
            // "Draft ready — Review" opens that input. The panel stays open beside it (§4.1: `intent` never switches
            // the view), except on a phone where it would cover the whole review.
            const open = {
              view: "diff" as const,
              compare: `input:${id}`,
              from: undefined,
              to: undefined,
              layer: surface === "diff" ? undefined : ("all" as const),
              mode: surface === "diff" ? undefined : ("diff" as const),
              part: undefined,
              segment: undefined,
              change: undefined,
              op: undefined,
              sel: undefined,
              intent: mode === "mobile" ? undefined : ("capture" as const),
            };
            const startRun = shell.startRun();
            if (!startRun) {
              // The List has no map: the review lives on /map, so go there (a query on /list would still render the List).
              if (shell.surface === "list") navigate({ pathname: "/map", search: serializeViewState(open) });
              else update(open);
              return;
            }
            // Same entry Graph Diff's own "open" uses: snapshot the camera first, so Back to Context restores this view.
            update({ ...open, ctx: startRun() });
          }}
        />
        </div>
        {(agentSeen || tab === "agent") && (
          <div id="capture-tabpanel-agent" role="tabpanel" aria-labelledby="capture-tab-agent" hidden={tab !== "agent"} inert={tab !== "agent"} className="capture-tabpanel" data-testid="capture-agent-tab">
            <CapturePanel />
          </div>
        )}
      </div>
      <div className="shell-panel-pane" hidden={content !== "node"} inert={content !== "node"} ref={shell.setNodeSlot} data-testid="node-pane" />
    </section>
  );
}
