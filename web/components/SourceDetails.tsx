import type { Source } from "../../src/domain/types";

/** A web link only: the URL is stored as typed and never fetched, so anything else is shown as plain text. */
function safeHref(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Author, publisher, link and date of a source, as `<dt>/<dd>` rows. Renders nothing when none are set. */
export function SourceDetailRows({ source }: { source: Pick<Source, "author" | "publisher" | "originalUrl" | "publishedAt"> }) {
  const href = source.originalUrl ? safeHref(source.originalUrl) : null;
  return (
    <>
      {source.author && (
        <>
          <dt>Author</dt>
          <dd>{source.author}</dd>
        </>
      )}
      {source.publisher && (
        <>
          <dt>Publisher</dt>
          <dd>{source.publisher}</dd>
        </>
      )}
      {source.originalUrl && (
        <>
          <dt>Link</dt>
          <dd className="truncate">
            {href ? (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {source.originalUrl}
              </a>
            ) : (
              source.originalUrl
            )}
          </dd>
        </>
      )}
      {source.publishedAt && (
        <>
          <dt>Published</dt>
          <dd>{source.publishedAt}</dd>
        </>
      )}
    </>
  );
}
