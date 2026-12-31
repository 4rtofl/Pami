// Cloudflare の今の状態を、読み取りの鍵で読む。リソースの中身と、シークレットの値は読まない。

import { normalizeBindings, DATA_KINDS } from "./plan.mjs";

// 一度にたくさん呼ばないように、少しずつ進める。
export async function eachSlowly(items, work, width = 5) {
  const results = [];
  for (let i = 0; i < items.length; i += width) results.push(...(await Promise.all(items.slice(i, i + width).map(work))));
  return results;
}

export async function readDataState(api) {
  const lists = await Promise.all(DATA_KINDS.map((kind) => api.resources(kind)));
  return Object.fromEntries(DATA_KINDS.map((kind, i) => [kind, lists[i]]));
}

// account.json の zones にあるドメイン。1つでも読めなければ、誤りにする。
// 読めないドメインのルートを、「ない」と判断しないためである。
export async function findZones(api, cloudflare) {
  const zones = await api.zones(cloudflare.account.zones);
  const missing = cloudflare.account.zones.filter((name) => !zones.some((zone) => zone.name === name));
  if (missing.length > 0) throw new Error(`ドメイン ${missing.join("、")} が、Cloudflare にないか、読めない`);
  return zones;
}

// 照合に使う、すべての状態。
export async function readState(api, cloudflare) {
  const [data, workers, domains, tokens, zones] = await Promise.all([
    readDataState(api),
    api.workers(),
    api.domains(),
    api.tokens(),
    findZones(api, cloudflare),
  ]);
  const routes = await api.routes(zones);
  const detailed = await eachSlowly(workers, async (worker) => {
    const [bindings, secrets] = await Promise.all([api.bindings(worker.name), api.secretNames(worker.name)]);
    return { ...worker, bindings: normalizeBindings(bindings, data), secrets };
  });
  return { ...data, workers: detailed, domains, routes, tokens };
}
