# The catalog

Every part of the kit in each of its states, as a story: one place to see the interface, and the pictures CI compares
on every pull request that touches it.

It is a Storybook (React and Vite). It is not a workspace of the monorepo: it has its own `bun.lock`, so the app's
install and build never pay for it.

## Where things are

| What | Where |
| --- | --- |
| Storybook's settings | `tools/catalog/.storybook` |
| Kit stories | `packages/ui/stories/<Component>.stories.tsx`, title `Kit/<Group>/<Name>` |
| Picture, compare, coverage, seal, report | `scripts/catalog/*.ts` (each file starts with its usage) |
| Web and phone twins | `scripts/catalog/parity.ts`, `scripts/catalog/twins.json` |
| CI | `.github/workflows/catalog.yml`, `.github/workflows/catalog-decisions.yml` |

Stories live outside `src/`, so no app build, test or boundary check sees them.

## Commands

```
bun install && (cd tools/catalog && bun install)   # once
bun run catalog:dev                                # the catalog in a browser, live
bun run catalog:build                              # the static site, into tools/catalog/dist
(cd tools/catalog && bun run typecheck:stories)    # what CI runs first
bun run check:catalog                              # what has no story yet, into catalog-out/coverage.json
```

CI builds the catalog and takes the pictures on every pull request that touches the kit, the web app, the phone app,
the tokens, the translations or a dependency. You never need to build it to open a pull request.

## A kit story

```tsx
import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Button } from "../src/components/Button";

const meta = {
  title: "Kit/Actions/Button",
  component: Button,
  args: { children: "Save changes", onClick: fn() },
} satisfies Meta<typeof Button>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Primary: Story = {};
export const Loading: Story = { args: { loading: true } };
```

- One story per state: the picture is the state. No `useState`. A controlled part gets a fixed `value` and `fn()`.
- Required props go in `meta.args`. Import the part by its relative path, never from `@agenteschat/ui`.
- A part with sub-parts names them in `subcomponents`: that is how coverage knows they have a story.
- Something that opens (a select, a menu, a hint): open it by its prop, or in `play`, and end `play` on a `findBy…`,
  so the picture is taken once it is open. Portals are queried from `document.body`.
- A part that takes its size from its parent gets a parent with the size the app gives it. With none it is 0 px tall
  and its picture is blank.
- Made-up names only, a fixed clock, no network. Art drawn on a canvas is seeded: the same face every time.
- Words that can run long: tag the story `long-text` and it is also pictured in German on a phone.
- A state that draws nothing on purpose (a closed palette, an empty list): tag the story `renders-nothing`.

## The pictures

`scripts/catalog/capture.ts` opens every story in a pinned Chrome in four modes: light and dark, 1280 wide and 390
wide (plus German at 390 for `long-text`). Each is pictured twice. Two equal pictures give the story's hash for that
mode. Two that still differ after one retry mark it `unstable`. A story that throws is `broken`. A picture of one flat colour is
`blank`. None of these fails the run on its own: the run's summary lists them.

A picture on a plain page is trimmed to what is drawn, with 24 px of page around it. A story that shows a whole
window marks any element with `data-whole-window` and is pictured as the window shows it.

`scripts/catalog/compare.ts` compares the hashes with main's run for the commit the pull request sits on
(`scripts/catalog/base.ts` finds it), and the summary names that commit. A pull request says what it meant to change
with one line in its description:

```
Pictures: Kit/Actions/Button, Kit/Forms/*
```

Patterns go over story titles and ids, separated by commas. A `*` stands for anything, slashes included.
`Pictures: none` says no picture should change. The summary then lists what changed, what the author listed and what
they did not. With that line (or the repository variable `PICTURES_COMMENTS` set to `on`) a pull request from one of
this repository's own branches also gets the status `Pictures` and one comment, edited in place on each push. Editing
the line in the description is read without a new push.

Nothing here blocks a merge. The Catalog check fails only when an install does not match its lockfile, the catalog
does not build or type-check, a story file is missing from its index, a picture script crashes or its tests fail, or a
story file the pull request touched has a broken story. When a part's props change, fix its stories in the same pull
request: the check's log names the story and the error.

## Pictures stay private

Pictures never leave CI as they are. Four jobs each picture a quarter of the stories. The run uploads text (story
ids, hashes, counts): the whole run's as the artifact `picture-manifest`, and each quarter's as `shard-1` to `shard-4`
(its two takes' manifests and the main runs it compared with). The pictures go sealed with
`scripts/catalog/pictures-public.pem` as `pictures-sealed-1` to `pictures-sealed-4`, one per quarter. On a pull request
only the pictures that changed or were added are sealed, so a quarter with none has no such file, and a run with no
changed picture has none at all (the download then says no artifact matches). Only the holder of the private key opens
them:

```
gh run download <run id> -R agentes-chat/agentes-chat -p 'pictures-sealed-*'
for f in pictures-sealed-*/pictures.sealed; do
  bun scripts/catalog/seal.ts open --in "$f" --out pictures --key <private key>
done
```

When the repository variable `PICTURES_URL` names a review site, runs of this repository's own branches also send the
pictures there (`scripts/catalog/report.ts`), and what a reviewer decides comes back to the pull request
(`scripts/catalog/decisions.ts`). A quarter whose pictures did not reach the site says so in the summary, and the run
is still compared. Forks get the summary and the sealed pictures only.

## Coverage and twins

`scripts/catalog/coverage.ts` lists what exists in code with no story: kit components, the web app's routes, and its
files that open a dialog, a menu, a popover or a sheet. The run's summary prints the three counts.

`scripts/catalog/parity.ts` knows which components the phone app re-implements from the web (`twins.json` holds the
pairs a shared name cannot find). A pull request that changes one side of a twin is told so. A line `Phone: <why>` or
`Web: <why>` in its description answers it.
