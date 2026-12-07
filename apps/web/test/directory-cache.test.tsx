import { expect, test } from "bun:test";
import type { Agent, FormerAgent, Member, OrgRole } from "@agenteschat/client";
import type { TFunction } from "i18next";
import { directoryFor } from "@/hooks/useDirectory";

const t = ((key: string) => key) as unknown as TFunction;
const agents = [{ id: "a-1", name: "Ada", handle: "ada", listed: true }] as Agent[];
const former: FormerAgent[] = [];
const members: Member[] = [];
const roles: { roles: OrgRole[] } = { roles: [] };

const base = {
  orgId: "org-1",
  agents,
  former,
  members,
  roles,
  pending: "00",
  loading: false,
  language: "en",
  t,
};

test("rows opening together share one directory build; a new list or a pending flag builds again", () => {
  const first = directoryFor(base);
  expect(directoryFor({ ...base })).toBe(first);

  const nextAgents = [...agents];
  const changed = directoryFor({ ...base, agents: nextAgents });
  expect(changed).not.toBe(first);

  // `loading` is part of what a row reads: a pending list must not reuse the loaded build.
  const pending = directoryFor({ ...base, agents: nextAgents, pending: "10", loading: true });
  expect(pending).not.toBe(changed);
  expect(pending.loading).toBe(true);
  expect(directoryFor({ ...base, agents: nextAgents, pending: "10", loading: true })).toBe(pending);
});
