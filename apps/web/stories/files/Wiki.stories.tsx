import { wikiSlug } from "@agenteschat/client/lib/wiki";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { ORG_ID } from "../../test/fake-api";
import { dialogOpen, press } from "../plays";
import { filesScreen as screen } from "./page";

const meta = {
  title: "Web/Files/Wiki",
  parameters: {
    covers: {
      route: "/org/$orgId/wiki",
      files: [
        "pages/WikiPage.tsx",
        "components/wiki/WikiReader.tsx",
        "components/wiki/WikiImport.tsx",
        "components/WikiGraph.tsx",
        "components/WikiEditor.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const wiki = `/org/${ORG_ID}/wiki`;
const page = () => within(document.body);

/** The wiki's home: the page tree and what was edited lately. */
export const Home: StoryObj = screen(wiki, {});

/** No pages yet: the suggested structure. */
export const Empty: StoryObj = screen(wiki, {
  prepare: (api) => {
    api.wiki.tree = async () => [];
  },
});

/** A page, with its outline and the pages that mention it. */
export const Article: StoryObj = screen(`${wiki}/overview`, {});

/** A page opened for editing. */
export const Editing: StoryObj = screen(`${wiki}/overview`, {
  play: async () => {
    await press(/^Edit/);
    await page().findAllByRole("textbox", { name: "Title" }, { timeout: 5000 });
  },
});

/** A link to a page nobody wrote yet. */
export const MissingPage: StoryObj = screen(`${wiki}/not-written-yet`, {});

/** The graph of linked pages. */
export const Graph: StoryObj = screen(wiki, {
  play: async () => {
    await press(/^(Graph|See the graph)/);
    await page().findByRole("img", { name: /Graph with/ }, { timeout: 5000 });
  },
});

/** A search that finds no page. */
export const NoMatch: StoryObj = screen(wiki, {
  play: async () => {
    // On a narrow screen the search sits in the pages drawer, opened by a button shown only there.
    const drawer = document.querySelector<HTMLElement>(".wiki__navbtn");
    if (drawer?.getClientRects().length) {
      await userEvent.click(drawer);
      await expect(document.querySelector(".wiki-nav")).toHaveAttribute("data-open");
    }
    const [search] = await page()
      .findAllByRole("searchbox", { name: "Search pages" }, { timeout: 5000 })
      .catch(() => page().findAllByPlaceholderText("Search pages"));
    await userEvent.type(search as HTMLElement, "zzzz-nothing");
    await expect(await page().findByText("No page with that name.", {}, { timeout: 5000 })).toBeVisible();
  },
});

/** New page: the editor, its title still to write. */
export const NewPage: StoryObj = screen(wiki, {
  play: async () => {
    await press(/^New page/);
    await page().findAllByRole("textbox", { name: "Title" }, { timeout: 5000 });
  },
});

/** New page asked by a link to a page that does not exist (`?new=`): the editor with its title filled in. */
export const NewPageFromLink: StoryObj = screen(`${wiki}?new=Release%20checklist`, {
  play: async () => {
    await page().findByDisplayValue("Release checklist", {}, { timeout: 5000 });
  },
});

/** The trash, with a page deleted earlier. */
export const Trash: StoryObj = screen(wiki, {
  prepare: async (api) => {
    const old = await api.wiki.create(ORG_ID, {
      title: "Old onboarding",
      folder: "",
      tags: [],
      body: "# Old onboarding\n\nReplaced by [[Onboarding]].",
    });
    await api.wiki.remove(ORG_ID, old.slug);
  },
  play: async () => {
    await press(/Trash/);
    await expect((await page().findAllByText(/Trash/, {}, { timeout: 5000 }))[0]).toBeVisible();
  },
});

/** Import: Obsidian vaults and GitHub notes. */
export const Import: StoryObj = screen(wiki, {
  play: async () => {
    await press(/Import/);
    await dialogOpen();
  },
});

const LONG_TITLE =
  "How every squad runs the quarterly planning, retrospectives and incident reviews across all time zones";

/** A page whose title does not fit. */
export const LongTitle: StoryObj = {
  ...screen(`${wiki}/${wikiSlug(LONG_TITLE)}`, {
    prepare: async (api) => {
      await api.wiki.create(ORG_ID, {
        title: LONG_TITLE,
        folder: "",
        tags: ["planning", "process", "a-very-long-tag-name-that-does-not-break"],
        body: "# Planning\n\nA paragraph with an unbreakable string: https://example.com/a/very/long/path/that/keeps/going/and/going/without/any/space/to/wrap/on.",
      });
    },
  }),
  tags: ["long-text"],
};
