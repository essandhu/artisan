"use client";

import { buttonClass } from "./button.ts";
import { Icon } from "./icon.tsx";

export function ThemeButton() {
  return (
    <button
      type="button"
      className={buttonClass("quiet")}
      aria-label="Switch between dark and light"
      onClick={() => {
        const root = document.documentElement;
        const theme = root.dataset.theme === "light" ? "dark" : "light";
        root.dataset.theme = theme;
        // A cookie, so that the server already sends the page in the right colors.
        document.cookie = `theme=${theme}; path=/; max-age=31536000; samesite=lax`;
      }}
    >
      <Icon name="theme" />
    </button>
  );
}
