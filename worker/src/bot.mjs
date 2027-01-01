// PamiBot。メンバーと、Discord で認証情報をやり取りする。
//
// - 外から届くのは、Discord の通知だけ。署名を確かめる。Discord には常時つながず、届いた通知に返事をする。
// - 申請の知らせは、登録用の Worker（メールは pami-mail-register、Cloudflare は pami-cf-workers）から、キューで届く。届いたら、申請者に DM を送る。
// - 値を各サービスに登録するのは、登録用の Worker である。PamiBot は、各サービスを操作する鍵を持たない。
// - 値は、渡し終えたら捨てる。ログにも、保存領域にも残さない。発行された値は、本人にだけ見える返事で見せる。
// - コマンド /emailsetup で、受信箱のパスワードを設定する手順と、メールアプリに設定する値を、本人に DM で送る。
//
// 決まりは docs/credentials.md にある。

import { MAIL_DOMAIN } from "../../tools/lib/config.mjs";
import { keyTo } from "./caller.mjs";
import { Discord, verifyDiscordSignature } from "./discord.mjs";
import { IMAP_PORT, SMTP_PORT, mailServerName } from "./mailserver.mjs";
import { MAX_SECRET } from "./cf-workers.mjs";
import { MAX_PASSWORD, MIN_PASSWORD, REQUEST_MS } from "./register.mjs";

export const COMMAND = "pami";
export const COMMAND_SETUP = "emailsetup";
// 本人にだけ見える返事にする目印。
const EPHEMERAL = 64;
const PONG = 1;
const MESSAGE = 4;
const DEFERRED = 5;
const MODAL = 9;
const BUTTON_SET = "pami:set";
const BUTTON_ISSUE = "pami:issue";
const MODAL_PASSWORD = "pami:password";
const INPUT_PASSWORD = "password";
// Cloudflare の申請のボタンと画面。後ろに、申請の番号を付ける。
const BUTTON_SECRET = "pami:cf-secret:";
const BUTTON_VIEW = "pami:cf-view:";
const MODAL_SECRET = "pami:cf-value:";
const INPUT_SECRET = "value";
// 1 通に載せる、Cloudflare の申請の数。
const MAX_CLOUDFLARE_REQUESTS = 10;
const BUTTONS_PER_ROW = 5;
// 登録するコマンド。サーバーの中と、PamiBot との DM で使える。
export const COMMANDS = [
  {
    name: COMMAND,
    type: 1,
    description: "受け付けている申請を表示する。返事は本人にだけ見える",
    integration_types: [0],
    contexts: [0, 1],
  },
  {
    name: COMMAND_SETUP,
    type: 1,
    description: "受信箱のパスワードを設定する手順を、DM で送る",
    integration_types: [0],
    contexts: [0, 1],
  },
];
const registerKey = (env) => keyTo(env, "pami-mail-register");
const cloudflareKey = (env) => keyTo(env, "pami-cf-workers");
// 全員に知らせる文面。キューからは、種類だけを選べる。
// 合図は信じない。isTrue で、本当に起きているかを、登録用の Worker に確かめてから知らせる。
const ALERTS = {
  "admin-expire": {
    content:
      "admin の受信箱のパスワードを、発行から 20 分たっても失効できていません。管理者が、エックスサーバーの管理画面でパスワードを変えてください。",
    isTrue: (env) => env.REGISTER.adminOverdue(registerKey(env)),
  },
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const reply = (content, extra = {}) => json({ type: MESSAGE, data: { content, flags: EPHEMERAL, ...extra } });
const unixTime = (ms) => Math.floor(ms / 1000);
// Discord の文字数の上限に収める。
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
// 画面に入力された値を取り出す。
const inputValue = (interaction, id) =>
  (interaction.data?.components ?? []).map((item) => item?.component).find((component) => component?.custom_id === id)?.value;

// 申請の一覧から、メッセージの文面とボタンを作る。
export function requestMessage(requests, cloudflare = []) {
  const lines = requests.map((request) =>
    request.kind === "issue"
      ? `- admin の受信箱のパスワードの発行（<t:${unixTime(request.expiresAt)}:R> まで）`
      : `- ${request.inbox} の受信箱のパスワードの変更（<t:${unixTime(request.expiresAt)}:R> まで）`,
  );
  const buttons = [];
  if (requests.some((request) => request.kind === "set")) {
    buttons.push({ type: 2, style: 1, label: "パスワードを入力する", custom_id: BUTTON_SET });
  }
  if (requests.some((request) => request.kind === "issue")) {
    buttons.push({ type: 2, style: 4, label: "admin のパスワードを発行する（15 分で失効）", custom_id: BUTTON_ISSUE });
  }
  for (const { id, kind, worker, secret, expiresAt } of cloudflare.slice(0, MAX_CLOUDFLARE_REQUESTS)) {
    const until = `（<t:${unixTime(expiresAt)}:R> まで）`;
    if (kind === "secret") {
      lines.push(`- Worker \`${worker}\` のシークレット \`${clip(secret, 60)}\` の入力${until}`);
      buttons.push({ type: 2, style: 1, label: clip(`${clip(worker, 30)} の ${secret} を入力する`, 80), custom_id: BUTTON_SECRET + id });
    } else {
      lines.push(`- Worker \`${worker}\` の閲覧用のトークンの発行${until}`);
      buttons.push({ type: 2, style: 4, label: clip(`${worker} の閲覧用のトークンを発行する`, 80), custom_id: BUTTON_VIEW + id });
    }
  }
  const rest = cloudflare.length - MAX_CLOUDFLARE_REQUESTS;
  if (rest > 0) lines.push(`ほかに ${rest} 件あります。ここにあるものを済ませてから、\`/${COMMAND}\` を実行します。`);
  const components = [];
  for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) {
    components.push({ type: 1, components: buttons.slice(i, i + BUTTONS_PER_ROW) });
  }
  return { content: ["受け付けている申請:", ...lines].join("\n"), components };
}

// メールアプリに設定する値の文面を作る。アドレスが分かっているときは、ユーザー名にそのアドレスを書く。
// 値は、docs/email.md の「メールアプリの設定」と同じである。
export function settingsLines(serverName, address = null) {
  return [
    "メールアプリに設定する値:",
    `- 受信のサーバー（IMAP）: \`${serverName}\`、ポート ${IMAP_PORT}、SSL/TLS`,
    `- 送信のサーバー（SMTP）: \`${serverName}\`、ポート ${SMTP_PORT}、SSL/TLS、認証あり`,
    address === null
      ? `- ユーザー名: 受信箱のアドレスの全体（\`@${MAIL_DOMAIN}\` まで）`
      : `- ユーザー名: \`${address}\``,
    "- パスワード: PamiBot で設定したもの",
  ];
}

// Agent（Claude Code など）に、そのまま貼り付けて使う依頼の文。リポジトリでの操作は、Agent が行う想定である。
// メンバーごとに書き換えるところを作らない。ユーザー名は、Agent が自分で調べる。
// Discord のコードブロックに入れるので、中にバッククォートを書かない。
export const SETUP_PROMPT = [
  "リポジトリ 4rtofl/Pami で、私の受信箱のパスワードの変更を申請してください。",
  "",
  "1. 私の GitHub のユーザー名を、gh api user --jq .login で調べる。",
  "2. main の最新から、新しいブランチを作る。",
  "3. mail/members/<ユーザー名>.json の password_generation を 1 増やす。ほかの行と、ほかのファイルは変えない。",
  "4. コミットして、Pull Request を出す。題は「<ユーザー名> の受信箱のパスワードの変更を申請」にする。コミットのメールアドレスは、GitHub の noreply のものを使う。",
  "5. チェック「Pami の検査」が成功したら、承認を待たずに、squash でマージする。失敗したら、マージせずに、内容を知らせる。",
].join("\n");

// 受信箱のパスワードを設定する手順の文面を作る。手順は、docs/email.md の「メンバーの受信箱のパスワード」と同じである。
// サーバーの名前が置かれていれば、メールアプリに設定する値を続ける。
export function setupMessage(serverName = null) {
  const lines = [
    "受信箱のパスワードを設定する手順:",
    "1. 次の文を、Agent（Claude Code など）に、そのまま貼り付けます。リポジトリでの操作は、Agent が行います。",
    "```",
    SETUP_PROMPT,
    "```",
    "2. マージされると、PamiBot から DM が届きます。「パスワードを入力する」を押して、新しいパスワードを入れます。",
    `3. パスワードは、${MIN_PASSWORD} 文字以上 ${MAX_PASSWORD} 文字以内の、半角の英数字と記号にします。パスワードマネージャーに保存します。`,
    "",
    `申請は、マージから ${REQUEST_MS / 3_600_000} 時間で無効になります。DM が届かないときは、\`/${COMMAND}\` を実行します。`,
    "最初の設定も、忘れたときの再設定も、同じ手順です。",
  ];
  if (serverName !== null) lines.push("", ...settingsLines(serverName));
  return { content: lines.join("\n") };
}

export function createBot(deps = {}) {
  const makeDiscord = (env) =>
    new Discord({ token: env.DISCORD_BOT_TOKEN, applicationId: env.DISCORD_APPLICATION_ID, fetchImpl: deps.fetch });

  // GitHub のアカウントの ID と、Discord のユーザー ID の対応表。シークレットに、JSON で置く。
  function memberMap(env) {
    try {
      const parsed = JSON.parse(env.MEMBER_DISCORD_IDS ?? "{}");
      const pairs = Object.entries(parsed).filter(
        ([githubId, discordId]) => /^\d+$/.test(githubId) && typeof discordId === "string" && /^\d+$/.test(discordId),
      );
      return pairs.map(([githubId, discordId]) => ({ githubId: Number(githubId), discordId }));
    } catch {
      console.error("members: 対応表を読めない");
      return [];
    }
  }
  const discordIdOf = (env, githubId) => memberMap(env).find((member) => member.githubId === githubId)?.discordId ?? null;
  const githubIdOf = (env, discordId) => memberMap(env).find((member) => member.discordId === discordId)?.githubId ?? null;

  // Cloudflare の申請の一覧。つないでいなければ、ないものとして扱う。
  const cloudflarePending = async (env, githubId) => (env.CLOUDFLARE ? env.CLOUDFLARE.pending(githubId, cloudflareKey(env)) : []);

  // 文面のあとに、メールアプリに設定する値を足す。サーバーの名前が置かれていなければ、足さない。
  function withSettings(env, content, address = null) {
    const serverName = mailServerName(env);
    if (serverName === null) {
      console.error("settings: メールサーバーの名前が置かれていない");
      return content;
    }
    return [content, "", ...settingsLines(serverName, address)].join("\n");
  }

  // 3 秒以内に「処理中」と返し、結果はあとから書く。登録に時間がかかることがあるため。
  function later(env, ctx, interaction, work) {
    const finish = async () => {
      let content;
      try {
        content = await work();
      } catch (error) {
        // ログには、誤りの文面だけを書く。文面には、値も ID も入れていない。
        console.error(`interaction: ${error.message}`);
        content = "処理に失敗しました。時間を置いて、もう一度試してください。";
      }
      try {
        await makeDiscord(env).editOriginal(interaction.token, { content });
      } catch (error) {
        console.error(`interaction: ${error.message}`);
      }
    };
    ctx.waitUntil(finish());
    return json({ type: DEFERRED, data: { flags: EPHEMERAL } });
  }

  async function interact(interaction, env, ctx) {
    if (interaction.type === 1) return json({ type: PONG });

    // サーバーの中では member.user、DM では user に、操作した人が入る。
    const discordId = interaction.member?.user?.id ?? interaction.user?.id;
    const githubId = typeof discordId === "string" ? githubIdOf(env, discordId) : null;
    if (githubId === null) return reply("メンバーとして登録されていないので、使えません。");

    if (interaction.type === 2 && interaction.data?.name === COMMAND) {
      const [requests, cloudflare] = await Promise.all([
        env.REGISTER.pending(githubId, registerKey(env)),
        // Cloudflare の側が失敗しても、メールの申請は使えるようにする。
        cloudflarePending(env, githubId).catch((error) => {
          console.error(`cloudflare: ${error.message}`);
          return null;
        }),
      ]);
      const missing = cloudflare === null ? "Cloudflare の申請は、読めませんでした。時間を置いて、もう一度試してください。" : null;
      if (requests.length === 0 && !cloudflare?.length) return reply(missing ?? "受け付けている申請は、ありません。");
      const message = requestMessage(requests, cloudflare ?? []);
      if (missing) message.content += `\n${missing}`;
      return reply(undefined, message);
    }

    if (interaction.type === 2 && interaction.data?.name === COMMAND_SETUP) {
      return later(env, ctx, interaction, async () => {
        const serverName = mailServerName(env);
        if (serverName === null) console.error("settings: メールサーバーの名前が置かれていない");
        const message = setupMessage(serverName);
        try {
          await makeDiscord(env).sendDm(discordId, message);
        } catch (error) {
          // DM を受け取らない設定のメンバーには、送れない。本人にだけ見える返事で、同じ内容を見せる。
          if (!error.cannotDm) throw error;
          return ["DM を送れなかったので、ここに表示します。", "", message.content].join("\n");
        }
        return "手順を、DM で送りました。";
      });
    }

    if (interaction.type === 3 && interaction.data?.custom_id === BUTTON_SET) {
      const requests = await env.REGISTER.pending(githubId, registerKey(env));
      if (!requests.some((request) => request.kind === "set")) {
        return reply("受け付けている申請が、ありません。使ったあとか、期限が切れています。");
      }
      return json({
        type: MODAL,
        data: {
          custom_id: MODAL_PASSWORD,
          title: "受信箱のパスワード",
          components: [
            {
              type: 18,
              label: "新しいパスワード",
              description: `${MIN_PASSWORD} 文字以上 ${MAX_PASSWORD} 文字以内の、半角の英数字と記号。入力した文字は伏せられない`,
              component: {
                type: 4,
                custom_id: INPUT_PASSWORD,
                style: 1,
                min_length: MIN_PASSWORD,
                max_length: MAX_PASSWORD,
                required: true,
              },
            },
          ],
        },
      });
    }

    if (interaction.type === 3 && interaction.data?.custom_id === BUTTON_ISSUE) {
      return later(env, ctx, interaction, async () => {
        const result = await env.REGISTER.issueAdmin(githubId, registerKey(env));
        if (!result.ok) return `発行できませんでした。${result.reason}`;
        return [
          `admin の受信箱のパスワード: \`${result.password}\``,
          `<t:${unixTime(result.expiresAt)}:t> に失効します。この表示は、本人にだけ見えます。`,
        ].join("\n");
      });
    }

    if (interaction.type === 5 && interaction.data?.custom_id === MODAL_PASSWORD) {
      const password = inputValue(interaction, INPUT_PASSWORD);
      return later(env, ctx, interaction, async () => {
        const result = await env.REGISTER.submitPassword(githubId, password, registerKey(env));
        if (!result.ok) return `設定できませんでした。${result.reason}`;
        return withSettings(env, `${result.inbox} の受信箱のパスワードを設定しました。`, `${result.inbox}@${MAIL_DOMAIN}`);
      });
    }

    const customId = interaction.data?.custom_id;
    if (env.CLOUDFLARE && typeof customId === "string") {
      if (interaction.type === 3 && customId.startsWith(BUTTON_SECRET)) {
        const id = customId.slice(BUTTON_SECRET.length);
        const request = (await env.CLOUDFLARE.pending(githubId, cloudflareKey(env))).find((item) => item.id === id && item.kind === "secret");
        if (!request) return reply("受け付けている申請が、ありません。使ったあとか、期限が切れています。");
        return json({
          type: MODAL,
          data: {
            custom_id: MODAL_SECRET + id,
            title: "Worker のシークレット",
            components: [
              {
                type: 18,
                label: "値",
                description: `${clip(request.worker, 30)} の ${clip(request.secret, 40)}。入力した文字は伏せられない`,
                component: { type: 4, custom_id: INPUT_SECRET, style: 2, min_length: 1, max_length: MAX_SECRET, required: true },
              },
            ],
          },
        });
      }

      if (interaction.type === 5 && customId.startsWith(MODAL_SECRET)) {
        const id = customId.slice(MODAL_SECRET.length);
        const value = inputValue(interaction, INPUT_SECRET);
        return later(env, ctx, interaction, async () => {
          const result = await env.CLOUDFLARE.submitSecret(githubId, id, value, cloudflareKey(env));
          if (!result.ok) return `登録できませんでした。${result.reason}`;
          return `Worker \`${result.worker}\` のシークレット \`${result.secret}\` を登録しました。`;
        });
      }

      if (interaction.type === 3 && customId.startsWith(BUTTON_VIEW)) {
        const id = customId.slice(BUTTON_VIEW.length);
        return later(env, ctx, interaction, async () => {
          const result = await env.CLOUDFLARE.issueView(githubId, id, cloudflareKey(env));
          if (!result.ok) return `発行できませんでした。${result.reason}`;
          return [
            `Worker \`${result.worker}\` の閲覧用のトークン: \`${result.value}\``,
            `<t:${unixTime(result.expiresAt)}:D> に期限が切れます。この表示は、本人にだけ見えます。`,
            ...(result.leftover ? ["前のトークンを消せませんでした。時間を置いて、もう一度発行してください。"] : []),
          ].join("\n");
        });
      }
    }

    return reply("この操作は、使えません。");
  }

  return {
    // Discord からの通知を受ける。
    async fetch(request, env, ctx) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/interactions") {
        return new Response("not found", { status: 404 });
      }
      const body = await request.text();
      const valid = await verifyDiscordSignature(
        env.DISCORD_PUBLIC_KEY,
        request.headers.get("X-Signature-Ed25519"),
        request.headers.get("X-Signature-Timestamp"),
        body,
      );
      if (!valid) return new Response("bad signature", { status: 401 });
      let interaction;
      try {
        interaction = JSON.parse(body);
      } catch {
        return new Response("bad request", { status: 400 });
      }
      return interact(interaction, env, ctx);
    },

    // キューの合図を処理する。もう一度試すときは true を返す。
    async handle(job, env) {
      if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_APPLICATION_ID) {
        console.error("queue: Discord の鍵がまだ置かれていない");
        return false;
      }
      const discord = makeDiscord(env);

      if (job?.type === "setup") {
        await discord.putCommands(COMMANDS);
        return false;
      }

      if (job?.type === "request" && Number.isInteger(job.githubId)) {
        const discordId = discordIdOf(env, job.githubId);
        if (discordId === null) {
          console.error("queue: 対応表にないメンバーの申請");
          return false;
        }
        // 合図の中身は信じない。申請が本当にあるかを、登録用の Worker に確かめる。
        // 知らせてきた側の申請だけを送る。もう片方の申請を、二重に知らせないため。
        const cloudflare = job.source === "cloudflare";
        const requests = cloudflare ? await cloudflarePending(env, job.githubId) : await env.REGISTER.pending(job.githubId, registerKey(env));
        if (requests.length === 0) return false;
        try {
          await discord.sendDm(discordId, cloudflare ? requestMessage([], requests) : requestMessage(requests));
        } catch (error) {
          // DM を受け取らない設定のメンバーには、送れない。本人が、サーバーでコマンドを使う。
          // 送れなかったことは、ログに残す。誰に送れなかったかは、書かない。
          if (error.cannotDm) {
            console.error("queue: DM を受け取らない設定のメンバーに、送れなかった");
            return false;
          }
          throw error;
        }
        return false;
      }

      if (job?.type === "alert" && Object.hasOwn(ALERTS, job.kind)) {
        const { content, isTrue } = ALERTS[job.kind];
        if (!(await isTrue(env))) return false;
        let failed = false;
        for (const member of memberMap(env)) {
          try {
            await discord.sendDm(member.discordId, { content });
          } catch (error) {
            if (!error.cannotDm) failed = true;
          }
        }
        if (failed) console.error("queue: 知らせを送れなかったメンバーがいる");
        return false;
      }

      return false;
    },
  };
}
