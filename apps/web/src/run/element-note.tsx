import type { PreviewElement } from "@artisan/core";

import styles from "./element-note.module.css";
import { nameElement, placeElement } from "./words.ts";

/** What a comment on the preview is about, in the words of the app's own page. */
export function ElementNote({ element }: { element: PreviewElement }) {
  const place = placeElement(element);
  return (
    <p className={styles.note}>
      On {nameElement(element)}
      {place !== null && <code>{place}</code>}
    </p>
  );
}
