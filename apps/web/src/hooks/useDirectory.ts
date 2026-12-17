import type { Agent, FormerAgent, Member, Message, OrgRole } from "@agenteschat/client";
import { agentsQuery, formerAgentsQuery, membersQuery, rolesQuery, useApi } from "@agenteschat/client";
import { type AgentOwnerLike, ownerNameOf } from "@agenteschat/client/lib/agent-owner";
import { agentsByAnyHandle, formerById } from "@agenteschat/client/lib/directory";
import { memberRoleColor } from "@agenteschat/client/lib/member-groups";
import { appAuthor } from "@agenteschat/client/lib/via";
import { type AgentColor, agentGradient } from "@agenteschat/ui";
import { useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import { lookOf } from "@/lib/look";

export type Directory = {
  orgId: string;
  agents: Agent[];
  members: Member[];
  agentById: Map<string, Agent>;
  anyAgent: (id: string) => Agent | undefined;
  agentByHandle: Map<string, Agent>;
  memberById: Map<string, Member>;
  memberByHandle: Map<string, Member>;
  authorName: (author: Message["author"], meta?: Record<string, unknown>) => string;
  mentionName: (handle: string) => string | null;
  mentionTone: (handle: string) => AgentColor | undefined;
  agentInitials: (agentId: string) => string | undefined;
  nameColorOf: (author: Message["author"]) => readonly [string, string] | undefined;
  roleName: (id: string) => string | undefined;
  roles: OrgRole[];
  roleById: Map<string, OrgRole>;
  rolesOf: (userId: string) => readonly string[];
  ownerName: (a: AgentOwnerLike) => string | undefined;
  loading: boolean;
};

type RolesData = { roles: OrgRole[] } | undefined;

/**
 * What three hundred rows ask for: names, faces, colours. The maps are built once per set of data and shared by every
 * caller — every message row, every sidebar row and every thread line calls this hook, and building them per row was a
 * hundred maps per conversation opening. The cache compares the query data by reference (React Query keeps it stable
 * until a read returns something new), so a row re-renders only when the directory itself changed.
 */
let built: {
  orgId: string;
  agents: Agent[] | undefined;
  former: FormerAgent[] | undefined;
  members: Member[] | undefined;
  roles: RolesData;
  pending: string;
  language: string;
  value: Directory;
} | null = null;

function build(
  orgId: string,
  agents: Agent[] | undefined,
  former: FormerAgent[] | undefined,
  members: Member[] | undefined,
  roles: OrgRole[] | undefined,
  loading: boolean,
  t: TFunction,
): Directory {
  const roleList = roles ?? [];
  const roleById = new Map<string, OrgRole>(roleList.map((r) => [r.id, r]));
  /** A role's name, for whom an agent answers ("Suporte"). */
  const roleName = (id: string) => roleById.get(id)?.name;
  const agentById = new Map<string, Agent>((agents ?? []).map((a) => [a.id, a]));
  const gone = formerById(former);
  /** The team's agent, or one no longer in it (archived or deleted): what it left still names it. */
  const anyAgent = (id: string) => agentById.get(id) ?? gone.get(id);
  const agentByHandle = agentsByAnyHandle(agents ?? []);
  // The uploaded photo wins over the sign-in image (`image` is what every avatar reads).
  const people = (members ?? []).map((m) => (m.avatarUrl ? { ...m, image: m.avatarUrl } : m));
  const memberById = new Map<string, Member>(people.map((m) => [m.userId, m]));
  /**
   * The roles a member holds (not `everyone`): an agent one of them answers for is theirs too (ADR 0085, addendum of
   * 2026-11-21).
   */
  const rolesOf = (userId: string): readonly string[] => memberById.get(userId)?.roleIds ?? [];
  /** Who answers for an agent, by name: the person's, or the role's ("Engineering"); undefined for nobody. */
  const ownerName = (a: AgentOwnerLike) => ownerNameOf(a, { person: (id) => memberById.get(id)?.name, role: roleName });
  const memberByHandle = new Map<string, Member>(
    (members ?? []).filter((m) => m.handle).map((m) => [m.handle.toLowerCase(), m]),
  );
  /** An integration app's name (ADR 0251) is in its message's `meta.app`: pass `meta` where one may be an app's. */
  const authorName = (author: Message["author"], meta?: Record<string, unknown>) =>
    author.type === "app"
      ? (appAuthor(meta)?.name ?? t("integrations.unknownApp"))
      : author.type === "agent"
        ? (anyAgent(author.id ?? "")?.name ?? t("channel.unknownAgent"))
        : (memberById.get(author.id ?? "")?.name ?? t("channel.unknownPerson"));
  // Agents sharing a first letter get two (Ada "A", Atlas "At").
  const initials = new Map<string, string>();
  const used = new Set<string>();
  for (const a of agents ?? []) {
    const first = (a.name.trim()[0] ?? "?").toUpperCase();
    const value = used.has(first) ? `${first}${a.name.trim()[1] ?? ""}` : first;
    used.add(first);
    initials.set(a.id, value);
  }
  const agentInitials = (agentId: string) => initials.get(agentId);
  /** `@ada` → "Ada", `@joao` → "João"; unknown handles stay as typed. */
  const mentionName = (handle: string) =>
    agentByHandle.get(handle.toLowerCase())?.name ?? memberByHandle.get(handle.toLowerCase())?.name ?? null;
  /** A mentioned agent's color; none for a person or an unknown handle (their chip stays neutral). */
  const mentionTone = (handle: string) => {
    const agent = agentByHandle.get(handle.toLowerCase());
    return agent ? (lookOf(agent)?.color ?? "sky") : undefined;
  };
  /** A name's color in the bubbles, on a light and a dark surface: an agent's own, a person's role's; none: the ink. */
  const nameColorOf = (author: Message["author"]) => {
    const color =
      author.type === "agent"
        ? (lookOf(anyAgent(author.id ?? ""))?.color ?? "sky")
        : memberRoleColor(memberById.get(author.id ?? "") ?? { role: "member" }, roleList);
    if (!color) return undefined;
    const [top, deep] = agentGradient(color as AgentColor);
    return [deep, top] as const;
  };
  return {
    orgId,
    agents: (agents ?? []).filter((a) => a.listed !== false),
    members: people,
    agentById,
    anyAgent,
    agentByHandle,
    memberById,
    memberByHandle,
    authorName,
    mentionName,
    mentionTone,
    agentInitials,
    nameColorOf,
    roleName,
    roles: roleList,
    roleById,
    rolesOf,
    ownerName,
    loading,
  };
}

/**
 * The inputs a directory is built from; the cache compares them by reference (and the flags by value).
 */
export type DirectoryInput = {
  orgId: string;
  agents: Agent[] | undefined;
  former: FormerAgent[] | undefined;
  members: Member[] | undefined;
  roles: RolesData;
  /** `agents.isPending` and `members.isPending`, as one key. */
  pending: string;
  loading: boolean;
  language: string;
  t: TFunction;
};

/**
 * The shared build: every row asking for the same query data gets the same maps back. Exported so a test can hold the
 * cache to that promise without rendering three hundred rows.
 */
export function directoryFor(input: DirectoryInput): Directory {
  const { orgId, agents, former, members, roles, pending, language, loading, t } = input;
  if (
    built &&
    built.orgId === orgId &&
    built.agents === agents &&
    built.former === former &&
    built.members === members &&
    built.roles === roles &&
    built.pending === pending &&
    built.language === language
  ) {
    return built.value;
  }
  const value = build(orgId, agents, former, members, roles?.roles, loading, t);
  built = {
    orgId,
    agents,
    former,
    members,
    roles,
    pending,
    language,
    value,
  };
  return value;
}

/** All the rows, faces and menus in a workspace share one set of queries and lookups. */
export const DirectoryContext = createContext<Directory | null>(null);

export function useDirectory(orgId: string) {
  const directory = useContext(DirectoryContext);
  if (!directory || directory.orgId !== orgId) throw new Error("useDirectory requires the matching OrgProvider");
  return directory;
}

/**
 * People and agents of the organization, by id and handle, for names and avatars. `agents` is what lists and pickers
 * offer (`listed`); the lookups also resolve an agent unlisted to me, whose messages and public card still show.
 * `enabled` is false on a suspended workspace's standing: the reads wait for it to come back.
 */
export function useDirectoryData(orgId: string, enabled: boolean) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const agents = useQuery({ ...agentsQuery(api, orgId), enabled });
  const former = useQuery({ ...formerAgentsQuery(api, orgId), enabled });
  const members = useQuery({ ...membersQuery(api, orgId), enabled });
  const roles = useQuery({ ...rolesQuery(api, orgId), enabled });
  return directoryFor({
    orgId,
    agents: agents.data,
    former: former.data,
    members: members.data,
    roles: roles.data as RolesData,
    pending: `${agents.isPending ? 1 : 0}${members.isPending ? 1 : 0}`,
    loading: agents.isPending || members.isPending,
    language: i18n.language,
    t,
  });
}
