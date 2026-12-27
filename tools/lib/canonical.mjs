// 定義ファイルの決まった整形。
// 字下げは空白2つ、キーは名前の順。同じ内容なら、いつも同じ文字列になる。

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

export function canonical(value) {
  return JSON.stringify(sortKeys(value), null, 2) + "\n";
}

// 文字列を JSON として読み、決まった整形と同じかどうかを確かめる。
// 同じキーを2回書いた JSON は、読んで書き直すと元の文字列と変わるので、ここで見つかる。
export function parseCanonical(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { error: `JSON として読めない: ${error.message}` };
  }
  if (canonical(value) !== text) {
    return { error: "整形が決まりと違う。node tools/format.mjs で直せる" };
  }
  return { value };
}
