// 2つの定義を比べて、変更を操作の一覧にする。
// Pull Request に出す一覧と、世代番号の検査に使う。レベルの判定には使わない。

import { diffCloudflare } from "./cloudflare/changes.mjs";
import { ADMIN } from "./repo.mjs";

function added(before, after) {
  return after.filter((item) => !before.includes(item));
}

function boxOperations(owner, file, before, after, errors) {
  const operations = [];
  const to = owner === ADMIN ? "admin に届く" : `${owner} に届く`;
  const push = (text) => operations.push({ file, text });

  for (const name of added(before.aliases, after.aliases)) {
    if (before.stopped_aliases.includes(name)) push(`${to}エイリアス ${name} の受信を再開`);
    else push(`${to}エイリアス ${name} の追加`);
  }
  for (const name of added(after.aliases, before.aliases)) {
    if (after.stopped_aliases.includes(name)) push(`${to}エイリアス ${name} の受信を停止`);
    else push(`${to}エイリアス ${name} の削除`);
  }
  for (const name of added(before.stopped_aliases, after.stopped_aliases)) {
    if (!before.aliases.includes(name)) push(`${to}エイリアス ${name} を、止めた状態で追加`);
  }
  for (const name of added(after.stopped_aliases, before.stopped_aliases)) {
    if (!after.aliases.includes(name)) push(`止めてあったエイリアス ${name} の削除`);
  }

  const subdomains = new Set([
    ...Object.keys(before.subdomain_aliases),
    ...Object.keys(after.subdomain_aliases),
  ]);
  for (const subdomain of [...subdomains].sort()) {
    const old = before.subdomain_aliases[subdomain] ?? [];
    const now = after.subdomain_aliases[subdomain] ?? [];
    for (const name of added(old, now)) push(`${to}アドレス ${name}（${subdomain}）の追加`);
    for (const name of added(now, old)) push(`${to}アドレス ${name}（${subdomain}）の削除`);
  }

  const step = after.password_generation - before.password_generation;
  if (step === 1) {
    push(owner === ADMIN ? "admin の受信箱のパスワードの発行" : `${owner} の受信箱のパスワードの変更`);
  } else if (step !== 0) {
    errors.push(`${file}: password_generation は、1つずつしか増やせない（${before.password_generation} から ${after.password_generation}）`);
  }
  return operations;
}

const EMPTY_BOX = { aliases: [], password_generation: 0, stopped_aliases: [], subdomain_aliases: {} };

// before が null のときは、何もない状態からの変更として扱う。
// context は、申請者（applicant）と、main の定義（main）。誰が出せるかを決めた変更の検査に使う。省くと、その検査をしない。
export function diffOperations(before, after, context = {}) {
  const errors = [];
  const operations = [];
  const base = before ?? {
    members: [],
    mail: { admin: EMPTY_BOX, members: {}, subdomains: [], revocations: {} },
    cloudflare: null,
  };

  const oldNames = base.members.map((member) => member.name);
  const newNames = after.members.map((member) => member.name);
  for (const name of added(oldNames, newNames)) operations.push({ file: "members.json", text: `メンバー ${name} の追加` });
  for (const name of added(newNames, oldNames)) operations.push({ file: "members.json", text: `メンバー ${name} の削除` });
  for (const member of after.members) {
    const old = base.members.find((item) => item.name === member.name);
    if (old && old.github_id !== member.github_id) {
      operations.push({ file: "members.json", text: `メンバー ${member.name} のアカウントの変更` });
    }
  }

  operations.push(...boxOperations(ADMIN, "mail/admin.json", base.mail.admin, after.mail.admin, errors));
  for (const name of [...new Set([...oldNames, ...newNames])].sort()) {
    const file = `mail/members/${name}.json`;
    operations.push(
      ...boxOperations(name, file, base.mail.members[name] ?? EMPTY_BOX, after.mail.members[name] ?? EMPTY_BOX, errors),
    );
  }

  for (const name of added(base.mail.subdomains, after.mail.subdomains)) {
    operations.push({ file: "mail/subdomains.json", text: `サブドメイン ${name} の追加` });
  }
  for (const name of added(after.mail.subdomains, base.mail.subdomains)) {
    operations.push({ file: "mail/subdomains.json", text: `サブドメイン ${name} の削除` });
  }

  for (const [name, generation] of Object.entries(after.mail.revocations)) {
    const old = base.mail.revocations[name] ?? 0;
    if (generation - old === 1) {
      operations.push({ file: "mail/revocations.json", text: `${name} の受信箱のパスワードの失効` });
    } else if (generation !== old) {
      errors.push(`mail/revocations.json: ${name} の世代番号は、1つずつしか増やせない（${old} から ${generation}）`);
    }
  }

  const cloudflare = diffCloudflare(base.cloudflare, after.cloudflare, {
    main: context.main?.cloudflare ?? base.cloudflare,
    applicant: context.applicant,
    memberNames: newNames,
    newSubdomains: added(base.mail.subdomains, after.mail.subdomains),
  });
  operations.push(...cloudflare.operations);
  errors.push(...cloudflare.errors);

  return { operations, errors };
}
