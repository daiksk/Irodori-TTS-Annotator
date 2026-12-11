import { useSyncExternalStore } from "react";

/** CSS のメディアクエリーに合っているか。 */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(query);
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/** スマホ・タブレットの縦（右のパネルを下からのシートにする幅）。styles.css の @media と同じ値。 */
export const NARROW_QUERY = "(max-width: 819px)";
export const useNarrow = () => useMedia(NARROW_QUERY);
