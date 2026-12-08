# 0278. Link previews: the server reads what a page says about itself

- Status: Proposed
- Date: 2026-12-07 (amended the same day: §8, whose links are read)
- Code: `packages/engine/src/link-previews.ts` (`createLinkPreviews`, `linkPreviewKey`, `LINK_PREVIEW_LIMITS`),
  `packages/engine/src/link-preview-scope.ts` (`mayPreviewLink`),
  `apps/server/src/routes/app/link-previews.ts` (`GET /api/app/organizations/{orgId}/link-preview?url=&messageId=`),
  `packages/client/src/api/queries.ts` (`useLinkPreview`), `LinkPreview` in `packages/client/src/api/types.ts`

## Context

Agents answer with links: posts they found, articles, videos, pull requests. A bare address says little ("which of
these three was the video?") and a long one wraps across lines. Chat apps show a card under a link: the page's title,
a line of its description, its picture and its site. That card has to come from the page itself, and someone has to
read the page to get it.

If each reader's app read the page, every page would learn who reads about it and from where, the moment a message
scrolls into view, and the web app would need every site to allow it (CORS). Reading it on the server keeps that
between the server and the page, once for everyone.

## Decision

1. **The server reads, the apps ask.** `GET …/link-preview?url=&messageId=` answers `{ preview }`: `title`, `description`,
   `siteName`, `image`, `icon` (each may be null), or `preview: null` when there is nothing to show. Members only
   (403 otherwise), 120 asks a minute per person (429), `Cache-Control: private, max-age=3600`. The apps ask through
   `useLinkPreview`, kept an hour, never retried: a card that doesn't come is no error to show.
2. **Guarded like any address someone else named.** https only, no user or password in it, every hop checked by the
   outbound guard (`assertPublicHttpsUrl`, then `outboundFetch`, pinned at connect time): no private, loopback,
   link-local or metadata address, before or after a redirect. Redirects are followed by hand, at most 4, each one
   checked again; a hop to another site is fine, since the request carries nothing of the person's. An http:// hop
   ends it.
3. **Only the head, briefly.** One GET with a crawler's user agent that says what it is (the one the agents' page
   reader uses), 5 seconds for the whole preview (page, redirects and an oEmbed answer), reading stops at `</head>`
   (or the body's start) or 512 KB, decoded with the charset the headers or `<meta charset>` name. Scripts, styles
   and comments are dropped before reading tags, so a tag written inside one never counts.
4. **What it reads.** Open Graph first, then the Twitter card, then the page's `<title>` and description; the icon
   the page declares (`apple-touch-icon` first, else the largest `icon`; null when it declares none; the card shows
   the site's `/favicon.ico`, as `SiteIcon` does). When the page gives no title or no picture, its
   oEmbed answer fills only what is missing: the one the page names (`<link rel="alternate"
   type="application/json+oembed">`), or a known provider's for sites that answer a crawler with no card (TikTok,
   YouTube, Vimeo, Spotify), through the same guard and at most 64 KB. No title means no preview.
5. **Outside text stays words.** Entities decoded, characters that hide or reorder text dropped (`cleanOutside`),
   spaces collapsed, the title cut at 200 characters and the description at 300 with "…". The apps draw them as plain
   text, never as markup. Pictures and icons are kept only as absolute https addresses.
6. **Kept in memory, per process.** Up to 2,000 previews by address (without its `#fragment`), the least recently
   asked dropped first: a day for a preview, an hour for nothing to show. Concurrent asks for one address share one
   fetch. Nothing is written to the database: a preview is about a public page, not about a workspace, and losing
   them on a restart only means asking again. Each replica of the Cloud keeps its own.
7. **Pictures load from their site.** The apps load `image` and `icon` straight from the page's site, as favicons
   already are (`SiteIcon`), without a referrer on the web. Proxying them through the server would hide the reader
   from the picture's host too, at the cost of serving every picture; left for later if it is wanted.
8. **Only links no agent made up.** An address can carry what its writer read, so drawing a message never makes the
   server or an app open one an agent composed (the rule of ADR 0117 and ADR 0217). The app sends the message's id, and
   the server reads the page only when the person reads that message, the address is in it, and (`mayPreviewLink`):
   - a person typed it: in that message (`ownTyped`, ADR 0250, quoted lines and answers given on an agent's card left
     out), or before it in the same conversation (its thread, the channel's latest 50 top-level messages); or
   - the agent's run got that exact address as a `web_search` result or opened it with `web_fetch` or its browser.

   What other tools return doesn't count: an agent can write an address somewhere and read it back. It is decided when
   the card is asked for, from the run's stored steps (`data.urls` of the web tools, `data.url` of the browser's), so
   nothing is added to posting a message. No `messageId` (an app from before this) means no preview. For the same
   reason a bare address's pill shows a globe, and a table's link and the card that asks for a secret show the site's
   letter, instead of loading the site's icon. The agent's browser cards load it only for a page the browser is on or
   opened (`opened` on the trail's step), never for an open that was refused or waits for an approval.

## Consequences

- A page that refuses crawlers, needs JavaScript to write its head, or answers slower than 5 seconds shows no card;
  its link stays as it is.
- A private page (one that needs a sign-in) shows no card, or its sign-in page's: the server never carries anyone's
  session.
- An agent's link it knew by heart, built itself, or took from mail, a connected app, another agent or an earlier run
  shows no card, unless a person typed it there. Agents' messages from before §8 show one only for links a person typed
  or their browser opened.
- The reader's app contacts the picture's host when it draws the card (decision 7); the page itself is never
  contacted from the app.
