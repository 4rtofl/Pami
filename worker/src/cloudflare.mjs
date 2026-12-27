// Cloudflare の DNS の API を呼ぶ。
// 誤りの文面には、応答の本文を入れない。本文にはレコードの値が入ることがあり、文面は公開されるチェックの結果や Issue に出るため。

const API = "https://api.cloudflare.com/client/v4";

export class CloudflareError extends Error {
  constructor(status, operation) {
    super(`Cloudflare の API が失敗した（${operation}、状態 ${status}）`);
    this.status = status;
  }
}

export class CloudflareDns {
  // token は、このゾーンの DNS だけを編集できる API トークン。fetchImpl は、包んだ fetch を渡す。
  constructor({ token, zoneId, fetchImpl = (...args) => fetch(...args) }) {
    if (!token || !zoneId) throw new Error("CLOUDFLARE_API_TOKEN と CLOUDFLARE_ZONE_ID が要る");
    this.token = token;
    this.zoneId = zoneId;
    this.fetchImpl = fetchImpl;
  }

  async call(operation, method, path, body) {
    const response = await this.fetchImpl(`${API}/zones/${encodeURIComponent(this.zoneId)}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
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
    return json.result;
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
