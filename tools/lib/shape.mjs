// 定義ファイルの形を確かめる、共通の部品。

import { parseCanonical } from "./canonical.mjs";

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// ふつうのファイルだけを読む。中身が null のものは、シンボリックリンクなどの、ふつうのファイルではないもの。
export function readJson(files, path, errors) {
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

// 項目が、決めたものと同じであること。optional は、省ける項目。
export function checkKeys(value, keys, path, errors, optional = []) {
  if (!isPlainObject(value)) {
    errors.push(`${path}: オブジェクトではない`);
    return false;
  }
  const actual = Object.keys(value).sort();
  const missing = keys.filter((key) => !actual.includes(key));
  const unknown = actual.filter((key) => !keys.includes(key) && !optional.includes(key));
  if (missing.length === 0 && unknown.length === 0) return true;
  if (optional.length === 0) {
    errors.push(`${path}: 項目は ${[...keys].sort().join("、")} でなければならない（今は ${actual.join("、") || "なし"}）`);
    return false;
  }
  if (missing.length > 0) errors.push(`${path}: 項目 ${missing.sort().join("、")} がない`);
  if (unknown.length > 0) errors.push(`${path}: 項目 ${unknown.join("、")} は、決まっていない`);
  return false;
}

// 文字列の配列。名前の順に並び、重なりがないこと。valid は、1つずつの名前を確かめる関数。
export function checkSorted(value, path, errors, valid, rule) {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    errors.push(`${path}: 名前の配列ではない`);
    return false;
  }
  let ok = true;
  for (const name of value) {
    if (!valid(name)) {
      errors.push(`${path}: 名前「${name}」は使えない（${rule}）`);
      ok = false;
    }
  }
  const sorted = [...new Set(value)].sort();
  if (sorted.join("\n") !== value.join("\n")) {
    errors.push(`${path}: 名前の順に並べ、同じ名前を2回書かない`);
    ok = false;
  }
  return ok;
}
