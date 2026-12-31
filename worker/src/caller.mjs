// Service bindings で呼んだ Worker を確かめる。
//
// 同じアカウントの Worker は、どの Worker にも Service bindings を付けられる。強い鍵を持つ Worker の入り口を、
// ほかのプロジェクトの Worker から呼ばれないように、バインディングの props に書いた呼び出し元の名前を見る。
// props は、呼ばれる側の Worker をデプロイできる人しか付けられない（Cloudflare の文書の Context（ctx）の props）。

export function requireCaller(ctx, allowed) {
  if (!allowed.includes(ctx?.props?.caller)) throw new Error("呼び出し元を確かめられなかったので、受け付けなかった");
}
