// サブドメインのメール用の DNS のレコード（MX、SPF、DKIM）を、どう直すかを決める。
// ここでは、DNS を書き換えない。書き換えるのは、DNS 専用の Worker（worker/src/dns.mjs）。
//
// 決まり:
// - 4rtofl.org そのもののレコードは、読むだけで、書き換えない。MX と SPF は、サブドメインに写す元として読む。
// - 作るのは、サブドメインの MX、SPF、DKIM の 3 種類だけ。
// - 直すのと消すのは、このリポジトリが作ったレコード（コメントが DNS_TAG のもの）だけ。
// - 出力には、サブドメインの名前とレコードの種類だけを書く。値は書かない。

import { DNS_TAG, DNS_TTL } from "./config.mjs";

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const SELECTOR = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const MAX_SUBDOMAINS = 50;

// TXT レコードの値。Cloudflare は、値を引用符で囲み、255 文字ごとに分けて返す。つなげて、元の値に戻す。
export function txtValue(content) {
  const text = String(content ?? "").trim();
  if (!text.startsWith('"')) return text;
  const parts = text.match(/"((?:[^"\\]|\\.)*)"/g) ?? [];
  return parts.map((part) => part.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
}

const lower = (name) => String(name ?? "").toLowerCase().replace(/\.$/, "");
const isSpf = (record) => /^v=spf1(\s|$)/i.test(txtValue(record.content));

// 頼まれた内容を確かめる。誤りがあれば、文面を返す。
export function checkRequest(request, zone) {
  const subdomains = request?.subdomains;
  if (!Array.isArray(subdomains)) return "サブドメインの一覧が配列ではない";
  if (subdomains.length > MAX_SUBDOMAINS) return "サブドメインが多すぎる";
  const seen = new Set();
  for (const item of subdomains) {
    if (typeof item?.name !== "string" || !NAME.test(item.name)) return "サブドメインの名前が使えない形である";
    if (seen.has(item.name)) return "同じサブドメインが 2 回ある";
    seen.add(item.name);
    if (item.dkim === null || item.dkim === undefined) continue;
    const error = checkDkim(item.dkim, `${item.name}.${zone}`);
    if (error) return `サブドメイン ${item.name} の ${error}`;
  }
  if (request.apexDkim !== null && request.apexDkim !== undefined) {
    const error = checkDkim(request.apexDkim, zone);
    if (error) return `${zone} の ${error}`;
  }
  return null;
}

// DKIM のレコードは、「セレクター._domainkey.対象の名前」にだけ置ける。
function checkDkim(dkim, host) {
  if (typeof dkim?.hostname !== "string" || typeof dkim?.content !== "string") return "DKIM の値がない";
  const name = dkimName(dkim.hostname, host);
  const suffix = `._domainkey.${host}`;
  if (!name.endsWith(suffix) || !SELECTOR.test(name.slice(0, -suffix.length))) return "DKIM の名前が使えない形である";
  if (!/^v=DKIM1(;|\s|$)/i.test(txtValue(dkim.content)) || dkim.content.length > 4000) return "DKIM の値が使えない形である";
  return null;
}

// エックスサーバーが返す DKIM の名前を、完全な名前にする。
function dkimName(hostname, host) {
  const name = lower(hostname);
  return name === host || name.endsWith(`.${host}`) ? name : `${name}.${host}`;
}

// records は、今ある MX と TXT のレコード。{ id, type, name, content, priority, comment } の配列。
// 返すもの: actions（直すこと）、notices（人に知らせること）、errors（続けられない誤り）。
export function planDns({ records, zone, subdomains, apexDkim = null, remove = false }) {
  const errors = [];
  const notices = [];
  const actions = [];
  const at = (type, name) => records.filter((record) => record.type === type && lower(record.name) === name);
  const ours = (record) => record.comment === DNS_TAG;

  // 4rtofl.org そのもののレコードを読む。書き換えない。
  const apexMx = at("MX", zone).map((record) => ({ content: lower(record.content), priority: record.priority }));
  if (apexMx.length === 0) errors.push(`${zone} の MX がないので、サブドメインに写せない`);
  const apexSpf = at("TXT", zone).filter(isSpf).map((record) => txtValue(record.content));
  if (apexSpf.length !== 1) errors.push(`${zone} の SPF が 1 つではないので、サブドメインに写せない`);
  if (apexDkim) {
    const name = dkimName(apexDkim.hostname, zone);
    const want = txtValue(apexDkim.content);
    if (!at("TXT", name).some((record) => txtValue(record.content) === want)) {
      notices.push(`${zone} の DKIM のレコードが、エックスサーバーの値と違う。管理者が確かめる`);
    }
  }
  if (!at("TXT", `_dmarc.${zone}`).some((record) => /^v=DMARC1(;|\s|$)/i.test(txtValue(record.content)))) {
    notices.push(`${zone} の DMARC のレコードがない。管理者が確かめる`);
  }
  if (errors.length > 0) return { actions, notices, errors };

  const make = (type, name, content, priority) => ({
    type,
    name,
    content,
    ...(type === "MX" ? { priority } : {}),
    ttl: DNS_TTL,
    comment: DNS_TAG,
  });
  // このリポジトリのレコードとして残すもの。ここにないものは、定義から消えたものとして扱う。
  const kept = new Set();

  // 値が 1 つだけの TXT（SPF と DKIM）。
  const single = (label, name, content, existing) => {
    const same = existing.find((record) => txtValue(record.content) === content);
    if (same) {
      if (ours(same)) kept.add(same.id);
      for (const record of existing) {
        if (record !== same && ours(record)) actions.push({ op: "delete", label: `${label}（余分なもの）`, id: record.id });
      }
      return;
    }
    const mine = existing.find(ours);
    if (mine) {
      kept.add(mine.id);
      actions.push({ op: "update", label, id: mine.id, record: make("TXT", name, content) });
    } else if (existing.length > 0) {
      // 手で作られたレコードは、直さない。2 つ目を作ると、認証が失敗するので、作らない。
      actions.push({ op: "skip", label, reason: "手で作られたレコードがあるので、直さなかった。管理者が確かめる" });
    } else {
      actions.push({ op: "create", label, record: make("TXT", name, content) });
    }
  };

  for (const { name, dkim } of subdomains) {
    const host = `${name}.${zone}`;

    const mx = at("MX", host);
    for (const want of apexMx) {
      const same = mx.find((record) => lower(record.content) === want.content && record.priority === want.priority);
      if (same) {
        if (ours(same)) kept.add(same.id);
      } else {
        actions.push({ op: "create", label: `サブドメイン ${name} の MX`, record: make("MX", host, want.content, want.priority) });
      }
    }
    for (const record of mx) {
      const wanted = apexMx.some((want) => lower(record.content) === want.content && record.priority === want.priority);
      if (wanted) continue;
      if (ours(record)) actions.push({ op: "delete", label: `サブドメイン ${name} の MX（古いもの）`, id: record.id });
      else actions.push({ op: "skip", label: `サブドメイン ${name} の MX`, reason: "手で作られた、別の MX がある。管理者が確かめる" });
    }

    single(`サブドメイン ${name} の SPF`, host, apexSpf[0], at("TXT", host).filter(isSpf));

    if (dkim) {
      const dkimHost = dkimName(dkim.hostname, host);
      single(`サブドメイン ${name} の DKIM`, dkimHost, txtValue(dkim.content), at("TXT", dkimHost));
    } else {
      // DKIM の値を読めなかったサブドメイン。今あるレコードを、そのまま残す。
      for (const record of records) {
        if (ours(record) && lower(record.name).endsWith(`._domainkey.${host}`)) kept.add(record.id);
      }
    }
  }

  // 定義から消えたサブドメインのレコード。
  for (const record of records) {
    if (!ours(record) || kept.has(record.id)) continue;
    if (actions.some((action) => action.id === record.id)) continue;
    const name = lower(record.name);
    if (name === zone || !name.endsWith(`.${zone}`)) continue;
    const subdomain = name.slice(0, -zone.length - 1).split(".").pop();
    const kind = record.type === "MX" ? "MX" : isSpf(record) ? "SPF" : "DKIM";
    const label = `定義から消えたサブドメイン ${subdomain} の ${kind}`;
    actions.push(remove ? { op: "delete", label, id: record.id } : { op: "keep", label });
  }

  return { actions, notices, errors };
}

// 公開してよい形の、行ごとの説明。
export function describeDns(action) {
  const what = {
    create: "作る",
    update: "値を直す",
    delete: "消す",
    keep: "消さずに残した",
    skip: action.reason,
  }[action.op];
  return `${action.label}: ${action.outcome ?? what}${action.error ? `（${action.error}）` : ""}`;
}
