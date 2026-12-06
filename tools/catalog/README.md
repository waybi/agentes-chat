# The catalog

Every part of the kit and every screen of the web app, in each of its states, as a story: one place to see the
interface, and the pictures CI compares on every pull request that touches it.

It is a Storybook (React and Vite). It is not a workspace of the monorepo: it has its own `bun.lock`, so the app's
install and build never pay for it.

## Where things are

| What | Where |
| --- | --- |
| Storybook's settings | `tools/catalog/.storybook` |
| Kit stories | `packages/ui/stories/<Component>.stories.tsx`, title `Kit/<Group>/<Name>` |
| Screen stories | `apps/web/stories/<area>/<Screen>.stories.tsx`, title `Web/<Area>/<Screen>` |
| The harness screens mount in | `apps/web/stories/app.tsx` (`screen()`), `apps/web/stories/english.ts` |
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

## A screen story

```tsx
import type { Meta, StoryObj } from "@storybook/react-vite";
import { ENG_ID, ORG_ID, screen } from "../app";

const meta = {
  title: "Web/Chat/Channel",
  parameters: { covers: { route: "/org/$orgId/c/$channelId", files: ["pages/ChannelPage.tsx"] } },
} satisfies Meta;
export default meta;

export const Messages: StoryObj = screen(`/org/${ORG_ID}/c/${ENG_ID}`);
```

`screen(path, { state, prepare, play, locale, notice })` mounts the real router at `path` on the tests' fake server
(`apps/web/test/fake-api.ts`), signed in as the made-up workspace's owner, with a fresh fake server for every story
and the browser's local and session storage cleared (Storybook's own keys stay). The clock is frozen and randomness is
seeded, so the same story gives the same picture.

- `state` changes the fake workspace before the app starts (an empty channel, a member without a permission, a failed
  run). `prepare` talks to the fake server once it exists. `play` runs once the app has settled: click to open a
  dialog or a menu, and end on a `findBy…`. The harness waits for the app to settle again after it.
- The fake workspace's sample text is Portuguese. `english.ts` holds its English, applied by the harness to the seeded
  state and to every answer of the fake server. Sample text you add goes there too, never as Portuguese in a picture.
- `covers` names the route (as in `apps/web/src/routeTree.gen.ts`) and the files whose dialogs, menus and sheets the
  story really opens. Coverage reads it, and fails on a route or a file that does not exist.
- A story that lands on the app's crash or not-found screen fails, unless it is the story of that screen
  (`notice: true`).
- LOOK at the picture before you call a story done: the screen and the state its name says, in English, nothing blank.
  A story that renders the wrong thing is as broken as one that throws.

To picture one area while you write its stories, start the workflow by hand with a glob over titles:

```
gh workflow run catalog.yml --ref <your branch> -f only='Web/Settings/**'
```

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

Nothing here blocks a merge. The Catalog check fails when an install does not match its lockfile, the catalog does
not build or type-check, a story file is missing from its index, a story's `covers` names a route or a file that does
not exist, a picture script crashes or its tests fail, a quarter of the stories could not be pictured, main's pictures
to compare with could not be fetched, or the pull request has a broken story: in a story file it touched, or a story
that main pictures whole (the pull request broke it, often by renaming a word its `play` looks for). A changed picture
never fails it. When a part's props or a screen's words change, fix their stories in the same pull request: the
check's log names the story and the error.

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
