// 定義から、エックスサーバーにあるべきメールアカウントの一覧を作る。
// 届け先は、定義を書いたファイルで決まる。docs/email.md を参照。

import { ADMIN, RESERVED_NAMES } from "./repo.mjs";

const LOCAL = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

// nameMap は、用途の名前から実際のアドレス名への対応表（シークレット）。
// 対応表にない用途は、用途の名前がそのままアドレス名になる。
// サブドメインのアドレスは、「用途の名前@サブドメインの名前」で引く。
export function desiredAccounts(model, { domain, nameMap = {} }) {
  const errors = [];
  const accounts = new Map();

  const inboxes = [ADMIN, ...model.members.map((member) => member.name)];
  for (const name of inboxes) {
    accounts.set(`${name}@${domain}`, {
      kind: "inbox",
      label: `受信箱 ${name}`,
      forwardTo: null,
      subdomain: null,
    });
  }

  const add = ({ owner, label, key, purpose, host, subdomain }) => {
    const local = nameMap[key] ?? purpose;
    if (typeof local !== "string" || !LOCAL.test(local)) {
      errors.push(`${label}: 対応表の実際のアドレス名が使えない形である`);
      return;
    }
    if (owner !== ADMIN && RESERVED_NAMES.includes(local)) {
      errors.push(`${label}: 実際のアドレス名が予約した名前なので、作らない`);
      return;
    }
    const address = `${local}@${host}`;
    if (accounts.has(address)) {
      errors.push(`${label}: 実際のアドレス名が ${accounts.get(address).label} と重なるので、作らない`);
      return;
    }
    accounts.set(address, { kind: "alias", label, forwardTo: `${owner}@${domain}`, subdomain });
  };

  // admin のファイルを先に読む。名前が重なったときは、レベルの高いファイルの定義が残る。
  const owners = [
    { owner: ADMIN, box: model.mail.admin },
    ...model.members.map((member) => ({ owner: member.name, box: model.mail.members[member.name] })),
  ];
  for (const { owner, box } of owners) {
    if (!box) continue;
    for (const purpose of box.aliases) {
      add({ owner, purpose, key: purpose, host: domain, subdomain: null, label: `エイリアス ${purpose}（${owner} 宛て）` });
    }
  }
  for (const { owner, box } of owners) {
    if (!box) continue;
    for (const [subdomain, purposes] of Object.entries(box.subdomain_aliases)) {
      // 一覧にないサブドメインのアドレスは、作らない。定義の検査でも誤りになる。
      if (!model.mail.subdomains.includes(subdomain)) continue;
      for (const purpose of purposes) {
        add({
          owner,
          purpose,
          key: `${purpose}@${subdomain}`,
          host: `${subdomain}.${domain}`,
          subdomain,
          label: `アドレス ${purpose}（${subdomain}、${owner} 宛て）`,
        });
      }
    }
  }

  return { accounts, errors };
}
