// Pull Request のレベルの判定。
// 使うのは、変更されたファイルのパス、申請者の GitHub のアカウントの ID、メンバーの一覧と、次の2つだけ。
// - 持ち主をファイルの中に書くファイルの、決まった欄（owners、removed、repository と、Worker の build）。
// - DNS のレコードの定義（cloudflare/dns.json）と、使えるドメイン（cloudflare/account.json の zones）。
// 決まりは docs/approval.md にある。

import { parseCanonical } from "./canonical.mjs";
import { changedRecords, isSensitiveRecord, recordsForLevel } from "./cloudflare/records.mjs";
import { isPlainObject } from "./shape.mjs";

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 規則のパターンを正規表現にする。申請者が一覧にいないときは、{applicant} を含む規則は使えない。
function compile(pattern, applicantName, memberNames) {
  let source = "";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("{applicant}", i)) {
      if (applicantName === null) return null;
      source += escapeRegExp(applicantName);
      i += "{applicant}".length;
    } else if (pattern.startsWith("{member}", i)) {
      if (memberNames.length === 0) return null;
      source += `(?<member>${memberNames.map(escapeRegExp).join("|")})`;
      i += "{member}".length;
    } else if (pattern.startsWith("**", i)) {
      source += ".*";
      i += 2;
    } else if (pattern[i] === "*") {
      source += "[^/]*";
      i += 1;
    } else {
      source += escapeRegExp(pattern[i]);
      i += 1;
    }
  }
  return new RegExp(`^${source}$`);
}

// 1つのファイルに当てはまる規則のレベルと、持ち主（レベル1のとき）を返す。
export function levelOfPath(path, applicantName, levels, memberNames) {
  for (const rule of levels.rules) {
    const regexp = compile(rule.path, applicantName, memberNames);
    if (regexp === null) continue;
    const match = regexp.exec(path);
    if (match === null) continue;
    return { level: rule.level, owner: match.groups?.member ?? null };
  }
  return { level: levels.default, owner: null };
}

// 持ち主をファイルの中に書くファイルから、判定に使う欄だけを読む。読めないか、形が合わないときは null。
function ownersOf(text) {
  if (typeof text !== "string") return null;
  const { value } = parseCanonical(text);
  if (!isPlainObject(value)) return null;
  const { owners, removed = {} } = value;
  const isNames = (list) => Array.isArray(list) && list.every((name) => typeof name === "string");
  if (owners !== "all" && (!isNames(owners) || owners.length === 0)) return null;
  if (!isPlainObject(removed) || !Object.values(removed).every(isNames)) return null;

  // Workers Builds につなぐ先のリポジトリと、つなぐ Worker の名前。
  const { repository = null, workers = {} } = value;
  if (repository !== null && !isPlainObject(repository)) return null;
  if (!isPlainObject(workers) || !Object.values(workers).every(isPlainObject)) return null;
  const builds = Object.keys(workers).filter((name) => workers[name].build !== undefined);
  return { owners, removed, repository: repository === null ? null : JSON.stringify([repository.id, repository.name]), builds };
}

// Workers Builds につなぐ変更かどうか。リポジトリを足すか変える変更と、Worker に build を足す変更が当たる。
// ビルドに使う共用のトークンは、Worker 1つに絞れない。つないだリポジトリの main に push できる人は、
// ほかの Worker も上書きできる。どのリポジトリをつなぐかは、持ち主だけでは決めさせない。
function connectsBuild(before, after) {
  if (after.repository !== null && after.repository !== (before?.repository ?? null)) return true;
  return after.builds.some((name) => !(before?.builds ?? []).includes(name));
}

// 持ち主をファイルの中に書くファイルの、レベルと、承認が要る持ち主を返す。
// main は、main にあるファイルの対応。head は、Pull Request の中のファイルの対応。
function levelByOwners(path, applicantName, memberNames, { main, head }) {
  const strict = { level: 3, owners: [] };
  const texts = [main, head].filter((files) => files?.has(path)).map((files) => files.get(path));
  const found = texts.map(ownersOf);
  if (found.length === 0 || found.includes(null)) return strict;
  if (head?.has(path) && connectsBuild(main?.has(path) ? found[0] : null, found.at(-1))) return strict;

  const everyone = found.filter((item) => item.owners === "all").length;
  if (everyone > 0) {
    // 全員のものにする変更と、全員のものでなくする変更。
    if (everyone < found.length) return strict;
    const before = main?.has(path) ? found[0].removed : {};
    const after = head?.has(path) ? found.at(-1).removed : {};
    const adds = Object.entries(after).some(([kind, names]) => names.some((name) => !(before[kind] ?? []).includes(name)));
    return adds ? strict : { level: 2, owners: [] };
  }

  const owners = [...new Set(found.flatMap((item) => item.owners))].sort();
  // 一覧にいない持ち主は、承認できない。
  if (!owners.every((name) => memberNames.includes(name))) return strict;
  const others = owners.filter((name) => name !== applicantName);
  return { level: others.length > 0 ? 1 : 0, owners: others };
}

// DNS のレコードの定義のレベルを返す。足した、変えた、消したレコードを、変更の前と後の両方で見る。
// どれかが、申請者以外の全員の承認が要るレコードなら、レベル3。読めないものと、形が合わないものも、レベル3。
function levelByRecords(path, { main, head }) {
  const strict = { level: 3, owners: [] };
  const read = (files, at) => {
    const text = files?.get(at);
    return typeof text === "string" ? parseCanonical(text).value : undefined;
  };
  const [before, after] = [main, head].map((files) => recordsForLevel(read(files, path)));
  const zones = read(main, "cloudflare/account.json")?.zones;
  if (before === null || after === null || !Array.isArray(zones) || !zones.every((zone) => typeof zone === "string")) return strict;
  return changedRecords(before, after).some((record) => isSensitiveRecord(record, zones)) ? strict : { level: 2, owners: [] };
}

// Pull Request のレベルと、承認が要るメンバーを返す。
// paths には、名前を変えたファイルの元のパスと新しいパスの両方を入れる。
// contents は { main, head }。どちらも、パスから中身への対応（Map）。規則が "owners" か "dns" のファイルにだけ使う。
export function judge(paths, applicantId, levels, members, contents = {}) {
  const memberNames = members.map((member) => member.name);
  const applicant = members.find((member) => member.github_id === applicantId);
  const applicantName = applicant ? applicant.name : null;

  let level = 0;
  const owners = new Set();
  const files = [];
  for (const path of paths) {
    const rule = levelOfPath(path, applicantName, levels, memberNames);
    const result =
      rule.level === "owners"
        ? levelByOwners(path, applicantName, memberNames, contents)
        : rule.level === "dns"
          ? levelByRecords(path, contents)
          : { level: rule.level, owners: rule.level === 1 && rule.owner !== null ? [rule.owner] : [] };
    files.push({ path, ...result });
    if (result.level > level) level = result.level;
    if (result.level === 1) for (const owner of result.owners) owners.add(owner);
  }

  const others = memberNames.filter((name) => name !== applicantName);
  return {
    level,
    files,
    // レベル1のファイルの持ち主。その全員の承認が要る。
    owners: [...owners].sort(),
    // レベル3なら申請者以外の全員、レベル2なら誰か1人。
    allOthers: level === 3 ? others : [],
    anyOne: level === 2,
  };
}

// GitHub のレビューの一覧から、今の変更を承認しているメンバーの名前を返す。
// reviews は、古い順に並んだレビュー。数えるのは、メンバーの、今の先頭のコミット（headSha）に対する承認だけ。
// 承認のあとに新しい変更が push されると、その承認は数えない。あとから変更を求めたか、取り消された承認も数えない。
export function approverNames(reviews, headSha, members) {
  const latest = new Map();
  for (const review of reviews) {
    const id = review?.user?.id;
    const state = String(review?.state ?? "").toUpperCase();
    // コメントだけのレビューは、前の承認を変えない。
    if (!Number.isInteger(id) || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state)) continue;
    latest.set(id, { state, commit: review.commit_id });
  }
  const names = [];
  for (const member of members) {
    const review = latest.get(member.github_id);
    if (review && review.state === "APPROVED" && review.commit === headSha) names.push(member.name);
  }
  return names.sort();
}

// 足りない承認を、文で返す。そろっていれば、空の配列。
export function missingApprovals(judgement, approverNames, applicantName) {
  const approvers = new Set(approverNames.filter((name) => name !== applicantName));
  if (judgement.level === 3) return judgement.allOthers.filter((name) => !approvers.has(name));
  const missing = judgement.owners.filter((name) => !approvers.has(name));
  if (judgement.anyOne && approvers.size === 0) missing.push("申請者以外の誰か1人");
  return missing;
}

// 承認したメンバーの名前から、マージできるかどうかを決める。
export function isApproved(judgement, approverNames, applicantName) {
  const approvers = new Set(approverNames.filter((name) => name !== applicantName));
  if (judgement.level === 3) return judgement.allOthers.every((name) => approvers.has(name));
  if (!judgement.owners.every((name) => approvers.has(name))) return false;
  if (judgement.anyOne && approvers.size === 0) return false;
  return true;
}
