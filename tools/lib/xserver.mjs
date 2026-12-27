// エックスサーバーの API を呼ぶ。
// 誤りの文面には、応答の本文を入れない。本文にはアドレスが入ることがあり、文面は公開されるチェックの結果や Issue に出るため。

const BASE = "https://api.xserver.ne.jp/v1/server";

export class XserverError extends Error {
  constructor(status, code, operation) {
    super(`エックスサーバーの API が失敗した（${operation}、状態 ${status}${code ? `、${code}` : ""}）`);
    this.status = status;
    this.code = code;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class XserverClient {
  // intervalMs は、呼び出しの間隔。API の上限（1分に 60 回）に収めるためのもの。
  // fetch をそのまま持つと、Workers では呼び出せない。包んで持つ。
  constructor({ apiKey, serverName, fetchImpl = (...args) => fetch(...args), intervalMs = 1100 }) {
    if (!apiKey || !serverName) throw new Error("XSERVER_API_KEY と XSERVER_SERVER_NAME が要る");
    this.apiKey = apiKey;
    this.serverName = serverName;
    this.fetchImpl = fetchImpl;
    this.intervalMs = intervalMs;
    this.last = 0;
  }

  async request(operation, method, path, body) {
    for (let attempt = 1; ; attempt += 1) {
      const wait = this.last + this.intervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.last = Date.now();

      const response = await this.fetchImpl(`${BASE}/${encodeURIComponent(this.serverName)}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (response.status === 429 && attempt < 4) {
        const retryAfter = Number(response.headers.get("retry-after")) || 20;
        await sleep(Math.min(retryAfter, 60) * 1000);
        continue;
      }
      let json = null;
      try {
        json = await response.json();
      } catch {
        json = null;
      }
      if (!response.ok) {
        const code = typeof json?.error?.code === "string" ? json.error.code : "";
        throw new XserverError(response.status, code, operation);
      }
      return json;
    }
  }

  async listAccounts(domain) {
    const json = await this.request("一覧の取得", "GET", `/mail?domain=${encodeURIComponent(domain)}`);
    return json.accounts ?? [];
  }

  createAccount({ address, password, quotaMb, memo }) {
    return this.request("アカウントの作成", "POST", "/mail", {
      mail_address: address,
      password,
      quota_mb: quotaMb,
      memo,
    });
  }

  setPassword(address, password) {
    return this.request("パスワードの変更", "PUT", `/mail/${encodeURIComponent(address)}`, { password });
  }

  deleteAccount(address) {
    return this.request("アカウントの削除", "DELETE", `/mail/${encodeURIComponent(address)}`);
  }

  async getForwarding(address) {
    const json = await this.request("転送先の取得", "GET", `/mail/${encodeURIComponent(address)}/forwarding`);
    return {
      addresses: json.forwarding_addresses ?? [],
      keep: json.keep_in_mailbox ?? true,
    };
  }

  setForwarding(address, { addresses, keep }) {
    return this.request("転送先の設定", "PUT", `/mail/${encodeURIComponent(address)}/forwarding`, {
      forwarding_addresses: addresses,
      keep_in_mailbox: keep,
    });
  }

  // domain の下のサブドメイン。名前は「サブドメイン.ドメイン」の形で返る。
  async listSubdomains(domain) {
    const json = await this.request("サブドメインの一覧の取得", "GET", `/subdomain?domain=${encodeURIComponent(domain)}`);
    return json.subdomains ?? [];
  }

  // メール用のサブドメインを作る。Web には使わないので、SSL は付けない。
  createSubdomain(fqdn, memo) {
    return this.request("サブドメインの作成", "POST", "/subdomain", { subdomain: fqdn, ssl: false, memo });
  }

  deleteSubdomain(fqdn) {
    return this.request("サブドメインの削除", "DELETE", `/subdomain/${encodeURIComponent(fqdn)}`, { delete_files: false });
  }

  // DKIM の設定。record は、DNS に置くレコード（hostname と content）。
  async getDkim(fqdn) {
    const json = await this.request("DKIM の取得", "GET", `/dkim/${encodeURIComponent(fqdn)}`);
    return { enabled: json.enabled === true, record: dkimRecord(json.dkim_record) };
  }

  async enableDkim(fqdn) {
    const json = await this.request("DKIM の設定", "PUT", `/dkim/${encodeURIComponent(fqdn)}`, { enabled: true });
    return { enabled: json.enabled === true, record: dkimRecord(json.dkim_record) };
  }
}

function dkimRecord(record) {
  if (typeof record?.hostname !== "string" || typeof record?.content !== "string") return null;
  if (record.hostname === "" || record.content === "") return null;
  return { hostname: record.hostname, content: record.content };
}
