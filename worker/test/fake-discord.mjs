// テスト用の、にせの Discord。本物には一切つながない。
// PamiBot が呼ぶ REST の経路だけを持ち、届いた要求を記録する。

export const APPLICATION_ID = "900000000000000001";
export const BOT_TOKEN = "bot-token-for-test";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export class FakeDiscord {
  constructor() {
    this.dms = []; // { userId, message }
    this.commands = null;
    this.edits = []; // { token, message }
    this.refuse = new Map(); // ユーザー ID → 返す番号（DM を送れない相手）
    this.down = false;
    this.fetch = this.fetch.bind(this);
  }

  async fetch(url, init = {}) {
    const { pathname } = new URL(url);
    const path = pathname.replace(/^\/api\/v10/, "");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const auth = init.headers?.Authorization;
    if (this.down) return json({ message: "down" }, 500);

    let match;
    if ((match = path.match(/^\/webhooks\/(\d+)\/([^/]+)\/messages\/@original$/)) && method === "PATCH") {
      // 操作ごとの鍵で呼ぶ。Bot の鍵は付けない。
      if (auth !== undefined || match[1] !== APPLICATION_ID) return json({ message: "unexpected" }, 400);
      this.edits.push({ token: match[2], message: body });
      return json({ id: "1" });
    }
    if (auth !== `Bot ${BOT_TOKEN}`) return json({ message: "401: Unauthorized", code: 0 }, 401);
    if (path === "/users/@me/channels" && method === "POST") return json({ id: `dm-${body.recipient_id}` });
    if ((match = path.match(/^\/channels\/dm-(\d+)\/messages$/)) && method === "POST") {
      const code = this.refuse.get(match[1]);
      if (code) return json({ message: "Cannot send messages to this user", code }, 403);
      this.dms.push({ userId: match[1], message: body });
      return json({ id: "1" });
    }
    if (path === `/applications/${APPLICATION_ID}/commands` && method === "PUT") {
      this.commands = body;
      return json(body);
    }
    return json({ message: `にせの Discord が知らない経路: ${method} ${path}` }, 404);
  }
}
