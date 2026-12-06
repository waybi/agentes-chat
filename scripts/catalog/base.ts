/**
 * Which of main's runs a run compares its pictures with: the newest run of a commit the target is or descends from.
 * A pull request is then never blamed for what a commit before it changed while main's own run was still picturing,
 * nor for what main changed after it.
 *
 *   bun scripts/catalog/base.ts --target <revision> --out <dir> [--wait <seconds>]
 *   bun scripts/catalog/base.ts --from <runs.txt> [--from <runs.txt> ...] --out <dir>
 *
 * Downloads that run's `picture-manifest` into <dir>, after waiting (10 minutes at most) while that run is still
 * going, and those of up to ten main runs before it into <dir>/seen/<run id>: looks main drew before, which a story
 * that draws one of a few looks at random may repeat. With no such run, a target that can't be resolved, or main's
 * runs that can't be listed, it says why and exits 0: every picture then counts as added. GitHub's compare API tells
 * which commits the target descends from: a shallow checkout doesn't reach them, and a filtered fetch to deepen it
 * crashes some git versions.
 *
 * It writes the runs it brought to <dir>/runs.txt: main's run, then the earlier ones, or `none`. With `--from`, it
 * brings exactly the runs those files name, from jobs that each compared a part of one run's pictures; when they name
 * different runs, the parts were compared with different pictures of main's, and it says so and exits 1.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

export type MainRun = { databaseId: number; headSha: string; status: string; conclusion: string | null };

/**
 * The run to compare with, from main's runs newest first: "wait" while the nearest ancestor's run is still going,
 * null when no ancestor has a successful run. A failed run is passed over for an older one, and the run `self` (the
 * one asking) is never its own base.
 */
export function pickBase(
  runs: MainRun[],
  isAncestor: (sha: string) => boolean,
  self?: number,
): MainRun | "wait" | null {
  for (const run of runs) {
    if (run.databaseId === self || !isAncestor(run.headSha)) continue;
    if (run.status !== "completed") return "wait";
    if (run.conclusion === "success") return run;
  }
  return null;
}

/** Up to `max` of main's successful runs before `base`, newest first, of commits the target descends from. */
export function earlier(runs: MainRun[], isAncestor: (sha: string) => boolean, base: MainRun, max = 10) {
  const found: MainRun[] = [];
  for (const run of runs.slice(runs.indexOf(base) + 1)) {
    if (found.length === max) break;
    if (run.conclusion === "success" && isAncestor(run.headSha)) found.push(run);
  }
  return found;
}

/** The runs that every `runs.txt` names, base first, or null when they differ. */
export function agreed(files: string[]): number[] | null {
  const [first, ...rest] = files.map((f) => f.trim());
  if (first === undefined || rest.some((f) => f !== first)) return null;
  return first === "none" ? [] : first.split(/\s+/).map(Number);
}

const run = (command: string, args: string[]) => spawnSync(command, args, { encoding: "utf8" });

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      from: { type: "string", multiple: true },
      out: { type: "string" },
      wait: { type: "string", default: "600" },
    },
  });
  const repo = process.env.GITHUB_REPOSITORY;
  if (!(values.target || values.from) || !values.out || !repo) {
    throw new Error(
      "Usage: base.ts --target <revision> | --from <runs.txt>... --out <dir> [--wait <seconds>], with GITHUB_REPOSITORY set",
    );
  }
  const out = values.out;
  mkdirSync(out, { recursive: true });
  const download = (id: number, dir: string) =>
    run("gh", ["run", "download", String(id), "-R", repo, "-n", "picture-manifest", "-D", dir]).status === 0;
  const done: (runs: number[]) => never = (runs) => {
    writeFileSync(`${out}/runs.txt`, `${runs.length ? runs.join(" ") : "none"}\n`);
    process.exit(0);
  };

  if (values.from) {
    const runs = agreed(values.from.map((f) => readFileSync(f, "utf8")));
    if (!runs) {
      console.log("Not compared: the quarters compared with different main runs.");
      process.exit(1);
    }
    const [base, ...seen] = runs;
    if (base === undefined) {
      console.log("No pictures from main to compare with: every picture counts as added.");
      done([]);
    }
    for (const id of runs) {
      if (!download(id, id === base ? out : `${out}/seen/${id}`)) {
        console.log(`Not compared: main's run ${id}, which the quarters compared with, could not be downloaded.`);
        process.exit(1);
      }
    }
    console.log(
      `Comparing with main's run ${base}, as the quarters did, and with the looks of ${seen.length} earlier runs`,
    );
    done(runs);
  }
  if (!values.target) throw new Error("--target is required without --from");
  const self = Number(process.env.GITHUB_RUN_ID) || undefined;
  const resolved = run("git", ["rev-parse", "--verify", "--quiet", `${values.target}^{commit}`]);
  // A full sha the shallow checkout lacks (a push of several commits) is still known to GitHub.
  const target =
    resolved.status === 0 ? resolved.stdout.trim() : /^[0-9a-f]{40}$/.test(values.target) ? values.target : "";
  if (!target || /^0+$/.test(target)) {
    console.log(`The commit to compare with (${values.target}) is not known here: every picture counts as added.`);
    done([]);
  }
  const known = new Map<string, boolean>();
  const isAncestor = (sha: string) => {
    if (!known.has(sha)) {
      const got = run("gh", ["api", `repos/${repo}/compare/${sha}...${target}`, "--jq", ".status"]);
      known.set(sha, got.status === 0 && ["ahead", "identical"].includes(got.stdout.trim()));
    }
    return known.get(sha) as boolean;
  };
  const list = (): MainRun[] | null => {
    const got = run("gh", [
      "run",
      "list",
      "-R",
      repo,
      "-w",
      "catalog.yml",
      "-b",
      "main",
      "-e",
      "push",
      "-L",
      "40",
      "--json",
      "databaseId,headSha,status,conclusion",
    ]);
    try {
      if (got.status !== 0) throw new Error(got.stderr.trim());
      return JSON.parse(got.stdout) as MainRun[];
    } catch (e) {
      console.log(`Could not list main's runs: ${(e as Error).message}`);
      return null;
    }
  };
  const deadline = Date.now() + Number(values.wait) * 1000;
  let runs = list();
  if (!runs) {
    console.log("No pictures from main to compare with: every picture counts as added.");
    done([]);
  }
  let pick = pickBase(runs, isAncestor, self);
  while (pick === "wait" && Date.now() < deadline) {
    console.log("Main's run for this commit is still picturing: waiting for it.");
    await Bun.sleep(20_000);
    runs = list() ?? runs;
    pick = pickBase(runs, isAncestor, self);
  }
  if (pick === "wait") {
    console.log("Main's run did not finish in time: comparing with the one before it.");
    pick = pickBase(
      runs.filter((r) => r.status === "completed"),
      isAncestor,
      self,
    );
  }
  if (!pick || pick === "wait") {
    console.log("No pictures from main to compare with yet: every picture counts as added.");
    done([]);
  } else if (!download(pick.databaseId, out)) {
    console.log(`Main's run ${pick.databaseId} no longer has its pictures' list: every picture counts as added.`);
    done([]);
  } else {
    console.log(`Comparing with main's run ${pick.databaseId} (${pick.headSha.slice(0, 7)})`);
    const seen = earlier(runs, isAncestor, pick).filter((r) => download(r.databaseId, `${out}/seen/${r.databaseId}`));
    console.log(`Looks main drew before, from ${seen.length} earlier runs`);
    done([pick.databaseId, ...seen.map((r) => r.databaseId)]);
  }
}
