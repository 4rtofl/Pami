// あるべきアカウントの一覧と、エックスサーバーの今の状態を比べて、直す。
// 出力に使うのは、用途の名前（label）だけ。実際のアドレス名は出さない。

import { randomBytes } from "node:crypto";
import { ALIAS_QUOTA_MB, INBOX_QUOTA_MB, MEMO_PREFIX } from "./config.mjs";

// 乱数のパスワード。どこにも保存しない。
export function randomPassword() {
  return randomBytes(36).toString("base64url");
}

function sameAddresses(a, b) {
  return [...a].sort().join("\n") === [...b].sort().join("\n");
}

// 直すことの一覧を作る。ここでは、サーバーを書き換えない。
export async function plan(client, desired, { domain }) {
  const actions = [];
  const current = new Map();
  for (const account of await client.listAccounts(domain)) {
    // サブドメインのアドレスは、まだ扱わない。
    if (account.mail_address.endsWith(`@${domain}`)) current.set(account.mail_address, account);
  }

  // 受信箱を先に作る。エイリアスの届け先になるため。
  const ordered = [...desired].sort(([, a], [, b]) => (a.kind === b.kind ? 0 : a.kind === "inbox" ? -1 : 1));
  for (const [address, want] of ordered) {
    const expected = want.forwardTo ? { addresses: [want.forwardTo], keep: false } : { addresses: [], keep: true };
    if (!current.has(address)) {
      actions.push({ type: "create", address, kind: want.kind, label: want.label, forwarding: expected });
      continue;
    }
    const now = await client.getForwarding(address);
    const sameKeep = expected.addresses.length === 0 ? true : now.keep === expected.keep;
    if (!sameAddresses(now.addresses, expected.addresses) || !sameKeep) {
      const extra = now.addresses.filter((item) => !expected.addresses.includes(item));
      actions.push({
        type: "forwarding",
        address,
        label: want.label,
        forwarding: expected,
        // 定義にない転送先があった。メールが外に出ていたおそれがある。
        drift: extra.length > 0,
      });
    }
  }

  for (const [address, account] of current) {
    if (desired.has(address)) continue;
    const memo = String(account.memo ?? "");
    if (memo === `${MEMO_PREFIX}inbox`) {
      // 受信箱を消すと、中のメールも消える。自動では消さない。
      actions.push({ type: "orphan-inbox", address, label: "定義から消えた受信箱" });
    } else if (memo.startsWith(MEMO_PREFIX)) {
      actions.push({ type: "delete", address, label: "定義から消えたエイリアス" });
    } else {
      actions.push({ type: "unmanaged", address, label: "このリポジトリが作っていないアドレス" });
    }
  }
  return actions;
}

// 一覧のとおりに直す。allowDelete が false のときは、削除しない。
export async function apply(client, actions, { allowDelete = false } = {}) {
  const results = [];
  for (const action of actions) {
    try {
      if (action.type === "create") {
        await client.createAccount({
          address: action.address,
          password: randomPassword(),
          quotaMb: action.kind === "inbox" ? INBOX_QUOTA_MB : ALIAS_QUOTA_MB,
          memo: `${MEMO_PREFIX}${action.kind}`,
        });
        if (action.forwarding.addresses.length > 0) {
          await client.setForwarding(action.address, action.forwarding);
        }
        results.push({ ...action, outcome: "作った" });
      } else if (action.type === "forwarding") {
        await client.setForwarding(action.address, action.forwarding);
        results.push({ ...action, outcome: "転送先を定義に合わせた" });
      } else if (action.type === "delete") {
        if (allowDelete) {
          await client.deleteAccount(action.address);
          results.push({ ...action, outcome: "消した" });
        } else {
          results.push({ ...action, outcome: "消さずに残した" });
        }
      } else {
        results.push({ ...action, outcome: "何もしなかった" });
      }
    } catch (error) {
      results.push({ ...action, outcome: "失敗した", error: error.message });
    }
  }
  return results;
}

// 公開してよい形の、行ごとの説明。
export function describe(action) {
  const what = {
    create: "作る",
    forwarding: action.drift ? "定義にない転送先があるので、上書きする" : "転送先を定義に合わせる",
    delete: "消す",
    "orphan-inbox": "中のメールが消えるので、自動では消さない。管理者が手で消す",
    unmanaged: "手で作られたものなので、何もしない",
  }[action.type];
  return `${action.label}: ${action.outcome ?? what}${action.error ? `（${action.error}）` : ""}`;
}
