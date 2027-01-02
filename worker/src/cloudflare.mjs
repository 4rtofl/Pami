// Cloudflare の DNS の API を呼ぶ。
// 誤りの文面には、応答の本文を入れない。本文にはレコードの値が入ることがあり、文面は公開されるチェックの結果や Issue に出るため。

const API = "https://api.cloudflare.com/client/v4";

export class CloudflareError extends Error {
  constructor(status, operation) {
    super(`Cloudflare の API が失敗した（${operation}、状態 ${status}）`);
    this.status = status;
  }
}

async function request({ token, fetchImpl }, operation, method, path, body) {
  const response = await fetchImpl(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  if (!response.ok || json?.success !== true) throw new CloudflareError(response.status, operation);
  return json;
}

// ドメインの名前から、ゾーンの ID を調べる。1つに決められなければ、誤りにする。
export async function findZoneId({ token, name, fetchImpl = (...args) => fetch(...args) }) {
  const { result } = await request({ token, fetchImpl }, "ゾーンの取得", "GET", `/zones?name=${encodeURIComponent(name)}`);
  const found = Array.isArray(result) ? result.filter((zone) => zone.name === name) : [];
  if (found.length !== 1 || typeof found[0].id !== "string") throw new Error("ドメインが、Cloudflare にないか、読めない");
  return found[0].id;
}

export class CloudflareDns {
  // token は、DNS を編集できる API トークン。fetchImpl は、包んだ fetch を渡す。
  constructor({ token, zoneId, fetchImpl = (...args) => fetch(...args) }) {
    if (!token || !zoneId) throw new Error("CLOUDFLARE_API_TOKEN と CLOUDFLARE_ZONE_ID が要る");
    this.token = token;
    this.zoneId = zoneId;
    this.fetchImpl = fetchImpl;
  }

  async call(operation, method, path, body) {
    return (await request(this, operation, method, `/zones/${encodeURIComponent(this.zoneId)}${path}`, body)).result;
  }

  // ある種類のレコードを、すべて読む。
  async list(type) {
    const records = [];
    for (let page = 1; page <= 50; page += 1) {
      const result = await this.call("レコードの一覧の取得", "GET", `/dns_records?type=${type}&per_page=100&page=${page}`);
      for (const record of result) {
        records.push({
          id: record.id,
          type: record.type,
          name: record.name,
          content: record.content,
          priority: record.priority,
          comment: record.comment ?? null,
        });
      }
      if (result.length < 100) return records;
    }
    throw new Error("DNS のレコードが多すぎて、読み切れなかった");
  }

  // すべての種類のレコードを読む。件数が合わないか、読んでいるあいだにずれたら、誤りにする。
  // 足りない一覧をもとに、あるものを「ない」と判断しないためである。
  async listAll() {
    const records = [];
    const ids = new Set();
    let total = null;
    for (let page = 1; page <= 50; page += 1) {
      const path = `/zones/${encodeURIComponent(this.zoneId)}/dns_records?per_page=100&page=${page}`;
      const { result, result_info: info } = await request(this, "レコードの一覧の取得", "GET", path);
      if (!Array.isArray(result) || !Number.isInteger(info?.total_count)) throw new Error("DNS のレコードの一覧を読めなかった");
      total ??= info.total_count;
      if (info.total_count !== total) throw new Error("DNS のレコードの一覧が、読んでいるあいだに変わった");
      for (const record of result) {
        if (ids.has(record.id)) throw new Error("DNS のレコードの一覧が、読んでいるあいだに変わった");
        ids.add(record.id);
        records.push({
          id: record.id,
          type: record.type,
          name: record.name,
          content: record.content,
          ttl: record.ttl,
          proxied: record.proxied === true,
          comment: record.comment ?? null,
          // Worker のカスタムドメインのために、Cloudflare が作ったレコード。
          readOnly: record.meta?.read_only === true,
        });
      }
      if (records.length === total) return records;
      if (records.length > total || result.length === 0) break;
    }
    throw new Error("DNS のレコードの一覧を読み切れなかった");
  }

  create(record) {
    return this.call("レコードの作成", "POST", "/dns_records", record);
  }

  update(id, record) {
    return this.call("レコードの変更", "PATCH", `/dns_records/${encodeURIComponent(id)}`, record);
  }

  remove(id) {
    return this.call("レコードの削除", "DELETE", `/dns_records/${encodeURIComponent(id)}`);
  }
}
