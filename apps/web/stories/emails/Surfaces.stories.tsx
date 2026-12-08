import type { Meta } from "@storybook/react-vite";
import { email } from "./email";

const meta = {
  title: "Email/Chat surfaces",
  tags: ["long-text"],
  parameters: { layout: "fullscreen" },
} satisfies Meta;
export default meta;

export const SurfaceLinked = email("surface_linked");
export const SurfaceUnlinked = email("surface_unlinked");
export const SurfaceRequest = email("surface_request");
