/**
 * Carries a person's decisions on changed pictures from the private review service to GitHub: the commit statuses
 * (`contexts` in report.ts) and the pull request's comment, then tells the service they arrived. Keeps no state of its own: a decision
 * not acknowledged comes again next time. Needs PICTURES_URL, PICTURES_TOKEN, GITHUB_TOKEN and GITHUB_REPOSITORY.
 *
 *   bun scripts/catalog/decisions.ts
 */
import { commentHead, contexts, github, HttpError, optedIn, parseComment, site, statusOf } from "./report";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;

export type Decision = {
  id: string;
  repo: string;
  pr: number;
  commit: string;
  state: "accepted" | "sent_back";
  note: string;
  at: string;
};

export async function carry(env: Env, fetch: Fetch, log: (line: string) => void) {
  if (!env.PICTURES_URL || !env.PICTURES_TOKEN || !env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) {
    log("Pictures decisions: PICTURES_URL, PICTURES_TOKEN or GITHUB_TOKEN is not set, nothing to carry.");
    return;
  }
  const service = site(fetch, env);
  const gh = github(fetch, env);
  const { decisions } = (await service.json("GET", "/api/ci/decisions")) as { decisions: Decision[] };
  // Another repository's decisions wait for that repository's own run: this token can't write there.
  const mine = decisions.filter((d) => d.repo === env.GITHUB_REPOSITORY);
  const done: string[] = [];
  let failed = 0;
  for (const d of mine) {
    try {
      const pr = await gh.pull(d.repo, d.pr);
      const found = optedIn(env, pr.body) ? await gh.findComment(d.repo, d.pr) : null;
      const { data, rest } = parseComment(found?.body ?? "");
      const same = data?.commit === d.commit ? data : null;
      // The same added and broken counts as the run's own status, so a decision changes only what it decides.
      const more = { added: same?.added ?? 0, broken: same?.broken ?? 0 };
      const status = statusOf(d.state, same?.changed ?? null, 0, "", more);
      for (const context of contexts(env, pr.body))
        await gh.status(d.repo, d.commit, status, same?.url ?? null, context);
      // A comment about a newer commit stays as it is: this decision is about an older one.
      if (found && same) {
        const note = d.state === "sent_back" && d.note ? d.note : undefined;
        const body = `${commentHead(same, status.description, note)}${rest}`;
        await gh.putComment(d.repo, d.pr, body, false);
      }
      done.push(d.id);
    } catch (e) {
      failed++;
      log(`Pictures decisions: #${d.pr} at ${d.commit.slice(0, 7)} not carried: ${(e as Error).message}`);
      if (!(e instanceof HttpError)) throw e;
    }
  }
  if (done.length) await service.json("POST", "/api/ci/decisions/ack", { ids: done });
  log(
    `Pictures decisions: ${done.length} carried to GitHub${failed ? `, ${failed} failed and come again next time` : ""}${decisions.length > mine.length ? `, ${decisions.length - mine.length} for other repositories left` : ""}.`,
  );
  return failed;
}

if (import.meta.main) {
  const failed = await carry(process.env, fetch, console.log);
  if (failed) process.exitCode = 1;
}
