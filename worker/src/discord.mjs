// Discord とのやり取り。PamiBot だけが使う。
//
// - Discord から届いた通知の署名を確かめる。
// - Bot の鍵で、DM を送り、コマンドを登録する。
// - 誤りの文面には、応答の本文を入れない。本文には、ユーザーの ID が入ることがあるため。

const API = "https://discord.com/api/v10";
const AGENT = "DiscordBot (https://github.com/4rtofl/Pami, 1)";
// 相手が DM を受け取らない設定のときと、同じサーバーにいないときに返る番号。
const CANNOT_DM = [50007, 50278];

const HEX = /^[0-9a-f]+$/i;
function fromHex(value, length) {
  if (typeof value !== "string" || value.length !== length * 2 || !HEX.test(value)) return null;
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

// Discord の署名を確かめる。署名されているのは、時刻と本文をつないだもの。
export async function verifyDiscordSignature(publicKey, signature, timestamp, body) {
  const key = fromHex(publicKey, 32);
  const sign = fromHex(signature, 64);
  if (!key || !sign || typeof timestamp !== "string" || timestamp === "") return false;
  try {
    const imported = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, imported, sign, new TextEncoder().encode(timestamp + body));
  } catch {
    return false;
  }
}

export class DiscordError extends Error {
  constructor(operation, status, code) {
    super(`Discord: ${operation}に失敗した（状態 ${status}${code ? `、番号 ${code}` : ""}）`);
    this.status = status;
    this.code = code;
    // 相手の設定で DM を送れない。やり直しても変わらない。
    this.cannotDm = CANNOT_DM.includes(code);
  }
}

export class Discord {
  constructor({ token, applicationId, fetchImpl }) {
    this.token = token;
    this.applicationId = applicationId;
    this.fetch = fetchImpl ?? ((...args) => fetch(...args));
  }

  async api(operation, method, path, body, { auth = true } = {}) {
    let response;
    try {
      response = await this.fetch(`${API}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": AGENT,
          ...(auth ? { Authorization: `Bot ${this.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new DiscordError(operation, 0);
    }
    const json = await response.json().catch(() => null);
    if (!response.ok) throw new DiscordError(operation, response.status, Number.isInteger(json?.code) ? json.code : undefined);
    return json;
  }

  // ユーザーに DM を送る。
  async sendDm(userId, message) {
    const channel = await this.api("DM の準備", "POST", "/users/@me/channels", { recipient_id: userId });
    return this.api("DM の送信", "POST", `/channels/${channel.id}/messages`, message);
  }

  // コマンドの一覧を、まるごと置き換える。
  putCommands(commands) {
    return this.api("コマンドの登録", "PUT", `/applications/${this.applicationId}/commands`, commands);
  }

  // 操作への返事を、あとから書き換える。操作ごとの鍵（token）だけで呼べるので、Bot の鍵は付けない。
  editOriginal(token, message) {
    return this.api("返事の書き換え", "PATCH", `/webhooks/${this.applicationId}/${token}/messages/@original`, message, {
      auth: false,
    });
  }
}
