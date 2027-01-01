// Pull Request の検査の結果を作る。手元の tools/check.mjs と、Worker の両方が使う。

import { judge } from "./levels.mjs";
import { diffOperations } from "./operations.mjs";
import { loadDefinitions } from "./repo.mjs";

// head:   変更後のファイル
// before: 変更前のファイル。渡さなければ、定義ファイルの検査だけをする
// rules:  判定に使う規則とメンバーの一覧を読むファイル（main のもの）。渡さなければ before を使う
// どれも、パスから中身への対応（Map）。
export function checkReport({ head, before, rules = before, changedPaths, applicantId }) {
  const lines = [];
  const say = (line = "") => lines.push(line);

  const after = loadDefinitions(head);
  if (after.errors.length > 0) {
    say("### 定義ファイルの検査: 失敗");
    say();
    for (const error of after.errors) say(`- ${error}`);
    return { ok: false, title: "定義ファイルに誤りがある", lines };
  }
  say("### 定義ファイルの検査: 成功");
  say();
  if (!before) return { ok: true, title: "定義ファイルの検査に成功", lines };

  // まだ定義がないリポジトリからの変更は、何もない状態からの変更として扱う。
  let beforeModel = null;
  if (before.has("members.json")) {
    const loaded = loadDefinitions(before);
    if (loaded.errors.length === 0) {
      beforeModel = loaded.model;
    } else {
      say("変更前の定義に誤りがあるので、何もない状態からの変更として扱う。");
      say();
    }
  }

  // 判定に使う規則とメンバーの一覧は、main のもの。読めなければ、すべてレベル3にする。
  let levels = { default: 3, rules: [] };
  let members = [];
  let main = null;
  if (rules && rules.has("members.json")) {
    const loaded = loadDefinitions(rules);
    if (loaded.errors.length === 0) {
      levels = loaded.model.levels;
      members = loaded.model.members;
      main = loaded.model;
    }
  }

  // 誰が出せるかを決めた変更は、申請者が分かるときだけ確かめる。
  const people = main ? members : (beforeModel ?? after.model).members;
  const applicant = applicantId ? (people.find((member) => member.github_id === Number(applicantId))?.name ?? null) : undefined;
  const { operations, errors } = diffOperations(beforeModel, after.model, { applicant, main });
  if (errors.length > 0) {
    say("### 変更の検査: 失敗");
    say();
    for (const error of errors) say(`- ${error}`);
    return { ok: false, title: "変更に誤りがある", lines };
  }

  let judgement = null;
  if (changedPaths && applicantId) {
    judgement = judge(changedPaths, Number(applicantId), levels, members, { main: rules, head });
    const approvers = [];
    if (judgement.level === 3) approvers.push("申請者以外の全員");
    if (judgement.level < 3 && judgement.owners.length > 0) approvers.push(...judgement.owners);
    if (judgement.level === 2 && judgement.owners.length === 0) approvers.push("申請者以外の誰か1人");
    say(`### この Pull Request のレベル: ${judgement.level}`);
    say();
    say(`承認が要るメンバー: ${approvers.length > 0 ? approvers.join("、") : "なし"}`);
    say();
    say("| ファイル | レベル |");
    say("|---|---|");
    for (const file of judgement.files) say(`| ${file.path} | ${file.level} |`);
    say();
  }

  say("### 操作の一覧");
  say();
  if (operations.length === 0) {
    say("定義ファイルの変更はない。");
  } else {
    say("| 操作 | ファイル |");
    say("|---|---|");
    for (const operation of operations) say(`| ${operation.text} | ${operation.file} |`);
  }
  return { ok: true, title: judgement ? `レベル ${judgement.level}` : "定義ファイルの検査に成功", lines, judgement, members };
}
