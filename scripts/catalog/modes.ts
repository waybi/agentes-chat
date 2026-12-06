/**
 * The ways every story is pictured: each theme on a desktop and on a phone. A story tagged `long-text` is also pictured
 * in German on a phone, the language whose words run longest.
 */
export type Mode = {
  id: string;
  theme: "light" | "dark";
  width: number;
  height: number;
  scale: number;
  touch: boolean;
  locale: string;
};

const desktop = { width: 1280, height: 800, scale: 1, touch: false, locale: "en" } as const;
const phone = { width: 390, height: 844, scale: 2, touch: true, locale: "en" } as const;

export const MODES: Mode[] = [
  { id: "light-1280", theme: "light", ...desktop },
  { id: "dark-1280", theme: "dark", ...desktop },
  { id: "light-390", theme: "light", ...phone },
  { id: "dark-390", theme: "dark", ...phone },
];

export const LONG_TEXT: Mode = { id: "de-390", theme: "light", ...phone, locale: "de" };

export const modesFor = (tags: string[]) => (tags.includes("long-text") ? [...MODES, LONG_TEXT] : MODES);
