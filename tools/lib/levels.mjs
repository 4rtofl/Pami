// Pull Request のレベルの判定。
// 使うのは、変更されたファイルのパス、申請者の GitHub のアカウントの ID、メンバーの一覧だけ。
// 決まりは docs/approval.md にある。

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

// 1つのファイルのレベルと、持ち主（レベル1のとき）を返す。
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

// Pull Request のレベルと、承認が要るメンバーを返す。
// paths には、名前を変えたファイルの元のパスと新しいパスの両方を入れる。
export function judge(paths, applicantId, levels, members) {
  const memberNames = members.map((member) => member.name);
  const applicant = members.find((member) => member.github_id === applicantId);
  const applicantName = applicant ? applicant.name : null;

  let level = 0;
  const owners = new Set();
  const files = [];
  for (const path of paths) {
    const result = levelOfPath(path, applicantName, levels, memberNames);
    files.push({ path, ...result });
    if (result.level > level) level = result.level;
    if (result.level === 1 && result.owner !== null) owners.add(result.owner);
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

// 承認したメンバーの名前から、マージできるかどうかを決める。
export function isApproved(judgement, approverNames, applicantName) {
  const approvers = new Set(approverNames.filter((name) => name !== applicantName));
  if (judgement.level === 3) return judgement.allOthers.every((name) => approvers.has(name));
  if (!judgement.owners.every((name) => approvers.has(name))) return false;
  if (judgement.anyOne && approvers.size === 0) return false;
  return true;
}
