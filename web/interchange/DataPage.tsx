import { ExportSection } from "./ExportSection";
import { ImportSection } from "./ImportSection";
import { RestoreSection } from "./RestoreSection";

/** Import & export of the whole map (#16). Restore writes a whole archive into an empty workspace. */
export function DataPage() {
  return (
    <main className="page data-page">
      <h1>Import &amp; export</h1>
      <ImportSection />
      <ExportSection />
      <RestoreSection />
    </main>
  );
}
