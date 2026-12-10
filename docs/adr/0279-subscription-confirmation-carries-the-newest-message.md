# 0279. A subscription's confirmation carries the channel's newest message

- Status: Proposed
- Date: 2026-12-10
- Code: `apps/server/src/realtime/ws.ts` (`latestMessageId`, the three `subscribed` answers),
  `packages/client/src/realtime/connection.ts` (`ServerFrame`, `onSubscribed`),
  `packages/client/src/api/queries.ts` (`catchUpChannel`'s `upTo`),
  `apps/web/src/realtime/context.tsx` (`catchUpLists`), `apps/mobile/src/features/chat/live.ts` (`useChatLive`)

## Context

A conversation's events reach a client only once the server confirms its subscription. What was said between the read
that opened the conversation and that confirmation never came as an event, so the client reads again when the
confirmation arrives (`catchUpChannel`). To keep that from doubling every open, a read already on its way when the
catch-up begins is taken as the answer: the click's own read stands for the catch-up.

That shortcut leaves a window. A read that started before the subscription was confirmed may have read the channel
before a message that was posted before the confirmation, and that message was never sent as an event (the
subscription did not exist yet). The list then lacks it until something else reads. The window is one request's round
trip wide and the next read closes it, but it is real: a message posted while a conversation opens can be missing.

Two ways to close it:

1. The client stops letting a read on its way stand for the catch-up and reads a small window of the latest messages
   instead. That is one more request on every open, on the path the 200 ms target measures.
2. The server says, in the `subscribed` frame, which message was the channel's newest when it confirmed. A list that
   already holds that message needs no read: no extra request, and the phone's window read on every subscription goes
   away too. It is a protocol change, hence this record.

## Decision

1. **The `subscribed` frame carries `latestMessageId`**: the id of the channel's newest top-level message (not
   deleted, `thread_id is null`, the same scope as the conversation's list) at the moment the server confirms, or
   `null` for a channel with none. All three answers carry it: already subscribed, subscribed while its check ran,
   and freshly subscribed. It costs one indexed query (`messages (channel_id, created_at)`, `limit 1`) per
   confirmation, on a path that already queries the database for the authorization check; when that query fails the
   frame carries `null` and the client reads, as before.
2. **The channel's own list that holds that id is not read.** `catchUpChannel(api, qc, orgId, channelId, { upTo })`:
   once the reads already on their way have landed, the conversation's list whose data contains `upTo` has everything
   up to the confirmation, and what came after it arrives as events, so it is not read. A list that does not hold it
   reads, whatever was on its way: with a cursor the in-flight shortcut no longer applies. Without a cursor (a
   `resync`, a `message.created` too big for its event, a server that does not send one) nothing changes.
3. **The cursor belongs to the channel, not to a thread.** A thread panel is a second view of the same channel and
   holds the channel's newest top-level message only by chance, so its list reads. That costs a request only when a
   thread panel is open at the moment the subscription is confirmed (a deep link, a reconnect), never on the ordinary
   path of opening a thread beside a channel that is already subscribed.
4. **Both sides stay compatible.** The field is optional: a client that ignores it reads as before, and a server that
   does not send it leaves the cursor `null`, so the client reads as before.

## Consequences

- The window is closed for the conversation's list on every open and every reconnect: a read that opened the
  conversation stands for the catch-up only when its answer holds the message the server says was newest.
- Opening a conversation costs no more requests than today on the web, and one fewer on the phone: its read of the
  latest 30 messages is skipped when the list is current.
- The server runs one more `limit 1` query per subscription confirmation.
- The thread lists' window is closed by reading (decision 3), not by a cursor of their own.
