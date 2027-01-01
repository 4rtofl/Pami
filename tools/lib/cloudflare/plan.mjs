// 定義と Cloudflare の今の状態を比べて、することの一覧と、知らせることの一覧を作る。
// ここでは、Cloudflare を呼ばない。決まりは docs/cloudflare.md の「照合」と「仕組み」にある。
//
// 一覧に書くのは、リソースの種類と名前だけ。ID と値は書かない。

import {
  KIND_LABELS,
  KINDS,
  TOKEN_PREFIX,
  isProtected,
  namesOf,
  resourceIndex,
  tokenSecrets,
} from "./definitions.mjs";

export const DATA_KINDS = ["d1", "kv", "queues", "r2", "vectorize"];
const PROJECT_TAG = "pami-project:";
const OWNER_TAG = "pami-owner:";

// 反映の仕組みが書き換えてよいプロジェクト。守るプロジェクトを除く。
function managed(cloudflare) {
  return Object.entries(cloudflare.projects).filter(([name]) => !isProtected(cloudflare, name));
}

const byName = (items) => new Map(items.map((item) => [item.name, item]));

// ---- トークン ----

// 定義にあるトークンの、名前から内容への対応。発行してよいのは、ここにあるものだけ。
export function desiredTokens(cloudflare) {
  const tokens = new Map();
  for (const [project, value] of managed(cloudflare)) {
    for (const [worker, item] of Object.entries(value.workers)) {
      if (item.build) {
        tokens.set(`${TOKEN_PREFIX}${project}:deploy:${worker}`, { kind: "deploy", project, worker, generation: item.build.token });
      }
      for (const [member, generation] of Object.entries(item.view)) {
        tokens.set(`${TOKEN_PREFIX}${project}:view:${worker}:${member}`, { kind: "view", project, worker, member, generation });
      }
    }
    for (const [name, item] of Object.entries(value.tokens)) {
      tokens.set(`${TOKEN_PREFIX}${project}:r2:${name}`, { kind: "r2", project, name, ...item });
    }
  }
  return tokens;
}

// ---- 数の上限 ----

// removed にあって、まだ Cloudflare にあるもの。kinds の種類だけを数える。
export function pendingRemovals(cloudflare, state, kinds = KINDS) {
  const removals = [];
  for (const kind of kinds) {
    const items = byName(state[kind]);
    for (const [project, value] of managed(cloudflare)) {
      for (const name of value.removed[kind]) {
        if (items.has(name)) removals.push({ kind, project, name, id: items.get(name).id });
      }
    }
  }
  return removals;
}

export function removalProblem(cloudflare, removals) {
  const max = cloudflare.account.max_deletions;
  return removals.length > max ? `消すリソースが ${removals.length} 個あり、1回の反映で消せる数（${max}）を超えている` : null;
}

// ---- D1、KV、Queue、R2、Vectorize ----

export function planData(cloudflare, state) {
  const create = [];
  for (const kind of DATA_KINDS) {
    const items = byName(state[kind]);
    for (const [, project] of managed(cloudflare)) {
      for (const name of namesOf(project, kind)) {
        if (!items.has(name)) create.push({ kind, name, config: kind === "vectorize" ? project.vectorize[name] : undefined });
      }
    }
  }
  return { create, remove: pendingRemovals(cloudflare, state, DATA_KINDS) };
}

export const describeResource = (item) => `${KIND_LABELS[item.kind]} ${item.name}`;

// ---- Worker ----

export function ownerTags(projectName, project) {
  const owners = project.owners === "all" ? ["all"] : project.owners;
  return [`${PROJECT_TAG}${projectName}`, ...owners.map((owner) => `${OWNER_TAG}${owner}`)];
}

// ほかの仕組みが付けたタグは残し、持ち主のタグだけを直す。直すところがなければ null。
export function fixedTags(tags, projectName, project) {
  const others = tags.filter((tag) => !tag.startsWith(PROJECT_TAG) && !tag.startsWith(OWNER_TAG));
  const next = [...others, ...ownerTags(projectName, project)];
  return [...next].sort().join("\n") === [...tags].sort().join("\n") ? null : next;
}

// pami-cf-workers が覚えること。値は入れない。
// secrets / views / tokens: 処理した世代番号
// placed: この仕組みが入れたもの。定義から消えたら、外す
export const emptyMemory = () => ({
  secrets: {},
  views: {},
  tokens: {},
  placed: { secrets: {}, hostnames: {}, routes: {}, builds: {} },
  pending: {},
});

// ホスト名とルートで、することは同じである。
const ATTACHMENTS = [
  { field: "hostnames", items: "domains", key: "hostname", label: "ホスト名" },
  { field: "routes", items: "routes", key: "pattern", label: "ルート" },
];

// Worker に付いているホスト名とルート。Worker を消すと、Cloudflare は、これも一緒に消す。
export function attachmentsOf(state, worker) {
  return ATTACHMENTS.flatMap(({ items, key, label }) => state[items].filter((item) => item.worker === worker).map((item) => `${label} ${item[key]}`));
}

// 作る、直す、つなぐ。state は { workers: [{ name, id, tags, secrets }], domains, routes }。
export function planWorkers(cloudflare, state, memory) {
  const actions = [];
  const notices = [];
  const workers = byName(state.workers);
  const tokens = [...desiredTokens(cloudflare)];
  const every = managed(cloudflare).flatMap(([project, value]) => Object.keys(value.workers).map((worker) => [project, value, worker]));

  for (const [project, value, worker] of every) {
    const existing = workers.get(worker);
    if (!existing) {
      actions.push({ op: "create", worker, tags: ownerTags(project, value), text: `Worker ${worker} を作る` });
      continue;
    }
    const tags = fixedTags(existing.tags, project, value);
    if (tags) actions.push({ op: "tags", worker, tags, text: `Worker ${worker} の持ち主のタグを直す` });
  }

  for (const [project, value, worker] of every) {
    const { build, secrets, view } = value.workers[worker];
    // 新しく作る Worker では、前の同じ名前の Worker のために覚えたことを使わない。
    const fresh = !workers.has(worker);
    const done = (map, key) => (fresh ? undefined : map[key]);
    const present = workers.get(worker)?.secrets ?? [];

    if (build) {
      const name = `${TOKEN_PREFIX}${project}:deploy:${worker}`;
      const settings = { config: build.config, repository: value.repository, root: build.root };
      const placed = done(memory.placed.builds, worker);
      const issue = !placed || memory.tokens[name] !== build.token;
      if (issue || JSON.stringify(placed.settings) !== JSON.stringify(settings)) {
        const text = !placed ? `Worker ${worker} を ${value.repository.name} につなぐ` : issue ? `Worker ${worker} のデプロイ用のトークンを作り直す` : `Worker ${worker} のビルドの設定を直す`;
        actions.push({ op: "build", worker, name, issue, generation: build.token, settings, text });
      }
    }
    for (const [name, token] of tokens) {
      if (token.kind !== "r2" || token.project !== project || token.worker !== worker) continue;
      if (done(memory.tokens, name) === token.generation) continue;
      actions.push({ op: "r2-token", worker, name, token, text: `R2 用のトークン ${token.name}（${project}）を発行し、Worker ${worker} のシークレットに入れる` });
    }
    for (const [secret, generation] of Object.entries(secrets)) {
      const key = `${worker}/${secret}`;
      const handled = done(memory.secrets, key);
      if (handled === generation) continue;
      // 取り込んだシークレット。入力済みとして扱うが、この仕組みが入れたものには数えない。
      if (handled === undefined && generation === 1 && present.includes(secret)) {
        actions.push({ op: "remember-secret", worker, secret, generation });
        continue;
      }
      actions.push({ op: "ask-secret", project, worker, secret, generation, text: `Worker ${worker} のシークレット ${secret} の入力を受け付ける` });
    }
    for (const [member, generation] of Object.entries(view)) {
      if (done(memory.views, `${worker}/${member}`) === generation) continue;
      actions.push({ op: "ask-view", project, worker, member, generation, text: `Worker ${worker} の閲覧用のトークンの発行を、${member} から受け付ける` });
    }
  }

  for (const { field, items, key, label } of ATTACHMENTS) {
    const attached = new Map(state[items].map((item) => [item[key], item]));
    for (const [name, worker] of Object.entries(cloudflare[field])) {
      const now = attached.get(name);
      if (now?.worker === worker) continue;
      if (now && memory.placed[field][name] !== now.worker) {
        notices.push(`${label} ${name} は、この仕組みが付けたのではない Worker に付いているので、付け替えない`);
        continue;
      }
      actions.push({ op: "attach", field, name, worker, previous: now ?? null, text: `${label} ${name} を、Worker ${worker} に付ける` });
    }
  }
  return { actions, notices };
}

// 消す、外す。この仕組みが入れたもののうち、定義から消えたものだけを外す。
// caution は、計画に添える注意。この仕組みが外さないホスト名が付いている Worker は、消さない。
export function planWorkerCleanup(cloudflare, state, memory) {
  const actions = [];
  const workers = byName(state.workers);
  const index = resourceIndex(cloudflare);
  const definition = (worker) => cloudflare.projects[index.get(`workers/${worker}`)]?.workers[worker];
  const locked = (worker) => index.has(`workers/${worker}`) && isProtected(cloudflare, index.get(`workers/${worker}`));
  const removals = pendingRemovals(cloudflare, state, ["workers"]);
  const removing = new Set(removals.map((item) => item.name));

  for (const [worker, placed] of Object.entries(memory.placed.builds)) {
    if (definition(worker)?.build || locked(worker)) continue;
    actions.push({ op: "disconnect", worker, placed, text: `Worker ${worker} を Workers Builds から外す` });
  }

  const wanted = new Set();
  for (const [, project] of managed(cloudflare)) {
    for (const [worker, item] of Object.entries(project.workers)) {
      for (const secret of Object.keys(item.secrets)) wanted.add(`${worker}/${secret}`);
    }
    for (const token of Object.values(project.tokens)) for (const secret of tokenSecrets(token)) wanted.add(`${token.worker}/${secret}`);
  }
  for (const key of Object.keys(memory.placed.secrets)) {
    const [worker, secret] = key.split("/");
    if (wanted.has(key) || locked(worker) || removing.has(worker)) continue;
    const exists = workers.get(worker)?.secrets.includes(secret) ?? false;
    actions.push(
      exists
        ? { op: "delete-secret", key, worker, secret, text: `Worker ${worker} のシークレット ${secret} を消す` }
        : { op: "forget", map: "secrets", key },
    );
  }

  for (const { field, items, key, label } of ATTACHMENTS) {
    const attached = new Map(state[items].map((item) => [item[key], item]));
    for (const [name, worker] of Object.entries(memory.placed[field])) {
      if (Object.hasOwn(cloudflare[field], name)) continue;
      const now = attached.get(name);
      // ほかの人が付け替えたあとなら、もうこの仕組みが付けたものではない。
      if (now?.worker !== worker) actions.push({ op: "forget", map: field, key: name });
      else actions.push({ op: "detach", field, name, item: now, target: `${label} ${name}`, text: `${label} ${name} を、Worker ${worker} から外す` });
    }
  }

  const detaching = new Set(actions.filter((action) => action.op === "detach").map((action) => action.target));
  for (const { name: worker } of removals) {
    const left = attachmentsOf(state, worker).filter((target) => !detaching.has(target));
    const caution = left.length > 0 ? `${left.join("、")} が付いているあいだは、消さない` : undefined;
    actions.push({ op: "delete", worker, caution, text: `Worker ${worker} を消す` });
  }
  return { actions, removals };
}

// ---- 照合 ----

// バインディングを、相手の種類と名前にする。ほかのリソースを指さないものは、除く。
export function normalizeBindings(bindings, state) {
  const nameOf = (kind, id) => state[kind].find((item) => item.id === id)?.name ?? null;
  const out = [];
  for (const binding of bindings) {
    if (binding.type === "d1") out.push({ kind: "d1", target: nameOf("d1", binding.database_id ?? binding.id) });
    else if (binding.type === "kv_namespace") out.push({ kind: "kv", target: nameOf("kv", binding.namespace_id) });
    else if (binding.type === "queue") out.push({ kind: "queues", target: binding.queue_name ?? null });
    else if (binding.type === "r2_bucket") out.push({ kind: "r2", target: binding.bucket_name ?? null });
    else if (binding.type === "vectorize") out.push({ kind: "vectorize", target: binding.index_name ?? null });
    else if (binding.type === "service") out.push({ kind: "workers", target: binding.service ?? null });
    // ほかの Worker の Durable Objects と Workflows も、その Worker を使うことになる。
    else if (["durable_object_namespace", "workflow"].includes(binding.type) && binding.script_name) {
      out.push({ kind: "workers", target: binding.script_name });
    }
  }
  return out;
}

// 名前から ID への対応。名前が変わったことを見つけるために、前に覚えたものと比べる。
const NAMED_KINDS = ["d1", "kv", "queues", "workers"];

export function rememberNames(cloudflare, state, before = {}) {
  const index = resourceIndex(cloudflare);
  const after = {};
  for (const kind of NAMED_KINDS) {
    after[kind] = {};
    for (const item of state[kind]) {
      if (!item.id) continue;
      const old = before[kind]?.[item.id];
      // 新しい名前が定義に書かれるまで、前の名前を覚えておき、知らせ続ける。
      after[kind][item.id] = old !== undefined && old !== item.name && !index.has(`${kind}/${item.name}`) ? old : item.name;
    }
  }
  return after;
}

// 定義と今の状態の食い違いを、文にする。
// notices は、人に知らせること。pending は、次の反映で直ること。
// placed は、pami-cf-workers が入れたもの（種類から名前の配列への対応）。分からなければ、何も入れていないものとして扱う。
export function reconcile(cloudflare, state, { placed = {}, names = {} } = {}) {
  const notices = [];
  const pending = [];
  const index = resourceIndex(cloudflare);
  const projectOf = (kind, name) => index.get(`${kind}/${name}`);
  const inPlaced = (field, key) => (placed[field] ?? []).includes(key);
  const allowed = (kind, name, user) => {
    const owner = projectOf(kind, name);
    // 定義にない相手は、ほかの行で知らせる。
    if (owner === undefined || owner === user) return true;
    return (cloudflare.projects[owner].lends[`${kind}/${name}`] ?? []).includes(user);
  };
  const user = (worker) => projectOf("workers", worker);

  for (const kind of KINDS) {
    const label = KIND_LABELS[kind];
    const items = byName(state[kind]);
    for (const [project, value] of Object.entries(cloudflare.projects)) {
      const locked = isProtected(cloudflare, project);
      for (const name of namesOf(value, kind)) {
        if (!items.has(name)) {
          if (locked) notices.push(`守るプロジェクトの ${label} ${name} が、Cloudflare にない`);
          else pending.push(`${label} ${name} が、まだない`);
        } else if (kind === "vectorize") {
          const { dimensions, metric } = items.get(name);
          if (dimensions !== value.vectorize[name].dimensions || metric !== value.vectorize[name].metric) {
            notices.push(`${label} ${name} の設定が、定義と違う`);
          }
        }
      }
      for (const name of value.removed[kind]) {
        if (!items.has(name)) continue;
        if (locked) notices.push(`守るプロジェクトの ${label} ${name} が、消すリソースに書いてあるが、まだある`);
        else pending.push(`${label} ${name} が、まだ消えていない`);
      }
    }
    const removed = new Set(Object.values(cloudflare.projects).flatMap((value) => value.removed[kind]));
    for (const item of state[kind]) {
      if (projectOf(kind, item.name) === undefined && !removed.has(item.name)) notices.push(`${label} ${item.name} が、定義にない`);
      const old = names[kind]?.[item.id];
      if (old !== undefined && old !== item.name) notices.push(`${label} ${old} の名前が、${item.name} に変わっている`);
    }
  }

  for (const worker of state.workers) {
    const project = user(worker.name);
    const value = cloudflare.projects[project];
    for (const { kind, target } of worker.bindings) {
      if (target === null) notices.push(`Worker ${worker.name} に、相手の分からない ${KIND_LABELS[kind]} へのバインディングがある`);
      else if (!allowed(kind, target, project)) {
        notices.push(`Worker ${worker.name} に、使ってよいと書かれていない ${KIND_LABELS[kind]} ${target} へのバインディングがある`);
      }
    }
    if (value === undefined) continue;
    const locked = isProtected(cloudflare, project);
    if (!locked && fixedTags(worker.tags, project, value)) pending.push(`Worker ${worker.name} の持ち主のタグが、定義と違う`);

    const tokens = Object.values(value.tokens).filter((token) => token.worker === worker.name);
    const wanted = [...Object.keys(value.workers[worker.name].secrets), ...tokens.flatMap(tokenSecrets)];
    for (const secret of worker.secrets) {
      if (wanted.includes(secret)) continue;
      if (inPlaced("secrets", `${worker.name}/${secret}`)) pending.push(`Worker ${worker.name} のシークレット ${secret} が、まだ消えていない`);
      else notices.push(`Worker ${worker.name} のシークレット ${secret} が、定義にない`);
    }
    for (const secret of wanted) {
      if (!worker.secrets.includes(secret)) pending.push(`Worker ${worker.name} のシークレット ${secret} が、まだ入っていない`);
    }
  }
  for (const queue of state.queues) {
    for (const consumer of queue.consumers) {
      if (!allowed("queues", queue.name, user(consumer))) {
        notices.push(`Worker ${consumer} が、使ってよいと書かれていないキュー ${queue.name} を受け取っている`);
      }
    }
  }

  for (const { field, items, key, label } of ATTACHMENTS) {
    const attached = new Map(state[items].map((item) => [item[key], item.worker]));
    for (const [name, worker] of Object.entries(cloudflare[field])) {
      if (!attached.has(name)) pending.push(`${label} ${name} が、まだ付いていない`);
      else if (attached.get(name) !== worker) notices.push(`${label} ${name} が、定義と違う Worker に付いている`);
    }
    for (const [name, worker] of attached) {
      if (Object.hasOwn(cloudflare[field], name)) continue;
      const project = worker === null ? undefined : user(worker);
      if (project !== undefined && isProtected(cloudflare, project)) continue;
      if (inPlaced(field, name)) pending.push(`${label} ${name} が、まだ外れていない`);
      else notices.push(`${label} ${name} が、定義にない`);
    }
  }

  const tokens = desiredTokens(cloudflare);
  for (const { name } of state.tokens) {
    if (tokens.has(name) || cloudflare.account.known_tokens.includes(name)) continue;
    if (name.startsWith(TOKEN_PREFIX)) pending.push(`トークン ${name} が、まだ消えていない`);
    else notices.push(`トークン「${name}」が、定義にない`);
  }
  return { notices, pending };
}
