# 0187. Outside chat surfaces: a bridge that lets a separate service carry a person's conversation with the right hand

- Status: Accepted
- Date: 2026-11-16
- Extends: ADR 0002 (nothing private runs in the server process), ADR 0056 (the operator API's listener; hooks are pulled), ADR 0117 (outside content), ADR 0119 (`meta.via`), ADR 0177 (the right hand acts first)
- Code: config `packages/config/src/schema.ts` (`SURFACE_BRIDGE_TOKEN`, `SURFACE_NAME`, `SURFACE_OPEN_URL`,
  `SURFACE_ONLY`) and its rules in `index.ts`; db `packages/db/src/schema/surfaces.ts` (`surface_links`,
  `surface_deliveries`, `surface_calls`) and `voice_clips.via`, migration 0293; engine
  `packages/engine/src/surfaces/config.ts` (`setSurface`, `surfaceOn`, `surfaceAllowed`) and `links.ts` (codes,
  claim, requests, confirm, unlink; revoked with `revokeUserApps` and `setUserBlocked`) and `inbound.ts` (`postFromSurface`,
  with `voice_clips.via` carried by the voice job) and `deliveries.ts` (`queueSurfaceDelivery` from the
  `notifications.message` job, which shares `quietForPeople` with `notifyMessage`; the `surface.fallback` job;
  `pruneSurfaceRows` beside the message partitions upkeep) and `approvals.ts` (`decideSurfaceApproval`, ADR 0226) and `turn.ts` (`surfaceRefusal`, called by the tool gateway;
  the turn's line is in `context.ts`; a forwarded message steered into a run counts in `outside.ts`); the `surface_linked`, `surface_unlinked` and `surface_request` emails in `email.ts`, undone by
  `undoSurfaceLink` (`POST /api/app/surface-undo`); server
  `apps/server/src/surface/app.ts` (`createSurfaceApp`), served by `operatorFetch` in
  `apps/server/src/operator/app.ts`; app routes `apps/server/src/routes/app/surfaces.ts`; contract `apps/server/test/surface-openapi.json`

## Context

People want to talk to the workspace's built-in assistant (the agent with `builtin = "right_hand"`, ADR 0177) from a
chat app they already have open, and read its answers there. A chat app's own API (keys, webhooks, templates, its
rules) is not something every server should carry, and an operator may keep that part in a service of their own.
ADR 0002 keeps such a service out of the server process, so it runs apart and needs a door.

Nothing today fits: the operator API (ADR 0056) has no message routes and its token reaches every workspace; AI apps
over MCP (ADR 0119) act per grant, mark what they send as outside content and poll for answers; and the server never
calls an operator's services (ADR 0056 §7). The engine already has the pieces: `postPersonMessage` posts as a person
from a trusted caller, idempotent by `clientId`; `acceptVoiceClip` takes voice notes; `createFileArtifact` takes files;
the `notifications.message` job runs once for every message a run posts; `meta.via` says where a message came from.

## Decision

### 1. Off unless configured, served apart, its own token
- `SURFACE_BRIDGE_TOKEN` (at least 32 characters, different from every operator token) turns the bridge on.
  `SURFACE_NAME` (what people and the agent read, e.g. "Example Chat") and `SURFACE_OPEN_URL` (`https://`, holding `{text}`
  once: opens a chat with the surface's account with a text typed in) are required with it; `SURFACE_ONLY` (emails)
  limits linking to some accounts while the operator tests. Unset: no route below answers, nothing is written, no row
  shows in the apps, and the right hand never hears of a surface. One surface per server; its id in rows is the
  lower-cased name.
- The routes live under `/api/surface/v1` on the operator listener (`OPERATOR_API_PORT`, never published), which now
  starts when either `OPERATOR_API_TOKEN` or `SURFACE_BRIDGE_TOKEN` is set. Each token opens only its own prefix.
  Bearer, constant-time compare, versioned, with a committed OpenAPI document (ADR 0056 §3).
- Every bridge call writes one `surface_calls` row (route, status, code, link, account, workspace, a hash of the sender
  id; never content), kept 90 days. Caps across all senders (posts a minute, claims an hour) answer 429 and raise an
  operator event `surface.cap_reached`.
- The server never calls the service: it pulls deliveries (§5). ADR 0056 §7 holds.

### 2. A link: one outside sender, one account
`surface_links`: `user_id` (cascade with the account), `surface`, `external_id`, `display`, `profile_name`, `status`
(`pending` | `active`), `org_id` (the workspace answering now, set null with it, checked on every use), `created_at`,
`confirmed_at`, `last_seen_at`. One active link per sender and per account (partial unique indexes).

- `external_id` is the surface's stable, opaque id for the sender. It must never be a phone number or any address that
  can pass to someone else: a reassigned number would otherwise reach the old owner's assistant. `display` (a phone
  number, a handle) is shown to the person and never used to look anything up.
- Linking takes two screens that agree, like the desktop hand-over: the signed-in person mints a code (10 minutes,
  8 characters, in `verifications`, 10 an hour); the service sees it arrive from a sender and claims it (the code is
  spent by one atomic delete; 5 claims an hour per sender; a wrong, used or expired code answers alike); the app then
  shows the full `display` and profile name, and only the person's confirm makes the link active. A pending link older
  than 10 minutes is gone when read; there is no sweep job.
- Confirming emails the account ("<name> was linked", with a one-tap undo on the existing `/email-undo` page, a token
  kind of its own) and queues a `linked` delivery so the surface says so.
- A link ends when the person unlinks it in the app, or from the surface with its unlink word; when the surface reports
  that the sender's identity changed (new number, new id, identity key), which also emails the account and leaves a
  line in the person's DM; with the emailed undo; on every path that cuts off AI apps (password reset, a new password,
  "This wasn't me"); on an account block; and with the account. A new confirm replaces the account's old link; the
  same sender confirmed from another workspace moves the link there, keeping its nudge settings. No idle
  expiry. Moving between the account's workspaces without a new code is §8.
- Who sees the settings row is answered per account (`GET /api/app/me/surface-links` → `allowed`), never by the
  instance-wide config, which only says the bridge is on.

### 3. A message in
`POST /api/surface/v1/messages` (multipart: sender, the surface's message id, text, files, one voice note with its
length, `forwarded`, `replyTo`):
1. The active link, else 404 `surface.unlinked` (the service answers strangers itself).
2. The workspace: a member in good standing and the right hand allowed to talk to them, else 409.
3. 20 posts a minute and 300 a day per account.
4. Files become file artifacts. A voice note stays a voice note only within 16 MiB and 8 KB per second of its stated
   length, and within the workspace's voice rules; otherwise it is posted as a file. The length a file claims is not
   trusted beyond that.
5. Posted as the person in their DM with the right hand (`postPersonMessage`), with `clientId = "s:" +
   sha256(surface:messageId)[0..40]` and `meta.via = { kind: "surface", surface, linkId, forwarded? }`. Clients can't
   write `meta`, so the mark can't be forged. A message the surface marks as forwarded also gets `meta.readOutside`
   (ADR 0117): someone else's words, read as quoted text, never as the person's instruction. The person's own words
   carry no outside mark and get `meta.ownWords` (ADR 0250 §2, amended): they may keep a rule or a memory in the
   person's name, so the service marks as forwarded any post with a part the sender didn't write.
6. The DM is marked read up to it: the person is reading where they write.

### 4. Where the reply goes
A reply goes where the person last wrote; a notice goes to one place, and never to none.
- The rule: the surface of the latest person message the run read (its trigger, or a message queued into it).
  An app-started run that takes a surface message midway answers on the surface, and the reverse. One function decides
  it for the delivery, the agent's context and the tool policy.
- The hook: the `notifications.message` job. When the message is the right hand's, in the linked account's own DM with
  it, worth telling (the same predicate `notifyMessage` uses: no progress lines, no quiet notices), and the rule lands
  on the surface, it writes one delivery and skips the in-app notification. Everything else is unchanged.
  `insertMessageWithRuns` is untouched.
- What the right hand posts later by itself goes there too. A message one of its runs posts in that DM that answers no
  surface message (the result of work it handed an agent, a follow-up) is also one delivery, listed with
  `unprompted: true`, when the conversation was on the surface as it was posted: the latest message the person had
  written in that DM by then came through the bridge less than 24 hours before (`SURFACE_WINDOW_MS`), on the link that
  is still theirs. What they write after it moves nothing, so a job that runs late decides the same. The checks are
  an answer's (the person's own DM with the right hand, their active link, a member of the workspace), and the unique
  row per message holds, so nothing goes out twice. Never another person's DM or a channel, since only a person's own
  DM with the right hand holds a message from the bridge, and never a message posted before the link was made, since
  the message that put the conversation there was written on that link first.
- An unprompted delivery is listed only to a service that asks for it (`GET /deliveries?unprompted=true`), as a
  nudge is: one that doesn't ask can't tell it from an answer, and would send it to someone who told it to stop. Not
  listed, it stays open and falls back to the app like any delivery not taken, and never counts in the listing's
  limit, so however many wait they keep no answer from being listed.
- The service treats an unprompted delivery as a first message: refused for a person who sent its stop word and
  outside its chat app's own window (which may be shorter than core's), quoting nothing, counted like any reply.
  Refused, it reports it unsent and the person hears of it in the app.
- Still not sent: anything once the person's last message in that DM is older than the window or came from the app
  (past the window a first message is the service's own path, as for the unread nudge, ADR 0234), a card that waits
  on the person from a run they didn't start on the surface (a question, an approval, a secret request: each keeps its
  own notice in the app; an approval asked on a surface turn is decided there, ADR 0226), an action card or a
  line that says why the right hand couldn't answer from such a run (their buttons are in the app), and messages no
  run posted (the right hand's summaries and cards on a schedule), which a surface can't show.
- Nothing new is stored: an unprompted row is a `reply` with no `in_reply_to` whose message a run posted. The line
  about a dropped voice note has no `in_reply_to` either, and no run, so it stays an answer.
- The unread nudge never also fires for it: a message that went out leaves nothing unread in the app.

### 5. Deliveries are pulled
`surface_deliveries` (`link_id`, `kind` `reply` | `linked`, `message_id`, `in_reply_to`, `taken_at`, `outcome`), kept
7 days. A row outlives its link (`link_id` is set null when the link ends), so a reply still waiting falls back to
the app.
- `GET /deliveries` lists what is not taken and younger than 5 minutes, each read whole at that moment: text, files,
  GIF or sticker, a card's kind and its link into the app, a question's choices, the account's language. Membership and
  the right hand are checked again when listed. The card of one of the few approvals the linked person may decide
  from the surface also carries `approval { id, title }`: what will happen, in their language, for the service to show
  whole with two buttons (ADR 0226). Any other approval's card goes out with its link into the app.
- `POST /approvals/{approvalId}/decision { externalId, decision }` is that person's tap: approve or refuse, by the
  app's own rule of who decides, and only for an approval that link was sent with buttons (ADR 0226).
- `POST /deliveries/taken { sent, unsent }`: `sent` marks the DM read up to that message; `unsent` (the service
  couldn't send it) runs the usual in-app notification. A delivery not taken within 5 minutes gets that notification
  and is no longer listed, so a service back from an outage never sends stale replies. Closing is one conditional
  update, so the fallback and a late `taken` can't both act.
- `GET /files/{id}?delivery=` streams a file only when it belongs to that delivery's message.
- A chart in the reply (a ```chart block, which only the apps draw) is listed as one more file: a PNG of the web's
  chart card in the dark theme, drawn by core with the brand fonts (`surfaces/pictures.ts`), under an id derived from
  the message and the chart's place in it, so the contract is unchanged. At most 3 a reply. A chart past those, or one
  that can't be drawn (no rasterizer, words in a script the fonts don't cover), is written into `text` in the block's
  place as its title and one short line per label. A drawn chart's block stays in `text` where it was written: the
  service puts in its place what suits it beside the picture (the chart's title, or nothing), never the block as
  written. A picture is read by its id alone, with no limit of count or time, so one that was listed is there to read.

### 6. The agent knows where it is talking
- `viaLine` names the surface on the person's messages, and says when one was forwarded.
- On a surface turn the DM's "# Where you are" (a per-turn block: the cached prefix holds) says the person reads this
  on the surface: short, plain text with bold, italics, lists and links, files go through, a Markdown table arrives
  lined up when it is narrow and as label and value lines otherwise, so tables are kept narrow, a chart written the
  usual way arrives as a picture and is never drawn with the agent's own tools, a sticker can't be shown, no cards,
  blocks, polls or choices, a result that comes later is sent there too (§4), an agent's screen or taking control
  of its computer is done in the app, since no page does either, and everything else is done as in the app, with an
  approval the person may decide reaching them there: most as a link to decide in the app, a few simple ones with two
  buttons, which the agent never promises (ADR 0226).
- On a surface turn the tool gateway refuses only what the surface can't carry: card and block tools, whose buttons
  and fields are the app's. The line tells the agent to say it in words, or that it is done in the app. An agent asked
  or told by a surface turn (`ask_agent`, `tell_agent`, up the chain) shows no card either. Tools stay listed, so the
  prompt cache holds. Every other call follows the rules of a turn typed in the app: what runs at once there runs at
  once, and what asks a person there asks them (ADR 0226, amended 2026-12-07, which replaced the wider refusals this
  section first had: anything needing a person's approval, tools that send, delete or pay, tools about roles, budgets
  or money, routines that post elsewhere, and work that runs apart from the turn).
- A forwarded message steered into a running turn makes that run one that read outside content (ADR 0117), as it
  would if it had started the run.
- The right hand deciding cards for the person (ADR 0139) never acts on a surface conversation: every one is with the
  right hand, so its cards are its own.

### 7. What the bridge can never do
Act for someone with no active link, in any conversation but their DM with the right hand, or in a workspace they are
not a member of in good standing; read anything but its own deliveries and their files; mint a sign-in, a session, a
password or email change; decide an approval its linked sender couldn't decide in the app (ADR 0226); write `meta`
other than `via` and the forwarded mark; make a link
active, or learn whether an email address has an account (§9).

### 8. Several workspaces of one account
One sender still reaches one account, and one workspace of it at a time: `surface_links.org_id`. Nothing in the schema
changes.
- `GET /senders/{externalId}/workspaces` lists the workspaces the linked account can be answered in (a member, and a
  right hand that may talk to them: what minting a code checks), each with what waits unread there. Names and counts,
  never content.
- `PUT /links/{linkId}/workspace { externalId, orgId }` moves the link in place, with the same checks and only for the
  sender's own link. The row stays, so the nudge settings and the replies tied to the link stand. The app does the same from Settings (`PUT /api/app/me/surface-links/{id}/workspace`), where the picker
  offers only the workspaces the link can answer in (`GET /api/app/me/surface-links` → `workspaces`).
- The service decides when to call it, from the person's own words on the surface (`/workspaces`, the one command the
  assistant's instructions name): never the model, which has no tool for it, and never a quoted message or a tap on an
  older one. Core chooses the workspace of every post from the link alone, and a quoted message of another workspace
  is dropped from the post rather than followed.
- A reply is delivered whichever workspace the link answers in by then, while the person is a member of the reply's
  own: its delivery carries that workspace's id and name. Only on the link the person's message came on: a reply to a
  message from a link since replaced (another sender, or the same one by a new code) stays in the app. A `linked`
  notice or a nudge of the workspace the link left is closed unsent. An approval asked before a move is still decided from the surface, in its own workspace, while the person is a member of it (ADR 0226).
- Posted answers, deliveries and the switch's answer carry `workspaces`, how many the account can be answered in: past
  one, the service heads what it sends with the workspace's name.
- On a surface turn of a person with other workspaces, "# Where you are" says which one this conversation answers
  for and lists the others by name, as quoted data and only those of the same account, with the command that moves
  them.
- Several accounts on one sender stay refused (`surface.taken`).

### 9. A link asked for from the surface
A person with no link may start from the surface: its service shows its own form, and passes on the email address
they type. Nothing in the schema changes: the request is a `pending` link like a claimed code's, with one row in
`verifications` (`surface-request:<link id>`, the hash of two digits) that marks it as asked for.
- `POST /link-requests { externalId, display, profileName, email }` always answers 202 `{ digits, expiresAt }`: two
  digits for the service to show in the chat, and when they stop working. The answer is the same for an address with
  an account, with none, with one that may not link (`SURFACE_ONLY`) or has no workspace the surface can answer in,
  with a request of that sender already waiting, for a sender linked to another account, and past a limit. Only the
  cap shared by every sender refuses (429 `surface.busy`), before the address is read.
- Limits: one request waiting per account and sender; 3 a day per sender; and the sender's 5 tries an hour, shared
  with typed codes. Past any of them nothing is recorded and no email goes. An address gets 3 request emails a day,
  whoever asks: past them a request is still recorded, with no email. Only a recorded request takes one, so a sender
  asking again while its own waits takes none. It is taken before the transaction that records the request: the
  limiter uses a connection of its own, never asked for while one is held with a lock. Two requests of one sender at
  the same moment may therefore take two and record one.
- Who asks is never known to be the account's person, so nothing a sender does for an address keeps another
  sender's request for it from being recorded: a stranger who asks first, or all day, neither holds the account's
  one place nor spends what its person may ask. Each request waits apart with its own digits, and the confirm step
  shows whose it is.
- Recorded, the link answers in the account's oldest workspace the surface can answer in (§8 moves it after), and the
  account is emailed (`surface_request`): who asks, and a button that opens the app's settings on the confirm step
  (`/org/{orgId}/settings/notifications?link=1`). The email carries no digits and its link confirms nothing.
- The existing confirm step shows the sender in full, says the link was `asked` for, and takes the two digits
  (`POST /api/app/me/surface-links/{id}/confirm { digits }`). Only that account's signed-in session confirms. One
  try: wrong digits delete the request (`surface.digits_wrong`); a confirm with none spends nothing
  (`surface.digits_needed`). The 10 minutes are the pending link's own. Once active it is a link like any other: the
  `linked` delivery and the "linked" email with its undo.
- The request's row is what makes the digits required, so it outlives its link by a day: the sweep of expired
  `verifications` rows cannot take it while the link still counts. Digits sent for a link with no such row are
  refused (`surface.link_gone`).
- The digits are the proof that whoever holds the account is looking at that chat now: they show only in the
  sender's chat and are typed only in the signed-in app. A stranger who knows an address gets digits that confirm
  nothing unless that account's owner types them, and learns nothing about the address.
- The address is kept nowhere: not in `surface_links`, `surface_calls` or a log. The limit's key is its hash, and a
  failed query is rethrown without its parameters. The service keeps nothing of the call but the answer, and the
  answer only until it is shown.
- An account made from the surface is a later decision.

### Later
What a surface may send first, and a confirmation for sensitive acts, are later decisions, each with its own ADR. ADR 0226 settled the confirmation: there is none of its own. A surface turn follows the app's approval rules, and a few simple approvals the person may decide are decided on the surface with two buttons, the rest in the app. The first thing a surface sends first is the unread nudge, ADR 0234. The second is what the right hand posts by itself while the person's conversation is on the surface (§4).

## Consequences

- A server without `SURFACE_BRIDGE_TOKEN` runs as before: empty tables, no new listener, no row in the apps.
- A self-hoster can connect any chat app by writing a small service against this contract.
- A stolen bridge token can post as any linked person into their own DM with the right hand (which then acts with the
  right hand's grants, by the workspace's approval rules, and keeps rules, memories and routines in that person's name, ADR 0250), approve or refuse what a linked person was sent with buttons (ADR 0226), read every reply to linked people and its files, claim a code someone
  gives away (the owner still has to confirm, seeing a `display` the token wrote), unlink anyone, read the names of a
  linked person's workspaces with how much waits unread in each, and move their link between them. It can't sign in,
  read other conversations or workspaces, or reach the operator API. Unsetting the value and restarting stops it.
- Replies read on a surface are not pushed or put in the inbox, unless the service couldn't send them within 5 minutes.
- Up to a second of extra delay per reply while the service polls, and one indexed query a second.
- Every new string ships in every ready language in the same change.
