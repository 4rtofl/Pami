// Worker どうしの呼び出しを確かめる鍵の、テスト用の値。

import assert from "node:assert/strict";

// 組ごとに違う、決まった値。
export const keyFor = (caller, callee) => `test-key ${caller} ${callee}`.padEnd(64, ".");

// にせの Worker の入り口。最後の引数に、その組の鍵が渡されていることを確かめてから、中身を呼ぶ。
export function guarded(key, methods) {
  return Object.fromEntries(
    Object.entries(methods).map(([name, method]) => [
      name,
      async (...args) => {
        assert.equal(args.pop(), key, `${name} に、鍵が渡されていない`);
        return method(...args);
      },
    ]),
  );
}
