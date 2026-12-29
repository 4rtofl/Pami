// 定義ファイルを読んで検査する。
// 決まりは docs/approval.md と docs/email.md にある。
// ここで読むのは、ファイルごとに決まった項目だけ。決まっていない項目があれば、誤りにする。

// ファイルの読み方は決めない。パスから中身への対応（Map）を受け取る。
// 手元のフォルダーから読むときは files.mjs、GitHub から読むときは worker/src/github.mjs が、この対応を作る。

import { parseCanonical } from "./canonical.mjs";

// メンバーのファイルには書けない名前。docs/email.md の「予約した名前」。
export const RESERVED_NAMES = [
  "abuse",
  "admin",
  "administrator",
  "hostmaster",
  "postmaster",
  "security",
  "webmaster",
];

// メールのサブドメインには使えない名前。メール以外の用途で、4rtofl.org の下に置いている。
// どちらも、メールアプリの自動設定を返す Worker の名前。docs/email.md の「サブドメインのアドレス」。
export const RESERVED_SUBDOMAINS = ["autoconfig", "autodiscover"];

export const ADMIN = "admin";

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const BOX_KEYS = ["aliases", "password_generation", "stopped_aliases", "subdomain_aliases"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

// 定義ファイルとして読むパス。
export function isDefinitionPath(path) {
  return path === "members.json" || path === "levels.json" || path === "mail" || path.startsWith("mail/");
}

// ふつうのファイルだけを読む。中身が null のものは、シンボリックリンクなどの、ふつうのファイルではないもの。
function readJson(files, path, errors) {
  if (!files.has(path)) {
    errors.push(`${path}: ファイルがない`);
    return null;
  }
  const text = files.get(path);
  if (text === null) {
    errors.push(`${path}: ふつうのファイルではない（シンボリックリンクやフォルダーは置けない）`);
    return null;
  }
  const result = parseCanonical(text);
  if (result.error) {
    errors.push(`${path}: ${result.error}`);
    return null;
  }
  return result.value;
}

function checkKeys(value, keys, path, errors) {
  if (!isPlainObject(value)) {
    errors.push(`${path}: オブジェクトではない`);
    return false;
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.join(",") !== expected.join(",")) {
    errors.push(`${path}: 項目は ${expected.join("、")} でなければならない（今は ${actual.join("、") || "なし"}）`);
    return false;
  }
  return true;
}

// 名前の配列。名前の順に並び、重なりがないこと。
function checkNames(value, path, errors) {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    errors.push(`${path}: 名前の配列ではない`);
    return false;
  }
  let ok = true;
  for (const name of value) {
    if (!NAME.test(name)) {
      errors.push(`${path}: 名前「${name}」は使えない（小文字の英数字とハイフン、32 文字まで）`);
      ok = false;
    }
  }
  const sorted = [...new Set(value)].sort();
  if (sorted.join(",") !== value.join(",")) {
    errors.push(`${path}: 名前の順に並べ、同じ名前を2回書かない`);
    ok = false;
  }
  return ok;
}

function checkMembers(value, errors) {
  const path = "members.json";
  if (!checkKeys(value, ["members"], path, errors)) return [];
  if (!Array.isArray(value.members)) {
    errors.push(`${path}: members が配列ではない`);
    return [];
  }
  const members = [];
  for (const [index, member] of value.members.entries()) {
    const at = `${path} の ${index + 1} 番目`;
    if (!checkKeys(member, ["github_id", "name"], at, errors)) continue;
    if (!Number.isInteger(member.github_id) || member.github_id <= 0) {
      errors.push(`${at}: github_id が正の整数ではない`);
      continue;
    }
    if (typeof member.name !== "string" || !NAME.test(member.name)) {
      errors.push(`${at}: name が使えない名前である`);
      continue;
    }
    if (RESERVED_NAMES.includes(member.name)) {
      errors.push(`${at}: 名前「${member.name}」は予約されている`);
      continue;
    }
    members.push({ github_id: member.github_id, name: member.name });
  }
  const names = members.map((member) => member.name);
  if ([...new Set(names)].sort().join(",") !== names.join(",")) {
    errors.push(`${path}: name の順に並べ、同じ name を2回書かない`);
  }
  if (new Set(members.map((member) => member.github_id)).size !== members.length) {
    errors.push(`${path}: 同じ github_id を2回書かない`);
  }
  return members;
}

function checkLevels(value, errors) {
  const path = "levels.json";
  if (!checkKeys(value, ["default", "rules"], path, errors)) return null;
  const isLevel = (level) => Number.isInteger(level) && level >= 0 && level <= 3;
  if (!isLevel(value.default)) errors.push(`${path}: default が 0 から 3 の整数ではない`);
  if (!Array.isArray(value.rules)) {
    errors.push(`${path}: rules が配列ではない`);
    return null;
  }
  for (const [index, rule] of value.rules.entries()) {
    const at = `${path} の規則 ${index + 1}`;
    if (!checkKeys(rule, ["level", "path"], at, errors)) continue;
    if (!isLevel(rule.level)) errors.push(`${at}: level が 0 から 3 の整数ではない`);
    if (typeof rule.path !== "string" || rule.path === "") {
      errors.push(`${at}: path が文字列ではない`);
      continue;
    }
    const variables = rule.path.match(/\{[^}]*\}/g) ?? [];
    for (const variable of variables) {
      if (variable !== "{applicant}" && variable !== "{member}") {
        errors.push(`${at}: 変数 ${variable} は使えない`);
      }
    }
    if (rule.level === 1 && !rule.path.includes("{member}")) {
      errors.push(`${at}: レベル1の規則には {member} が要る`);
    }
    if (rule.level === 0 && !rule.path.includes("{applicant}")) {
      errors.push(`${at}: レベル0の規則には {applicant} が要る`);
    }
  }
  return value;
}

// 受信箱1つ分の定義（メンバーごとのファイルと mail/admin.json で同じ形）。
function checkBox(value, path, errors) {
  if (!checkKeys(value, BOX_KEYS, path, errors)) return null;
  let ok = true;
  ok = checkNames(value.aliases, `${path} の aliases`, errors) && ok;
  ok = checkNames(value.stopped_aliases, `${path} の stopped_aliases`, errors) && ok;
  if (!isCount(value.password_generation)) {
    errors.push(`${path}: password_generation が 0 以上の整数ではない`);
    ok = false;
  }
  if (!isPlainObject(value.subdomain_aliases)) {
    errors.push(`${path}: subdomain_aliases がオブジェクトではない`);
    ok = false;
  } else {
    for (const [subdomain, names] of Object.entries(value.subdomain_aliases)) {
      if (!NAME.test(subdomain)) {
        errors.push(`${path}: サブドメイン「${subdomain}」は使えない名前である`);
        ok = false;
      }
      ok = checkNames(names, `${path} の subdomain_aliases.${subdomain}`, errors) && ok;
      if (Array.isArray(names) && names.length === 0) {
        errors.push(`${path}: subdomain_aliases.${subdomain} が空である。使わないサブドメインは書かない`);
        ok = false;
      }
    }
  }
  return ok ? value : null;
}

// mail/ の下にあるものの一覧。決まったファイル以外があれば誤りにする。
function listMailFiles(files) {
  return [...files.keys()].filter((path) => path === "mail" || path.startsWith("mail/")).sort();
}

// 定義ファイルを読み、検査する。errors が空なら、model を使ってよい。
// files は、パスから中身（文字列。ふつうのファイルでなければ null）への対応。
export function loadDefinitions(files) {
  const errors = [];

  const membersJson = readJson(files, "members.json", errors);
  const members = membersJson ? checkMembers(membersJson, errors) : [];
  const levelsJson = readJson(files, "levels.json", errors);
  const levels = levelsJson ? checkLevels(levelsJson, errors) : null;

  const expected = [
    "mail/admin.json",
    "mail/revocations.json",
    "mail/subdomains.json",
    ...members.map((member) => `mail/members/${member.name}.json`),
  ].sort();
  for (const path of listMailFiles(files)) {
    if (!expected.includes(path)) errors.push(`${path}: 決まっていないファイルである`);
  }

  const adminJson = readJson(files, "mail/admin.json", errors);
  const admin = adminJson ? checkBox(adminJson, "mail/admin.json", errors) : null;

  const boxes = {};
  for (const member of members) {
    const path = `mail/members/${member.name}.json`;
    const json = readJson(files, path, errors);
    const box = json ? checkBox(json, path, errors) : null;
    if (box) boxes[member.name] = box;
  }

  let subdomains = [];
  const subdomainsJson = readJson(files, "mail/subdomains.json", errors);
  if (subdomainsJson && checkKeys(subdomainsJson, ["subdomains"], "mail/subdomains.json", errors)) {
    if (checkNames(subdomainsJson.subdomains, "mail/subdomains.json の subdomains", errors)) {
      const reserved = subdomainsJson.subdomains.filter((name) => RESERVED_SUBDOMAINS.includes(name));
      for (const name of reserved) {
        errors.push(`mail/subdomains.json: サブドメイン「${name}」は、メール以外の用途で使っている`);
      }
      if (reserved.length === 0) subdomains = subdomainsJson.subdomains;
    }
  }

  let revocations = {};
  const revocationsJson = readJson(files, "mail/revocations.json", errors);
  if (revocationsJson) {
    const inboxes = [ADMIN, ...members.map((member) => member.name)];
    if (checkKeys(revocationsJson, inboxes, "mail/revocations.json", errors)) {
      if (Object.values(revocationsJson).every(isCount)) revocations = revocationsJson;
      else errors.push("mail/revocations.json: 世代番号が 0 以上の整数ではない");
    }
  }

  // ここから先は、ファイルをまたぐ検査。
  const owners = [];
  if (admin) owners.push({ owner: ADMIN, path: "mail/admin.json", box: admin });
  for (const [name, box] of Object.entries(boxes)) {
    owners.push({ owner: name, path: `mail/members/${name}.json`, box });
  }

  // 予約した名前は、メンバーごとのファイルには書けない。
  for (const { owner, path, box } of owners) {
    if (owner === ADMIN) continue;
    const names = [
      ...box.aliases,
      ...box.stopped_aliases,
      ...Object.values(box.subdomain_aliases).flat(),
    ];
    for (const name of names) {
      if (RESERVED_NAMES.includes(name)) {
        errors.push(`${path}: 名前「${name}」は予約されている。mail/admin.json にだけ書ける`);
      }
    }
  }

  // 同じ名前のアドレスを、2回使えない。受信箱の名前とも重ねられない。
  const apex = new Map();
  for (const name of [ADMIN, ...members.map((member) => member.name)]) apex.set(name, "受信箱");
  for (const { path, box } of owners) {
    for (const name of [...box.aliases, ...box.stopped_aliases]) {
      if (apex.has(name)) errors.push(`${path}: 名前「${name}」は、${apex.get(name)} と重なっている`);
      else apex.set(name, path);
    }
  }
  const inSubdomain = new Map();
  for (const { path, box } of owners) {
    for (const [subdomain, names] of Object.entries(box.subdomain_aliases)) {
      if (!subdomains.includes(subdomain)) {
        errors.push(`${path}: サブドメイン「${subdomain}」は、mail/subdomains.json にない`);
      }
      for (const name of names) {
        const key = `${name}@${subdomain}`;
        if (inSubdomain.has(key)) {
          errors.push(`${path}: ${subdomain} の名前「${name}」は、${inSubdomain.get(key)} と重なっている`);
        } else {
          inSubdomain.set(key, path);
        }
      }
    }
  }

  const emptyBox = () => ({
    aliases: [],
    password_generation: 0,
    stopped_aliases: [],
    subdomain_aliases: {},
  });
  return {
    errors,
    model: {
      members,
      levels,
      mail: {
        admin: admin ?? emptyBox(),
        members: boxes,
        subdomains,
        revocations,
      },
    },
  };
}
