import { expect, userEvent, within } from "storybook/test";

/** Clicks the first button (or link) named `name` on the page, portals included. */
export async function press(name: string | RegExp, role: "button" | "link" | "menuitem" | "tab" = "button") {
  const [target] = await within(document.body).findAllByRole(role, { name }, { timeout: 5000 });
  await userEvent.click(target as HTMLElement);
}

/** Opens a menu from its trigger: Radix opens it from the keyboard, which a story's click reaches too. */
export async function openMenu(name: string | RegExp) {
  await press(name);
  return within.call(null, await within(document.body).findByRole("menu", {}, { timeout: 5000 }));
}

/** Waits for a dialog (named `name` when given) and checks it shows. */
export async function dialogOpen(name?: string | RegExp) {
  const dialog = await within(document.body).findByRole("dialog", name ? { name } : {}, { timeout: 5000 });
  await expect(dialog).toBeVisible();
  return dialog;
}
