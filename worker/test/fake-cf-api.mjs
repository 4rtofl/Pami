// テスト用の、にせの Cloudflare の API。本物には一切つながない。
// Cloudflare を管理する Worker が呼ぶ経路だけを持つ。鍵ごとに、できることを絞る。

export const ACCOUNT_ID = "acc-id-for-test";
export const TOKENS = { read: "cf-token", data: "data-token", workers: "workers-token", builds: "builds-token", account: "account-token" };
// 共用の、ビルドに使うトークンの登録の名前。
export const BUILD_TOKEN = "shared-build-token";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const ok = (result, extra = {}) => json({ success: true, errors: [], messages: [], result, ...extra });
// 本物の誤りの本文には、ID や値が入ることがある。文面に混ざらないことを確かめるために、目印を入れる。
const bad = (status, why = "だめ", code = 1) => json({ success: false, errors: [{ code, message: `LEAK ${why}` }], messages: [], result: null }, status);

export class FakeCloudflareApi {
  constructor() {
    this.count = 0;
    this.d1 = [];
    this.kv = [];
    this.queues = [];
    this.r2 = [];
    this.vectorize = [];
    this.workers = new Map(); // 名前 → { tag, tags, secrets: Map, bindings, subdomain }
    this.domains = [];
    this.routes = [];
    this.tokens = [];
    this.buildTokens = [
      { build_token_name: "other", build_token_uuid: "uuid-other" },
      { build_token_name: BUILD_TOKEN, build_token_uuid: "uuid-shared" },
    ];
    this.builds = new Map(); // タグ → 設定
    this.zones = ["4rtofl.org", "gasho.app"].map((name) => ({ id: `zone-${name}`, name }));
    this.fullBuckets = new Set();
    this.writes = []; // 書き換えた呼び出し
    this.bodies = []; // 書き換えた呼び出しの、経路と本文
    this.broken = new Set(); // 失敗させる「メソッド 経路の一部」
    this.fetch = this.fetch.bind(this);
  }
  id(kind) {
    this.count += 1;
    return `${kind}-id-${this.count}`;
  }
  addWorker(name, { tags = [], secrets = [], bindings = [] } = {}) {
    this.workers.set(name, { tag: this.id("tag"), tags, secrets: new Map(secrets.map((item) => [item, "手で入れた値"])), bindings });
  }

  async fetch(url, init = {}) {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    const role = Object.entries(TOKENS).find(([, token]) => init.headers?.Authorization === `Bearer ${token}`)?.[0];
    if (!role) return bad(401);
    const path = pathname.replace("/client/v4", "").replace(`/accounts/${ACCOUNT_ID}`, "");
    const form = init.body instanceof FormData ? init.body : null;
    const body = init.body && !form ? JSON.parse(init.body) : undefined;
    for (const item of this.broken) {
      const [brokenMethod, part] = item.split(" ");
      if (method === brokenMethod && path.includes(part)) return bad(500);
    }
    if (path.startsWith("/builds/") && role !== "builds") return bad(403);
    if (method !== "GET") {
      const allowed = {
        read: false,
        data: /^\/(d1|storage|queues|r2|vectorize)\//.test(`${path}/`),
        workers: /^\/(workers|zones)\//.test(path),
        builds: path.startsWith("/builds/"),
        account: path.startsWith("/tokens"),
      }[role];
      if (!allowed) return bad(403);
      this.writes.push(`${role} ${method} ${path}`);
      if (body) this.bodies.push({ call: `${method} ${path}`, body });
    }
    return this.route(method, path, searchParams, body, form);
  }

  async route(method, path, query, body, form) {
    const page = (items) => {
      const size = Number(query.get("per_page"));
      const from = (Number(query.get("page")) - 1) * size;
      return ok(items.slice(from, from + size), { result_info: { total_count: items.length } });
    };
    const remove = (list, key, id) => {
      const at = list.findIndex((item) => item[key] === id);
      if (at < 0) return bad(404);
      list.splice(at, 1);
      return ok(null);
    };
    let match;

    if (path === "/d1/database") return method === "GET" ? page(this.d1) : (this.d1.push({ uuid: this.id("d1"), name: body.name }), ok({}));
    if ((match = path.match(/^\/d1\/database\/(.+)$/)) && method === "DELETE") return remove(this.d1, "uuid", match[1]);
    if (path === "/storage/kv/namespaces") return method === "GET" ? page(this.kv) : (this.kv.push({ id: this.id("kv"), title: body.title }), ok({}));
    if ((match = path.match(/^\/storage\/kv\/namespaces\/(.+)$/)) && method === "DELETE") return remove(this.kv, "id", match[1]);
    if (path === "/queues") {
      return method === "GET" ? page(this.queues) : (this.queues.push({ queue_id: this.id("queue"), queue_name: body.queue_name, consumers: [] }), ok({}));
    }
    if ((match = path.match(/^\/queues\/(.+)$/)) && method === "DELETE") return remove(this.queues, "queue_id", match[1]);
    if (path === "/r2/buckets") return method === "GET" ? ok({ buckets: this.r2 }) : (this.r2.push({ name: body.name, jurisdiction: "default" }), ok({}));
    if ((match = path.match(/^\/r2\/buckets\/(.+)$/)) && method === "DELETE") {
      return this.fullBuckets.has(match[1]) ? bad(409) : remove(this.r2, "name", match[1]);
    }
    if (path === "/vectorize/v2/indexes") return method === "GET" ? ok(this.vectorize) : (this.vectorize.push({ name: body.name, config: body.config }), ok({}));
    if ((match = path.match(/^\/vectorize\/v2\/indexes\/(.+)$/)) && method === "DELETE") return remove(this.vectorize, "name", match[1]);

    if (path === "/workers/scripts") return ok([...this.workers].map(([id, worker]) => ({ id, tag: worker.tag, tags: worker.tags })));
    if ((match = path.match(/^\/workers\/scripts\/([^/]+)(\/.*)?$/))) return this.script(method, match[1], match[2] ?? "", body, form);
    if (path === "/workers/domains") {
      if (method === "GET") return ok(this.domains);
      const existing = this.domains.find((item) => item.hostname === body.hostname);
      if (existing && existing.service !== body.service && body.override_existing_origin !== true) return bad(409, "付いている", 100116);
      // 付け替えても、ID は変わらない。
      if (existing) existing.service = body.service;
      else this.domains.push({ id: this.id("domain"), hostname: body.hostname, service: body.service });
      return ok({});
    }
    if ((match = path.match(/^\/workers\/domains\/(.+)$/)) && method === "DELETE") return remove(this.domains, "id", match[1]);
    if (path === "/zones") return page(this.zones);
    if ((match = path.match(/^\/zones\/([^/]+)\/workers\/routes$/))) {
      if (method === "GET") return ok(this.routes.filter((item) => item.zone === match[1]));
      if (this.routes.some((item) => item.pattern === body.pattern)) return bad(409);
      this.routes.push({ id: this.id("route"), zone: match[1], pattern: body.pattern, script: body.script });
      return ok({});
    }
    if ((match = path.match(/^\/zones\/[^/]+\/workers\/routes\/(.+)$/)) && method === "DELETE") return remove(this.routes, "id", match[1]);

    if (path === "/tokens/permission_groups") {
      return ok(
        [
          "Individual Workers Editor",
          "Individual Workers Metadata Read-Only",
          "Workers R2 Storage Bucket Item Read",
          "Workers R2 Storage Bucket Item Write",
          "Account API Tokens Write",
        ].map((name) => ({ id: `group:${name}`, name })),
      );
    }
    if (path === "/tokens") {
      if (method === "GET") return page(this.tokens.map(({ id, name }) => ({ id, name })));
      const id = this.id("token");
      this.tokens.push({ id, ...body });
      return ok({ id, value: `value-of-${id}` });
    }
    if ((match = path.match(/^\/tokens\/(.+)$/)) && method === "DELETE") return remove(this.tokens, "id", match[1]);

    // 登録を作る経路と消す経路は、持たない。呼ばれたら、失敗する。
    if (path === "/builds/tokens" && method === "GET") return page(this.buildTokens);
    if (path === "/builds/workers" && method === "POST") {
      if (this.builds.has(body.script_tag)) return bad(409);
      this.builds.set(body.script_tag, body);
      return ok({});
    }
    if ((match = path.match(/^\/builds\/workers\/(.+)$/))) {
      if (!this.builds.has(match[1])) return bad(404);
      if (method === "DELETE") this.builds.delete(match[1]);
      if (method === "PATCH" && body.previews_base_config && !body.previews_enabled) return bad(400, "設定が足りない", 12002);
      if (method === "PATCH") this.builds.set(match[1], { ...this.builds.get(match[1]), ...body });
      return ok(this.builds.get(match[1]) ?? null);
    }
    return bad(404, `にせの Cloudflare が知らない経路: ${method} ${path}`);
  }

  async script(method, name, rest, body, form) {
    const worker = this.workers.get(name);
    if (rest === "" && method === "PUT") {
      if (worker) this.overwritten = name;
      this.addWorker(name, { tags: JSON.parse(await form.get("metadata").text()).tags });
      return ok({});
    }
    if (!worker) return bad(404);
    if (rest === "" && method === "DELETE") {
      // カスタムドメインとルートが付いていても、断らずに、一緒に消す。
      this.workers.delete(name);
      this.domains = this.domains.filter((item) => item.service !== name);
      this.routes = this.routes.filter((item) => item.script !== name);
      return ok(null);
    }
    if (rest === "/settings" && method === "GET") return ok({ bindings: worker.bindings });
    if (rest === "/script-settings" && method === "PATCH") {
      worker.tags = body.tags;
      return ok({});
    }
    if (rest === "/subdomain" && method === "POST") {
      worker.subdomain = body;
      return ok({});
    }
    if (rest === "/secrets" && method === "GET") return ok([...worker.secrets.keys()].map((item) => ({ name: item, type: "secret_text" })));
    if (rest === "/secrets" && method === "PUT") {
      worker.secrets.set(body.name, body.text);
      return ok({});
    }
    if (rest.startsWith("/secrets/") && method === "DELETE") return worker.secrets.delete(rest.slice(9)) ? ok(null) : bad(404);
    return bad(404);
  }
}
