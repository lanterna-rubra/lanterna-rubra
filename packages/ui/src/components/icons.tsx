/** The UI's pictures: small line drawings that say nothing a word beside them does not. */

const ICONS = {
  overview: "M4 4h6v8H4z M14 4h6v4h-6z M14 12h6v8h-6z M4 16h6v4H4z",
  repositories: "M5 19V5.5A2.5 2.5 0 0 1 7.5 3H19v13H7.5A2.5 2.5 0 0 0 5 18.5 2.5 2.5 0 0 0 7.5 21H19v-5 M9 7.5h6",
  recipes:
    "M9 3.5h6v3H9z M15 5h2.5A1.5 1.5 0 0 1 19 6.5v13a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19.5v-13A1.5 1.5 0 0 1 6.5 5H9 M9 14l2 2 4-4.5",
  findings: "M12 4.5 3 19.5h18L12 4.5z M12 10v4.5 M12 17.2v.1",
  exemptions: "M12 3.5 19.5 6v5.5c0 4.4-3 7.8-7.5 9-4.5-1.2-7.5-4.6-7.5-9V6L12 3.5z M9 12l2.2 2.2L15.2 10",
  runs: "M3 12h4l3-7.5 4 15 3-7.5h4",
  // A branch that joins the line again: a pull request.
  fixes:
    "M6.5 4a2 2 0 1 0 0 4a2 2 0 1 0 0-4z M6.5 16a2 2 0 1 0 0 4a2 2 0 1 0 0-4z M17.5 16a2 2 0 1 0 0 4a2 2 0 1 0 0-4z M6.5 8v8 M17.5 16v-5a3 3 0 0 0-3-3H11 M13.5 5.5 11 8l2.5 2.5",
  // A switch: what may be written, and whether it is on.
  remediation: "M8 7h8a5 5 0 0 1 0 10H8A5 5 0 0 1 8 7z M16 9.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5z",
  tokens: "M15.5 4a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9z M12.3 11.7 4.5 19.5 M6.5 17.5l2 2 M9.5 14.5l2 2",
  sun: "M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8z M12 2.5v2 M12 19.5v2 M2.5 12h2 M19.5 12h2 M5.3 5.3l1.4 1.4 M17.3 17.3l1.4 1.4 M5.3 18.7l1.4-1.4 M17.3 6.7l1.4-1.4",
  moon: "M20 14.2A8 8 0 1 1 9.8 4a6.4 6.4 0 0 0 10.2 10.2z",
  system: "M4 5h16v11H4z M9 20h6 M12 16v4",
  signOut: "M10 4H6.5A1.5 1.5 0 0 0 5 5.5v13A1.5 1.5 0 0 0 6.5 20H10 M15.5 8l4 4-4 4 M19.5 12H10",
  back: "M14.5 6l-6 6 6 6",
  check: "M5.5 12.5l4.2 4.2L18.5 7.8",
  cross: "M6.5 6.5l11 11 M17.5 6.5l-11 11",
  minus: "M6.5 12h11",
  pause: "M9.5 6.5v11 M14.5 6.5v11",
  bang: "M12 6v7.5 M12 17.2v.1",
  shield: "M12 4 18.5 6.3v4.9c0 3.8-2.6 6.8-6.5 7.8-3.9-1-6.5-4-6.5-7.8V6.3L12 4z",
  inbox: "M4 13.5 6.5 5h11L20 13.5V19H4v-5.5z M4 13.5h4.5l1 2.5h5l1-2.5H20",
} as const;

export type IconName = keyof typeof ICONS;

/** Always beside its meaning in words, so it is hidden from a screen reader. */
export function Icon(props: { name: IconName; class?: string; size?: number; weight?: number }) {
  return (
    <svg
      class={["icon", props.class]}
      viewBox="0 0 24 24"
      width={props.size ?? 18}
      height={props.size ?? 18}
      fill="none"
      stroke="currentColor"
      stroke-width={props.weight ?? 1.75}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[props.name]} />
    </svg>
  );
}

/** GitHub's mark, for the button that leads to GitHub's own sign-in. */
export function GitHubMark() {
  return (
    <svg class="icon" viewBox="0 0 16 16" width="18" height="18" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}
