// Worker どうしの呼び出しで、呼び出し元を確かめる。
//
// 同じアカウントの Worker は、どの Worker の入り口にも、どの Durable Object にも、バインディングを付けて直接呼べる。
// バインディングの props に書いた名前も、呼ぶ側が好きに決められる。そのため、呼ぶ側と呼ばれる側だけが知る鍵を、引数で渡して確かめる。
//
// - 鍵は、呼ぶ Worker と呼ばれる Worker の組ごとに、別の値にする。両方の Worker のシークレットに置く。
//   呼ぶ側は KEY_TO_<呼ばれる Worker>、呼ばれる側は KEY_FROM_<呼ぶ Worker>。
// - Durable Object のメソッドは、その Worker 自身だけが呼ぶ。その Worker だけが持つ KEY_SELF を渡す。
// - 鍵は、最後の引数にする。呼ばれる側が前のコードのままでも、余分な引数として無視されるためである。
// - 鍵の値は、ログにも、誤りの文面にも書かない。
//
// 決まりは docs/cloudflare.md の「呼び出し元の確認」にある。

// これより短い鍵は、置き間違いとして扱い、断る。
export const MIN_KEY = 32;

const nameOf = (worker) => worker.toUpperCase().replaceAll("-", "_");
const digest = async (text) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

// 呼ぶ側が渡す鍵。
export const keyTo = (env, worker) => env[`KEY_TO_${nameOf(worker)}`];

// どこまで一致したかが時間に出ないように、長さのそろったハッシュを、最後まで比べる。
async function matches(given, secret) {
  if (typeof secret !== "string" || secret.length < MIN_KEY || typeof given !== "string") return false;
  const [a, b] = await Promise.all([digest(given), digest(secret)]);
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i];
  return difference === 0;
}

async function requireKey(given, secrets) {
  const results = await Promise.all(secrets.map((secret) => matches(given, secret)));
  if (!results.includes(true)) throw new Error("呼び出し元を確かめられなかったので、受け付けなかった");
}

// callers のどれかの Worker から呼ばれたことを確かめる。鍵が置かれていなければ、断る。
export const requireCaller = (env, callers, key) => requireKey(key, callers.map((caller) => env[`KEY_FROM_${nameOf(caller)}`]));

// この Worker 自身から呼ばれたことを確かめる。Durable Object のメソッドで使う。
export const requireSelf = (env, key) => requireKey(key, [env.KEY_SELF]);
