import { currentLang, useLang } from "./conversation/i18n";
import { CATALOGUES, type Messages } from "./messageCatalogue";

export type { Messages };

/** For code outside React (formatters); components should prefer `useMessages`. */
export const getMessages = (): Messages => CATALOGUES[currentLang()];

/** App messages for the current language; re-renders when the language changes. */
export function useMessages(): Messages {
  const [lang] = useLang();
  return CATALOGUES[lang];
}
