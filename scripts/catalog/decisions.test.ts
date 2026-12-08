import { describe, expect, test } from "bun:test";
import { carry, type Decision } from "./decisions";
import { fakeFetch } from "./fake-fetch";
import { BOT, commentHead, OLD_CONTEXT, parseComment } from "./report";

const ENV = {
  PICTURES_URL: "https://pictures.example.com",
  PICTURES_TOKEN: "test-token-not-real",
  GITHUB_TOKEN: "fake-github-token",
  GITHUB_REPOSITORY: "acme/app",
};
const decision = (over: Partial<Decision>): Decision => ({
  id: "d1",
  repo: "acme/app",
  pr: 7,
  commit: "head2222abc",
  state: "accepted",
  note: "",
  at: "2026-10-14T13:44:00Z",
  ...over,
});
const data = { commit: "head2222abc", changed: 12, unlisted: 0, url: "https://pictures.example.com/pr/7", fork: false };
const existing = `${commentHead(data, "12 changed. Waiting for a person.")}\nChanged:\n- Kit/Actions/Button/Primary`;

function service(decisions: Decision[], body: string | null, comments: { id: number; body: string }[]) {
  return fakeFetch({
    "GET /api/ci/decisions": () => ({ decisions }),
    "POST /api/ci/decisions/ack": () => ({}),
    "GET /repos/acme/app/pulls/\\d+": () => ({ body, head: { repo: { full_name: "acme/app" } } }),
    "GET /repos/acme/app/issues/\\d+/comments": () => comments.map((c) => ({ user: { login: BOT }, ...c })),
    "POST /repos/acme/app/statuses/\\w+": () => ({}),
    "PATCH /repos/acme/app/issues/comments/\\d+": () => ({}),
  });
}

describe("decisions", () => {
  test("nothing configured: one line, no call", async () => {
    const { fetch, calls } = fakeFetch({});
    const lines: string[] = [];
    await carry({ GITHUB_TOKEN: "x" }, fetch, (l) => lines.push(l));
    expect(calls).toEqual([]);
    expect(lines).toHaveLength(1);
  });

  test("sent back: a failing status, the comment's first lines rewritten with the note, then acknowledged", async () => {
    const { fetch, calls } = service(
      [decision({ state: "sent_back", note: "The menu's edge moved by 2 px." })],
      "Pictures: Kit/Actions/*",
      [{ id: 42, body: existing }],
    );
    const lines: string[] = [];
    await carry(ENV, fetch, (l) => lines.push(l));
    const statuses = calls.filter((c) => c.url.includes("/statuses/"));
    expect(statuses.map((c) => (c.body as { context: string }).context)).toEqual([OLD_CONTEXT, "Pictures"]);
    for (const status of statuses) {
      expect(status).toMatchObject({
        url: "https://api.github.com/repos/acme/app/statuses/head2222abc",
        body: { state: "failure", description: "12 changed. Sent back with a note.", target_url: data.url },
      });
    }
    const body = (calls.find((c) => c.method === "PATCH")?.body as { body: string } | undefined)?.body ?? "";
    expect(body).toContain("**Pictures:** 12 changed. Sent back with a note.");
    expect(body).toContain("Note: The menu's edge moved by 2 px.");
    expect(body).toContain("- Kit/Actions/Button/Primary");
    expect(body).not.toContain("Waiting");
    expect(parseComment(body).data).toEqual(data);
    expect(calls.at(-1)).toMatchObject({
      url: "https://pictures.example.com/api/ci/decisions/ack",
      body: { ids: ["d1"] },
    });
    expect(lines).toEqual(["Pictures decisions: 1 carried to GitHub."]);
  });

  test("PICTURES_COMMENTS on and no Pictures: line: the status and the comment still follow the decision", async () => {
    const { fetch, calls } = service([decision({ state: "sent_back", note: "Too tight." })], "Fixes it.", [
      { id: 42, body: existing },
    ]);
    await carry({ ...ENV, PICTURES_COMMENTS: "on" }, fetch, () => {});
    expect(calls.find((c) => c.url.includes("/statuses/"))?.body).toMatchObject({ state: "failure" });
    const body = (calls.find((c) => c.method === "PATCH")?.body as { body: string } | undefined)?.body ?? "";
    expect(body).toContain("Note: Too tight.");
  });

  test("an older commit's decision sets that commit's status and leaves the newer comment alone", async () => {
    const { fetch, calls } = service([decision({ commit: "old1111" })], null, [{ id: 42, body: existing }]);
    await carry({ ...ENV, PICTURES_COMMENTS: "on" }, fetch, () => {});
    expect(calls.find((c) => c.url.includes("/statuses/"))).toMatchObject({
      url: "https://api.github.com/repos/acme/app/statuses/old1111",
      body: { state: "success", description: "Accepted by a maintainer." },
    });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  test("accepted: the status keeps the run's added and broken counts", async () => {
    const counted = commentHead(
      { ...data, added: 2, broken: 1 },
      "12 changed. Waiting for a person. (2 added, 1 broken)",
    );
    const { fetch, calls } = service([decision({})], "Pictures: none", [{ id: 42, body: counted }]);
    await carry(ENV, fetch, () => {});
    const described = calls
      .filter((c) => c.url.includes("/statuses/"))
      .map((c) => (c.body as { description: string }).description);
    expect(described).toEqual([
      "12 changed. Accepted by a maintainer. (2 added, 1 broken)",
      "12 changed. Accepted by a maintainer. (2 added, 1 broken)",
    ]);
  });

  test("a pull request that didn't opt in gets the earlier status name only; another repository's decision waits", async () => {
    const { fetch, calls } = service([decision({}), decision({ id: "d2", repo: "acme/other" })], "Fixes it.", []);
    const lines: string[] = [];
    await carry(ENV, fetch, (l) => lines.push(l));
    expect(calls.filter((c) => c.url.includes("/statuses/")).map((c) => c.body)).toEqual([
      { context: OLD_CONTEXT, state: "success", description: "Accepted by a maintainer." },
    ]);
    expect(calls.some((c) => c.url.includes("/comments"))).toBe(false);
    expect(calls.at(-1)?.body).toEqual({ ids: ["d1"] });
    expect(lines.at(-1)).toContain("1 for other repositories left");
  });

  test("a GitHub failure leaves the decision unacknowledged, to come again", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /api/ci/decisions": () => ({ decisions: [decision({})] }),
      "GET /repos/acme/app/pulls/7": () => new Response("Bad credentials", { status: 401 }),
    });
    expect(await carry(ENV, fetch, () => {})).toBe(1);
    expect(calls.some((c) => c.url.endsWith("/ack"))).toBe(false);
  });
});
