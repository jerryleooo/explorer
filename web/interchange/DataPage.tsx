import { useMessages } from "../messages";
import { ExportSection } from "./ExportSection";
import { ImportSection } from "./ImportSection";
import { RestoreSection } from "./RestoreSection";

/** Import & export of the whole map (#16). Restore writes a whole archive into an empty workspace. */
export function DataPage() {
  const m = useMessages();
  return (
    <main className="page data-page">
      <h1>{m.ixTitle}</h1>
      <ImportSection />
      <ExportSection />
      <RestoreSection />
    </main>
  );
}
