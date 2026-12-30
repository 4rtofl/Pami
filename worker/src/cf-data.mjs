// D1、KV、Queue、R2、Vectorize を、作る、消す Worker（pami-cf-data）。
//
// - 外からの接続は受けない。反映の進行役（pami-cf）からだけ呼ばれる。
// - 渡されるのは合図だけ。何をするかは、main の定義と、Cloudflare の今の状態を、自分で読んで決める。
// - リソースの中身は、読まない。書き換えない。

import { describeResource, planData, removalProblem } from "../../tools/lib/cloudflare/plan.mjs";
import { readDataState } from "../../tools/lib/cloudflare/state.mjs";
import { cloudflareApi, isApply, MOVED, perform, readDefinitions } from "./cf-common.mjs";

export function createCfData(deps = {}) {
  const makeApi = deps.api ?? cloudflareApi;

  async function prepare(env, sha) {
    const definitions = await readDefinitions(env);
    if (definitions.sha !== sha) return null;
    const api = makeApi(env);
    return { api, cloudflare: definitions.cloudflare, plan: planData(definitions.cloudflare, await readDataState(api)) };
  }

  return {
    // 定義にあって、まだないものを作る。
    async reflect(env, sha) {
      const ready = await prepare(env, sha);
      if (!ready) return MOVED;
      const actions = ready.plan.create.map((item) => ({ ...item, text: `${describeResource(item)} を作る` }));
      return perform(actions, {
        apply: isApply(env),
        work: async (item) => void (await ready.api.createResource(item.kind, item.name, item.config)),
      });
    },

    // removed にあって、まだあるものを消す。
    async cleanup(env, sha) {
      const ready = await prepare(env, sha);
      if (!ready) return MOVED;
      const problem = removalProblem(ready.cloudflare, ready.plan.remove);
      if (problem) return { moved: false, failed: true, lines: [`- ${problem}ので、消さなかった`] };
      const actions = ready.plan.remove.map((item) => ({ ...item, text: `${describeResource(item)} を消す` }));
      return perform(actions, {
        apply: isApply(env),
        work: async (item) => void (await ready.api.deleteResource(item.kind, item.id)),
      });
    },
  };
}
