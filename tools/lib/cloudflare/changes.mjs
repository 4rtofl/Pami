// Cloudflare の定義の、変更の前と後を比べる。
// 変更を操作の一覧にし、変更のしかたの決まり（docs/cloudflare.md）に反するものを、誤りにする。

import {
  KIND_LABELS,
  KINDS,
  namesOf,
  projectPath,
  resourceIndex,
} from "./definitions.mjs";
import { MAIL_DOMAIN } from "../config.mjs";
import { changedRecords, describeRecord, DNS_PATH, zoneOf } from "./records.mjs";

const HOSTNAMES_PATH = "cloudflare/hostnames.json";
const ACCOUNT_PATH = "cloudflare/account.json";
const EMPTY = { projects: {}, hostnames: {}, routes: {}, dns: null, account: null };

const without = (list, other) => list.filter((item) => !other.includes(item));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const ownersText = (owners) => (owners === "all" ? "全員" : owners.join("、"));

// 世代番号の変え方を確かめる。足すときは 1、変えるときは 1 つだけ増やす。
function generationProblem(before, after) {
  if (before === undefined) return after === 1 ? null : `新しく書くときの世代番号は、1 にする（今は ${after}）`;
  if (after === before || after === before + 1) return null;
  return `世代番号は、1つずつしか増やせない（${before} から ${after}）`;
}

// DNS のレコードの変更。種類と名前ごとに、1つの操作にする。
// newSubdomains は、この変更で足すメールのサブドメイン。
function diffRecords(old, now, main, newSubdomains) {
  const operations = [];
  const errors = [];
  const before = old.dns?.records ?? [];
  const after = now.dns?.records ?? [];
  const maxDeletions = now.account?.max_deletions;
  // ファイルごと消すと、作ったレコードを、誰も消せなくなる。
  // main とは比べない。ファイルを足す前に切ったブランチが、消したことになってしまう。その場合は、マージしても消えない。
  if (old.dns !== null && now.dns === null) errors.push(`${DNS_PATH}: ファイルは消せない。すべてのレコードを消すときは、records を空にする`);
  // 使えるドメインから外すと、pami-dns はそのドメインを読まない。作ったレコードが、消えずに残る。
  // ブランチを切ったあとに足されたレコードも見つけるために、main のレコードも見る。
  const existing = [...before, ...(main?.dns?.records ?? [])];
  const zones = old.account?.zones ?? [];
  for (const zone of without(zones, now.account?.zones ?? [])) {
    if (!existing.some((record) => zoneOf(record.name, zones) === zone)) continue;
    errors.push(`${ACCOUNT_PATH}: main の ${DNS_PATH} に「${zone}」のレコードがあるので、zones から外せない。先にレコードを消してマージし、反映が終わってから外す`);
  }
  // メールのサブドメインになった名前のレコードには、pami-dns は触らない。作ったレコードが、消えずに残る。
  for (const name of newSubdomains) {
    if (!existing.some((record) => zoneOf(record.name, [`${name}.${MAIL_DOMAIN}`]))) continue;
    errors.push(`mail/subdomains.json: main の ${DNS_PATH} に「${name}」のレコードがあるので、メールのサブドメインに足せない。先にレコードを消してマージし、反映が終わってから足す`);
  }

  let removed = 0;
  for (const label of [...new Set(changedRecords(before, after).map(describeRecord))].sort()) {
    const count = (records) => records.filter((record) => describeRecord(record) === label).length;
    const [from, to] = [count(before), count(after)];
    removed += Math.max(0, from - to);
    operations.push({ file: DNS_PATH, text: `${label} の${from === 0 ? "追加" : to === 0 ? "削除" : "変更"}` });
  }
  if (maxDeletions !== undefined && removed > maxDeletions) {
    errors.push(`${DNS_PATH}: 消すレコードが ${removed} 件あり、1回の反映で消せる数（${maxDeletions}）を超えている。Pull Request を分ける`);
  }
  return { operations, errors };
}

// before と after は、Cloudflare の定義。まだなければ null。
// main は、今の main の定義。持ち主を決めるのに使う。
// applicant は、申請者のメンバーの名前。メンバーでなければ null。分からないとき（手元の検査）は undefined で、人に関わる検査をしない。
// memberNames は、変更後のメンバーの名前。
// newSubdomains は、この変更で足すメールのサブドメイン。
export function diffCloudflare(before, after, { main = before, applicant, memberNames = [], newSubdomains = [] } = {}) {
  const operations = [];
  const errors = [];
  const old = before ?? EMPTY;
  const now = after ?? EMPTY;
  const oldIndex = resourceIndex(old);
  const nowIndex = resourceIndex(now);
  const removedIndex = new Map();
  for (const [name, project] of Object.entries(now.projects)) {
    for (const kind of KINDS) for (const item of project.removed[kind]) removedIndex.set(`${kind}/${item}`, name);
  }

  const names = [...new Set([...Object.keys(old.projects), ...Object.keys(now.projects)])].sort();
  for (const name of names) {
    const file = projectPath(name);
    const push = (text) => operations.push({ file, text });
    const fail = (text) => errors.push(`${file}: ${text}`);
    const was = old.projects[name];
    const is = now.projects[name];
    // 持ち主は、main にあるファイルで決める。main にないファイルは、変更の中の owners で決める。
    const owners = (main?.projects[name] ?? is ?? was).owners;
    const isOwner = applicant !== undefined && applicant !== null && (owners === "all" || owners.includes(applicant));
    const ownerOnly = (what) => {
      if (applicant !== undefined && !isOwner) fail(`${what}は、プロジェクトの持ち主しか申請できない`);
    };

    if (!was) push(`プロジェクト ${name} の追加（持ち主: ${ownersText(is.owners)}）`);
    else if (!is) push(`プロジェクト ${name} の削除`);
    else if (!same(was.owners, is.owners)) push(`プロジェクト ${name} の持ち主の変更（${ownersText(was.owners)} から ${ownersText(is.owners)}）`);

    // リソースがあること。
    for (const kind of KINDS) {
      const label = KIND_LABELS[kind];
      const oldNames = namesOf(was, kind);
      const newNames = namesOf(is, kind);
      for (const item of without(newNames, oldNames)) {
        push(`${label} ${item} の追加`);
        // 初めての取り込みでは、決まりができる前からあるリソースを、今の名前のまま書ける。
        if (before !== null && item !== name && !item.startsWith(`${name}-`)) {
          fail(`${label} の名前「${item}」は、「${name}」か、「${name}-」で始まる名前にする`);
        }
      }
      for (const item of without(oldNames, newNames)) {
        const key = `${kind}/${item}`;
        const moved = nowIndex.get(key) ?? removedIndex.get(key);
        if (moved === name) push(`${label} ${item} を消す`);
        else if (moved !== undefined) fail(`${label}「${item}」を、プロジェクト ${moved} に移すことはできない`);
        else fail(`${label}「${item}」がなくなっている。消すときは、名前を removed に移す`);
      }
      // removed に書けるのは、同じプロジェクトにあったものだけ。ほかのリソースを、名前だけで消せないようにする。
      for (const item of without(is?.removed[kind] ?? [], was?.removed[kind] ?? [])) {
        if (!oldNames.includes(item)) {
          const from = oldIndex.get(`${kind}/${item}`);
          fail(
            from === undefined
              ? `removed の ${label}「${item}」は、このプロジェクトの定義になかった`
              : `${label}「${item}」は、プロジェクト ${from} のものである。別のプロジェクトからは消せない`,
          );
        }
      }
      for (const item of without(was?.removed[kind] ?? [], is?.removed[kind] ?? [])) {
        push(`消すリソースの一覧から、${label} ${item} を外す`);
      }
    }
    for (const [item, config] of Object.entries(is?.vectorize ?? {})) {
      const previous = was?.vectorize[item];
      if (previous && !same(previous, config)) fail(`Vectorize「${item}」の設定は、作ったあとは変えられない`);
    }
    if (!same(was?.repository ?? null, is?.repository ?? null)) {
      push(is?.repository ? `リポジトリを ${is.repository.name} にする` : "リポジトリの記載の削除");
    }

    // 世代番号を持つもの。持ち主か本人だけが、足したり増やしたりできる。
    const generation = (label, from, to) => {
      if (to === undefined || from === to) return false;
      const problem = generationProblem(from, to);
      if (problem) fail(`${label}: ${problem}`);
      return true;
    };
    for (const worker of [...new Set([...namesOf(was, "workers"), ...namesOf(is, "workers")])].sort()) {
      const a = was?.workers[worker] ?? { build: null, secrets: {}, view: {} };
      const gone = !Object.hasOwn(is?.workers ?? {}, worker);
      const b = is?.workers[worker] ?? { build: null, secrets: {}, view: {} };

      if (!a.build && b.build) {
        push(`Worker ${worker} を Workers Builds につなぐ`);
        ownerOnly("Workers Builds につなぐ変更");
      }
      if (a.build && !b.build && !gone) push(`Worker ${worker} を Workers Builds から外す`);
      if (a.build && b.build && (a.build.root !== b.build.root || a.build.config !== b.build.config)) {
        push(`Worker ${worker} のビルドの設定の変更`);
      }

      for (const [secret, to] of Object.entries(b.secrets)) {
        const from = a.secrets[secret];
        if (!generation(`Worker ${worker} のシークレット ${secret}`, from, to)) continue;
        push(`Worker ${worker} のシークレット ${secret} の${from === undefined ? "追加" : "入れ直し"}`);
        ownerOnly("シークレットの世代番号の変更");
      }
      for (const secret of without(Object.keys(a.secrets), Object.keys(b.secrets))) {
        if (!gone) push(`Worker ${worker} のシークレット ${secret} の削除`);
      }

      for (const [member, to] of Object.entries(b.view)) {
        const from = a.view[member];
        if (!generation(`Worker ${worker} の ${member} の閲覧用のトークン`, from, to)) continue;
        push(`Worker ${worker} の閲覧用のトークンを、${member} に${from === undefined ? "発行" : "発行し直す"}`);
        if (applicant !== undefined && applicant !== member) fail(`${member} の閲覧用のトークンは、本人しか申請できない`);
      }
      for (const member of without(Object.keys(a.view), Object.keys(b.view))) {
        if (gone) continue;
        push(`Worker ${worker} の ${member} の閲覧用のトークンの削除`);
        // メンバーでなくなった人の分は、誰でも消せる。
        if (applicant !== undefined && applicant !== member && !isOwner && memberNames.includes(member)) {
          fail(`${member} の閲覧用のトークンを消すのは、本人か、プロジェクトの持ち主しか申請できない`);
        }
      }
    }

    for (const [token, to] of Object.entries(is?.tokens ?? {})) {
      const from = was?.tokens[token];
      if (generation(`トークン ${token}`, from?.generation, to.generation)) {
        push(`R2 用のトークン ${token} の${from ? "作り直し" : "追加"}`);
        ownerOnly("R2 用のトークンの世代番号の変更");
      } else if (!same({ ...from, generation: 0 }, { ...to, generation: 0 })) {
        fail(`トークン ${token} の内容を変えるときは、世代番号を 1 つ増やす`);
      }
    }
    for (const token of without(Object.keys(was?.tokens ?? {}), Object.keys(is?.tokens ?? {}))) {
      push(`R2 用のトークン ${token} の削除`);
    }

    for (const key of [...new Set([...Object.keys(was?.lends ?? {}), ...Object.keys(is?.lends ?? {})])].sort()) {
      const from = was?.lends[key] ?? [];
      const to = is?.lends[key] ?? [];
      for (const project of without(to, from)) push(`${key} を、プロジェクト ${project} に使わせる`);
      for (const project of without(from, to)) push(`${key} を、プロジェクト ${project} に使わせるのをやめる`);
    }
  }

  for (const [field, label] of [["hostnames", "ホスト名"], ["routes", "ルート"]]) {
    for (const key of [...new Set([...Object.keys(old[field]), ...Object.keys(now[field])])].sort()) {
      const from = old[field][key];
      const to = now[field][key];
      if (from === to) continue;
      const text = to === undefined ? `${label} ${key} を外す` : `${label} ${key} を、Worker ${to} に付ける`;
      operations.push({ file: HOSTNAMES_PATH, text });
    }
  }
  const records = diffRecords(old, now, main, newSubdomains);
  operations.push(...records.operations);
  errors.push(...records.errors);
  for (const key of Object.keys({ ...old.account, ...now.account }).sort()) {
    if (!same(old.account?.[key], now.account?.[key])) operations.push({ file: ACCOUNT_PATH, text: `${key} の変更` });
  }
  return { operations, errors };
}
