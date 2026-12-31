// 名前だけの一覧を、照合に使う状態の形にする。鍵なしで、定義と比べるために使う。

const KIND_OF = { d1: "d1", kv_namespace: "kv", queue: "queues", r2_bucket: "r2", vectorize: "vectorize", service: "workers" };

export function stateFromInventory(inventory) {
  const failed = Object.keys(inventory.errors ?? {});
  if (failed.length > 0) throw new Error(`一覧に、読めなかったものがある（${failed.join("、")}）`);
  // 名前だけの一覧なので、ID の代わりに名前を使う。
  const named = (name) => ({ name, id: name });
  return {
    d1: inventory.d1.map(named),
    kv: inventory.kv.map(named),
    queues: inventory.queues.map((item) => ({ ...named(item.name), consumers: item.consumers })),
    r2: inventory.r2.map(named),
    vectorize: inventory.vectorize.map((item) => ({ ...named(item.name), dimensions: item.dimensions, metric: item.metric })),
    workers: Object.entries(inventory.workers).map(([name, worker]) => ({
      ...named(name),
      tags: worker.tags,
      secrets: worker.secrets,
      bindings: worker.bindings.filter((item) => KIND_OF[item.type]).map((item) => ({ kind: KIND_OF[item.type], target: item.target })),
    })),
    domains: inventory.custom_domains.map((item) => ({ hostname: item.hostname, worker: item.worker, id: item.hostname })),
    routes: inventory.routes.map((item) => ({ pattern: item.pattern, worker: item.worker, id: item.pattern })),
    tokens: inventory.account_tokens.map(named),
  };
}
