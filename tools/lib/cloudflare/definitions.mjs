// Cloudflare の定義ファイル（cloudflare/）を読んで検査する。
// 決まりは docs/cloudflare.md にある。
// ここで確かめるのは、今の定義だけで分かること。変更の前と後を比べる検査は、changes.mjs にある。

import { MAIL_DOMAIN } from "../config.mjs";
import { checkKeys, checkSorted, isPlainObject, readJson } from "../shape.mjs";
import { checkDnsFile, checkDnsRecords, checkKnownRecords, DNS_PATH } from "./records.mjs";

// リソースの種類。中身を持ち、removed で消すもの。
export const KINDS = ["d1", "kv", "queues", "r2", "vectorize", "workers"];
export const KIND_LABELS = {
  d1: "D1",
  kv: "KV",
  queues: "キュー",
  r2: "R2",
  vectorize: "Vectorize",
  workers: "Worker",
};
// このリポジトリの Worker のプロジェクトに取ってある名前の、先頭。
export const RESERVED_PREFIX = "pami";
// この仕組みが発行したトークンの名前の、先頭。
export const TOKEN_PREFIX = "pami:";
// プロダクトのリポジトリは、この Org のものに限る。
export const ORG = "4rtofl";

const HOSTNAMES_PATH = "cloudflare/hostnames.json";
const ACCOUNT_PATH = "cloudflare/account.json";
const PROJECT_PATH = /^cloudflare\/projects\/([^/]+)\.json$/;

const PROJECT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PROJECT_RULE = "英小文字、数字、「-」だけで、先頭は英小文字か数字、32 文字まで";
const RESOURCE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESOURCE_RULE = "英小文字、数字、「-」だけで、先頭と末尾は英小文字か数字、63 文字まで";
const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;
const REPOSITORY_NAME = new RegExp(`^${ORG}/[A-Za-z0-9._-]+$`);
// ビルドの設定の場所。デプロイのコマンドの一部になるので、使える文字を絞る。
const SEGMENT = "(?!\\.{1,2}(?:/|$))[A-Za-z0-9_.][A-Za-z0-9_.-]*";
const BUILD_ROOT = new RegExp(`^/(?:${SEGMENT}(?:/${SEGMENT})*)?$`);
const BUILD_CONFIG = new RegExp(`^(?:${SEGMENT}/)*${SEGMENT}\\.(?:json|jsonc|toml)$`);
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);
const ROUTE = /^([^/*]+)(\/[A-Za-z0-9._~/-]*\*?)$/;
const METRICS = ["cosine", "dot-product", "euclidean"];

const isPositive = (value) => Number.isInteger(value) && value > 0;
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isProjectName = (name) => PROJECT_NAME.test(name);

// 種類によって、名前の決まりが少し違う。
function isResourceName(kind, name) {
  if (!RESOURCE_NAME.test(name)) return false;
  if (kind === "r2") return name.length >= 3;
  if (kind === "vectorize") return /^[a-z]/.test(name) && name.length >= 2;
  return true;
}

export function isCloudflarePath(path) {
  return path === "cloudflare" || path.startsWith("cloudflare/");
}

export const projectPath = (name) => `cloudflare/projects/${name}.json`;

// そのプロジェクトの、ある種類のリソースの名前。
export function namesOf(project, kind) {
  const value = project?.[kind];
  return Array.isArray(value) ? value : Object.keys(value ?? {});
}

// 「種類/名前」から、プロジェクトの名前への対応。
export function resourceIndex(cloudflare) {
  const index = new Map();
  for (const [name, project] of Object.entries(cloudflare?.projects ?? {})) {
    for (const kind of KINDS) for (const item of namesOf(project, kind)) index.set(`${kind}/${item}`, name);
  }
  return index;
}

export const isProtected = (cloudflare, projectName) => cloudflare.account.protected.includes(projectName);

// R2 用のトークンが、届け先の Worker に入れるシークレットの名前。値と、トークンの ID。
export const tokenSecrets = (token) => [token.secret, `${token.secret}_ID`];

function checkOwners(value, path, members, errors) {
  if (value === "all") return true;
  if (!checkSorted(value, `${path} の owners`, errors, (name) => members.includes(name), "members.json にない")) return false;
  if (value.length === 0) {
    errors.push(`${path}: owners が空である。1人以上の名前か、"all" を書く`);
    return false;
  }
  return true;
}

// 名前から、中身への対応。1つずつを check で確かめる。
function checkMap(value, path, errors, valid, rule, check) {
  if (!isPlainObject(value)) {
    errors.push(`${path}: オブジェクトではない`);
    return false;
  }
  let ok = true;
  for (const [name, item] of Object.entries(value)) {
    if (!valid(name)) {
      errors.push(`${path}: 名前「${name}」は使えない（${rule}）`);
      ok = false;
    } else if (!check(item, `${path}.${name}`)) {
      ok = false;
    }
  }
  return ok;
}

function checkGeneration(errors) {
  return (value, path) => {
    if (isPositive(value)) return true;
    errors.push(`${path}: 世代番号が 1 以上の整数ではない`);
    return false;
  };
}

function checkWorker(value, path, members, errors) {
  if (!checkKeys(value, [], path, errors, ["build", "secrets", "view"])) return false;
  let ok = true;
  if (value.build !== undefined) {
    if (!checkKeys(value.build, ["config", "root"], `${path}.build`, errors)) {
      ok = false;
    } else {
      if (typeof value.build.root !== "string" || !BUILD_ROOT.test(value.build.root)) {
        errors.push(`${path}.build: root は、「/」で始まる、リポジトリの中のフォルダーでなければならない`);
        ok = false;
      }
      if (typeof value.build.config !== "string" || !BUILD_CONFIG.test(value.build.config)) {
        errors.push(`${path}.build: config は、root から見た wrangler の設定ファイルの場所でなければならない`);
        ok = false;
      }
    }
  }
  if (value.secrets !== undefined) {
    ok =
      checkMap(value.secrets, `${path}.secrets`, errors, (name) => SECRET_NAME.test(name), "英大文字、数字、「_」だけ", checkGeneration(errors)) &&
      ok;
  }
  if (value.view !== undefined) {
    ok = checkMap(value.view, `${path}.view`, errors, (name) => members.includes(name), "members.json にない", checkGeneration(errors)) && ok;
  }
  return ok;
}

function checkToken(errors) {
  return (value, path) => {
    if (!checkKeys(value, ["access", "bucket", "generation", "secret", "worker"], path, errors)) return false;
    let ok = checkGeneration(errors)(value.generation, `${path}.generation`);
    if (value.access !== "read" && value.access !== "write") {
      errors.push(`${path}: access は "read" か "write" でなければならない`);
      ok = false;
    }
    if (typeof value.secret !== "string" || !SECRET_NAME.test(value.secret)) {
      errors.push(`${path}: secret は、英大文字、数字、「_」だけで書く`);
      ok = false;
    }
    for (const key of ["bucket", "worker"]) {
      if (typeof value[key] !== "string") {
        errors.push(`${path}: ${key} が文字列ではない`);
        ok = false;
      }
    }
    return ok;
  };
}

// プロジェクト1つのファイル。使える形なら、省いた項目を空で埋めたものを返す。
function checkProject(name, value, members, errors) {
  const path = projectPath(name);
  const optional = [...KINDS, "lends", "removed", "repository", "tokens"];
  if (!checkKeys(value, ["owners"], path, errors, optional)) return null;
  let ok = checkOwners(value.owners, path, members, errors);

  if (value.repository !== undefined) {
    if (!checkKeys(value.repository, ["id", "name"], `${path} の repository`, errors)) {
      ok = false;
    } else if (!isPositive(value.repository.id) || !REPOSITORY_NAME.test(String(value.repository.name))) {
      errors.push(`${path}: repository は、GitHub の ID（正の整数）と、${ORG} のリポジトリの名前でなければならない`);
      ok = false;
    }
  }

  for (const kind of ["d1", "kv", "queues", "r2"]) {
    if (value[kind] === undefined) continue;
    ok = checkSorted(value[kind], `${path} の ${kind}`, errors, (item) => isResourceName(kind, item), RESOURCE_RULE) && ok;
  }
  if (value.vectorize !== undefined) {
    const check = (item, at) => {
      if (!checkKeys(item, ["dimensions", "metric"], at, errors)) return false;
      if (isPositive(item.dimensions) && item.dimensions <= 1536 && METRICS.includes(item.metric)) return true;
      errors.push(`${at}: dimensions は 1 から 1536 の整数、metric は ${METRICS.join("、")} のどれかでなければならない`);
      return false;
    };
    ok = checkMap(value.vectorize, `${path} の vectorize`, errors, (item) => isResourceName("vectorize", item), RESOURCE_RULE, check) && ok;
  }
  if (value.workers !== undefined) {
    const check = (item, at) => checkWorker(item, at, members, errors);
    ok = checkMap(value.workers, `${path} の workers`, errors, (item) => isResourceName("workers", item), RESOURCE_RULE, check) && ok;
  }
  if (value.tokens !== undefined) {
    ok = checkMap(value.tokens, `${path} の tokens`, errors, isProjectName, PROJECT_RULE, checkToken(errors)) && ok;
  }
  if (value.lends !== undefined) {
    if (!isPlainObject(value.lends)) {
      errors.push(`${path}: lends がオブジェクトではない`);
      ok = false;
    } else {
      for (const [key, names] of Object.entries(value.lends)) {
        ok = checkSorted(names, `${path} の lends.${key}`, errors, isProjectName, PROJECT_RULE) && ok;
        if (Array.isArray(names) && names.length === 0) {
          errors.push(`${path}: lends.${key} が空である。使わせないリソースは書かない`);
          ok = false;
        }
      }
    }
  }
  if (value.removed !== undefined) {
    if (!checkKeys(value.removed, [], `${path} の removed`, errors, KINDS)) {
      ok = false;
    } else {
      for (const [kind, names] of Object.entries(value.removed)) {
        ok = checkSorted(names, `${path} の removed.${kind}`, errors, (item) => isResourceName(kind, item), RESOURCE_RULE) && ok;
      }
    }
  }
  if (!ok) return null;

  const workers = {};
  for (const [worker, item] of Object.entries(value.workers ?? {})) {
    workers[worker] = { build: item.build ?? null, secrets: item.secrets ?? {}, view: item.view ?? {} };
  }
  const project = {
    owners: value.owners,
    repository: value.repository ?? null,
    d1: value.d1 ?? [],
    kv: value.kv ?? [],
    queues: value.queues ?? [],
    r2: value.r2 ?? [],
    vectorize: value.vectorize ?? {},
    workers,
    tokens: value.tokens ?? {},
    lends: value.lends ?? {},
    removed: Object.fromEntries(KINDS.map((kind) => [kind, value.removed?.[kind] ?? []])),
  };

  // ここから先は、項目をまたぐ検査。
  for (const [worker, item] of Object.entries(workers)) {
    if (item.build && !project.repository) errors.push(`${path}: Worker「${worker}」に build を書くには、repository が要る`);
  }
  const used = new Map();
  for (const [worker, item] of Object.entries(workers)) {
    for (const secret of Object.keys(item.secrets)) used.set(`${worker}/${secret}`, "secrets");
  }
  for (const [token, item] of Object.entries(project.tokens)) {
    if (!project.r2.includes(item.bucket)) errors.push(`${path}: tokens.${token} の bucket は、同じプロジェクトの r2 になければならない`);
    if (!Object.hasOwn(workers, item.worker)) {
      errors.push(`${path}: tokens.${token} の worker は、同じプロジェクトの workers になければならない`);
    }
    for (const secret of tokenSecrets(item)) {
      const key = `${item.worker}/${secret}`;
      if (used.has(key)) errors.push(`${path}: tokens.${token} のシークレット「${secret}」は、${used.get(key)} と重なっている`);
      else used.set(key, `tokens.${token}`);
    }
  }
  for (const key of Object.keys(project.lends)) {
    const [kind, ...rest] = key.split("/");
    if (!KINDS.includes(kind) || !namesOf(project, kind).includes(rest.join("/"))) {
      errors.push(`${path}: lends の「${key}」は、このプロジェクトのリソース（<種類>/<名前>）ではない`);
    }
  }
  return project;
}

function checkHostnames(value, errors) {
  if (!checkKeys(value, ["hostnames", "routes"], HOSTNAMES_PATH, errors)) return null;
  const isWorker = (item, at) => {
    if (typeof item === "string") return true;
    errors.push(`${at}: Worker の名前ではない`);
    return false;
  };
  const host = (name) => name.length <= 253 && HOSTNAME.test(name);
  const route = (pattern) => host(ROUTE.exec(pattern)?.[1] ?? "");
  let ok = checkMap(value.hostnames, `${HOSTNAMES_PATH} の hostnames`, errors, host, "小文字のホスト名だけ", isWorker);
  ok =
    checkMap(value.routes, `${HOSTNAMES_PATH} の routes`, errors, route, "<ホスト名>/<パス> だけ。「*」は、パスの末尾にだけ書ける", isWorker) &&
    ok;
  return ok ? value : null;
}

function checkAccount(value, errors) {
  const keys = ["known_tokens", "limits", "max_deletions", "project_limits", "protected", "zones"];
  if (!checkKeys(value, keys, ACCOUNT_PATH, errors, ["build_token", "known_records"])) return null;
  const isKnown = (name) => name !== "" && !name.startsWith(TOKEN_PREFIX);
  let ok = checkSorted(value.known_tokens, `${ACCOUNT_PATH} の known_tokens`, errors, isKnown, `空にしない。「${TOKEN_PREFIX}」で始めない`);
  if (value.build_token !== undefined && (typeof value.build_token !== "string" || value.build_token.trim() === "")) {
    errors.push(`${ACCOUNT_PATH}: build_token が、空でない文字列ではない`);
    ok = false;
  }
  if (value.known_records !== undefined) ok = checkKnownRecords(value.known_records, `${ACCOUNT_PATH} の known_records`, errors) && ok;
  const checkCounts = (counts, at) => {
    if (Object.values(counts).every(isCount)) return true;
    errors.push(`${at}: 数が 0 以上の整数ではない`);
    return false;
  };
  ok =
    checkKeys(value.limits, KINDS, `${ACCOUNT_PATH} の limits`, errors) && checkCounts(value.limits, `${ACCOUNT_PATH} の limits`) && ok;
  if (!isCount(value.max_deletions)) {
    errors.push(`${ACCOUNT_PATH}: max_deletions が 0 以上の整数ではない`);
    ok = false;
  }
  const checkLimits = (item, at) => checkKeys(item, [], at, errors, KINDS) && checkCounts(item, at);
  ok = checkMap(value.project_limits, `${ACCOUNT_PATH} の project_limits`, errors, isProjectName, PROJECT_RULE, checkLimits) && ok;
  ok = checkSorted(value.protected, `${ACCOUNT_PATH} の protected`, errors, isProjectName, PROJECT_RULE) && ok;
  ok = checkSorted(value.zones, `${ACCOUNT_PATH} の zones`, errors, (name) => HOSTNAME.test(name), "小文字のドメインだけ") && ok;
  return ok ? value : null;
}

// ホスト名が、使えるドメインの中にあり、メールに使っている名前ではないこと。
function hostnameProblem(hostname, zones, mailSubdomains) {
  if (!zones.some((zone) => hostname === zone || hostname.endsWith(`.${zone}`))) {
    return "使えるドメイン（cloudflare/account.json の zones）の中にない";
  }
  if (mailSubdomains.some((name) => hostname === `${name}.${MAIL_DOMAIN}`)) return "メールに使っている名前である";
  return null;
}

// cloudflare/ の定義を読み、検査する。cloudflare/ がまだなければ null を返す。
// 誤りは errors に足す。誤りがあるときの戻り値は、使ってはならない。
export function loadCloudflare(files, { members, mailSubdomains }, errors) {
  const paths = [...files.keys()].filter(isCloudflarePath).sort();
  if (paths.length === 0) return null;

  const memberNames = members.map((member) => member.name);
  const projects = {};
  for (const path of paths) {
    if ([HOSTNAMES_PATH, ACCOUNT_PATH, DNS_PATH].includes(path)) continue;
    const name = PROJECT_PATH.exec(path)?.[1];
    if (name === undefined) {
      errors.push(`${path}: 決まっていないファイルである`);
      continue;
    }
    if (!PROJECT_NAME.test(name)) {
      errors.push(`${path}: プロジェクトの名前「${name}」は使えない（${PROJECT_RULE}）`);
      continue;
    }
    const json = readJson(files, path, errors);
    const project = json === null ? null : checkProject(name, json, memberNames, errors);
    if (project) projects[name] = project;
  }
  const hostnamesJson = readJson(files, HOSTNAMES_PATH, errors);
  const hosts = hostnamesJson === null ? null : checkHostnames(hostnamesJson, errors);
  const accountJson = readJson(files, ACCOUNT_PATH, errors);
  const account = accountJson === null ? null : checkAccount(accountJson, errors);
  // dns.json は、まだ置いていなければ null。そのあいだは、DNS のレコードを反映も照合もしない。
  const dnsJson = files.has(DNS_PATH) ? readJson(files, DNS_PATH, errors) : null;
  const records = dnsJson === null ? null : checkDnsFile(dnsJson, errors);
  // 形の誤りがあるときは、ファイルをまたぐ検査をしない。誤りの元が分かりにくくなるため。
  if (errors.length > 0) return null;

  const dns = records === null ? null : { records };
  const cloudflare = { projects, hostnames: hosts.hostnames, routes: hosts.routes, dns, account };

  // 同じ種類の中で、名前は重ならない。消すリソースの名前とも重ならない。
  const seen = new Map();
  for (const [name, project] of Object.entries(projects)) {
    for (const kind of KINDS) {
      for (const item of [...namesOf(project, kind), ...project.removed[kind]]) {
        const key = `${kind}/${item}`;
        if (seen.has(key)) errors.push(`${projectPath(name)}: ${KIND_LABELS[kind]} の名前「${item}」は、${seen.get(key)} と重なっている`);
        else seen.set(key, projectPath(name));
      }
    }
  }

  for (const [name, project] of Object.entries(projects)) {
    const path = projectPath(name);
    for (const [key, borrowers] of Object.entries(project.lends)) {
      for (const borrower of borrowers) {
        if (borrower === name) errors.push(`${path}: lends の「${key}」に、自分のプロジェクトは書かない`);
        else if (!Object.hasOwn(projects, borrower)) errors.push(`${path}: lends の「${key}」のプロジェクト「${borrower}」がない`);
      }
    }
    if (isProtected(cloudflare, name)) {
      // 守るプロジェクトは、反映の仕組みが書き換えない。書いても動かない項目は、受け付けない。
      const writes =
        Object.keys(project.tokens).length > 0 ||
        Object.values(project.workers).some(
          (worker) =>
            worker.build || Object.keys(worker.view).length > 0 || Object.values(worker.secrets).some((generation) => generation !== 1),
        );
      if (writes) errors.push(`${path}: 守るプロジェクトには、build、view、tokens と、1 より大きい世代番号を書けない`);
      continue;
    }
    if (account.build_token === undefined && Object.values(project.workers).some((worker) => worker.build)) {
      errors.push(`${path}: build を書くには、${ACCOUNT_PATH} の build_token が要る`);
    }
    if (name.startsWith(RESERVED_PREFIX)) {
      errors.push(`${path}: 「${RESERVED_PREFIX}」で始まる名前は、このリポジトリの Worker のために取ってある`);
    }
    for (const kind of KINDS) {
      const limit = account.project_limits[name]?.[kind] ?? account.limits[kind];
      const count = namesOf(project, kind).length;
      if (count > limit) errors.push(`${path}: ${KIND_LABELS[kind]} の数が、上限を超えている（${count}。上限は ${limit}）`);
    }
  }
  for (const name of [...account.protected, ...Object.keys(account.project_limits)]) {
    if (!Object.hasOwn(projects, name)) errors.push(`${ACCOUNT_PATH}: プロジェクト「${name}」がない`);
  }

  const index = resourceIndex(cloudflare);
  const attach = [
    ...Object.entries(hosts.hostnames).map(([hostname, worker]) => [hostname, hostname, worker]),
    ...Object.entries(hosts.routes).map(([pattern, worker]) => [pattern, ROUTE.exec(pattern)[1], worker]),
  ];
  for (const [label, hostname, worker] of attach) {
    const problem = hostnameProblem(hostname, account.zones, mailSubdomains);
    if (problem) errors.push(`${HOSTNAMES_PATH}: 「${label}」は、${problem}`);
    const project = index.get(`workers/${worker}`);
    if (project === undefined) errors.push(`${HOSTNAMES_PATH}: 「${label}」の Worker「${worker}」は、定義にない`);
    else if (isProtected(cloudflare, project)) {
      errors.push(`${HOSTNAMES_PATH}: 「${label}」の Worker「${worker}」は、守るプロジェクトのものである。wrangler.jsonc で決める`);
    }
  }
  checkDnsRecords(
    {
      records: dns?.records ?? [],
      knownRecords: account.known_records ?? [],
      zones: account.zones,
      mailSubdomains,
      hosts: attach.map(([label, name]) => ({ label, name })),
    },
    ACCOUNT_PATH,
    errors,
  );
  return cloudflare;
}
