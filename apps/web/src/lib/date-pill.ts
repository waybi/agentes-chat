/** How long the floating date stays once scrolling stops. */
export const DATE_PILL_IDLE_MS = 1200;

/**
 * The day of what is at the top of a scrolled list: the last day divider (`[data-day]`) at or above the list's top
 * edge. Null above the first one, where the conversation starts with its greeting and cards, which have no day (a date
 * there would float over them), and with none.
 */
export function dayAtTop(list: HTMLElement): string | null {
  const edge = list.getBoundingClientRect().top;
  let day: string | null = null;
  // Walk direct children instead of querySelectorAll("[data-day]") across 10k+ message descendant nodes per scroll frame.
  for (let child = list.firstElementChild; child; child = child.nextElementSibling) {
    if (!(child instanceof HTMLElement)) continue;
    const d = child.dataset.day;
    if (d === undefined) continue;
    if (child.getBoundingClientRect().top > edge + 1) return day;
    day = d || day;
  }
  return day;
}
