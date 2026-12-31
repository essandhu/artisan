import styles from "./button.module.css";

export type ButtonLook = "outline" | "quiet" | "accent" | "danger" | "ask";

/** For a button, or a link that looks like one. */
export const buttonClass = (look: ButtonLook): string =>
  [styles.button, styles[look]].filter(Boolean).join(" ");
