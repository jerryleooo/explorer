import { ExportSection } from "./ExportSection";
import { ImportSection } from "./ImportSection";

/** Import & export of the whole map (#16). Restore into an empty workspace joins this page in the next slice. */
export function DataPage() {
  return (
    <main className="page data-page">
      <h1>Import &amp; export</h1>
      <ImportSection />
      <ExportSection />
    </main>
  );
}
