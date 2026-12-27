// あるべきアカウントの一覧と、エックスサーバーの今の状態を比べて、直す。
// 出力に使うのは、用途の名前（label）だけ。実際のアドレス名は出さない。

import { ALIAS_QUOTA_MB, INBOX_QUOTA_MB, MEMO_PREFIX, SUBDOMAIN_MEMO } from "./config.mjs";
import { desiredAccounts } from "./desired.mjs";

// 乱数のパスワード。どこにも保存しない。Node でも Workers でも動くように、Web Crypto を使う。
// エックスサーバーは、パスワードを 45 文字以内に限る。33 バイトの乱数は、44 文字になる。
export function randomPassword() {
  const bytes = crypto.getRandomValues(new Uint8Array(33));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function sameAddresses(a, b) {
  return [...a].sort().join("\n") === [...b].sort().join("\n");
}

// domain と、その下のサブドメインにあるアカウントの一覧。fqdns は、エックスサーバーにあるサブドメイン。
export async function listAllAccounts(client, domain, fqdns = []) {
  const all = new Map();
  for (const account of await client.listAccounts(domain)) all.set(account.mail_address, account);
  for (const fqdn of fqdns) {
    // 親のドメインの一覧に、サブドメインのアドレスも入っていれば、もう一度読まない。
    if ([...all.keys()].some((address) => address.endsWith(`@${fqdn}`))) continue;
    try {
      for (const account of await client.listAccounts(fqdn)) all.set(account.mail_address, account);
    } catch (error) {
      // アドレスが 1 つもないサブドメインは、「見つからない」と返る。
      if (error.status !== 404) throw error;
    }
  }
  const current = new Map();
  for (const [address, account] of all) {
    if (address.endsWith(`@${domain}`) || address.endsWith(`.${domain}`)) current.set(address, account);
  }
  return current;
}

// 直すことの一覧を作る。ここでは、サーバーを書き換えない。
// fqdns は、エックスサーバーにあるサブドメイン。ready は、アドレスを作ってよいサブドメインの名前。
export async function plan(client, desired, { domain, fqdns = [], ready = null }) {
  const actions = [];
  const current = await listAllAccounts(client, domain, fqdns);

  // 受信箱を先に作る。エイリアスの届け先になるため。
  const ordered = [...desired].sort(([, a], [, b]) => (a.kind === b.kind ? 0 : a.kind === "inbox" ? -1 : 1));
  for (const [address, want] of ordered) {
    const expected = want.forwardTo ? { addresses: [want.forwardTo], keep: false } : { addresses: [], keep: true };
    if (!current.has(address)) {
      if (want.subdomain && ready && !ready.has(want.subdomain)) {
        actions.push({ type: "blocked", address, label: want.label });
        continue;
      }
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
        results.push({
          ...action,
          // 定義にない転送先があったことは、直したあとの結果にも残す。人に知らせるため。
          outcome: action.drift ? "定義にない転送先があったので、上書きした" : "転送先を定義に合わせた",
        });
      } else if (action.type === "blocked") {
        results.push({ ...action, outcome: "サブドメインがまだないので、作らなかった" });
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
    blocked: "サブドメインができてから作る",
    "orphan-inbox": "中のメールが消えるので、自動では消さない。管理者が手で消す",
    unmanaged: "手で作られたものなので、何もしない",
  }[action.type];
  return `${action.label}: ${action.outcome ?? what}${action.error ? `（${action.error}）` : ""}`;
}

// サブドメインを、エックスサーバーと DNS に反映する。アドレスより先に行う。
// dns は、DNS 専用の Worker への頼み口（sync を持つもの）。null なら、DNS には触らない。
// 返すもの: ready（アドレスを作ってよいサブドメイン）、fqdns（エックスサーバーにあるサブドメイン）、stale（定義から消えたもの）。
async function syncSubdomains({ model, client, dns, domain, mode, allowDelete }) {
  const apply = mode === "apply";
  const lines = [];
  const notices = [];
  let failed = false;
  const fail = (label, error) => {
    const line = `- ${label}: 失敗した（${error.message}）`;
    lines.push(line);
    notices.push(line);
    failed = true;
  };

  const wanted = model.mail.subdomains;
  const existing = new Map();
  for (const item of await client.listSubdomains(domain)) existing.set(String(item.subdomain).toLowerCase(), item);
  const ready = new Set(wanted);
  const requests = [];

  for (const name of wanted) {
    const fqdn = `${name}.${domain}`;
    const label = `サブドメイン ${name}`;
    try {
      if (!existing.has(fqdn)) {
        if (!apply) {
          lines.push(`- ${label}: 作る`);
          continue;
        }
        await client.createSubdomain(fqdn, SUBDOMAIN_MEMO);
        existing.set(fqdn, { subdomain: fqdn, memo: SUBDOMAIN_MEMO });
        lines.push(`- ${label}: 作った`);
      }
      let dkim = await client.getDkim(fqdn);
      if (!dkim.enabled) {
        if (!apply) {
          lines.push(`- ${label} の DKIM: 有効にする`);
          continue;
        }
        dkim = await client.enableDkim(fqdn);
        lines.push(`- ${label} の DKIM: 有効にした`);
      }
      if (!dkim.record) throw new Error("DKIM の値を読めなかった");
      requests.push({ name, dkim: dkim.record });
    } catch (error) {
      fail(label, error);
      // サブドメインそのものがないときは、アドレスを作らない。DKIM だけの失敗なら、アドレスは作る。
      if (!existing.has(fqdn)) ready.delete(name);
      requests.push({ name, dkim: null });
    }
  }
  // 計画だけのときは、まだ作っていないサブドメインも、DNS の計画に入れる。
  for (const name of wanted) {
    if (!requests.some((request) => request.name === name)) requests.push({ name, dkim: null });
  }

  if (dns === null) {
    if (wanted.length > 0) lines.push("- DNS: ここからは触らない。DNS 専用の Worker が直す");
  } else {
    try {
      let apexDkim = null;
      try {
        apexDkim = (await client.getDkim(domain)).record;
      } catch {
        apexDkim = null;
      }
      const result = await dns.sync({ subdomains: requests, apexDkim, remove: allowDelete, dryRun: !apply });
      lines.push(...result.lines);
      notices.push(...result.notices);
      if (result.failed) failed = true;
    } catch (error) {
      fail("DNS", error);
    }
  }

  const stale = [...existing.values()]
    .filter((item) => item.memo === SUBDOMAIN_MEMO && !wanted.some((name) => `${name}.${domain}` === item.subdomain))
    .map((item) => item.subdomain);
  return { lines, notices, failed, ready, fqdns: [...existing.keys()], stale };
}

// 定義から消えたサブドメインを、エックスサーバーから消す。アドレスを消したあとに行う。
// 消すのは、この仕組みが作ったサブドメインで、アドレスが残っていないものだけ。
async function removeSubdomains({ client, domain, stale, mode, allowDelete }) {
  const lines = [];
  const notices = [];
  let failed = false;
  for (const fqdn of stale) {
    const label = `定義から消えたサブドメイン ${fqdn.slice(0, -domain.length - 1)}`;
    if (mode !== "apply") {
      lines.push(`- ${label}: 消す`);
      continue;
    }
    if (!allowDelete) {
      lines.push(`- ${label}: 消さずに残した`);
      continue;
    }
    try {
      const left = await listAllAccounts(client, domain, [fqdn]);
      if ([...left.keys()].some((address) => address.endsWith(`@${fqdn}`))) {
        const line = `- ${label}: アドレスが残っているので、消さなかった`;
        lines.push(line);
        notices.push(line);
        continue;
      }
      await client.deleteSubdomain(fqdn);
      lines.push(`- ${label}: 消した`);
    } catch (error) {
      const line = `- ${label}: 失敗した（${error.message}）`;
      lines.push(line);
      notices.push(line);
      failed = true;
    }
  }
  return { lines, notices, failed };
}

// 定義とサーバーを比べ、mode が "apply" なら直す。
// lines は結果の行、notices は人に知らせること、failed は失敗があったかどうか。どれも、用途の名前だけを書く。
export async function syncMail({ model, client, dns = null, domain, nameMap = {}, mode, allowDelete = false }) {
  const desired = desiredAccounts(model, { domain, nameMap });
  const lines = [];
  const notices = desired.errors.map((error) => `- ${error}`);
  let failed = false;
  const merge = (part) => {
    lines.push(...part.lines);
    notices.push(...part.notices);
    if (part.failed) failed = true;
  };
  try {
    const subdomains = await syncSubdomains({ model, client, dns, domain, mode, allowDelete });
    merge(subdomains);

    const actions = await plan(client, desired.accounts, {
      domain,
      fqdns: subdomains.fqdns,
      ready: mode === "apply" ? subdomains.ready : null,
    });
    const results = mode === "apply" ? await apply(client, actions, { allowDelete }) : actions;
    for (const result of results) {
      lines.push(`- ${describe(result)}`);
      if (result.outcome === "失敗した") failed = true;
      if (result.drift || result.type === "unmanaged" || result.type === "orphan-inbox" || result.outcome === "失敗した") {
        notices.push(`- ${describe(result)}`);
      }
    }

    merge(await removeSubdomains({ client, domain, stale: subdomains.stale, mode, allowDelete }));
    if (lines.length === 0) lines.push("- 定義と同じなので、直すことはない");
  } catch (error) {
    lines.push(`- ${error.message}`);
    notices.push(`- ${error.message}`);
    failed = true;
  }
  for (const error of desired.errors) lines.push(`- ${error}`);
  return { lines, notices, failed };
}

// 人に知らせる文面。
export function noticeReport(notices) {
  return [
    "メールの照合で、知らせることが見つかりました。",
    "",
    ...notices,
    "",
    "ここには、用途の名前だけを書いています。実際のアドレスと転送先は、エックスサーバーの管理画面で確かめてください。",
    "",
  ].join("\n");
}
