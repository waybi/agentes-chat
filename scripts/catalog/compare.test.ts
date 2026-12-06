import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Manifest, Shot } from "./capture";
import { compare, incomparable, kept, merge, names, summary } from "./compare";

const ENV = { chrome: "HeadlessChrome/140.0.0.0", os: "linux-x64", fonts: "abc" };

function manifest(stories: Record<string, Record<string, Shot>>, environment = ENV): Manifest {
  return {
    version: 1,
    commit: "c0ffee",
    environment,
    modes: [{ id: "light-1280", theme: "light", width: 1280, scale: 1, locale: "en" }],
    stories: Object.entries(stories).map(([id, shots]) => {
      const [title, name] = id.split("--") as [string, string];
      return { id, title: `Kit/${title}`, name, file: `./${title}.stories.tsx`, tags: [], shots };
    }),
  };
}
const h = (hash: string) => ({ hash, width: 10, height: 10 });

const base = manifest({
  "Button--Primary": { "light-1280": h("a1"), "dark-1280": h("a2") },
  "Button--Loading": { "light-1280": h("b1") },
  "Menu--Open": { "light-1280": h("c1") },
  "Old--Gone": { "light-1280": h("d1") },
});
const head = manifest({
  "Button--Primary": { "light-1280": h("a1"), "dark-1280": h("A2") },
  "Button--Loading": { "light-1280": h("B1") },
  "Menu--Open": { "light-1280": h("C1") },
  "Chip--New": { "light-1280": h("e1") },
  "Spinner--Spin": { "light-1280": { unstable: true } },
  "Broken--Throws": { "light-1280": { error: "storyThrewException: boom\nat x" } },
});

describe("compare", () => {
  test("by hash: changed, added, removed, unstable and broken", () => {
    const d = compare(head, base, null, false);
    expect(d.base_commit).toBe("c0ffee");
    expect(d.changed).toEqual([
      { story: "Button--Primary", mode: "dark-1280", before: "a2", after: "A2" },
      { story: "Button--Loading", mode: "light-1280", before: "b1", after: "B1" },
      { story: "Menu--Open", mode: "light-1280", before: "c1", after: "C1" },
    ]);
    expect(d.added).toEqual([{ story: "Chip--New", mode: "light-1280", after: "e1" }]);
    expect(d.removed).toEqual([{ story: "Old--Gone", mode: "light-1280", before: "d1" }]);
    expect(d.unstable).toEqual([{ story: "Spinner--Spin", mode: "light-1280" }]);
    expect(d.errors).toEqual([
      { story: "Broken--Throws", mode: "light-1280", message: "storyThrewException: boom\nat x" },
    ]);
  });

  test.each([
    ["nothing listed", null, false, "unlisted", 3],
    ["all listed by title", ["Kit/Button", "Kit/Menu/*"], false, "listed", 0],
    ["some listed", ["Kit/Button/*"], false, "unlisted", 1],
    ["none listed", [], false, "unlisted", 3],
    ["the kit changed, listed or not", ["Kit/**"], true, "needs_person", 0],
  ] as const)("%s: %s", (_, listed, kit, state, unlisted) => {
    const d = compare(head, base, listed ? [...listed] : null, kit);
    expect(d.state).toBe(state);
    expect(d.unlisted).toHaveLength(unlisted);
    expect(d.listed).toEqual(listed ? [...listed] : null);
  });

  test("nothing changed is none, even in the kit and with pictures added", () => {
    const same = manifest({
      ...Object.fromEntries(base.stories.map((s) => [s.id, s.shots])),
      "New--One": { x: h("n") },
    });
    expect(compare(same, base, null, true).state).toBe("none");
  });

  test.each([
    ["no base", null, "no pictures from main"],
    [
      "another Chrome",
      manifest({ "Button--Primary": { "light-1280": h("a1") } }, { ...ENV, chrome: "HeadlessChrome/141" }),
      "chrome HeadlessChrome/141 → HeadlessChrome/140.0.0.0",
    ],
  ])("%s: everything added, nothing changed, and the summary says why", (_, other, why) => {
    const d = compare(head, other, null, true);
    expect(d.changed).toEqual([]);
    expect(d.removed).toEqual([]);
    expect(d.added).toHaveLength(5);
    expect(d.state).toBe("none");
    const text = summary(d, head, incomparable(head, other));
    expect(text).toContain(why);
    expect(text).not.toContain("Compared with main at");
  });

  test("the summary: titles people can paste into a Pictures line, and how to", () => {
    const d = compare(head, base, null, false);
    const text = summary(d, head, null);
    expect(text).toContain("3 changed, 3 of them not listed by the author.");
    expect(text).toContain(
      "3 pictures changed, 1 added, 1 removed, 1 unstable, 1 broken, 0 blank.\n\nCompared with main at `c0ffee`.",
    );
    expect(text).not.toContain("Blank");
    expect(text).toContain("- Kit/Button/Primary\n- Kit/Button/Loading\n- Kit/Menu/Open");
    expect(text).toContain("- Kit/Spinner/Spin (light-1280)");
    expect(text).toContain("- Kit/Broken/Throws (light-1280): storyThrewException: boom\n");
    expect(text).toContain("`Pictures: Kit/Actions/Button`");
    expect(text).not.toContain("<img");
  });

  test("blank pictures are listed after the broken ones, but for stories meant to draw nothing; nothing fails", () => {
    const flat = { "light-1280": { hash: "f", width: 1280, height: 56, flat: true as const } };
    const meant = manifest({
      ...Object.fromEntries(head.stories.map((s) => [s.id, s.shots])),
      "Glow--Soft": flat,
      "Gap--Empty": flat,
    });
    (meant.stories.at(-1) as Manifest["stories"][number]).tags = ["renders-nothing"];
    const d = compare(meant, base, ["Kit/**"], false);
    expect(d.state).toBe("listed");
    const text = summary(d, meant, null);
    expect(text).toContain("1 broken, 1 blank.");
    expect(text).toEndWith(
      "Broken:\n- Kit/Broken/Throws (light-1280): storyThrewException: boom\n\nBlank (one flat colour, the story draws nothing):\n- Kit/Glow/Soft (light-1280)\n",
    );
  });

  test("at most 20 names, then how many more", () => {
    const list = Array.from({ length: 23 }, (_, i) => `S${i}`);
    expect(names(list)).toHaveLength(21);
    expect(names(list).at(-1)).toBe("- and 3 more");
    expect(names(["a", "a", "b"])).toEqual(["- a", "- b"]);
  });

  test("shards read as one run; shards of two environments don't", () => {
    const a = manifest({ "A--x": { m: h("1") } });
    const b = manifest({ "B--y": { m: h("2") } });
    expect(merge([b, a]).stories.map((s) => s.id)).toEqual(["A--x", "B--y"]);
    expect(() => merge([a, manifest({}, { ...ENV, fonts: "other" })])).toThrow();
  });
});

describe("a second take of what seems to have changed", () => {
  const main = manifest({
    "Pixels--Same": { m: h("s1") },
    "Pixels--Main": { m: h("m1") },
    "Pixels--Third": { m: h("t1") },
    "Pixels--Shaky": { m: h("u1") },
    "Pixels--Broken": { m: h("b1") },
    "Pixels--Gone": { m: h("g1") },
    "Pixels--Restless": { m: { unstable: true } },
    "Pixels--Kept": { m: h("k1") },
  });
  const first = manifest({
    "Pixels--Same": { m: h("S1") },
    "Pixels--Main": { m: h("M1") },
    "Pixels--Third": { m: h("T1") },
    "Pixels--Shaky": { m: h("U1") },
    "Pixels--Broken": { m: h("B1") },
    "Pixels--Gone": { m: h("G1") },
    "Pixels--Restless": { m: h("r1") },
    "Pixels--Kept": { m: h("k1") },
  });
  const again = manifest({
    "Pixels--Same": { m: h("S1") },
    "Pixels--Main": { m: h("m1") },
    "Pixels--Third": { m: h("T2") },
    "Pixels--Shaky": { m: { unstable: true } },
    "Pixels--Broken": { m: { error: "Capture failed: timeout" } },
  });

  test("changed only when it repeats; main's look again, another look, unstable, broken or missing: unstable", () => {
    const d = compare(first, main, null, false, again);
    expect(d.changed).toEqual([{ story: "Pixels--Same", mode: "m", before: "s1", after: "S1" }]);
    expect(d.unstable.map((x) => x.story).sort()).toEqual([
      "Pixels--Broken",
      "Pixels--Gone",
      "Pixels--Main",
      "Pixels--Restless",
      "Pixels--Shaky",
      "Pixels--Third",
    ]);
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
    expect(d.unlisted).toEqual([{ story: "Pixels--Same", mode: "m" }]);
  });

  test("a picture unstable on main is never compared, with or without a second take", () => {
    const d = compare(first, main, null, false);
    expect(d.unstable).toEqual([{ story: "Pixels--Restless", mode: "m" }]);
    expect(d.changed).toHaveLength(6);
    expect(d.added).toEqual([]);
  });

  test("a pull request whose only changes do not repeat changed nothing", () => {
    const repeatsMain = manifest(Object.fromEntries(main.stories.map((s) => [s.id, s.shots])));
    const d = compare(first, main, null, true, repeatsMain);
    expect(d.changed).toEqual([]);
    expect(d.state).toBe("none");
    expect(summary(d, first, null, { base: main, again: repeatsMain })).toContain("No picture changed.");
  });

  test("main keeps no hash that did not repeat; the summary says why each picture is unstable", () => {
    const head = manifest({
      ...Object.fromEntries(first.stories.map((s) => [s.id, s.shots])),
      "Spin--It": { m: { unstable: true } },
    });
    const d = compare(head, main, null, false, again);
    const shots = Object.fromEntries(kept(head, d, main, again).stories.map((s) => [s.id, s.shots.m]));
    expect(shots).toEqual({
      "Pixels--Same": h("S1"),
      "Pixels--Main": { unstable: true },
      "Pixels--Third": { unstable: true },
      "Pixels--Shaky": { unstable: true },
      "Pixels--Broken": { unstable: true },
      "Pixels--Gone": { unstable: true },
      "Pixels--Restless": h("r1"),
      "Pixels--Kept": h("k1"),
      "Spin--It": { unstable: true },
    });
    const text = summary(d, head, null, { base: main, again });
    expect(text).toContain("1 pictures changed, 0 added, 0 removed, 7 unstable");
    expect(text).toContain("Unstable (not counted as changed):");
    expect(text).toContain("- Kit/Pixels/Main (m): differs from one take to the next");
    expect(text).toContain("- Kit/Pixels/Third (m): differs from one take to the next");
    expect(text).toContain("- Kit/Pixels/Shaky (m): two pictures in a row differ in the second take");
    expect(text).toContain("- Kit/Pixels/Broken (m): broken in the second take: Capture failed: timeout");
    expect(text).toContain("- Kit/Pixels/Gone (m): missing from the second take");
    expect(text).toContain("- Kit/Pixels/Restless (m): unstable on main, not compared");
    expect(text).toContain("- Kit/Spin/It (m): two pictures in a row differ");
  });

  test("a look an earlier run of main drew is no change, and is not pictured again", () => {
    const earlier = manifest({ "Pixels--Same": { m: h("S1") }, "Pixels--Main": { m: { unstable: true } } });
    const d = compare(first, main, null, true, undefined, [earlier]);
    expect(d.changed.map((x) => x.story)).not.toContain("Pixels--Same");
    expect(d.unstable).toContainEqual({ story: "Pixels--Same", mode: "m" });
    expect(summary(d, first, null, { base: main, seen: [earlier] })).toContain(
      "- Kit/Pixels/Same (m): main drew this look before",
    );
    const keeps = kept(first, d, main, undefined, [earlier]).stories.find((s) => s.id === "Pixels--Same");
    expect(keeps?.shots.m).toEqual(h("S1"));
  });

  test("a blank picture the second take did not repeat stays blank", () => {
    const flat = { hash: "F1", width: 10, height: 10, flat: true as const };
    const head = manifest({ "Glow--Soft": { m: flat } });
    const d = compare(head, manifest({ "Glow--Soft": { m: h("f1") } }), null, false, manifest({}));
    expect(d.unstable).toEqual([{ story: "Glow--Soft", mode: "m" }]);
    expect(kept(head, d, null, manifest({})).stories[0]?.shots.m).toEqual(flat);
  });

  test("a second take from another environment is refused", () => {
    expect(() => compare(first, main, null, false, manifest({}, { ...ENV, fonts: "other" }))).toThrow();
  });
});

describe("the headline", () => {
  const d = compare(head, base, null, false);

  test("a pull request's says what the author did not list, and how to list it", () => {
    const text = summary(d, head, null, { base, pr: true });
    expect(text).toContain("\n3 changed, 3 of them not listed by the author.\n");
    expect(text).toContain("`Pictures: Kit/Actions/Button`");
  });

  test("a push's says what changed since the commit it was compared with, and nothing about listing", () => {
    const text = summary(d, head, null, { base, pr: false });
    expect(text).toContain("\n3 changed since `c0ffee`.\n");
    expect(text).not.toContain("not listed");
    expect(text).not.toContain("Pictures:");
  });
});

test("the command: a push's second take, read from files", () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-compare-"));
  try {
    const files = {
      head: manifest({ "A--x": { m: h("A1") }, "B--y": { m: h("B1") } }),
      base: manifest({ "A--x": { m: h("a1") }, "B--y": { m: h("b1") } }),
      again: manifest({ "A--x": { m: h("A1") }, "B--y": { m: h("b1") } }),
    };
    for (const [name, m] of Object.entries(files)) writeFileSync(join(dir, `${name}.json`), JSON.stringify(m));
    const args = Object.keys(files).flatMap((name) => [`--${name}`, join(dir, `${name}.json`)]);
    const run = Bun.spawnSync(["bun", join(import.meta.dir, "compare.ts"), ...args, "--out", join(dir, "out")]);
    expect(run.exitCode).toBe(0);
    const diff = JSON.parse(readFileSync(join(dir, "out", "diff.json"), "utf8"));
    expect(diff.changed).toEqual([{ story: "A--x", mode: "m", before: "a1", after: "A1" }]);
    expect(diff.unstable).toEqual([{ story: "B--y", mode: "m" }]);
    const shots = JSON.parse(readFileSync(join(dir, "out", "manifest.json"), "utf8")).stories.map(
      (s: Manifest["stories"][number]) => s.shots.m,
    );
    expect(shots).toEqual([h("A1"), { unstable: true }]);
    expect(readFileSync(join(dir, "out", "summary.md"), "utf8")).toContain("1 changed since `c0ffee`.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
