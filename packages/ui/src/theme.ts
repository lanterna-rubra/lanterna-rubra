/** Light, dark, or whatever the system says. The choice is kept in this browser and nowhere else. */
import { createSignal } from "solid-js";

export type Theme = "system" | "light" | "dark";

const KEY = "lr-theme";

const stored = (): Theme => {
  try {
    const value = window.localStorage.getItem(KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    // A browser that keeps nothing: the system's appearance, every time.
    return "system";
  }
};

const apply = (value: Theme) => {
  if (value === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = value;
};

const [theme, setCurrent] = createSignal<Theme>(stored());
export { theme };
apply(stored());

export function setTheme(value: Theme): void {
  setCurrent(value);
  apply(value);
  try {
    if (value === "system") window.localStorage.removeItem(KEY);
    else window.localStorage.setItem(KEY, value);
  } catch {
    // Kept for this visit only.
  }
}
