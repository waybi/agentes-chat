import "../../../apps/web/src/styles.css";
import type { Preview } from "@storybook/react-vite";
import { switchTheme } from "../../../packages/ui/src/theme";

const preview: Preview = {
  parameters: { layout: "padded" },
  globalTypes: {
    theme: {
      description: "Theme",
      toolbar: { title: "Theme", icon: "mirror", items: ["light", "dark"], dynamicTitle: true },
    },
  },
  initialGlobals: { theme: "light" },
  decorators: [
    (Story, { globals }) => {
      switchTheme(globals.theme === "dark" ? "dark" : "light");
      return <Story />;
    },
  ],
};

export default preview;
