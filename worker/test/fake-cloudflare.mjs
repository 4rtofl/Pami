// Cloudflare の DNS の API の代わりに、メモリーの中で動くもの。
// 実際の API と同じく、TXT の値は、引用符で囲んで 255 文字ごとに分けて返す。

export const ZONE_ID = "zone-id";
export const TOKEN = "dns-token";

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const quoted = (value) => (String(value).match(/.{1,255}/g) ?? []).map((part) => `"${part}"`).join(" ");

export class FakeCloudflare {
  constructor(records = [], zoneId = ZONE_ID) {
    this.zoneId = zoneId;
    this.records = records.map((record, index) => ({ id: `r${index + 1}`, comment: null, ...record }));
    this.next = this.records.length + 1;
    this.requests = [];
    this.down = false;
    // 書き込みを失敗させるレコードの名前。
    this.broken = new Set();
  }

  at(type, name) {
    return this.records.filter((record) => record.type === type && record.name === name);
  }

  fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    this.requests.push(`${method} ${pathname}`);
    if (this.down) return json({ success: false, errors: [{ message: "down" }] }, 503);
    if (init.headers?.Authorization !== `Bearer ${TOKEN}`) return json({ success: false }, 403);
    const base = `/client/v4/zones/${this.zoneId}/dns_records`;
    if (!pathname.startsWith(base)) return json({ success: false }, 404);
    const id = pathname.slice(base.length + 1);
    const store = (record) => ({ ...record, content: record.type === "TXT" && !record.content.startsWith('"') ? quoted(record.content) : record.content });

    if (method === "GET" && id === "") {
      const type = searchParams.get("type");
      const page = Number(searchParams.get("page") ?? 1);
      const perPage = Number(searchParams.get("per_page") ?? 100);
      const all = this.records.filter((record) => type === null || record.type === type);
      const result = all.slice((page - 1) * perPage, page * perPage);
      return json({ success: true, result, result_info: { page, per_page: perPage, count: result.length, total_count: this.total ?? all.length } });
    }
    if (method === "POST" && id === "") {
      if (this.broken.has(body.name)) return json({ success: false, errors: [{ message: body.content }] }, 400);
      const record = store({ id: `r${this.next++}`, ...body });
      this.records.push(record);
      return json({ success: true, result: record });
    }
    const index = this.records.findIndex((record) => record.id === id);
    if (index < 0) return json({ success: false }, 404);
    if (method === "PATCH") {
      this.records[index] = store({ ...this.records[index], ...body });
      return json({ success: true, result: this.records[index] });
    }
    if (method === "DELETE") {
      this.records.splice(index, 1);
      return json({ success: true, result: { id } });
    }
    return json({ success: false }, 405);
  };
}
