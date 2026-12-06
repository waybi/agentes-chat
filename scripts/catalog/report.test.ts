import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Manifest } from "./capture";
import type { Diff } from "./compare";
import { fakeFetch } from "./fake-fetch";
import { comment, hashesToSend, MARKER, parseComment, report, statusOf } from "./report";

const dir = mkdtempSync(join(tmpdir(), "catalog-report-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const manifest: Manifest = {
  version: 1,
  commit: "merge0000",
  environment: { chrome: "HeadlessChrome/140", os: "linux-x64", fonts: "f" },
  modes: [{ id: "light-1280", theme: "light", width: 1280, scale: 1, locale: "en" }],
  stories: [
    {
      id: "kit-button--primary",
      title: "Kit/Actions/Button",
      name: "Primary",
      file: "./Button.stories.tsx",
      tags: [],
      shots: { "light-1280": { hash: "aa", width: 1, height: 1 }, "dark-1280": { hash: "bb", width: 1, height: 1 } },
    },
    {
      id: "kit-chip--new",
      title: "Kit/Chip",
      name: "New",
      file: "./Chip.stories.tsx",
      tags: [],
      shots: { "light-1280": { hash: "cc", width: 1, height: 1 }, "dark-1280": { unstable: true } },
    },
  ],
};
const diff: Diff = {
  base_commit: "main1111",
  changed: [{ story: "kit-button--primary", mode: "light-1280", before: "a0", after: "aa" }],
  added: [{ story: "kit-chip--new", mode: "light-1280", after: "cc" }],
  removed: [],
  unstable: [{ story: "kit-chip--new", mode: "dark-1280" }],
  errors: [],
  listed: null,
  unlisted: [{ story: "kit-button--primary", mode: "light-1280" }],
  state: "needs_person",
};

function event(body: string | null, headRepo = "acme/app") {
  const file = join(dir, `event-${Math.random()}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      pull_request: {
        number: 7,
        title: "Rounder buttons",
        body,
        html_url: "https://github.com/acme/app/pull/7",
        draft: false,
        user: { login: "walter" },
        head: { sha: "head2222abc", repo: { full_name: headRepo } },
        base: { repo: { full_name: "acme/app" } },
      },
    }),
  );
  return file;
}

const pictures = join(dir, "pictures");
mkdirSync(pictures, { recursive: true });
for (const h of ["aa", "bb", "cc"]) writeFileSync(join(pictures, `${h}.png`), `png ${h}`);
const input = { manifest, diff, kit: true, pictures: [pictures], coverage: null, catalog: null };
const SITE = { PICTURES_URL: "https://pictures.example.com/", PICTURES_TOKEN: "test-token-not-real" };
const GH = { GITHUB_TOKEN: "fake-github-token", GITHUB_REPOSITORY: "acme/app" };

describe("statuses, worded as the table says", () => {
  test.each([
    ["none", 0, 0, "success", "No picture changed"],
    ["listed", 4, 0, "success", "4 changed, all listed by the author"],
    ["unlisted", 5, 2, "success", "2 changed that the author did not list"],
    ["needs_person", 12, 0, "success", "12 changed in the kit"],
    ["waiting", 12, 0, "pending", "12 changed. Waiting for a person."],
    ["accepted", 12, 0, "success", "12 changed. Accepted by a maintainer."],
    ["sent_back", 12, 0, "failure", "12 changed. Sent back with a note."],
    ["accepted", null, 0, "success", "Accepted by a maintainer."],
  ] as const)("%s", (state, changed, unlisted, want, description) => {
    expect(statusOf(state, changed, unlisted)).toEqual({ state: want, description });
  });
});

describe("report", () => {
  test("nothing configured: one line, no call", async () => {
    const { fetch, calls } = fakeFetch({});
    const lines: string[] = [];
    await report(input, { GITHUB_EVENT_PATH: event(null) }, fetch, (l) => lines.push(l));
    await report({ ...input, diff: null }, {}, fetch, (l) => lines.push(l));
    expect(calls).toEqual([]);
    expect(lines).toHaveLength(2);
  });

  test("a pull request with the service: the missing pictures with their before, then the run", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": (b) => ({ missing: (b as { hashes: string[] }).hashes }),
      "PUT /api/ci/blobs/\\w+": () => new Response("", { status: 201 }),
      "POST /api/ci/runs": () => ({ state: "waiting", url: "https://pictures.example.com/pr/7", waiting: true }),
    });
    const lines: string[] = [];
    await report(input, { ...SITE, GITHUB_EVENT_PATH: event("Rounder.") }, fetch, (l) => lines.push(l));
    expect(calls[0]?.body).toEqual({ hashes: ["a0", "aa", "cc"] });
    expect(calls.filter((c) => c.method === "PUT").map((c) => c.url)).toEqual([
      "https://pictures.example.com/api/ci/blobs/aa",
      "https://pictures.example.com/api/ci/blobs/cc",
    ]);
    const run = calls.find((c) => c.url.endsWith("/api/ci/runs"));
    expect(run?.body).toMatchObject({
      repo: "acme/app",
      pr: { number: 7, author: "walter", draft: false },
      commit: "head2222abc",
      kit: true,
      diff: { state: "needs_person" },
    });
    expect(lines[0]).toBe("Pictures: waiting, https://pictures.example.com/pr/7 (2 pictures sent, 1 not found here)");
    // Not opted in: GitHub hears nothing.
    expect(calls.some((c) => new URL(c.url).host === "api.github.com")).toBe(false);
  });

  test("opted in by a Pictures line: the status and one comment, with no picture in it", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /repos/acme/app/issues/7/comments": () => [{ id: 1, body: "Looks good" }],
      "POST /repos/acme/app/statuses/head2222abc": () => ({}),
      "POST /repos/acme/app/issues/7/comments": () => ({}),
    });
    await report(input, { ...GH, GITHUB_EVENT_PATH: event("Pictures: none") }, fetch, () => {});
    const status = calls.find((c) => c.url.includes("/statuses/"));
    expect(status?.body).toEqual({ context: "Pictures", state: "success", description: "1 changed in the kit" });
    const posted = calls.find((c) => c.method === "POST" && c.url.endsWith("/comments"))?.body as { body: string };
    expect(posted.body).toStartWith(MARKER);
    expect(posted.body).toContain("**Pictures:** 1 changed in the kit");
    expect(posted.body).toContain("- Kit/Actions/Button/Primary");
    expect(posted.body).toContain("Kit/Chip/New (dark-1280)");
    expect(posted.body).not.toMatch(/<img|\.png|!\[/);
  });

  test("the comment is edited in place, and the page linked, when the service is set", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: [] }),
      "POST /api/ci/runs": () => ({ state: "accepted", url: "https://pictures.example.com/pr/7", waiting: false }),
      "GET /repos/acme/app/issues/7/comments": () => [{ id: 42, body: `${MARKER}\nold` }],
      "POST /repos/acme/app/statuses/head2222abc": () => ({}),
      "PATCH /repos/acme/app/issues/comments/42": () => ({}),
    });
    await report(input, { ...SITE, ...GH, PICTURES_COMMENTS: "on", GITHUB_EVENT_PATH: event(null) }, fetch, () => {});
    expect(calls.find((c) => c.url.includes("/statuses/"))?.body).toMatchObject({
      state: "success",
      description: "1 changed. Accepted by a maintainer.",
      target_url: "https://pictures.example.com/pr/7",
    });
    const patched = calls.find((c) => c.method === "PATCH")?.body as { body: string };
    expect(patched.body).toContain("[See the pictures](https://pictures.example.com/pr/7)");
    expect(parseComment(patched.body).data).toEqual({
      commit: "head2222abc",
      changed: 1,
      unlisted: 1,
      url: "https://pictures.example.com/pr/7",
      fork: false,
    });
  });

  test("a fork: names only, a line that pictures aren't available, and a read-only token is no failure", async () => {
    const { fetch } = fakeFetch({
      "GET /repos/acme/app/issues/7/comments": () => [],
      "POST /repos/acme/app/statuses/head2222abc": () => new Response("Resource not accessible", { status: 403 }),
    });
    const lines: string[] = [];
    await report(input, { ...GH, GITHUB_EVENT_PATH: event("Pictures: none", "joao/app") }, fetch, (l) => lines.push(l));
    expect(lines.at(-1)).toContain("403");
    const body = comment(
      diff,
      manifest,
      { commit: "head2222abc", changed: 1, unlisted: 1, url: null, fork: true },
      "1 changed in the kit",
    );
    expect(body).toContain("Pictures are not available for pull requests from forks");
    expect(body).not.toContain("See the pictures");
  });

  test("main: every picture, the manifest with the coverage, and the catalog", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": () => ({ missing: ["bb"] }),
      "PUT /api/ci/blobs/bb": () => new Response("", { status: 201 }),
      "POST /api/ci/main": () => ({}),
      "PUT /api/ci/catalog/merge0000": () => new Response("", { status: 201 }),
    });
    const lines: string[] = [];
    const catalog = new Uint8Array([31, 139]);
    await report({ ...input, diff: null, coverage: { kit: 1 }, catalog }, SITE, fetch, (l) => lines.push(l));
    expect(calls[0]?.body).toEqual({ hashes: ["aa", "bb", "cc"] });
    expect(calls.find((c) => c.url.endsWith("/api/ci/main"))?.body).toEqual({
      commit: "merge0000",
      manifest,
      coverage: { kit: 1 },
    });
    expect(calls.every((c) => c.url.startsWith("https://pictures.example.com/api/ci/"))).toBe(true);
    expect(lines).toEqual(["Pictures: main at merge00 sent, 1 new pictures and the catalog."]);
  });

  test("in two halves: the pictures (and main's catalog) alone, then the run with no picture", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/ci/blobs/missing": (b) => ({ missing: (b as { hashes: string[] }).hashes }),
      "PUT /api/ci/blobs/\\w+": () => new Response("", { status: 201 }),
      "PUT /api/ci/catalog/merge0000": () => new Response("", { status: 201 }),
      "POST /api/ci/runs": () => ({ state: "waiting", url: "https://pictures.example.com/pr/7", waiting: true }),
      "POST /api/ci/main": () => ({}),
    });
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    const env = { ...SITE, GITHUB_EVENT_PATH: event("Rounder.") };
    const catalog = new Uint8Array([31, 139]);

    await report({ ...input, part: "blobs" }, env, fetch, log);
    await report({ ...input, diff: null, catalog, part: "blobs" }, SITE, fetch, log);
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/ci/blobs/missing",
      "PUT /api/ci/blobs/aa",
      "PUT /api/ci/blobs/cc",
      "POST /api/ci/blobs/missing",
      "PUT /api/ci/blobs/aa",
      "PUT /api/ci/blobs/bb",
      "PUT /api/ci/blobs/cc",
      "PUT /api/ci/catalog/merge0000",
    ]);
    expect(lines).toEqual([
      "Pictures: 2 new pictures sent, 1 not found here.",
      "Pictures: 3 new pictures sent and the catalog.",
    ]);

    calls.length = 0;
    lines.length = 0;
    await report({ ...input, part: "run" }, env, fetch, log);
    await report({ ...input, diff: null, coverage: { kit: 1 }, part: "run" }, SITE, fetch, log);
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/ci/runs",
      "POST /api/ci/main",
    ]);
    expect(lines).toEqual([
      "Pictures: waiting, https://pictures.example.com/pr/7",
      "Pictures: no status or comment on this pull request (its author didn't opt in); see the job summary.",
      "Pictures: main at merge00 sent.",
    ]);
  });

  test("a service that fails fails the report", async () => {
    const { fetch } = fakeFetch({ "POST /api/ci/blobs/missing": () => new Response("down", { status: 502 }) });
    await expect(report({ ...input, diff: null }, SITE, fetch, () => {})).rejects.toThrow("502");
  });

  test("what a pull request sends: changed with its before, and added; main sends all", () => {
    expect(hashesToSend(manifest, diff)).toEqual(["a0", "aa", "cc"]);
    expect(hashesToSend(manifest, null)).toEqual(["aa", "bb", "cc"]);
  });
});
