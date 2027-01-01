// Cloudflare の API を呼ぶ。Worker と、手元のコマンドの両方が使う。
// 誤りの文面には、応答の本文と、ID を入れない。文面は、公開されるチェックの結果や Issue に出るため。

const API = "https://api.cloudflare.com/client/v4";
const PER_PAGE = 50;
const MAX_PAGES = 40;
const COMPATIBILITY_DATE = "2026-12-01";
// 空の Worker のコード。デプロイされるまで、何もしない。
const EMPTY_WORKER = 'export default { fetch: () => new Response("not deployed", { status: 503 }) };\n';

const encode = encodeURIComponent;

export class CloudflareApiError extends Error {
  constructor(status, operation) {
    super(`Cloudflare の API が失敗した（${operation}、状態 ${status}）`);
    this.status = status;
  }
}

export class CloudflareApi {
  constructor({ token, accountId, fetchImpl = (...args) => fetch(...args) }) {
    if (!token || !accountId) throw new Error("Cloudflare の鍵がまだ置かれていない");
    this.token = token;
    this.accountId = accountId;
    this.fetchImpl = fetchImpl;
  }

  async request(operation, method, path, body) {
    const form = body instanceof FormData;
    let response;
    try {
      response = await this.fetchImpl(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(body !== undefined && !form ? { "Content-Type": "application/json" } : {}),
        },
        body: body === undefined || form ? body : JSON.stringify(body),
      });
    } catch {
      throw new CloudflareApiError(0, operation);
    }
    const json = await response.json().catch(() => null);
    // 消す呼び出しは、本文なしで成功を返すことがある。
    if (method === "DELETE" && response.ok && json === null) return { result: null };
    if (!response.ok || json?.success !== true) throw new CloudflareApiError(response.status, operation);
    return json;
  }

  async account(operation, method, path, body) {
    return (await this.request(operation, method, `/accounts/${encode(this.accountId)}${path}`, body)).result;
  }

  // ページに分かれた一覧を、すべて読む。読み切れなければ、誤りにする。
  // 足りない一覧をもとに、あるものを「ない」と判断しないためである。
  async pages(operation, path) {
    const items = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { result, result_info: info } = await this.request(operation, "GET", `${path}${path.includes("?") ? "&" : "?"}page=${page}&per_page=${PER_PAGE}`);
      if (!Array.isArray(result)) throw new Error(`Cloudflare の一覧を読めなかった（${operation}）`);
      items.push(...result);
      if (Number.isInteger(info?.total_count)) {
        if (items.length >= info.total_count) return items;
        if (result.length === 0) break;
      } else if (Number.isInteger(info?.total_pages)) {
        if (page >= info.total_pages) return items;
      } else if (result.length < PER_PAGE) {
        return items;
      }
    }
    throw new Error(`Cloudflare の一覧を読み切れなかった（${operation}）`);
  }

  accountPages(operation, path) {
    return this.pages(operation, `/accounts/${encode(this.accountId)}${path}`);
  }

  // ページに分かれていない一覧。
  async accountList(operation, path) {
    const { result, result_info: info } = await this.request(operation, "GET", `/accounts/${encode(this.accountId)}${path}`);
    if (!Array.isArray(result)) throw new Error(`Cloudflare の一覧を読めなかった（${operation}）`);
    if (Number.isInteger(info?.total_count) && info.total_count > result.length) {
      throw new Error(`Cloudflare の一覧を読み切れなかった（${operation}）`);
    }
    return result;
  }

  // ---- D1、KV、Queue、R2、Vectorize ----

  // ある種類のリソースの一覧。どれも { name, id } を持つ。
  async resources(kind) {
    if (kind === "d1") {
      return (await this.accountPages("D1 の一覧の取得", "/d1/database")).map((item) => ({ name: item.name, id: item.uuid }));
    }
    if (kind === "kv") {
      return (await this.accountPages("KV の一覧の取得", "/storage/kv/namespaces")).map((item) => ({ name: item.title, id: item.id }));
    }
    if (kind === "queues") {
      return (await this.accountPages("キューの一覧の取得", "/queues")).map((item) => ({
        name: item.queue_name,
        id: item.queue_id,
        consumers: (item.consumers ?? []).map((consumer) => consumer.script_name ?? consumer.script ?? consumer.service).filter(Boolean),
      }));
    }
    if (kind === "vectorize") {
      return (await this.accountList("Vectorize の一覧の取得", "/vectorize/v2/indexes")).map((item) => ({
        name: item.name,
        id: item.name,
        dimensions: item.config?.dimensions,
        metric: item.config?.metric,
      }));
    }
    if (kind === "r2") return this.buckets();
    throw new Error("知らない種類のリソースである");
  }

  async buckets() {
    const items = [];
    let cursor = null;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const query = cursor ? `&cursor=${encode(cursor)}` : "";
      const { result, result_info: info } = await this.request(
        "R2 の一覧の取得",
        "GET",
        `/accounts/${encode(this.accountId)}/r2/buckets?per_page=1000${query}`,
      );
      if (!Array.isArray(result?.buckets)) throw new Error("Cloudflare の一覧を読めなかった（R2 の一覧の取得）");
      items.push(...result.buckets.map((item) => ({ name: item.name, id: item.name, jurisdiction: item.jurisdiction ?? "default" })));
      cursor = info?.cursor || null;
      if (!cursor || result.buckets.length === 0) return items;
    }
    throw new Error("Cloudflare の一覧を読み切れなかった（R2 の一覧の取得）");
  }

  createResource(kind, name, config) {
    const requests = {
      d1: ["D1 の作成", "/d1/database", { name }],
      kv: ["KV の作成", "/storage/kv/namespaces", { title: name }],
      queues: ["キューの作成", "/queues", { queue_name: name }],
      r2: ["R2 の作成", "/r2/buckets", { name }],
      vectorize: ["Vectorize の作成", "/vectorize/v2/indexes", { name, config }],
    };
    const [operation, path, body] = requests[kind];
    return this.account(operation, "POST", path, body);
  }

  // 中身のある R2 のバケットは、Cloudflare が断る。
  deleteResource(kind, id) {
    const requests = {
      d1: ["D1 の削除", "/d1/database"],
      kv: ["KV の削除", "/storage/kv/namespaces"],
      queues: ["キューの削除", "/queues"],
      r2: ["R2 の削除。空のバケットだけを消せる", "/r2/buckets"],
      vectorize: ["Vectorize の削除", "/vectorize/v2/indexes"],
    };
    const [operation, path] = requests[kind];
    return this.account(operation, "DELETE", `${path}/${encode(id)}`);
  }

  // ---- Worker ----

  async workers() {
    const items = await this.accountList("Worker の一覧の取得", "/workers/scripts");
    return items.map((item) => ({ name: item.id, id: item.tag, tags: item.tags ?? [] }));
  }

  script(operation, method, name, path = "", body = undefined) {
    return this.account(operation, method, `/workers/scripts/${encode(name)}${path}`, body);
  }

  async bindings(name) {
    return (await this.script("Worker の設定の取得", "GET", name, "/settings"))?.bindings ?? [];
  }

  async secretNames(name) {
    return ((await this.script("シークレットの名前の取得", "GET", name, "/secrets")) ?? []).map((item) => item.name);
  }

  // その名前の Worker が、本当にないことを確かめる。作る呼び出しは、あるものを上書きしてしまうため。
  async workerIsAbsent(name) {
    try {
      await this.script("Worker の設定の取得", "GET", name, "/settings");
      return false;
    } catch (error) {
      if (error.status === 404) return true;
      throw error;
    }
  }

  // 空の Worker を作る。外には公開しない。
  async createWorker(name, tags) {
    const form = new FormData();
    const metadata = { main_module: "index.mjs", compatibility_date: COMPATIBILITY_DATE, tags };
    form.set("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
    form.set("index.mjs", new Blob([EMPTY_WORKER], { type: "application/javascript+module" }), "index.mjs");
    await this.script("Worker の作成", "PUT", name, "", form);
    await this.script("Worker の公開の停止", "POST", name, "/subdomain", { enabled: false, previews_enabled: false });
  }

  setTags(name, tags) {
    return this.script("Worker のタグの変更", "PATCH", name, "/script-settings", { tags });
  }

  // ほかの Worker から参照されている Worker は、Cloudflare が断る。無理に消す指定（force）は付けない。
  // カスタムドメインやルートが付いていても断らずに、一緒に消す。残っていないことは、呼ぶ側が確かめる。
  deleteWorker(name) {
    return this.script("Worker の削除", "DELETE", name);
  }

  putSecret(worker, name, text) {
    return this.script("シークレットの登録", "PUT", worker, "/secrets", { name, text, type: "secret_text" });
  }

  deleteSecret(worker, name) {
    return this.script("シークレットの削除", "DELETE", worker, `/secrets/${encode(name)}`);
  }

  // ---- ホスト名 ----

  async zones(names) {
    const items = await this.pages("ゾーンの一覧の取得", `/zones?account.id=${encode(this.accountId)}`);
    return items.filter((item) => names.includes(item.name)).map((item) => ({ name: item.name, id: item.id }));
  }

  async domains() {
    const items = await this.accountList("カスタムドメインの一覧の取得", "/workers/domains");
    return items.map((item) => ({ hostname: item.hostname, worker: item.service, id: item.id }));
  }

  // すべてのゾーンのルート。
  async routes(zones) {
    const lists = await Promise.all(
      zones.map(async (zone) => {
        const { result } = await this.request("ルートの一覧の取得", "GET", `/zones/${encode(zone.id)}/workers/routes`);
        if (!Array.isArray(result)) throw new Error("Cloudflare の一覧を読めなかった（ルートの一覧の取得）");
        return result.map((item) => ({ pattern: item.pattern, worker: item.script ?? null, id: item.id, zoneId: zone.id }));
      }),
    );
    return lists.flat();
  }

  // ほかの Worker に付いているホスト名は、Cloudflare が断る（状態 409）。付け替えると分かっているときだけ、replace を渡す。
  putDomain(hostname, worker, zone, { replace = false } = {}) {
    return this.account("カスタムドメインの登録", "PUT", "/workers/domains", {
      enabled: true,
      hostname,
      ...(replace ? { override_existing_origin: true } : {}),
      previews_enabled: false,
      service: worker,
      zone_id: zone.id,
      zone_name: zone.name,
    });
  }

  deleteDomain(id) {
    return this.account("カスタムドメインの削除", "DELETE", `/workers/domains/${encode(id)}`);
  }

  createRoute(pattern, worker, zone) {
    return this.request("ルートの登録", "POST", `/zones/${encode(zone.id)}/workers/routes`, { pattern, script: worker });
  }

  deleteRoute(route) {
    return this.request("ルートの削除", "DELETE", `/zones/${encode(route.zoneId)}/workers/routes/${encode(route.id)}`);
  }

  // ---- アカウントのトークン ----

  async tokens() {
    const items = await this.accountPages("トークンの一覧の取得", "/tokens");
    return items.map((item) => ({ name: item.name, id: item.id }));
  }

  async permissionGroupId(name) {
    const groups = await this.accountList("権限の一覧の取得", "/tokens/permission_groups");
    const found = groups.filter((group) => group.name === name);
    if (found.length !== 1) throw new Error(`権限「${name}」を、1つに決められなかった`);
    return found[0].id;
  }

  createToken({ name, permissionGroupId, resources, expiresOn }) {
    return this.account("トークンの発行", "POST", "/tokens", {
      name,
      policies: [{ effect: "allow", permission_groups: [{ id: permissionGroupId }], resources }],
      ...(expiresOn ? { expires_on: expiresOn } : {}),
    });
  }

  deleteToken(id) {
    return this.account("トークンの削除", "DELETE", `/tokens/${encode(id)}`);
  }

  // ---- Workers Builds（管理者のトークンで呼ぶ） ----

  async createBuildToken({ name, value, tokenId }) {
    const result = await this.account("ビルド用のトークンの登録", "POST", "/builds/tokens", {
      build_token_name: name,
      build_token_secret: value,
      cloudflare_token_id: tokenId,
    });
    return result.build_token_uuid;
  }

  deleteBuildToken(uuid) {
    return this.account("ビルド用のトークンの登録の削除", "DELETE", `/builds/tokens/${encode(uuid)}`);
  }

  connectBuild(body) {
    return this.account("ビルドの接続", "POST", "/builds/workers", body);
  }

  updateBuild(tag, body) {
    return this.account("ビルドの設定の変更", "PATCH", `/builds/workers/${encode(tag)}`, body);
  }

  disconnectBuild(tag) {
    return this.account("ビルドの接続の削除", "DELETE", `/builds/workers/${encode(tag)}`);
  }

  // Worker がビルドにつながっているかどうか。
  async buildExists(tag) {
    try {
      return Boolean(await this.account("ビルドの設定の取得", "GET", `/builds/workers/${encode(tag)}`));
    } catch (error) {
      if (error.status === 404) return false;
      throw error;
    }
  }
}
