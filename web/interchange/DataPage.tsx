import { ExportSection } from "./ExportSection";

/** Import & export of the whole map (#16). Import and restore join this page in later slices. */
export function DataPage() {
  return (
    <main className="page data-page">
      <h1>Import &amp; export</h1>
      <ExportSection />
    </main>
  );
}
