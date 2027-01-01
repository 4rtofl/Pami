import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMANDS, SETUP_PROMPT, createBot, requestMessage, settingsLines, setupMessage } from "../src/bot.mjs";
import { verifyDiscordSignature } from "../src/discord.mjs";
import { APPLICATION_ID, BOT_TOKEN, FakeDiscord } from "./fake-discord.mjs";
import { guarded, keyFor } from "./keys.mjs";

const hex = (bytes) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const KEYS = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const PUBLIC_KEY = hex(await crypto.subtle.exportKey("raw", KEYS.publicKey));
const GOOD = "correct-horse-battery-staple-42";
const ISSUED = "issued-random-password-for-the-admin-inbox1";
// GitHub の ID 1（alice）と 2（bob）だけが、対応表にいる。
const MEMBERS = JSON.stringify({ 1: "111", 2: "222" });
// にせのメールサーバーの名前。
const SERVER = "sv00000.mail.example";

// Discord の署名を付けた通知を作る。
async function signed(interaction, { timestamp = "1700000000", tamper = false } = {}) {
  const body = JSON.stringify(interaction);
  const signature = hex(await crypto.subtle.sign({ name: "Ed25519" }, KEYS.privateKey, new TextEncoder().encode(timestamp + body)));
  return new Request("https://bot.example/interactions", {
    method: "POST",
    headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp },
    body: tamper ? body.replace("pami", "pamj") : body,
  });
}

// にせの Discord と、にせの登録用の Worker をつないだ PamiBot を作る。
function setup({ pending = {}, serverName, cloudflare, overdue = false } = {}) {
  const discord = new FakeDiscord();
  const calls = [];
  const register = guarded(keyFor("pami-bot", "pami-mail-register"), {
    pending: async (githubId) => {
      calls.push(["pending", githubId]);
      return pending[githubId] ?? [];
    },
    submitPassword: async (githubId, password) => {
      calls.push(["submit", githubId, password]);
      return { ok: true, inbox: "bob" };
    },
    issueAdmin: async (githubId) => {
      calls.push(["issue", githubId]);
      return { ok: true, password: ISSUED, expiresAt: 1_700_000_900_000 };
    },
    adminOverdue: async () => overdue,
  });
  const env = {
    DISCORD_PUBLIC_KEY: PUBLIC_KEY,
    DISCORD_APPLICATION_ID: APPLICATION_ID,
    DISCORD_BOT_TOKEN: BOT_TOKEN,
    MEMBER_DISCORD_IDS: MEMBERS,
    REGISTER: register,
    KEY_TO_PAMI_MAIL_REGISTER: keyFor("pami-bot", "pami-mail-register"),
    KEY_TO_PAMI_CF_WORKERS: keyFor("pami-bot", "pami-cf-workers"),
    ...(cloudflare ? { CLOUDFLARE: guarded(keyFor("pami-bot", "pami-cf-workers"), cloudflare(calls)) } : {}),
    ...(serverName === undefined ? {} : { MAIL_SERVER_NAME: serverName }),
  };
  const waiting = [];
  const ctx = { waitUntil: (promise) => waiting.push(promise) };
  const bot = createBot({ fetch: discord.fetch });
  const send = async (interaction, options) => {
    const response = await bot.fetch(await signed(interaction, options), env, ctx);
    await Promise.all(waiting);
    return { status: response.status, body: response.status === 200 ? await response.json() : null };
  };
  return { discord, register, calls, env, bot, send };
}
const setRequest = { inbox: "bob", kind: "set", generation: 1, expiresAt: 1_700_086_400_000 };
const issueRequest = { inbox: "admin", kind: "issue", generation: 1, expiresAt: 1_700_086_400_000 };
const inGuild = (id, rest) => ({ token: "tok", member: { user: { id } }, ...rest });
const inDm = (id, rest) => ({ token: "tok", user: { id }, ...rest });
const command = { type: 2, data: { name: "pami" } };
const setupCommand = { type: 2, data: { name: "emailsetup" } };
const click = (customId) => ({ type: 3, data: { custom_id: customId } });
const submit = (value) => ({
  type: 5,
  data: { custom_id: "pami:password", components: [{ type: 18, component: { type: 4, custom_id: "password", value } }] },
});

test("署名: 正しい署名だけを通す", async () => {
  const body = "{}";
  const sign = hex(await crypto.subtle.sign({ name: "Ed25519" }, KEYS.privateKey, new TextEncoder().encode(`10${body}`)));
  assert.equal(await verifyDiscordSignature(PUBLIC_KEY, sign, "10", body), true);
  assert.equal(await verifyDiscordSignature(PUBLIC_KEY, sign, "11", body), false);
  assert.equal(await verifyDiscordSignature(PUBLIC_KEY, sign, "10", "{ }"), false);
  assert.equal(await verifyDiscordSignature(PUBLIC_KEY, "zz", "10", body), false);
  assert.equal(await verifyDiscordSignature(PUBLIC_KEY, null, "10", body), false);
  assert.equal(await verifyDiscordSignature(undefined, sign, "10", body), false);
});

test("通知: 署名が違えば 401 を返し、何もしない", async () => {
  const context = setup({ pending: { 2: [setRequest] } });
  assert.equal((await context.send(inGuild("222", command), { tamper: true })).status, 401);
  const unsigned = new Request("https://bot.example/interactions", { method: "POST", body: JSON.stringify(inGuild("222", command)) });
  assert.equal((await context.bot.fetch(unsigned, context.env, { waitUntil() {} })).status, 401);
  delete context.env.DISCORD_PUBLIC_KEY;
  assert.equal((await context.send(inGuild("222", command))).status, 401);
  assert.deepEqual(context.calls, []);
});

test("通知: 決まった入り口以外は 404 を返す", async () => {
  const { bot, env } = setup();
  assert.equal((await bot.fetch(new Request("https://bot.example/"), env, {})).status, 404);
  assert.equal((await bot.fetch(new Request("https://bot.example/interactions"), env, {})).status, 404);
});

test("通知: Discord の確認（PING）に答える", async () => {
  const { send } = setup();
  assert.deepEqual(await send({ type: 1 }), { status: 200, body: { type: 1 } });
});

test("対応表にいない人には、何も見せない", async () => {
  const context = setup({ pending: { 2: [setRequest] } });
  for (const interaction of [inGuild("999", command), inDm("999", click("pami:set")), inDm("999", submit(GOOD)), { type: 2, data: { name: "pami" } }]) {
    const { body } = await context.send(interaction);
    assert.equal(body.type, 4);
    assert.equal(body.data.flags, 64);
    assert.ok(body.data.content.includes("登録されていない"));
  }
  assert.deepEqual(context.calls, []);
});

test("コマンド: 自分の申請を、本人にだけ見える返事で表示する", async () => {
  const context = setup({ pending: { 2: [setRequest], 1: [issueRequest] } });
  const bob = (await context.send(inGuild("222", command))).body;
  assert.equal(bob.type, 4);
  assert.equal(bob.data.flags, 64);
  assert.ok(bob.data.content.includes("bob の受信箱のパスワードの変更"));
  assert.deepEqual(bob.data.components[0].components.map((button) => button.custom_id), ["pami:set"]);

  // DM の中でも使える。
  const alice = (await context.send(inDm("111", command))).body;
  assert.equal(alice.data.flags, 64);
  assert.deepEqual(alice.data.components[0].components.map((button) => button.custom_id), ["pami:issue"]);
  assert.deepEqual(context.calls, [["pending", 2], ["pending", 1]]);
});

test("コマンド: 申請がなければ、ないと答える", async () => {
  const { send } = setup();
  const { body } = await send(inGuild("222", command));
  assert.equal(body.data.flags, 64);
  assert.ok(body.data.content.includes("ありません"));
  assert.equal(body.data.components, undefined);
});

test("入力: ボタンを押すと、入力の画面を開く。申請がなければ開かない", async () => {
  const context = setup({ pending: { 2: [setRequest] } });
  const { body } = await context.send(inDm("222", click("pami:set")));
  assert.equal(body.type, 9);
  const label = body.data.components[0];
  assert.equal(label.type, 18);
  assert.deepEqual([label.component.type, label.component.min_length, label.component.max_length], [4, 16, 45]);

  // admin の発行の申請しかない人は、入力の画面を開けない。
  const other = setup({ pending: { 1: [issueRequest] } });
  const refused = (await other.send(inDm("111", click("pami:set")))).body;
  assert.equal(refused.type, 4);
  assert.equal(refused.data.flags, 64);
});

test("入力: 送られたパスワードを、登録用の Worker に渡し、結果を本人にだけ見せる", async () => {
  const context = setup({ pending: { 2: [setRequest] } });
  const { body } = await context.send(inDm("222", submit(GOOD)));
  assert.deepEqual(body, { type: 5, data: { flags: 64 } });
  assert.deepEqual(context.calls, [["submit", 2, GOOD]]);
  assert.deepEqual(context.discord.edits, [{ token: "tok", message: { content: "bob の受信箱のパスワードを設定しました。" } }]);
  assert.ok(!JSON.stringify(context.discord.edits).includes(GOOD), "入力された値を、Discord に送り返さない");
});

test("入力: 登録用の Worker が断ったら、理由を見せる。値は見せない", async () => {
  const context = setup();
  context.register.submitPassword = async () => ({ ok: false, reason: "受け付けている申請がない" });
  await context.send(inDm("222", submit(GOOD)));
  assert.equal(context.discord.edits[0].message.content, "設定できませんでした。受け付けている申請がない");

  context.register.submitPassword = async () => {
    throw new Error("down");
  };
  await context.send(inDm("222", submit(GOOD)));
  assert.ok(context.discord.edits[1].message.content.includes("処理に失敗しました"));
  assert.ok(!JSON.stringify(context.discord.edits).includes(GOOD));
});

test("発行: admin のパスワードを、本人にだけ見える返事で見せる。DM には送らない", async () => {
  const context = setup({ pending: { 1: [issueRequest] } });
  const { body } = await context.send(inGuild("111", click("pami:issue")));
  assert.deepEqual(body, { type: 5, data: { flags: 64 } }, "本人にだけ見える返事として始める");
  assert.deepEqual(context.calls, [["issue", 1]]);
  assert.equal(context.discord.edits.length, 1);
  assert.ok(context.discord.edits[0].message.content.includes(ISSUED));
  assert.ok(context.discord.edits[0].message.content.includes("<t:1700000900:t>"));
  assert.deepEqual(context.discord.dms, []);
});

test("発行: 登録用の Worker が断ったら、パスワードを見せない", async () => {
  const context = setup();
  context.register.issueAdmin = async () => ({ ok: false, reason: "受け付けている申請がない" });
  await context.send(inGuild("222", click("pami:issue")));
  assert.equal(context.discord.edits[0].message.content, "発行できませんでした。受け付けている申請がない");
});

test("知らない操作は、断る", async () => {
  const context = setup();
  for (const interaction of [inDm("222", click("other")), inDm("222", { type: 2, data: { name: "other" } }), inDm("222", { type: 4 })]) {
    assert.ok((await context.send(interaction)).body.data.content.includes("使えません"));
  }
  assert.deepEqual(context.calls, []);
});

test("知らせ: 申請を確かめてから、申請者に DM を送る", async () => {
  const context = setup({ pending: { 2: [setRequest] } });
  assert.equal(await context.bot.handle({ type: "request", githubId: 2 }, context.env), false);
  assert.equal(context.discord.dms.length, 1);
  assert.equal(context.discord.dms[0].userId, "222");
  assert.deepEqual(context.discord.dms[0].message, requestMessage([setRequest]));

  // 申請がないのに届いた合図では、DM を送らない。
  await context.bot.handle({ type: "request", githubId: 1 }, context.env);
  // 対応表にいない人と、形の違う合図も同じ。
  await context.bot.handle({ type: "request", githubId: 3 }, context.env);
  await context.bot.handle({ type: "request", githubId: "2" }, context.env);
  await context.bot.handle({ type: "unknown" }, context.env);
  await context.bot.handle(null, context.env);
  assert.equal(context.discord.dms.length, 1);
});

test("知らせ: DM を受け取らない設定のメンバーには、やり直さない。ほかの失敗は、やり直す", async () => {
  const context = setup({ pending: { 2: [setRequest] } });
  for (const code of [50007, 50278]) {
    context.discord.refuse.set("222", code);
    assert.equal(await context.bot.handle({ type: "request", githubId: 2 }, context.env), false);
  }
  context.discord.refuse.clear();
  context.discord.down = true;
  await assert.rejects(context.bot.handle({ type: "request", githubId: 2 }, context.env), /DM の準備に失敗した（状態 500）/);
});

test("知らせ: 失効できないことを、対応表の全員に DM で知らせる。文面は決まったものだけ", async () => {
  const context = setup({ overdue: true });
  context.discord.refuse.set("111", 50007);
  await context.bot.handle({ type: "alert", kind: "admin-expire", text: "任意の文面" }, context.env);
  assert.deepEqual(context.discord.dms.map((dm) => dm.userId), ["222"]);
  assert.ok(context.discord.dms[0].message.content.includes("20 分たっても"));
  assert.ok(!JSON.stringify(context.discord.dms).includes("任意の文面"));
  await context.bot.handle({ type: "alert", kind: "toString" }, context.env);
  assert.equal(context.discord.dms.length, 1);
});

test("知らせ: 失効が遅れていないのに届いた合図では、誰にも知らせない", async () => {
  const context = setup();
  assert.equal(await context.bot.handle({ type: "alert", kind: "admin-expire" }, context.env), false);
  assert.deepEqual(context.discord.dms, []);
});

test("準備: コマンドを登録する。鍵がなければ、何もしない", async () => {
  const context = setup();
  await context.bot.handle({ type: "setup" }, context.env);
  assert.deepEqual(context.discord.commands, COMMANDS);
  assert.deepEqual(COMMANDS[0].contexts, [0, 1], "サーバーの中と、PamiBot との DM で使える");

  const empty = setup({ pending: { 2: [setRequest] } });
  delete empty.env.DISCORD_BOT_TOKEN;
  assert.equal(await empty.bot.handle({ type: "request", githubId: 2 }, empty.env), false);
  assert.deepEqual(empty.discord.dms, []);
});

test("対応表が壊れていたら、誰も使えない", async () => {
  const context = setup({ pending: { 2: [setRequest] } });
  context.env.MEMBER_DISCORD_IDS = "{";
  assert.ok((await context.send(inGuild("222", command))).body.data.content.includes("登録されていない"));
  context.env.MEMBER_DISCORD_IDS = JSON.stringify({ 2: 222, abc: "111" });
  assert.ok((await context.send(inGuild("222", command))).body.data.content.includes("登録されていない"));
});

test("手順: /emailsetup で、パスワードを設定する手順と、メールアプリに設定する値を、本人に DM で送る", async () => {
  const context = setup({ serverName: SERVER });
  const { body } = await context.send(inGuild("222", setupCommand));
  assert.deepEqual(body, { type: 5, data: { flags: 64 } });
  assert.deepEqual(context.discord.dms, [{ userId: "222", message: setupMessage(SERVER) }]);
  assert.deepEqual(context.discord.edits, [{ token: "tok", message: { content: "手順を、DM で送りました。" } }]);
  // 申請は調べない。値も扱わない。
  assert.deepEqual(context.calls, []);

  const content = context.discord.dms[0].message.content;
  for (const part of ["16 文字以上 45 文字以内", "24 時間", "`/pami`"]) assert.ok(content.includes(part), part);
  // Agent に貼り付ける文は、コードブロックに入れて、そのまま写せるようにする。
  assert.ok(content.includes(`\n\`\`\`\n${SETUP_PROMPT}\n\`\`\`\n`));
  assert.ok(!SETUP_PROMPT.includes("`"), "コードブロックの中に、バッククォートを書かない");
  for (const part of ["4rtofl/Pami", "gh api user --jq .login", "mail/members/<ユーザー名>.json", "password_generation", "Pami の検査", "noreply"]) {
    assert.ok(SETUP_PROMPT.includes(part), part);
  }
  for (const line of settingsLines(SERVER)) assert.ok(content.includes(line), line);
  assert.ok(content.includes(`\`${SERVER}\`、ポート 993、SSL/TLS`));
  assert.ok(content.includes(`\`${SERVER}\`、ポート 465、SSL/TLS、認証あり`));
  assert.ok(content.length <= 2000, "Discord の 1 通の上限に収まる");

  // DM の中でも使える。
  await context.send(inDm("111", setupCommand));
  assert.equal(context.discord.dms[1].userId, "111");
});

test("手順: 対応表にいない人には、送らない", async () => {
  const context = setup({ serverName: SERVER });
  const { body } = await context.send(inGuild("999", setupCommand));
  assert.ok(body.data.content.includes("登録されていない"));
  assert.deepEqual(context.discord.dms, []);
  assert.deepEqual(context.discord.edits, []);
});

test("手順: DM を受け取らない設定のメンバーには、本人にだけ見える返事で見せる。ほかの失敗は、失敗と伝える", async () => {
  const context = setup({ serverName: SERVER });
  context.discord.refuse.set("222", 50007);
  const { body } = await context.send(inGuild("222", setupCommand));
  assert.deepEqual(body, { type: 5, data: { flags: 64 } });
  assert.deepEqual(context.discord.dms, []);
  const content = context.discord.edits[0].message.content;
  assert.ok(content.startsWith("DM を送れなかったので、ここに表示します。"));
  assert.ok(content.includes(setupMessage(SERVER).content));

  context.discord.refuse.set("111", 50013);
  await context.send(inGuild("111", setupCommand));
  assert.ok(context.discord.edits[1].message.content.includes("処理に失敗しました"));
  assert.ok(!context.discord.edits[1].message.content.includes(SERVER));
});

test("手順: サーバーの名前がないか、ホスト名でなければ、手順だけを送る", async () => {
  for (const value of [undefined, "", "not a host", "mail.example`\n@everyone", "https://mail.example/", "localhost"]) {
    const context = setup({ serverName: value });
    await context.send(inGuild("222", setupCommand));
    assert.deepEqual(context.discord.dms[0].message, setupMessage(null), String(value));
    assert.ok(!context.discord.dms[0].message.content.includes("メールアプリに設定する値"));
  }
  // 前後の空白と、大文字は、直して使う。
  const context = setup({ serverName: " SV00000.Mail.Example\n" });
  await context.send(inGuild("222", setupCommand));
  assert.deepEqual(context.discord.dms[0].message, setupMessage(SERVER));
});

test("設定: パスワードを設定した返事に、アドレスを入れた設定を足す。値は見せない", async () => {
  const context = setup({ serverName: SERVER, pending: { 2: [setRequest] } });
  await context.send(inDm("222", submit(GOOD)));
  const content = context.discord.edits[0].message.content;
  assert.ok(content.startsWith("bob の受信箱のパスワードを設定しました。"));
  for (const line of settingsLines(SERVER, "bob@4rtofl.org")) assert.ok(content.includes(line), line);
  assert.ok(content.includes("ユーザー名: `bob@4rtofl.org`"));
  assert.ok(!content.includes(GOOD));

  // 設定できなかったときは、足さない。
  context.register.submitPassword = async () => ({ ok: false, reason: "受け付けている申請がない" });
  await context.send(inDm("222", submit(GOOD)));
  assert.equal(context.discord.edits[1].message.content, "設定できませんでした。受け付けている申請がない");
});

test("設定: /pami の返事、申請の DM、admin のパスワードの返事には、足さない", async () => {
  const context = setup({ serverName: SERVER, pending: { 2: [setRequest], 1: [issueRequest] } });
  const some = (await context.send(inGuild("222", command))).body;
  assert.equal(some.data.content, requestMessage([setRequest]).content);
  const none = (await setup({ serverName: SERVER }).send(inGuild("222", command))).body;
  assert.equal(none.data.content, "受け付けている申請は、ありません。");

  await context.bot.handle({ type: "request", githubId: 2 }, context.env);
  assert.deepEqual(context.discord.dms[0].message, requestMessage([setRequest]));
  await context.send(inDm("111", click("pami:issue")));
  assert.ok(!JSON.stringify([some, context.discord.dms, context.discord.edits]).includes(SERVER));
});

// にせの、Worker を書く Worker。
const VALUE = "secret-value-line-1\nsecret-value-line-2";
const TOKEN = "view-token-value";
const secretRequest = { id: "r1", kind: "secret", worker: "foo", secret: "API_KEY", expiresAt: 1_700_086_400_000 };
const viewRequest = { id: "r2", kind: "view", worker: "foo", expiresAt: 1_700_086_400_000 };
const cloudflareWith = (requests, change = {}) => (calls) => ({
  pending: async (githubId) => (githubId === 2 ? requests : []),
  submitSecret: async (...args) => (calls.push(["secret", ...args]), { ok: true, worker: "foo", secret: "API_KEY" }),
  issueView: async (...args) => (calls.push(["view", ...args]), { ok: true, worker: "foo", value: TOKEN, expiresAt: 1_700_086_400_000, leftover: false }),
  ...change,
});
const submitValue = (id, value) => ({
  type: 5,
  data: { custom_id: `pami:cf-value:${id}`, components: [{ type: 18, component: { type: 4, custom_id: "value", value } }] },
});

test("Cloudflare: /pami に、メールの申請と並べて出す", async () => {
  const { send } = setup({ pending: { 2: [setRequest] }, cloudflare: cloudflareWith([secretRequest, viewRequest]) });
  const { body } = await send(inGuild("222", command));
  assert.equal(body.data.flags, 64);
  assert.ok(body.data.content.includes("Worker `foo` のシークレット `API_KEY` の入力"));
  assert.ok(body.data.content.includes("Worker `foo` の閲覧用のトークンの発行"));
  assert.deepEqual(body.data.components[0].components.map((button) => button.custom_id), ["pami:set", "pami:cf-secret:r1", "pami:cf-view:r2"]);
});

test("Cloudflare: 読めなくても、メールの申請は使える", async () => {
  const cloudflare = cloudflareWith([], { pending: async () => { throw new Error("down"); } });
  const withMail = await setup({ pending: { 2: [setRequest] }, cloudflare }).send(inGuild("222", command));
  assert.equal(withMail.body.data.components[0].components[0].custom_id, "pami:set");
  assert.ok(withMail.body.data.content.includes("Cloudflare の申請は、読めませんでした"));
  const alone = await setup({ cloudflare }).send(inGuild("222", command));
  assert.ok(alone.body.data.content.includes("読めませんでした"));
});

test("Cloudflare: 申請が多いときも、Discord の上限に収める", () => {
  const long = Array.from({ length: 13 }, (_, i) => ({ ...secretRequest, id: crypto.randomUUID(), worker: "w".repeat(63), secret: `S${i}_${"X".repeat(200)}` }));
  const message = requestMessage([setRequest, issueRequest], long);
  assert.ok(message.content.length <= 2000, String(message.content.length));
  assert.ok(message.content.includes("ほかに 3 件"));
  assert.equal(message.components.flatMap((row) => row.components).length, 12);
  for (const row of message.components) {
    assert.ok(row.components.length <= 5);
    for (const button of row.components) assert.ok(button.label.length <= 80 && button.custom_id.length <= 100);
  }
});

test("Cloudflare: シークレットの入力の画面は、複数行で、4000 文字まで", async () => {
  const { send } = setup({ cloudflare: cloudflareWith([{ ...secretRequest, worker: "w".repeat(63), secret: "S".repeat(200) }]) });
  const { body } = await send(inDm("222", click("pami:cf-secret:r1")));
  assert.equal(body.type, 9);
  assert.equal(body.data.custom_id, "pami:cf-value:r1");
  const [field] = body.data.components;
  assert.deepEqual([field.component.style, field.component.max_length], [2, 4000]);
  assert.ok(field.description.length <= 100);
});

test("Cloudflare: 申請がなければ、入力の画面を開かない", async () => {
  const { send } = setup({ cloudflare: cloudflareWith([secretRequest]) });
  for (const [id, custom] of [["222", "pami:cf-secret:other"], ["111", "pami:cf-secret:r1"]]) {
    const { body } = await send(inDm(id, click(custom)));
    assert.equal(body.type, 4);
    assert.ok(body.data.content.includes("ありません"));
  }
});

test("Cloudflare: 入力された値を、そのまま渡す。返事には書かない", async () => {
  const { send, calls, discord } = setup({ cloudflare: cloudflareWith([secretRequest]) });
  const { body } = await send(inDm("222", submitValue("r1", VALUE)));
  assert.deepEqual(body, { type: 5, data: { flags: 64 } });
  assert.deepEqual(calls, [["secret", 2, "r1", VALUE]]);
  assert.ok(discord.edits[0].message.content.includes("登録しました"));
  assert.equal(JSON.stringify([discord.edits, discord.dms]).includes("secret-value"), false);
});

test("Cloudflare: 閲覧用のトークンは、本人にだけ見える返事で見せる。DM には書かない", async () => {
  const { send, calls, discord } = setup({ cloudflare: cloudflareWith([viewRequest]) });
  const { body } = await send(inDm("222", click("pami:cf-view:r2")));
  assert.deepEqual(body, { type: 5, data: { flags: 64 } });
  assert.deepEqual(calls, [["view", 2, "r2"]]);
  assert.ok(discord.edits[0].message.content.includes(TOKEN));
  assert.equal(discord.dms.length, 0);
});

test("Cloudflare: 断られたら、理由を見せる", async () => {
  const refuse = async () => ({ ok: false, reason: "だめ" });
  const { send, discord } = setup({ cloudflare: cloudflareWith([secretRequest, viewRequest], { submitSecret: refuse, issueView: refuse }) });
  await send(inDm("222", submitValue("r1", VALUE)));
  await send(inDm("222", click("pami:cf-view:r2")));
  assert.deepEqual(discord.edits.map((edit) => edit.message.content), ["登録できませんでした。だめ", "発行できませんでした。だめ"]);
});

test("Cloudflare: つないでいなければ、使えない", async () => {
  const { send } = setup();
  for (const interaction of [click("pami:cf-secret:r1"), click("pami:cf-view:r1"), submitValue("r1", VALUE)]) {
    assert.ok((await send(inDm("222", interaction))).body.data.content.includes("使えません"));
  }
});

test("Cloudflare: 知らせてきた側の申請だけを、DM で送る", async () => {
  const context = setup({ pending: { 2: [setRequest] }, cloudflare: cloudflareWith([secretRequest]) });
  assert.equal(await context.bot.handle({ type: "request", source: "cloudflare", githubId: 2 }, context.env), false);
  assert.equal(await context.bot.handle({ type: "request", githubId: 2 }, context.env), false);
  const ids = context.discord.dms.map((dm) => dm.message.components[0].components.map((button) => button.custom_id));
  assert.deepEqual(ids, [["pami:cf-secret:r1"], ["pami:set"]]);
  // 申請がなければ、送らない。
  assert.equal(await context.bot.handle({ type: "request", source: "cloudflare", githubId: 1 }, context.env), false);
  assert.equal(context.discord.dms.length, 2);
});
