import { and, eq, inArray, schema } from "@agenteschat/db";
import { listApprovals } from "./approvals";
import { runAuthorityById } from "./authority";
import { cutMarked } from "./format";
import { appPageLink, messageLink } from "./message-links";
import { personBehindCall, routineCreatorOf } from "./requester";
import { redactCredentials } from "./tool-detail";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "./tools/types";
import { cleanOutside } from "./untrusted";

const { agents, channels } = schema;

export const LIST_PENDING_APPROVALS_TOOL = "list_pending_approvals";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const TITLE_MAX = 120;
const HOUR_MS = 3_600_000;
const REDACTED_TITLE = "敏感审批（已脱敏）";
const NO_VIEWER_MESSAGE =
  "No person behind this chat call and no routine creator for this run: no pending approvals were read (read-only).";
const READ_FAILED_MESSAGE = "Could not read pending approvals (read-only). No approval data was returned.";

/** External wrappers that must never survive in a title summary. */
const EXTERNAL_TAG =
  /<\s*\/?\s*(?:external_data|email_content|database_rows|untrusted_data|page_content|thread)\b[^>]*>/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const INVISIBLE =
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: deliberately strips invisible combining and filler characters
  /[\u00AD\u034F\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0]|[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const SENSITIVE_ASCII =
  /(?:^|[^a-z0-9])(?:secrets?|vaults?|storevault|mails?|mailbox(?:es)?|emails?|stores?|ledgers?|finance|financial|pii|banks?|s2|tokens?|cookies?|bearers?|authorizations?|api\s*keys?|passwords?|passwds?|credentials?|private\s*keys?)(?=$|[^a-z0-9])/;
const SENSITIVE_WORDS = [
  "财务",
  "账本",
  "密钥",
  "密码",
  "凭据",
  "凭证",
  "私聊",
  "令牌",
  "邮件",
  "邮箱",
  "保险库",
  "机密",
  "秘密",
  "账号",
  "隐私",
  "银行",
  "身份证",
  "手机号",
];
const ISSUE_NUMBER = /(?:^|[^\p{L}\p{N}_#&])#([1-9]\d{0,5})(?![\p{L}\p{N}_])/u;

export interface PendingApprovalItem {
  approvalId: string;
  status: "pending";
  canDecide: boolean;
  issueNumber: number | null;
  title: string;
  redacted: boolean;
  requesterAgent: string;
  targetChannelId: string;
  targetChannelName: string;
  directLink: string;
  messageLink: string | null;
  createdAt: string;
  expiresAt: string;
  remainingHours: number;
  ageHours: number;
  over4h: boolean;
  expiringSoon: boolean;
  blockingDownstream: boolean;
  blockingNote: "run_waiting" | "mission_waiting" | "standalone";
}

export interface ApprovalInventoryOptions {
  /** Clock for generatedAt / remainingHours / ageHours; tests inject a fixed time. */
  now?: () => Date;
}

const round1 = (value: number) => Math.round((value + Number.EPSILON) * 10) / 10;

/** Normalise text before keyword matching so zero-width, control and full-width tricks can't hide a keyword. */
function normalizedForSensitive(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(INVISIBLE, "")
    .replace(/\p{Cc}/gu, " ")
    .replace(/[_\-./\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasSensitiveKeyword(text: string): boolean {
  const normalized = normalizedForSensitive(text);
  if (!normalized) return false;
  if (SENSITIVE_ASCII.test(normalized)) return true;
  return SENSITIVE_WORDS.some((word) => normalized.includes(word));
}

/** A safe issue number from title/why text, never the text itself; avoids colors, HTML entities and glued digits. */
function issueNumberOf(text: unknown): number | null {
  if (typeof text !== "string" || !text) return null;
  try {
    const match = ISSUE_NUMBER.exec(cleanOutside(text));
    return match?.[1] ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

interface CleanTitle {
  title: string;
  redacted: boolean;
}

/**
 * Strong title redaction, fail-closed: sensitive keywords (in title or why) collapse to a fixed placeholder;
 * otherwise external markers are removed, credentials and emails masked, then the text is cut to 120 characters.
 */
function sanitizeTitle(title: unknown, why: unknown): CleanTitle {
  try {
    const raw = typeof title === "string" ? title : "";
    const reason = typeof why === "string" ? why : "";
    if (hasSensitiveKeyword(raw) || hasSensitiveKeyword(reason)) return { title: REDACTED_TITLE, redacted: true };

    let changed = false;
    const outside = cleanOutside(raw);
    if (outside !== raw) changed = true;

    let text = outside.replace(EXTERNAL_TAG, " ").replace(/\[marker removed\]/gi, " ");
    if (text !== outside) changed = true;

    if (/[<>]/.test(text)) {
      text = text.replace(/[<>]/g, " ");
      changed = true;
    }

    const flat = text.replace(/\s+/g, " ").trim();
    const credentialsMasked = redactCredentials(flat);
    if (credentialsMasked !== flat) changed = true;
    const masked = credentialsMasked.replace(EMAIL, "[redacted]");
    if (masked !== credentialsMasked) changed = true;

    const cut = cutMarked(masked, TITLE_MAX);
    if (!cut) return { title: REDACTED_TITLE, redacted: true };
    return { title: cut, redacted: changed };
  } catch {
    return { title: REDACTED_TITLE, redacted: true };
  }
}

async function resolveViewer(ctx: ToolContext): Promise<string | null> {
  const direct = await personBehindCall(ctx);
  if (direct) return direct;
  if (!ctx.runId) return null;
  const authority = await runAuthorityById(ctx.db, ctx.orgId, ctx.runId);
  return authority.personId ?? routineCreatorOf(authority);
}

function emptyResult(now: Date): ToolOutput {
  const generatedAt = now.toISOString();
  return {
    content: `Pending approvals: 0 (generated at ${generatedAt}). No pending approvals.`,
    data: { pendingCount: 0, generatedAt, items: [] },
  };
}

function formatContent(generatedAt: string, items: PendingApprovalItem[]): string {
  const header = `Pending approvals: ${items.length} (generated at ${generatedAt}).`;
  if (items.length === 0) return `${header} No pending approvals.`;
  const lines = items.map((item) => {
    const tags: string[] = [];
    if (item.canDecide) tags.push("actionable");
    if (item.redacted) tags.push("redacted");
    if (item.over4h) tags.push("over4h");
    if (item.expiringSoon) tags.push("expiringSoon");
    if (item.blockingDownstream) tags.push(`blockingDownstream:${item.blockingNote}`);
    const issue = item.issueNumber === null ? "" : `#${item.issueNumber} `;
    const labels = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
    return `- ${item.approvalId}: ${issue}${item.title} — remaining ${item.remainingHours}h${labels} — ${item.directLink}`;
  });
  return [header, ...lines].join("\n");
}

/** Read-only tool definition for `list_pending_approvals` (scope `approvals:read`). */
export function createListPendingApprovalsTool(options: ApprovalInventoryOptions = {}): ToolDefinition {
  const clock = options.now ?? (() => new Date());
  return {
    name: LIST_PENDING_APPROVALS_TOOL,
    description:
      "List pending approvals this person may see, read-only and redacted (never writes, never decides, never creates approvals). Use it to review pending approvals that may be stuck: returns issue number, redacted title, remaining hours, over-4h and expiring-soon flags, downstream blocking note and direct links. Only pending approvals are listed; optional agent filter takes an @handle.",
    scope: "approvals:read",
    sensitive: false,
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIMIT,
          default: DEFAULT_LIMIT,
          description: `How many pending approvals to return (default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}).`,
        },
        agent: {
          type: "string",
          minLength: 1,
          maxLength: 100,
          description: "Only pending approvals requested by this agent, by @handle (the @ is optional).",
        },
        only_actionable: {
          type: "boolean",
          default: false,
          description: "Only approvals this person may decide right now (default false).",
        },
      },
      additionalProperties: false,
    },
    async execute(input, ctx) {
      try {
        const viewer = await resolveViewer(ctx);
        if (!viewer) {
          return {
            content: NO_VIEWER_MESSAGE,
            isError: true,
            data: { code: "approvals.no_viewer" },
          };
        }

        const tick = clock();
        const now = tick instanceof Date && !Number.isNaN(tick.getTime()) ? tick : new Date();
        const requestedLimit =
          typeof input.limit === "number" && Number.isFinite(input.limit) ? Math.trunc(input.limit) : DEFAULT_LIMIT;
        const limit = Math.min(MAX_LIMIT, Math.max(1, requestedLimit));
        const onlyActionable = input.only_actionable === true;

        let agentId: string | undefined;
        if (typeof input.agent === "string" && input.agent.trim() !== "") {
          const handle = input.agent.trim().replace(/^@+/, "").toLowerCase();
          if (!handle) return emptyResult(now);
          const [agentRow] = await ctx.db
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.orgId, ctx.orgId), eq(agents.handle, handle)))
            .limit(1);
          if (!agentRow) return emptyResult(now);
          agentId = agentRow.id;
        }

        const views = await listApprovals(ctx.db, viewer, ctx.orgId, {
          status: "pending",
          // When only actionable approvals are wanted, read the largest window listApprovals allows before filtering,
          // otherwise newer view-only approvals would push older actionable ones out of the limit window.
          limit: onlyActionable ? 500 : limit,
          ...(agentId ? { agentId } : {}),
        });

        const agentIds = [...new Set(views.map((view) => view.agentId))];
        const channelIds = [...new Set(views.map((view) => view.channelId))];
        const [agentRows, channelRows] = await Promise.all([
          agentIds.length > 0
            ? ctx.db
                .select({ id: agents.id, handle: agents.handle })
                .from(agents)
                .where(and(eq(agents.orgId, ctx.orgId), inArray(agents.id, agentIds)))
            : [],
          channelIds.length > 0
            ? ctx.db
                .select({ id: channels.id, name: channels.name, kind: channels.kind })
                .from(channels)
                .where(and(eq(channels.orgId, ctx.orgId), inArray(channels.id, channelIds)))
            : [],
        ]);
        const handles = new Map(agentRows.map((row) => [row.id, row.handle]));
        const channelNames = new Map(channelRows.map((row) => [row.id, row.kind === "dm" ? "DM" : row.name]));

        const projected: PendingApprovalItem[] = views.map((view) => {
          const created = new Date(view.createdAt);
          const expires = new Date(view.expiresAt);
          const age = Number.isFinite(created.getTime())
            ? round1(Math.max(0, (now.getTime() - created.getTime()) / HOUR_MS))
            : 0;
          const remaining = Number.isFinite(expires.getTime())
            ? round1(Math.max(0, (expires.getTime() - now.getTime()) / HOUR_MS))
            : 0;
          const clean = sanitizeTitle(view.title, view.why);
          const issueNumber = issueNumberOf(view.title) ?? issueNumberOf(view.why);
          const blockingNote = view.missionId ? "mission_waiting" : view.runId ? "run_waiting" : "standalone";
          const blockingDownstream = Boolean(view.runId || view.missionId);
          const handle = handles.get(view.agentId);
          return {
            approvalId: view.id,
            status: "pending",
            canDecide: view.canDecide,
            issueNumber,
            title: clean.title,
            redacted: clean.redacted,
            requesterAgent: `@${handle ?? "unknown"}`,
            targetChannelId: view.channelId,
            targetChannelName: channelNames.get(view.channelId) ?? "unknown",
            directLink: appPageLink(ctx.orgId, `/notifications?approval=${view.id}`),
            messageLink: view.messageId
              ? messageLink(ctx.orgId, {
                  id: view.messageId,
                  channelId: view.channelId,
                  threadId: view.threadId,
                })
              : null,
            createdAt: view.createdAt,
            expiresAt: view.expiresAt,
            remainingHours: remaining,
            ageHours: age,
            over4h: age >= 4,
            expiringSoon: remaining > 0 && remaining < 6,
            blockingDownstream,
            blockingNote,
          };
        });

        const items = onlyActionable ? projected.filter((item) => item.canDecide).slice(0, limit) : projected;
        const generatedAt = now.toISOString();
        return {
          content: formatContent(generatedAt, items),
          data: { pendingCount: items.length, generatedAt, items },
        };
      } catch {
        return {
          content: READ_FAILED_MESSAGE,
          isError: true,
          data: { code: "approvals.read_failed" },
        };
      }
    },
  };
}

/** Standalone source for the pending-approvals inventory tool. */
export function createApprovalInventoryToolSource(options: ApprovalInventoryOptions = {}): ToolSource {
  return { name: "approval-inventory", tools: async () => [createListPendingApprovalsTool(options)] };
}
