// Worker を、作る、消す Worker（pami-cf-workers）。Worker の登録用の Worker を兼ねる。
//
// - Worker のタグ、シークレット、ビルドの接続、ホスト名を書く。
// - 外からの接続は受けない。反映の進行役（pami-cf）と、PamiBot からだけ呼ばれる。
// - 何をするかは、main の定義と、Cloudflare の今の状態を、自分で読んで決める。
// - トークンは、pami-cf-account に名前だけを渡して、発行してもらう。
// - シークレットの値とトークンの値は、保存しない。ログにも、結果にも書かない。

import { CloudflareApi } from "../../tools/lib/cloudflare/api.mjs";
import { ORG, tokenSecrets } from "../../tools/lib/cloudflare/definitions.mjs";
import { attachmentsOf, desiredTokens, emptyMemory, planWorkerCleanup, planWorkers, removalProblem } from "../../tools/lib/cloudflare/plan.mjs";
import { eachSlowly, findZones } from "../../tools/lib/cloudflare/state.mjs";
import { keyTo } from "./caller.mjs";
import { cloudflareApi, isApply, MOVED, perform, readDefinitions } from "./cf-common.mjs";
import { REQUEST_MS } from "./register.mjs";

export const MAX_SECRET = 4000;
const MEMORY = "memory";
// Org の GitHub のアカウントの ID。公開されている値である。
const ORG_ID = "338377614";
// ビルドのコマンド。空にすると、API が断った。
const NO_BUILD = "echo skip";

export function secretProblem(value) {
  if (typeof value !== "string" || value === "") return "値が空である";
  if (value.length > MAX_SECRET) return `長すぎる。${MAX_SECRET} 文字以内にする`;
  return null;
}

function buildSettings(settings, tokenUuid) {
  return {
    build_command: NO_BUILD,
    build_token_uuid: tokenUuid,
    deploy_command: `npx wrangler deploy --config ${settings.config}`,
    environment_variables: {},
    root_directory: settings.root,
  };
}

// 1 つの Durable Object につき、1 つ作る。書き換える処理を、1 つずつ順に進めるためである。
export function createCfWorkers(deps = {}) {
  const makeApi = deps.api ?? cloudflareApi;
  const makeBuilds =
    deps.builds ?? ((env) => new CloudflareApi({ token: env.CLOUDFLARE_BUILDS_TOKEN, accountId: env.CLOUDFLARE_ACCOUNT_ID }));
  const now = deps.now ?? (() => Date.now());
  const newId = deps.newId ?? (() => crypto.randomUUID());

  const load = async (storage) => ({ ...emptyMemory(), ...((await storage.get(MEMORY)) ?? {}) });
  const save = (storage, memory) => storage.put(MEMORY, memory);

  let tail = Promise.resolve();
  function oneByOne(work) {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  }

  const expired = (request) => now() - request.at >= REQUEST_MS;

  // 申請が、今の main の定義と、まだ合っているか。
  function stillWanted(request, { cloudflare, members }) {
    const project = cloudflare.projects[request.project];
    const worker = project?.workers[request.worker];
    const name = members.find((member) => member.github_id === request.githubId)?.name;
    if (!worker || name === undefined) return false;
    if (request.kind === "view") return request.member === name && worker.view[name] === request.generation;
    return worker.secrets[request.secret] === request.generation && isOwner(project, name);
  }
  const isOwner = (project, name) => project.owners === "all" || project.owners.includes(name);

  async function readWorkers(api, cloudflare, memory) {
    const [workers, domains, zones] = await Promise.all([api.workers(), api.domains(), findZones(api, cloudflare)]);
    const routes = await api.routes(zones);
    const known = new Set([
      ...Object.values(cloudflare.projects).flatMap((project) => Object.keys(project.workers)),
      ...Object.keys(memory.placed.secrets).map((key) => key.split("/")[0]),
    ]);
    const detailed = await eachSlowly(workers, async (worker) => ({
      ...worker,
      secrets: known.has(worker.name) ? await api.secretNames(worker.name) : [],
    }));
    return { state: { workers: detailed, domains, routes }, zones };
  }

  // その Worker について覚えたことを、忘れる。
  function forgetWorker(memory, cloudflare, worker) {
    for (const map of [memory.secrets, memory.views, memory.placed.secrets]) {
      for (const key of Object.keys(map)) if (key.startsWith(`${worker}/`)) delete map[key];
    }
    for (const [name, token] of desiredTokens(cloudflare)) if (token.worker === worker) delete memory.tokens[name];
    delete memory.placed.builds[worker];
    for (const [id, request] of Object.entries(memory.pending)) if (request.worker === worker) delete memory.pending[id];
  }

  // 定義から消えたものの世代番号を忘れる。同じ名前をもう一度 1 から書いたときに、受け付けるためである。
  function forgetGone(memory, definitions) {
    const { cloudflare } = definitions;
    const secrets = new Set();
    const views = new Set();
    for (const project of Object.values(cloudflare.projects)) {
      for (const [worker, item] of Object.entries(project.workers)) {
        for (const secret of Object.keys(item.secrets)) secrets.add(`${worker}/${secret}`);
        for (const member of Object.keys(item.view)) views.add(`${worker}/${member}`);
      }
    }
    const tokens = desiredTokens(cloudflare);
    for (const key of Object.keys(memory.secrets)) if (!secrets.has(key)) delete memory.secrets[key];
    for (const key of Object.keys(memory.views)) if (!views.has(key)) delete memory.views[key];
    for (const name of Object.keys(memory.tokens)) if (!tokens.has(name)) delete memory.tokens[name];
    for (const [id, request] of Object.entries(memory.pending)) {
      if (expired(request) || !stillWanted(request, definitions)) delete memory.pending[id];
    }
  }

  // 申請を受け付ける。同じものの前の申請は、使えなくする。
  function accept(memory, request) {
    for (const [id, old] of Object.entries(memory.pending)) {
      if (old.kind === request.kind && old.worker === request.worker && old.secret === request.secret && old.member === request.member) {
        delete memory.pending[id];
      }
    }
    memory.pending[newId()] = { ...request, at: now() };
  }

  async function connectBuild(env, memory, action, tag) {
    const { worker, name, settings, generation } = action;
    const builds = makeBuilds(env);
    const placed = memory.placed.builds[worker];
    let tokenUuid = placed?.tokenUuid;
    let leftover = false;
    if (action.issue) {
      const token = await env.ACCOUNT.issue(name, keyTo(env, "pami-cf-account"));
      leftover = token.leftover;
      tokenUuid = await builds.createBuildToken({ name, value: token.value, tokenId: token.id });
      if (typeof tokenUuid !== "string") throw new Error("ビルド用のトークンの登録を確かめられなかった");
    }
    try {
      const production = buildSettings(settings, tokenUuid);
      if (placed && placed.tag === tag && JSON.stringify(placed.settings.repository) === JSON.stringify(settings.repository)) {
        // プレビューを切っているあいだは、previews_base_config を送ると断られる。
        await builds.updateBuild(tag, { previews_enabled: false, production_settings: production });
      } else {
        // 前からある接続は、置き換える。つなぐリポジトリは、あとから変えられないため。
        if (await builds.buildExists(tag)) await builds.disconnectBuild(tag);
        await builds.connectBuild({
          git_repository: {
            branch: "main",
            provider_account_id: ORG_ID,
            provider_account_name: ORG,
            provider_type: "github",
            repo_id: String(settings.repository.id),
            repo_name: settings.repository.name.slice(ORG.length + 1),
          },
          previews_base_config: { ...production, deploy_command: "npx wrangler preview" },
          previews_enabled: false,
          production_settings: production,
          script_tag: tag,
        });
      }
    } catch (error) {
      // 使われない登録を残さない。
      if (action.issue) await builds.deleteBuildToken(tokenUuid).catch((failure) => console.error(`build: ${failure.message}`));
      throw error;
    }
    memory.placed.builds[worker] = { settings, tag, tokenUuid };
    if (!leftover) memory.tokens[name] = generation;
    if (action.issue && placed?.tokenUuid) await builds.deleteBuildToken(placed.tokenUuid);
    if (leftover) throw new Error("つないだが、古いトークンを消せなかった");
  }

  async function reflect(storage, env, sha) {
    const definitions = await readDefinitions(env);
    if (definitions.sha !== sha) return MOVED;
    const { cloudflare, members } = definitions;
    const api = makeApi(env);
    const memory = await load(storage);
    const { state, zones } = await readWorkers(api, cloudflare, memory);
    const { actions, notices } = planWorkers(cloudflare, state, memory);
    const apply = isApply(env);

    const ids = new Map(state.workers.map((worker) => [worker.name, worker.id]));
    const missing = new Set(actions.filter((action) => action.op === "create").map((action) => action.worker));
    const accepted = new Set();
    const zoneOf = (name) => {
      const host = name.split("/")[0];
      return zones.find((zone) => host === zone.name || host.endsWith(`.${zone.name}`));
    };

    const work = async (action) => {
      const { op, worker } = action;
      if (op === "create") {
        // 作る呼び出しは、同じ名前の Worker を上書きする。直前に、ないことをもう一度確かめる。
        if (!(await api.workerIsAbsent(worker))) throw new Error("同じ名前の Worker が、すでにある");
        await api.createWorker(worker, action.tags);
        const id = (await api.workers()).find((item) => item.name === worker)?.id;
        if (!id) throw new Error("作った Worker を、一覧で確かめられなかった");
        ids.set(worker, id);
        missing.delete(worker);
        forgetWorker(memory, cloudflare, worker);
        return;
      }
      if (missing.has(worker)) throw new Error("Worker がまだない");
      if (op === "tags") await api.setTags(worker, action.tags);
      else if (op === "remember-secret") memory.secrets[`${worker}/${action.secret}`] = action.generation;
      else if (op === "build") await connectBuild(env, memory, action, ids.get(worker));
      else if (op === "r2-token") {
        const issued = await env.ACCOUNT.issue(action.name, keyTo(env, "pami-cf-account"));
        const [value, id] = tokenSecrets(action.token);
        await api.putSecret(worker, value, issued.value);
        memory.placed.secrets[`${worker}/${value}`] = true;
        await api.putSecret(worker, id, issued.id);
        memory.placed.secrets[`${worker}/${id}`] = true;
        if (issued.leftover) throw new Error("入れたが、古いトークンを消せなかった");
        memory.tokens[action.name] = action.token.generation;
      } else if (op === "ask-secret") {
        const { project, secret, generation } = action;
        const applicant = await env.PAMI.applicant({ project, worker, secret, generation }, keyTo(env, "pami"));
        const name = members.find((member) => member.github_id === applicant?.githubId)?.name;
        memory.secrets[`${worker}/${secret}`] = generation;
        if (name === undefined || !isOwner(cloudflare.projects[project], name)) {
          return "申請者が持ち主だと確かめられなかったので、受け付けなかった";
        }
        accept(memory, { kind: "secret", project, worker, secret, generation, githubId: applicant.githubId });
        accepted.add(applicant.githubId);
      } else if (op === "ask-view") {
        const { project, member, generation } = action;
        const { github_id: githubId } = members.find((item) => item.name === member);
        accept(memory, { kind: "view", project, worker, member, generation, githubId });
        memory.views[`${worker}/${member}`] = generation;
        accepted.add(githubId);
      } else if (op === "attach") {
        const zone = zoneOf(action.name);
        if (action.field === "hostnames") {
          // 計画のあとに、ほかの Worker に付いていたら、断られるのが正しい。
          await api.putDomain(action.name, worker, zone, { replace: action.previous !== null });
        } else {
          if (action.previous) {
            await api.deleteRoute(action.previous);
            delete memory.placed.routes[action.name];
          }
          await api.createRoute(action.name, worker, zone);
        }
        memory.placed[action.field][action.name] = worker;
      }
    };

    if (apply) forgetGone(memory, definitions);
    const result = await perform(actions, {
      apply,
      work: async (action) => {
        try {
          return await work(action);
        } finally {
          // 途中で止まっても、この仕組みが入れたものを忘れないように、1 つずつ書く。
          await save(storage, memory);
        }
      },
    });
    if (apply) await save(storage, memory);

    // 受け付けた申請を、PamiBot に知らせる。知らせるのは、申請者の ID だけである。
    for (const githubId of accepted) {
      try {
        await env.NOTICES.send({ type: "request", source: "cloudflare", githubId });
      } catch (error) {
        console.error(`notice: ${error.message}`);
      }
    }
    result.lines.push(...notices.map((line) => `- ${line}`));
    if (accepted.size > 0) result.lines.push("- PamiBot から DM が届かないときは、Discord のサーバーで `/pami` を実行する");
    return result;
  }

  async function cleanup(storage, env, sha) {
    const definitions = await readDefinitions(env);
    if (definitions.sha !== sha) return MOVED;
    const { cloudflare } = definitions;
    const api = makeApi(env);
    const memory = await load(storage);
    const { state, zones } = await readWorkers(api, cloudflare, memory);
    const { actions, removals } = planWorkerCleanup(cloudflare, state, memory);
    const problem = removalProblem(cloudflare, removals);
    if (problem) return { moved: false, failed: true, lines: [`- ${problem}ので、消さなかった`] };
    const apply = isApply(env);

    const work = async (action) => {
      if (action.op === "disconnect") {
        const builds = makeBuilds(env);
        const { tag, tokenUuid } = action.placed;
        // 前の試みで、接続だけが外れていることがある。
        if (await builds.buildExists(tag)) await builds.disconnectBuild(tag);
        // 登録がもうなければ、消せたものとして扱う。そうしないと、Worker をいつまでも消せない。
        await builds.deleteBuildToken(tokenUuid).catch((error) => {
          if (error.status !== 404) throw error;
        });
        delete memory.placed.builds[action.worker];
      } else if (action.op === "delete-secret") {
        await api.deleteSecret(action.worker, action.secret);
        delete memory.placed.secrets[action.key];
      } else if (action.op === "forget") {
        delete memory.placed[action.map][action.key];
      } else if (action.op === "detach") {
        if (action.field === "hostnames") await api.deleteDomain(action.item.id);
        else await api.deleteRoute(action.item);
        delete memory.placed[action.field][action.name];
      } else if (action.op === "delete") {
        // 消すと、覚えたことも忘れる。外せていないまま消すと、ビルド用のトークンの登録を、二度と消せない。
        if (memory.placed.builds[action.worker]) throw new Error("Workers Builds から外せていないので、消さなかった");
        // 消す呼び出しは、付いているホスト名も一緒に消す。直前に、残っていないことをもう一度確かめる。
        const [domains, routes] = await Promise.all([api.domains(), api.routes(zones)]);
        const left = attachmentsOf({ domains, routes }, action.worker);
        if (left.length > 0) throw new Error(`${left.join("、")} が付いているので、消さなかった`);
        await api.deleteWorker(action.worker);
        forgetWorker(memory, cloudflare, action.worker);
      }
    };
    const result = await perform(actions, {
      apply,
      work: async (action) => {
        try {
          await work(action);
        } finally {
          await save(storage, memory);
        }
      },
    });
    let pruned;
    try {
      pruned = await env.ACCOUNT.prune(keyTo(env, "pami-cf-account"));
    } catch (error) {
      pruned = { failed: true, lines: [`- 定義から消えたトークンを消す: 失敗した（${error.message}）`] };
    }
    return { moved: false, failed: result.failed || pruned.failed, lines: [...result.lines, ...pruned.lines] };
  }

  // 使える申請を 1 つ探す。main の定義と、もう一度比べる。
  async function findRequest(storage, env, githubId, id, kind) {
    const memory = await load(storage);
    const request = typeof id === "string" && Object.hasOwn(memory.pending, id) ? memory.pending[id] : null;
    if (!request || request.kind !== kind || request.githubId !== githubId || expired(request)) {
      return { reason: "受け付けている申請がない。使ったあとか、期限が切れている" };
    }
    if (!isApply(env)) return { reason: "今は、計画だけの動かし方なので、受け付けない" };
    if (!stillWanted(request, await readDefinitions(env))) return { reason: "定義が変わったので、この申請は使えない" };
    return { memory, request };
  }

  return {
    reflect: (storage, env, sha) => oneByOne(() => reflect(storage, env, sha)),
    cleanup: (storage, env, sha) => oneByOne(() => cleanup(storage, env, sha)),

    // この仕組みが入れたものの名前。照合に使う。
    async placed(storage) {
      const { placed } = await load(storage);
      return Object.fromEntries(Object.entries(placed).map(([field, map]) => [field, Object.keys(map)]));
    },

    // そのメンバーが使える申請の一覧。PamiBot が呼ぶ。待たせないように、順番を待たずに読む。
    async pending(storage, _env, githubId) {
      const { pending } = await load(storage);
      return Object.entries(pending)
        .filter(([, request]) => request.githubId === githubId && !expired(request))
        .map(([id, { kind, worker, secret, at }]) => ({ id, kind, worker, secret, expiresAt: at + REQUEST_MS }));
    },

    // メンバーが入力した値を、Worker のシークレットに入れる。PamiBot が呼ぶ。
    submitSecret: (storage, env, githubId, id, value) =>
      oneByOne(async () => {
        const problem = secretProblem(value);
        if (problem) return { ok: false, reason: problem };
        const { reason, memory, request } = await findRequest(storage, env, githubId, id, "secret");
        if (reason) return { ok: false, reason };
        const { worker, secret } = request;
        try {
          await makeApi(env).putSecret(worker, secret, value);
        } catch (error) {
          return { ok: false, reason: `登録できなかった（${error.message}）` };
        }
        memory.placed.secrets[`${worker}/${secret}`] = true;
        delete memory.pending[id];
        await save(storage, memory);
        return { ok: true, worker, secret };
      }),

    // 閲覧用のトークンを発行する。PamiBot が呼ぶ。返した値は、どこにも残さない。
    issueView: (storage, env, githubId, id) =>
      oneByOne(async () => {
        const { reason, memory, request } = await findRequest(storage, env, githubId, id, "view");
        if (reason) return { ok: false, reason };
        const { project, worker, member } = request;
        let issued;
        try {
          issued = await env.ACCOUNT.issue(`pami:${project}:view:${worker}:${member}`, keyTo(env, "pami-cf-account"));
        } catch (error) {
          return { ok: false, reason: `発行できなかった（${error.message}）` };
        }
        // 古いトークンが残ったときは、申請を残す。もう一度発行すると、残ったものも消える。
        if (!issued.leftover) {
          delete memory.pending[id];
          await save(storage, memory);
        }
        return { ok: true, worker, value: issued.value, expiresAt: issued.expiresAt, leftover: issued.leftover };
      }),
  };
}
