// トークンを、発行する、作り直す、消す Worker（pami-cf-account）。
//
// この Worker の鍵は、どんな権限のトークンも作れる。次の決まりを、このコードで守る。
// - 発行するのは、下の 3 種類だけ。権限と範囲は、ここで決める。呼び出す側は、選べない。
// - 呼び出す側が渡すのは、トークンの名前だけ。main の定義から作った一覧に、その名前があることを確かめる。
// - トークンを絞る先は、自分の鍵で読んだ一覧にあるものだけ。
// - 消すのは、名前が「pami:」で始まるトークンだけ。
// - 発行した値は、呼び出した pami-cf-workers に返すだけ。ログにも、保存領域にも残さない。

import { TOKEN_PREFIX } from "../../tools/lib/cloudflare/definitions.mjs";
import { desiredTokens } from "../../tools/lib/cloudflare/plan.mjs";
import { cloudflareApi, isApply, perform, readDefinitions } from "./cf-common.mjs";

// 閲覧用のトークンの期限。
export const VIEW_MS = 90 * 24 * 60 * 60 * 1000;
const PERMISSIONS = {
  deploy: () => "Individual Workers Editor",
  view: () => "Individual Workers Metadata Read-Only",
  r2: (token) => (token.access === "write" ? "Workers R2 Storage Bucket Item Write" : "Workers R2 Storage Bucket Item Read"),
};

export function createCfAccount(deps = {}) {
  const makeApi = deps.api ?? cloudflareApi;
  const now = deps.now ?? (() => Date.now());

  // トークンを絞る先。Cloudflare にすでにある Worker か、R2 のバケット 1 つだけにする。
  async function resourcesOf(api, token) {
    if (token.kind === "r2") {
      const bucket = (await api.resources("r2")).find((item) => item.name === token.bucket);
      if (!bucket) throw new Error(`R2 ${token.bucket} が、Cloudflare にない`);
      return { [`com.cloudflare.edge.r2.bucket.${api.accountId}_${bucket.jurisdiction}_${bucket.name}`]: "*" };
    }
    const worker = (await api.workers()).find((item) => item.name === token.worker);
    if (!worker?.id) throw new Error(`Worker ${token.worker} が、Cloudflare にない`);
    return { [`com.cloudflare.api.account.${api.accountId}`]: { [`com.cloudflare.edge.worker.script.${worker.id}`]: "*" } };
  }

  return {
    // 定義にあるトークンを発行する。同じ名前の古いものは、消す。
    async issue(env, name) {
      const { cloudflare } = await readDefinitions(env);
      const token = desiredTokens(cloudflare).get(name);
      if (typeof name !== "string" || !token || !name.startsWith(TOKEN_PREFIX)) throw new Error("定義にないトークンなので、発行しなかった");
      if (!isApply(env)) throw new Error("計画だけの動かし方なので、発行しなかった");

      const api = makeApi(env);
      const resources = await resourcesOf(api, token);
      const permissionGroupId = await api.permissionGroupId(PERMISSIONS[token.kind](token));
      const old = (await api.tokens()).filter((item) => item.name === name);
      const expiresAt = token.kind === "view" ? now() + VIEW_MS : null;
      const created = await api.createToken({
        name,
        permissionGroupId,
        resources,
        // 秒より細かい時刻は、受け付けられない。
        expiresOn: expiresAt === null ? undefined : `${new Date(expiresAt).toISOString().slice(0, 19)}Z`,
      });
      if (typeof created?.value !== "string" || typeof created.id !== "string") throw new Error("発行したトークンの値を読めなかった");
      // 古いものが消せなくても、新しい値は返す。もう一度発行すれば、残ったものも消える。
      let leftover = false;
      for (const item of old) {
        try {
          await api.deleteToken(item.id);
        } catch (error) {
          console.error(`issue: ${error.message}`);
          leftover = true;
        }
      }
      return { id: created.id, value: created.value, expiresAt, leftover };
    },

    // 発行したトークンのうち、定義から消えたものを消す。
    async prune(env) {
      const { cloudflare } = await readDefinitions(env);
      const desired = desiredTokens(cloudflare);
      const api = makeApi(env);
      const actions = (await api.tokens())
        .filter((item) => item.name.startsWith(TOKEN_PREFIX) && !desired.has(item.name))
        .map((item) => ({ id: item.id, text: `トークン ${item.name} を消す` }));
      return perform(actions, { apply: isApply(env), work: async (item) => void (await api.deleteToken(item.id)) });
    },
  };
}
