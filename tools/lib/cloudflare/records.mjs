// Org のドメインの、一般の DNS のレコード（cloudflare/dns.json）を扱う。
// 定義の検査、レベルの判定に使う見分け方、直すことの計画、照合を置く。ここでは、Cloudflare を呼ばない。
// 決まりは docs/cloudflare.md の「DNS のレコード」にある。
//
// - メールに使うレコードは、dns.json に書けない。メール用の DNS は、tools/lib/dns.mjs が扱う。
// - 直すのと消すのは、この仕組みが作ったレコード（コメントが RECORD_TAG のもの）だけ。
// - 出力に書くのは、種類と名前だけ。値と ID は書かない。

import { DNS_TAG, DNS_TTL, MAIL_DOMAIN } from "../config.mjs";
import { txtValue } from "../dns.mjs";
import { checkKeys, isPlainObject } from "../shape.mjs";

export const DNS_PATH = "cloudflare/dns.json";
// この仕組みが作ったレコードに付けるコメント。メール用の目印（DNS_TAG）とは、別のものにする。
export const RECORD_TAG = "pami:dns";
// 扱う種類。MX は、メール用なので入れない。
export const RECORD_TYPES = ["A", "AAAA", "CNAME", "NS", "TXT"];
const ADDRESS_TYPES = ["A", "AAAA", "CNAME"];

const LABEL = "_?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const NAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})+$`);
// 向き先のいちばん上のラベル。英字を含む。アドレスを、ホスト名として受け付けないためでもある。
const TOP_LABEL = /^(?=.*[a-z])[a-z0-9-]+$/;
// known_records の名前。今あるものを書き写すので、dns.json には書けない「*」と、途中の「_」も受け付ける。
// 先頭でない「*」も、ワイルドカードではない文字どおりの名前として置けるので（RFC 4592）、受け付ける。
const KNOWN_LABEL = /^(?:\*|[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)$/;
const MAX_TXT = 2048;
const MAX_PURPOSE = 200;

const lower = (name) => String(name ?? "").toLowerCase().replace(/\.$/, "");
const within = (name, parent) => name === parent || name.endsWith(`.${parent}`);
// その名前を受け持つドメイン。なければ undefined。
export const zoneOf = (name, zones) => zones.filter((zone) => within(name, zone)).sort((a, b) => b.length - a.length)[0];

// ---- 公開してよい名前 ----

// 証明書の検証用のレコードの名前。本当の名前は、チェックの結果にも Issue にも書かない。
const VALIDATION_LABEL = /^_[0-9a-f]{32}$/;
export const HIDDEN_LABEL = "_<32hex>";
const isKnownName = (name) =>
  name.length <= 253 && name.includes(".") && name.split(".").every((label) => label === HIDDEN_LABEL || KNOWN_LABEL.test(label));
const isValidationName = (name) => lower(name).split(".").some((label) => VALIDATION_LABEL.test(label));

export const publicName = (name) =>
  lower(name)
    .split(".")
    .map((label) => (VALIDATION_LABEL.test(label) ? HIDDEN_LABEL : label))
    .join(".");
export const describeRecord = (record) => `DNS ${record.type} ${publicName(record.name)}`;

// ---- メールの保護 ----

// メールの認証と、メールアプリの自動設定に使う名前。どの種類のレコードでも、どのドメインでも、書けない。
// CNAME や NS で別の場所に向ける形も、名前で断る。
const MAIL_LABELS = [
  "_adsp",
  "_autodiscover",
  "_bimi",
  "_dmarc",
  "_domainkey",
  "_imap",
  "_imaps",
  "_jmap",
  "_mta-sts",
  "_pop3",
  "_pop3s",
  "_sieve",
  "_smtp",
  "_spf",
  "_submission",
  "_submissions",
  "_xserver-verify",
  "mta-sts",
];
// メールアプリの自動設定に使う名前。使えるドメインの、どのすぐ下にも書けない。その下の名前も書けない。
const MAIL_HOSTS = ["autoconfig", "autodiscover"];
// メールの認証に使う TXT の値。空白を除き、小文字にしてから探す。
const MAIL_VALUES = ["v=spf1", "spf2.0/", "v=dkim1", "v=dmarc1", "v=stsv1", "v=tlsrptv1", "v=bimi1"];

const hasMailLabel = (name) => lower(name).split(".").some((label) => MAIL_LABELS.includes(label));
const hasMailValue = (value) => {
  const text = value.replace(/\s/g, "").toLowerCase();
  return MAIL_VALUES.some((item) => text.includes(item));
};

// ---- レベルの判定 ----

// 申請者以外の全員の承認が要るレコードかどうか。docs/approval.md の「中身で決まる DNS のレコード」。
// 知らない種類、使えるドメインの外の名前も、要るほうに倒す。
export function isSensitiveRecord(record, zones) {
  const name = lower(record.name);
  const zone = zoneOf(name, zones);
  if (zone === undefined || zones.includes(name)) return true;
  if (!["A", "AAAA", "CNAME", "TXT"].includes(record.type)) return true;
  const labels = name.slice(0, -zone.length - 1).split(".");
  if (labels.includes("_acme-challenge")) return true;
  // ドメインの直下の「_」で始まる名前は、ドメインそのものの持ち主の確認に使われる。
  return labels.at(-1).startsWith("_");
}

// 判定に使うレコードの一覧を読む。形が少しでも違えば null。
export function recordsForLevel(value) {
  if (!isPlainObject(value) || Object.keys(value).join() !== "records" || !Array.isArray(value.records)) return null;
  const keys = ["content", "name", "purpose", "type"];
  const ok = value.records.every(
    (item) => isPlainObject(item) && Object.keys(item).sort().join() === keys.join() && keys.every((key) => typeof item[key] === "string"),
  );
  return ok ? value.records : null;
}

const keyOf = (record) => JSON.stringify([record.name, record.type, record.content, record.purpose]);

// 片方にしかないレコード。用途だけの変更も、変更として数える。
export function changedRecords(before, after) {
  const count = (list) => list.reduce((map, item) => map.set(keyOf(item), (map.get(keyOf(item)) ?? 0) + 1), new Map());
  const [a, b] = [count(before), count(after)];
  return [...before, ...after].filter((item) => (a.get(keyOf(item)) ?? 0) !== (b.get(keyOf(item)) ?? 0));
}

// ---- 同居できないレコード ----

// 2つのレコードが、同時には置けないかどうか。
// ドメインそのものの CNAME は、Cloudflare がアドレスに直して答えるので、TXT などとは同居できる。
export function clashes(a, b, zone) {
  // 別のネームサーバーに任せた名前の下には、ほかのレコードを置けない。
  for (const [ns, other] of [[a, b], [b, a]]) {
    if (ns.type === "NS" && other.type !== "NS" && ns.name !== zone && within(other.name, ns.name)) return true;
    if (ns.type === "NS" && other.type === "NS" && ns.name !== zone && ns.name !== other.name && within(other.name, ns.name)) return true;
  }
  if (a.name !== b.name) return false;
  if (a.type !== "CNAME" && b.type !== "CNAME") return false;
  return a.name !== zone || (ADDRESS_TYPES.includes(a.type) && ADDRESS_TYPES.includes(b.type));
}

// ---- 定義の検査 ----

function isPublicIpv4(text) {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)?.slice(1).map(Number);
  if (!parts || parts.join(".") !== text || parts.some((part) => part > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  // 予約されたもの。プロトコル用、廃止された 6to4 の中継、性能の試験用。
  if ((a === 192 && b === 0 && c === 0) || (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19))) return false;
  return !((a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
}

// 同じアドレスを、いつも同じ文字列にする。読めなければ null。
function canonicalIpv6(text) {
  if (!/^[0-9a-f:.]+$/i.test(text) || !text.includes(":")) return null;
  try {
    return new URL(`http://[${text}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}

// 値の誤りを返す。なければ null。
function contentProblem({ type, name, content }) {
  if (type === "A") return isPublicIpv4(content) ? null : "値が、外から届く IPv4 のアドレスではない";
  if (type === "AAAA") {
    const ok = canonicalIpv6(content) === content && /^[23][0-9a-f]{3}:/.test(content);
    return ok ? null : "値が、外から届く IPv6 のアドレスを、小文字のいちばん短い形で書いたものではない";
  }
  if (type === "TXT") {
    // 引用符と「\」を断る。分割や書き換えで、検査と実際の値が食い違わないようにするためである。
    if (!/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(content) || /["\\]/.test(content)) {
      return "値は、半角の英数字と記号だけで書く。引用符と「\\」は使えず、前後に空白を置けない";
    }
    if (content.length > MAX_TXT) return `値が長すぎる（${MAX_TXT} 文字まで）`;
    return hasMailValue(content) ? "メールの認証に使う値は、ここには書けない（docs/email.md）" : null;
  }
  if (!NAME.test(content) || !TOP_LABEL.test(content.split(".").at(-1))) return "値が、小文字のホスト名ではない。最後の「.」は付けない";
  if (content === name) return "値が、自分の名前と同じである";
  if (type === "NS") {
    if (content.includes("_")) return "ネームサーバーの名前に「_」は使えない";
    // 任せる名前の下には、ネームサーバーのアドレスを置けないので、誰も引けなくなる。
    if (within(content, name)) return "ネームサーバーが、任せる名前の下にある";
  }
  if (within(content, "cfargotunnel.com")) return "プロキシが要る向き先は、まだ扱わない";
  return null;
}

// 名前の誤りを返す。なければ null。
function nameProblem(name, type, zones, mailSubdomains) {
  if (name.includes("*")) return "名前に「*」は書けない";
  if (!NAME.test(name)) return "名前は、小文字のドメインの名前で書く。最後の「.」は付けない";
  const zone = zoneOf(name, zones);
  if (!zone) return "使えるドメイン（cloudflare/account.json の zones）の中にない";
  if (isValidationName(name)) return "証明書の検証用の名前は、公開できないので書けない";
  const mailNames = [...mailSubdomains.map((item) => `${item}.${MAIL_DOMAIN}`), ...zones.flatMap((item) => MAIL_HOSTS.map((host) => `${host}.${item}`))];
  if (hasMailLabel(name) || mailNames.some((item) => within(name, item))) {
    return "メールに使っている名前である（docs/email.md）";
  }
  if (type === "NS" && name === zone) return "ドメインそのものの NS は、Cloudflare が決めるので書けない";
  return null;
}

const sortKey = (record) => [record.name, record.type, record.content ?? ""].join("\n");

function checkOrder(list, at, errors) {
  const keys = list.map(sortKey);
  if (keys.every((key, i) => i === 0 || keys[i - 1] < key)) return true;
  errors.push(`${at}: 名前、種類、値の順に並べ、同じものを2回書かない`);
  return false;
}

// dns.json の形を確かめる。使えれば、レコードの一覧を返す。
export function checkDnsFile(value, errors) {
  if (!checkKeys(value, ["records"], DNS_PATH, errors)) return null;
  if (!Array.isArray(value.records)) {
    errors.push(`${DNS_PATH}: records が配列ではない`);
    return null;
  }
  let ok = true;
  for (const [index, record] of value.records.entries()) {
    const at = `${DNS_PATH} の ${index + 1} 番目`;
    if (isPlainObject(record) && Object.hasOwn(record, "proxied")) {
      errors.push(`${at}: プロキシありのレコードは、まだ扱わない。proxied は書けない`);
      ok = false;
    } else if (!checkKeys(record, ["content", "name", "purpose", "type"], at, errors)) {
      ok = false;
    } else if (!Object.values(record).every((item) => typeof item === "string")) {
      errors.push(`${at}: 文字列ではない項目がある`);
      ok = false;
    } else {
      if (!RECORD_TYPES.includes(record.type)) {
        const mail = ["MX", "SPF"].includes(record.type.trim().toUpperCase());
        errors.push(`${at}: ${mail ? "メールのレコードは、ここには書けない（docs/email.md）" : `種類は ${RECORD_TYPES.join("、")} のどれかにする`}`);
        ok = false;
      }
      if (record.purpose.trim() !== record.purpose || record.purpose === "" || record.purpose.length > MAX_PURPOSE || /[\u0000-\u001f\u007f]/.test(record.purpose)) {
        errors.push(`${at}: purpose に、用途を 1 行で書く（${MAX_PURPOSE} 文字まで）`);
        ok = false;
      }
    }
  }
  if (!ok || !checkOrder(value.records, DNS_PATH, errors)) return null;
  return value.records;
}

// account.json の known_records の形を確かめる。
export function checkKnownRecords(value, at, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${at}: 配列ではない`);
    return false;
  }
  let ok = true;
  for (const [index, record] of value.entries()) {
    const here = `${at} の ${index + 1} 番目`;
    if (!checkKeys(record, ["name", "type"], here, errors)) {
      ok = false;
      continue;
    }
    const { name, type } = record;
    if (typeof type !== "string" || !/^[A-Z][A-Z0-9]*$/.test(type)) {
      errors.push(`${here}: type は、レコードの種類を大文字で書く`);
      ok = false;
    }
    if (typeof name !== "string" || !isKnownName(name)) {
      errors.push(`${here}: name は、小文字のドメインの名前で書く`);
      ok = false;
    } else if (isValidationName(name)) {
      errors.push(`${here}: 証明書の検証用の名前は、公開できない。「${HIDDEN_LABEL}」と書く`);
      ok = false;
    }
  }
  return ok && checkOrder(value, at, errors);
}

// ファイルをまたぐ検査。hosts は、hostnames.json のホスト名とルートのホスト名（{ label, name } の配列）。
export function checkDnsRecords({ records, knownRecords, zones, mailSubdomains, hosts }, accountPath, errors) {
  for (const { name } of knownRecords) {
    if (!zoneOf(name, zones)) errors.push(`${accountPath}: known_records の「${name}」は、使えるドメインの中にない`);
  }
  const usable = [];
  for (const record of records) {
    const label = `${DNS_PATH}: ${record.type} ${publicName(record.name)}`;
    const problems = [nameProblem(record.name, record.type, zones, mailSubdomains), contentProblem(record)].filter(Boolean);
    for (const problem of problems) errors.push(`${label}: ${problem}`);
    if (problems.length === 0) usable.push(record);
  }
  for (const [index, record] of usable.entries()) {
    const label = `${DNS_PATH}: ${record.type} ${record.name}`;
    const zone = zoneOf(record.name, zones);
    for (const other of usable.slice(index + 1)) {
      if (clashes(record, other, zone)) errors.push(`${label}: ${other.type} ${other.name} と、同時には置けない`);
    }
    for (const host of hosts) {
      const same = host.name === record.name && ADDRESS_TYPES.includes(record.type);
      if (same || clashes(record, { type: "AAAA", name: host.name }, zone)) errors.push(`${label}: cloudflare/hostnames.json の「${host.label}」とぶつかる`);
    }
  }
}

// ---- 計画 ----

const valueOf = (type, content) => {
  if (type === "TXT") return txtValue(content);
  if (type === "AAAA") return canonicalIpv6(String(content ?? "")) ?? String(content ?? "");
  return lower(content);
};
// TXT の値は、255 文字ごとに引用符で囲んで送る。
const contentFor = (type, content) => (type === "TXT" ? content.match(/.{1,255}/g).map((part) => `"${part}"`).join(" ") : content);

// この仕組みが作ったレコードかどうか。目印が付いていても、この仕組みが作らないはずのものは、手で作ったものとして扱う。
// dns.json に書けない名前（メールに使う名前、検証用の名前、「*」、ドメインそのものの NS など）は、検査と同じ決まりで見分ける。
export const isOurs = (record, { zone, mailSubdomains }) =>
  record.comment === RECORD_TAG &&
  record.readOnly !== true &&
  RECORD_TYPES.includes(record.type) &&
  nameProblem(lower(record.name), record.type, [zone], mailSubdomains) === null &&
  !(record.type === "TXT" && hasMailValue(txtValue(record.content)));

const groupBy = (list, key) => list.reduce((map, item) => map.set(key(item), [...(map.get(key(item)) ?? []), item]), new Map());
const groupKey = (record) => `${record.name}\n${record.type}`;

// 1つのドメインについて、定義と今のレコードを比べる。
// mailSubdomains は、メールのサブドメイン。wanted は、そのドメインの定義。records は、今あるすべてのレコード。
//   { id, type, name, content, ttl, proxied, comment, readOnly } の配列。
// 返すもの:
//   clear     作る前に消すもの（同じ名前で、種類が変わるとき）
//   write     作る、直すもの
//   remove    定義から消えたもの
//   conflicts この仕組みが作ったのではないレコードとぶつかって、できないこと（文の配列）
// ぶつかって書けない定義があれば、それと置き換わるはずの、前に作ったレコードは消さない。
// 代わりができないまま、名前だけが引けなくなるのを防ぐためである。
export function planRecords({ zone, mailSubdomains, wanted, records }) {
  const now = records.map((record) => ({ ...record, name: lower(record.name) }));
  const ours = (record) => isOurs(record, { zone, mailSubdomains });
  const mine = now.filter(ours);
  const others = now.filter((record) => !ours(record));

  const groups = [...groupBy(wanted, groupKey).values()].map((group) => {
    const { type, name } = group[0];
    const isSame = (record) => record.type === type && record.name === name;
    const same = others.filter(isSame);
    const blocker = others.find((record) => clashes(group[0], record, zone));
    // TXT は、値が違えば、ほかで作られたものと並べて置ける。同じ値なら、定義の値がもうあるので、足さない。
    const taken = new Set(type === "TXT" ? same.map((record) => valueOf(type, record.content)) : []);
    const list = group.filter((want) => !taken.has(want.content));
    let blocked = null;
    if (blocker) blocked = `この仕組みが作ったのではない ${describeRecord(blocker)} と、同時には置けない`;
    else if (type !== "TXT" && same.length > 0) blocked = "同じレコードが、ほかで作られている";
    return { type, name, list, blocked, taken: list.length < group.length, current: mine.filter(isSame) };
  });

  // 書けない定義と置き換わるはずのもの。同時に置ける種類でも、同じ名前なら含める（A を AAAA に変えるときなど）。
  const replaces = (group, record) => record.name === group.name || clashes(group, record, zone);
  const heldNow = () => mine.filter((record) => groups.some((group) => group.blocked && replaces(group, record)));
  // 残したレコードとぶつかる定義も書けない。書けないものが増えると、残すものも増えるので、変わらなくなるまで見る。
  let held = heldNow();
  for (let changed = true; changed; ) {
    changed = false;
    for (const group of groups) {
      if (group.blocked || group.list.length <= group.current.length) continue;
      const holder = held.find((record) => clashes(group, record, zone));
      if (!holder) continue;
      group.blocked = `消さずに残す ${describeRecord(holder)} と、同時には置けない`;
      changed = true;
    }
    held = heldNow();
  }

  const kept = new Set();
  const write = [];
  for (const { type, name, list, blocked, current } of groups) {
    if (blocked) {
      // ぶつかっているあいだは、前に作ったものも、そのままにする。
      for (const record of current) kept.add(record.id);
      continue;
    }
    const body = (want) => ({ type, name, content: contentFor(type, want.content), ttl: DNS_TTL, proxied: false, comment: RECORD_TAG });
    const rest = [];
    for (const want of list) {
      const found = current.find((record) => !kept.has(record.id) && valueOf(type, record.content) === want.content);
      if (!found) {
        rest.push(want);
        continue;
      }
      kept.add(found.id);
      if (found.ttl !== DNS_TTL || found.proxied === true) write.push({ op: "update", type, name, id: found.id, record: body(want) });
    }
    for (const want of rest) {
      const old = current.find((record) => !kept.has(record.id));
      if (old) kept.add(old.id);
      write.push(old ? { op: "update", type, name, id: old.id, record: body(want) } : { op: "create", type, name, record: body(want) });
    }
  }

  // 定義から消えたのに残すもの。次の反映でも消さないので、消す操作ではなく、ぶつかりの知らせに書く。
  const left = held.filter((record) => !kept.has(record.id));
  const conflicts = [];
  for (const group of groups) {
    if (!group.blocked && !group.taken) continue;
    const names = group.blocked ? [...new Set(left.filter((record) => replaces(group, record)).map(describeRecord))] : [];
    const note = names.length > 0 ? `前に作った ${names.join("、")} は、消さずに残す。` : "";
    conflicts.push(`${describeRecord(group)} は、${group.blocked ?? "同じレコードが、ほかで作られている"}ので、直さなかった。${note}管理者が確かめる`);
  }
  for (const record of left) kept.add(record.id);

  const gone = mine.filter((record) => !kept.has(record.id)).map((record) => ({ op: "delete", type: record.type, name: record.name, id: record.id }));
  const blocks = (item) => write.some((action) => action.op === "create" && clashes(action, item, zone));
  return { clear: gone.filter(blocks), write, remove: gone.filter((item) => !blocks(item)), conflicts };
}

// 消す操作を除いた計画。前のものを先に消さないと作れないものも、除く。count は、除いた操作の数。
export function withoutRemovals({ clear, write, remove, conflicts }, zone) {
  const waits = (action) => action.op === "create" && clear.some((item) => clashes(action, item, zone));
  const rest = write.filter((action) => !waits(action));
  return { plan: { clear: [], write: rest, remove: [], conflicts }, removals: clear.length + remove.length, waiting: write.length - rest.length };
}

export const describeAction = (action) => `${describeRecord(action)} を${{ create: "作る", update: "直す", delete: "消す" }[action.op]}`;

// 1回の反映で消せる数を超えていれば、その文面を返す。D1 などの数とは、分けて数える。
export function recordRemovalProblem(cloudflare, count) {
  const max = cloudflare.account.max_deletions;
  return count > max ? `消す DNS のレコードが ${count} 件あり、1回の反映で消せる数（${max}）を超えている` : null;
}

// ---- 照合 ----

// この仕組みが作ったのではないレコードのうち、知らせるもの。種類と名前ごとに、1行にする。
export function undefinedRecords(records, { zone, mailSubdomains, knownRecords, hostnames }) {
  const known = new Set(knownRecords.map(groupKey));
  const lines = new Set();
  for (const record of records) {
    const name = lower(record.name);
    if (isOurs(record, { zone, mailSubdomains }) || known.has(groupKey({ type: record.type, name: publicName(name) }))) continue;
    // ホスト名のために Cloudflare が作るレコード。ホスト名の照合が、別に確かめる。
    if (record.readOnly === true || (record.type === "AAAA" && hostnames.includes(name))) continue;
    // メール用の DNS の仕組みが作ったもの。MX と TXT しか作らない。
    if (record.comment === DNS_TAG && ["MX", "TXT"].includes(record.type)) continue;
    lines.add(`${describeRecord(record)} が、定義にない`);
  }
  return [...lines].sort();
}
