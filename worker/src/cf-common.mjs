// Cloudflare を管理する 4 つの Worker と、DNS 専用の Worker が、共通で使うもの。決まりは docs/cloudflare.md にある。

import { CloudflareApi } from "../../tools/lib/cloudflare/api.mjs";
import { loadDefinitions } from "../../tools/lib/repo.mjs";
import { keyTo } from "./caller.mjs";

export const cloudflareApi = (env) => new CloudflareApi({ token: env.CLOUDFLARE_API_TOKEN, accountId: env.CLOUDFLARE_ACCOUNT_ID });

// 書き換えるのは、apply と書いてあるときだけ。書き忘れや書き間違いは、plan として扱う。
export const isApply = (env) => env.CLOUDFLARE_MODE === "apply";

// main の今の定義を、受付の Worker から自分で読む。呼び出した側から渡された内容は、使わない。
export async function readDefinitions(env) {
  const { sha, files } = await env.PAMI.definitions(keyTo(env, "pami"));
  const { errors, model } = loadDefinitions(new Map(files));
  if (errors.length > 0) throw new Error("定義ファイルに誤りがある");
  if (model.cloudflare === null) throw new Error("Cloudflare の定義がない");
  return { sha, cloudflare: model.cloudflare, members: model.members, mailSubdomains: model.mail.subdomains };
}

// 進行役が見た main と、今の main が違うときの結果。次の合図が来るので、何もしない。
export const MOVED = { moved: true, failed: false, lines: [] };

// 操作を 1 つずつ行い、結果を、種類と名前だけの行にする。plan のときは、行わずに書くだけ。
export async function perform(actions, { apply, work }) {
  const lines = [];
  let failed = false;
  for (const action of actions) {
    if (!apply) {
      if (action.text) lines.push(`- ${action.text}（計画だけ${action.caution ? `。${action.caution}` : ""}）`);
      continue;
    }
    try {
      const note = await work(action);
      if (action.text) lines.push(`- ${action.text}（${note ?? "済み"}）`);
    } catch (error) {
      failed = true;
      lines.push(`- ${action.text ?? "覚えていることの更新"}: 失敗した（${error.message}）`);
    }
  }
  return { moved: false, failed, lines };
}
