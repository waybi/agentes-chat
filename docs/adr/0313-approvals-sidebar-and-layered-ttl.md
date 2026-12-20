# 0313. Approvals in the sidebar and layered approval TTLs

- Status: Accepted
- Date: 2026-12-20
- Supersedes: ADR 0218 §5 (the Approvals sidebar entry)
- Code: `packages/engine/src/sidebar-items.ts`, `packages/client/src/lib/sidebar-items.ts`,
  `packages/client/src/api/types.ts`, `apps/web/src/components/Sidebar.tsx`,
  `apps/web/src/components/SidebarSetup.tsx`, `apps/web/src/routes/org.$orgId.approvals.tsx`,
  `packages/engine/src/tools/gateway.ts`, `packages/config/src/schema.ts`, `packages/engine/src/approvals-digest.ts`,
  `packages/engine/src/approvals.ts`, `packages/engine/src/notifications.ts`,
  `packages/engine/src/team-watch.ts`, `packages/engine/src/run-tools.ts`,
  `packages/engine/src/consultations.ts`, `packages/engine/src/executor.ts`

## Context

Pending approvals wait on a person while they keep using the rest of the workspace. Marking everything read could
silence a still-pending approval's reminder; a single pending approval was below the daily digest threshold; a request
could reach its deadline with no warning and vanish without a note in the work it was blocking; the sidebar had no
standalone approvals entry or count; every approval shared a 24-hour TTL regardless of risk; and an approval card
delivered to the conversation where a person asked a colleague did not carry its id and links back to the asking run.

## Decision

1. **The Approvals tool returns to the sidebar.** `approvals` sits right after `waiting` in the shared tool order and
   is a counted tool. A team workspace defaults it to `always`; a personal workspace defaults it to `auto`, so it
   appears while something waits. Its icon is the kit's `shield`, its link is `/org/$orgId/approvals`, and that route
   keeps redirecting to the inbox on the waiting filter. The tool row and column tile reuse the existing sidebar
   `CountBadge` styles; the count is the current user's pending approvals they may decide (`status === "pending"` and
   `canDecide`), refreshed by the existing approvals query and realtime events without a new poller. A zero count shows
   no badge and no highlight.
2. **Read-all and reminders keep waiting asks alive.** `markAllNotificationsRead` excludes `waiting = true` rows, so an
   approval or question is never read away while it still waits. Team Watch's reminder scan no longer requires
   `read_at is null` for waiting asks; a reminder is eligible while the notification is waiting, not done, not
   snoozed, not reminded yet, and, for an approval, its approval is still pending and unexpired. Opened waiting asks
   are reminded again; decided or expired approvals are not.
3. **Small digests and deadline warnings.** The approvals digest threshold is one pending approval. An approval that
   blocks a run or mission (`runId` or `missionId`) and has waited more than four hours pushes its digest once per
   approval and local day; the card's same local day also pushes at most once. Fresh or non-blocking approvals stay
   quiet. The expiry sweep reminds deciders once when a pending approval is within four hours of its deadline, using a
   one-time `saidOnce` key rather than the email reminder column. When a pending approval expires, a note is written
   in the task conversation of a linked ticket (`#N` in the title, else the why) with the approval id, redacted title,
   expiry time and how to ask again; missing tickets or failed writes stay silent and never block expiry.
4. **Layered approval TTLs.** High-risk approvals keep the 24-hour TTL: connected tools and built-in actions outside
   `request_approval`, requests flagged high risk, and `request_approval` text naming high-risk actions (store writes
   or listings, price or stock changes, deletes, merge/deploy/rollback/push, external email or messages, payments,
   keys or permission changes). Low-risk `request_approval` planning, research or scoping requests take 72 hours by
   default, configurable with `APPROVAL_PLANNING_TTL_HOURS`. Both the normal request path and approvals prepared ahead
   use the same `approvalTtlMs` helper.
5. **Cross-conversation approval receipts.** When a consulted run posts an approval card in the conversation where
   the person asked (a different channel from the run's own), the card message's `meta` carries the approval id,
   message id, channel, thread root, title, direct link to the inbox's approval view and permanent message link. The
   same receipt is returned on the pause summary, the pending call in the run transcript and the `agent.consultation`
   event payload, so the asking run and collaboration view can surface clickable links.

## Consequences

- ADR 0218 §5 no longer applies to Approvals: a saved place for the former tool is honored again, and the tool is an
  independent entry with its own count. The inbox stays the one place where requests are decided.
- A pending approval stays visible through read-all and can be reminded even after its notification was opened.
- A blocking approval older than four hours can ring once per local day; a digest card already pushed today does not
  ring again for another approval that joins it the same day.
- Low-risk planning approvals can wait up to three days; high-risk actions keep the 24-hour deadline.
- Edge cases outside this decision remain as before: there is no new database migration, no mobile-specific approvals
  sidebar, and notification rows for expiry warnings are still ordinary approval notifications.
