// 受付の Worker（pami）。
//
// - GitHub の Webhook を受ける。届いたものは、キューに入れてすぐに返す。
// - キューから取り出して、Pull Request を検査し、結果をチェックとして返す。
// - 反映の Worker と登録用の Worker に頼まれて、main の定義を読み、結果を GitHub に書く。
//
// 持つ鍵は、GitHub App の鍵と、Webhook の鍵だけ。エックスサーバーの鍵は持たない。
// GitHub に書くもの（チェックの結果と Issue）には、用途の名前だけを書く。

import { approverNames, missingApprovals } from "../../tools/lib/levels.mjs";
import { isCloudflarePath } from "../../tools/lib/cloudflare/definitions.mjs";
import { checkReport } from "../../tools/lib/report.mjs";
import { GitHub, verifySignature } from "./github.mjs";

export const BRANCH = "main";
export const CHECK_NAME = "Pami の検査";
export const APPROVAL_NAME = "Pami の承認";
export const SYNC_NAME = "メールの反映";
export const REGISTER_NAME = "パスワードの申請";
// 反映の結果のチェックの名前。頼む側は、種類だけを選べる。
const REPORT_NAMES = { mail: SYNC_NAME, register: REGISTER_NAME };
// 申請者を調べられるファイル。
const APPLICANT_PATHS = ["mail/admin.json"];
export const ISSUE_TITLE = "メールの照合で、知らせることが見つかりました";
// wrangler.jsonc の max_retries（2）に 1 を足した数。最後の試みかどうかを知るために使う。
export const MAX_ATTEMPTS = 3;
const PULL_ACTIONS = ["opened", "reopened", "synchronize", "edited", "ready_for_review"];
const REVIEW_ACTIONS = ["submitted", "edited", "dismissed"];
const CONCLUSIONS = ["success", "failure", "neutral"];

const text = (body, status) => new Response(body, { status });

// Webhook の内容から、キューに入れる仕事を決める。queue は、入れるキューの名前（JOBS か MAIL）。
export function jobsFor(event, payload) {
  if (event === "pull_request") {
    if (!PULL_ACTIONS.includes(payload.action)) return [];
    if (payload.pull_request?.base?.ref !== BRANCH) return [];
    return [{ queue: "JOBS", body: { type: "check", number: payload.pull_request.number } }];
  }
  if (event === "pull_request_review") {
    // 承認が付いたか、取り消されたら、承認がそろっているかを判定し直す。
    if (!REVIEW_ACTIONS.includes(payload.action)) return [];
    if (payload.pull_request?.base?.ref !== BRANCH) return [];
    return [{ queue: "JOBS", body: { type: "check", number: payload.pull_request.number } }];
  }
  if (event === "push") {
    if (payload.ref !== `refs/heads/${BRANCH}` || payload.deleted) return [];
    // main が動いたら、反映する。開いている Pull Request の検査もやり直す。判定の規則が変わったかもしれないため。
    return [
      { queue: "MAIL", body: { type: "apply" } },
      { queue: "REGISTER", body: { type: "sync" } },
      { queue: "JOBS", body: { type: "recheck" } },
    ];
  }
  return [];
}

export function createGateway(deps = {}) {
  const fetchImpl = deps.fetch ?? ((...args) => fetch(...args));
  const makeGitHub = (env) => {
    if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) throw new Error("GitHub App の鍵がまだ置かれていない");
    return new GitHub({
      appId: env.GITHUB_APP_ID,
      privateKey: env.GITHUB_APP_PRIVATE_KEY,
      repository: env.GITHUB_REPOSITORY,
      fetchImpl,
    });
  };

  async function runCheck(github, env, number, attempts) {
    const pull = await github.pull(number);
    if (pull.state !== "open" || pull.base.ref !== BRANCH) return;
    const head = pull.head.sha;
    const post = (conclusion, title, summary) =>
      github.createCheckRun({ name: CHECK_NAME, sha: head, conclusion, title, summary });
    // 承認が足りないときの結果。必須にしていない間は、失敗にしない。
    const lacking = env.APPROVAL_MODE === "enforce" ? "failure" : "neutral";
    const postApproval = (conclusion, title, lines) =>
      github.createCheckRun({ name: APPROVAL_NAME, sha: head, conclusion, title, summary: lines.join("\n") });
    try {
      const main = await github.branchHead(BRANCH);
      const base = await github.mergeBase(main, head);
      const { paths, tooMany } = await github.pullPaths(number);
      if (tooMany) {
        await post("failure", "変更されたファイルが多すぎる", "変更されたファイルが多すぎて、レベルを判定できない。Pull Request を分ける。");
        return;
      }
      const [headFiles, beforeFiles, ruleFiles] = await Promise.all([
        github.definitionFiles(head),
        github.definitionFiles(base),
        github.definitionFiles(main),
      ]);
      const report = checkReport({
        head: headFiles,
        before: beforeFiles,
        rules: ruleFiles,
        changedPaths: paths,
        applicantId: pull.user.id,
      });
      await post(report.ok ? "success" : "failure", report.title, report.lines.join("\n"));

      // 承認がそろっているかどうか。レビューは、今の先頭のコミットに対するものだけを数える。
      if (!report.ok || !report.judgement) {
        await postApproval(lacking, "判定しなかった", ["検査に失敗したので、承認がそろっているかどうかを判定しなかった。"]);
        return;
      }
      const judgement = report.judgement;
      const applicant = report.members.find((member) => member.github_id === pull.user.id)?.name ?? null;
      const approvers = approverNames(await github.reviews(number), head, report.members).filter((name) => name !== applicant);
      const missing = missingApprovals(judgement, approvers, applicant);
      const lines = [
        `レベル: ${judgement.level}`,
        "",
        `承認したメンバー: ${approvers.length > 0 ? approvers.join("、") : "なし"}`,
        "",
        `足りない承認: ${missing.length > 0 ? missing.join("、") : "なし"}`,
        "",
        "数えるのは、メンバーの、今の変更に対する承認だけである。承認のあとに新しい変更を push すると、承認はやり直しになる。",
      ];
      if (missing.length === 0) {
        await postApproval("success", judgement.level === 0 ? "承認は要らない" : "承認がそろった", lines);
      } else {
        if (lacking === "neutral") lines.push("", "今は構築中なので、承認を必須にしていない。");
        await postApproval(lacking, "承認が足りない", lines);
      }
    } catch (error) {
      // 何度か試してもだめなら、結果を出せなかったことを Pull Request に残す。
      if (attempts < MAX_ATTEMPTS) throw error;
      await post("failure", "検査を実行できなかった", error.message);
      await postApproval(lacking, "判定できなかった", [error.message]);
    }
  }

  async function run(job, env, attempts) {
    const github = makeGitHub(env);
    if (job?.type === "check") return runCheck(github, env, job.number, attempts);
    if (job?.type === "recheck") {
      for (const number of await github.openPulls(BRANCH)) await env.JOBS.send({ type: "check", number });
      return;
    }
    console.error("知らない種類の仕事なので、捨てた。");
  }

  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (request.method !== "POST" || url.pathname !== "/github/webhook") return text("not found", 404);
      if (!env.GITHUB_WEBHOOK_SECRET) return text("not configured", 503);

      const body = await request.arrayBuffer();
      const signature = request.headers.get("x-hub-signature-256");
      if (!(await verifySignature(env.GITHUB_WEBHOOK_SECRET, body, signature))) return text("bad signature", 401);

      let payload;
      try {
        payload = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return text("bad request", 400);
      }
      const event = request.headers.get("x-github-event");
      if (event === "ping") return text("pong", 200);
      // この App がほかのリポジトリにも入れられたときのために、リポジトリを確かめる。
      const from = String(payload?.repository?.full_name ?? "").toLowerCase();
      if (from !== String(env.GITHUB_REPOSITORY).toLowerCase()) return text("ignored", 202);

      const jobs = jobsFor(event, payload);
      for (const job of jobs) await env[job.queue].send(job.body);
      return text(jobs.length > 0 ? "queued" : "ignored", 202);
    },

    async queue(batch, env) {
      for (const message of batch.messages) {
        try {
          await run(message.body, env, message.attempts ?? 1);
          message.ack();
        } catch (error) {
          // ログには、誤りの文面だけを書く。文面には、アドレスも鍵も入れていない。
          console.error(`${message.body?.type}: ${error.message}`);
          message.retry({ delaySeconds: 60 });
        }
      }
    },

    // ここから下は、反映の Worker と登録用の Worker だけが呼ぶ。

    // main の今の定義を返す。files は、パスと中身の組の配列。
    // メールの Worker に渡すので、Cloudflare の定義は除く。Cloudflare の定義の誤りで、メールの反映を止めないため。
    async definitions(env) {
      const github = makeGitHub(env);
      const sha = await github.branchHead(BRANCH);
      const files = await github.definitionFiles(sha);
      return { sha, files: [...files].filter(([path]) => !isCloudflarePath(path)) };
    },

    // main で、あるファイルの世代番号を generation にした Pull Request を出した人を返す。
    // 返すのは、GitHub のアカウントの ID。Pull Request を通っていない変更は、申請者なしとして扱う。
    async applicant(env, request) {
      const path = request?.path;
      const generation = request?.generation;
      if (!APPLICANT_PATHS.includes(path) || !Number.isInteger(generation)) return null;
      const github = makeGitHub(env);
      // 新しい順にさかのぼり、世代番号がその値になった最初のコミットを探す。
      let found = null;
      for (const commit of await github.commitsFor(BRANCH, path)) {
        let value = null;
        try {
          value = JSON.parse(await github.fileAt(commit.sha, path)).password_generation;
        } catch {
          value = null;
        }
        if (value !== generation) break;
        found = commit.sha;
      }
      if (found === null) return null;
      const pull = (await github.pullsOf(found)).find((item) => item.merged_at && item.base?.ref === BRANCH);
      const githubId = pull?.user?.id;
      return Number.isInteger(githubId) ? { githubId } : null;
    },

    // 結果を GitHub に書く。check があれば main のコミットにチェックを付け、issue があれば Issue に書く。
    async report(env, result) {
      const github = makeGitHub(env);
      const check = result?.check;
      const name = REPORT_NAMES[check?.kind ?? "mail"];
      if (check && name && CONCLUSIONS.includes(check.conclusion)) {
        await github.createCheckRun({
          name,
          sha: String(result.sha),
          conclusion: check.conclusion,
          title: String(check.title),
          summary: String(check.summary),
        });
      }
      if (result?.issue) await github.notify(ISSUE_TITLE, String(result.issue));
    },
  };
}
