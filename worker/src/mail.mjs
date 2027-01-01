// メールの反映の Worker（pami-mail）。
//
// - main に定義が入ったとき（apply）と、毎日（reconcile）に、定義をエックスサーバーに反映する。
// - 外からの接続は受けない。動くきっかけは、キューと、毎日の起動だけ。
// - GitHub の鍵は持たない。定義を読むことと、結果を書くことは、受付の Worker（env.PAMI）に頼む。
// - DNS の鍵も持たない。サブドメインの DNS のレコードは、DNS 専用の Worker（env.DNS）に頼む。
//
// 反映するのは、いつも main の今の定義。キューの中身は「反映せよ」という合図だけで、定義は入っていない。
// 古い合図があとから届いても、古い定義に戻ることはない。

import { MAIL_DOMAIN } from "../../tools/lib/config.mjs";
import { loadDefinitions } from "../../tools/lib/repo.mjs";
import { noticeReport, syncMail } from "../../tools/lib/sync.mjs";
import { XserverClient } from "../../tools/lib/xserver.mjs";
import { keyTo } from "./caller.mjs";

// wrangler.jsonc の max_retries（2）に 1 を足した数。最後の試みかどうかを知るために使う。
const MAX_ATTEMPTS = 3;

export function createMail(deps = {}) {
  const makeXserver =
    deps.xserver ?? ((env) => new XserverClient({ apiKey: env.XSERVER_API_KEY, serverName: env.XSERVER_SERVER_NAME }));

  // もう一度試すときは true を返す。
  async function runSync(env, mode, attempts) {
    const { sha, files } = await env.PAMI.definitions(keyTo(env, "pami"));
    const report = (result) => env.PAMI.report(result, keyTo(env, "pami"));
    // main に入ったときだけ、結果をコミットに残す。毎日の照合では残さない。
    const check = (conclusion, title, lines) =>
      mode === "apply" ? { conclusion, title, summary: lines.join("\n") } : undefined;

    if (!env.XSERVER_API_KEY || !env.XSERVER_SERVER_NAME) {
      const lines = ["エックスサーバーの鍵がまだ置かれていないので、反映しなかった。"];
      await report({ sha, check: check("neutral", "反映しなかった", lines) });
      return false;
    }

    const stop = async (lines) => {
      await report({ sha, check: check("failure", "反映しなかった", lines), issue: lines.join("\n") });
      return false;
    };
    // 受付の Worker が検査した定義でも、ここでもう一度検査する。
    const repo = loadDefinitions(new Map(files));
    if (repo.errors.length > 0) {
      return stop(["定義ファイルに誤りがあるので、反映しなかった。", "", ...repo.errors.map((error) => `- ${error}`)]);
    }
    let nameMap = {};
    if (env.MAIL_ADDRESS_NAMES) {
      try {
        nameMap = JSON.parse(env.MAIL_ADDRESS_NAMES);
      } catch {
        return stop(["実際のアドレス名の対応表（MAIL_ADDRESS_NAMES）が JSON として読めないので、反映しなかった。"]);
      }
    }

    const result = await syncMail({
      model: repo.model,
      client: makeXserver(env),
      dns: env.DNS ? { sync: (request) => env.DNS.sync(request, keyTo(env, "pami-dns")) } : null,
      domain: MAIL_DOMAIN,
      nameMap,
      mode: "apply",
      // 消すのは、main に定義が入ったときだけ。毎日の照合では消さない。
      allowDelete: mode === "apply",
    });
    const again = result.failed && attempts < MAX_ATTEMPTS;
    await report({
      sha,
      check: check(result.failed ? "failure" : "success", result.failed ? "失敗がある" : "反映した", [
        "反映の結果:",
        "",
        ...result.lines,
      ]),
      // もう一度試すあいだは、Issue に書かない。同じ失敗を何度も書かないため。
      issue: !again && result.notices.length > 0 ? noticeReport(result.notices) : undefined,
    });
    return again;
  }

  return {
    async scheduled(_controller, env) {
      await env.MAIL.send({ type: "reconcile" });
    },

    async queue(batch, env) {
      for (const message of batch.messages) {
        const type = message.body?.type;
        if (type !== "apply" && type !== "reconcile") {
          console.error("知らない種類の仕事なので、捨てた。");
          message.ack();
          continue;
        }
        try {
          const again = await runSync(env, type, message.attempts ?? 1);
          if (again) message.retry({ delaySeconds: 300 });
          else message.ack();
        } catch (error) {
          // ログには、誤りの文面だけを書く。文面には、アドレスも鍵も入れていない。
          console.error(`${type}: ${error.message}`);
          message.retry({ delaySeconds: 60 });
        }
      }
    },
  };
}
