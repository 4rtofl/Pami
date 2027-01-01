// メールの登録用の Worker（pami-mail-register）。
//
// - 受信箱のパスワードを扱う。失効、メンバーの受信箱のパスワードの設定、admin の受信箱のパスワードの発行。
// - 外からの接続は受けない。動くきっかけは、キュー（main に定義が入った合図）、PamiBot からの呼び出し、失効の予定の時刻。
// - 申請を受け付けたら、PamiBot にキューで知らせる。Discord の鍵は持たない。
// - パスワードの値は、保存しない。ログにも、チェックの結果にも、Issue にも書かない。
// - 申請は、main の定義の世代番号で受け付ける。処理した世代番号を覚えておき、増えた分だけを扱う。
//
// 決まりは docs/email.md の「認証とパスワード」と、docs/credentials.md にある。

import { MAIL_DOMAIN } from "../../tools/lib/config.mjs";
import { ADMIN, loadDefinitions } from "../../tools/lib/repo.mjs";
import { randomPassword } from "../../tools/lib/sync.mjs";
import { XserverClient } from "../../tools/lib/xserver.mjs";
import { keyTo } from "./caller.mjs";

// admin の受信箱のパスワードは、発行から 15 分で失効させる。
export const EXPIRE_MS = 15 * 60 * 1000;
// 発行から 20 分たっても失効できていなければ、人に知らせる。
export const NOTICE_MS = 20 * 60 * 1000;
// 受け付けた申請は、24 時間で無効にする。承認された申請が、いつまでも使える状態で残らないようにするため。
export const REQUEST_MS = 24 * 60 * 60 * 1000;
// 失効に失敗したときに、やり直すまでの時間。
export const RETRY_MS = 60 * 1000;
// メンバーが入力するパスワードの長さ。上限は、エックスサーバーの決まり。
export const MIN_PASSWORD = 16;
export const MAX_PASSWORD = 45;
// wrangler.jsonc の max_retries（2）に 1 を足した数。
const MAX_ATTEMPTS = 3;
const STATE = "state";
const ADMIN_PATH = "mail/admin.json";

// 覚えておくこと。パスワードの値は入れない。
// set / revoke: 受信箱ごとの、処理した世代番号
// pending:      受信箱ごとの、受け付けた申請 { kind, generation, githubId, at }
// issued:       admin の受信箱のパスワードを発行した時刻 { at, randomized, notified }
const emptyState = () => ({ set: {}, revoke: {}, pending: {}, issued: null });

// メンバーが入力したパスワードを確かめる。使えなければ、理由を返す。
export function passwordProblem(password) {
  if (typeof password !== "string") return "パスワードが文字列ではない";
  if (password.length < MIN_PASSWORD) return `短すぎる。${MIN_PASSWORD} 文字以上にする`;
  if (password.length > MAX_PASSWORD) return `長すぎる。${MAX_PASSWORD} 文字以内にする`;
  if (!/^[\x21-\x7e]+$/.test(password)) return "使えない文字がある。半角の英数字と記号だけにする";
  return null;
}

export function createRegistrar(deps = {}) {
  const makeXserver =
    deps.xserver ?? ((env) => new XserverClient({ apiKey: env.XSERVER_API_KEY, serverName: env.XSERVER_SERVER_NAME }));
  const now = deps.now ?? (() => Date.now());
  const address = (inbox) => `${inbox}@${MAIL_DOMAIN}`;

  const load = async (storage) => ({ ...emptyState(), ...((await storage.get(STATE)) ?? {}) });
  const save = (storage, state) => storage.put(STATE, state);
  // 古い申請を捨てる。捨てたものがあれば true。
  const dropExpired = (state) => {
    let changed = false;
    for (const [inbox, request] of Object.entries(state.pending)) {
      if (now() - request.at >= REQUEST_MS) {
        delete state.pending[inbox];
        changed = true;
      }
    }
    return changed;
  };
  // PamiBot に、キューで知らせる。知らせに失敗しても、処理は止めない。メンバーは、コマンドで申請を呼び出せる。
  const tell = async (env, body) => {
    try {
      await env.NOTICES?.send(body);
    } catch (error) {
      console.error(`notice: ${error.message}`);
    }
  };
  const report = (env, result) => env.PAMI.report(result, keyTo(env, "pami"));
  const notice = (lines) =>
    ["受信箱のパスワードの処理で、知らせることが見つかりました。", "", ...lines, ""].join("\n");

  return {
    // main の定義を読み、増えた世代番号の分だけ処理する。もう一度試すときは true を返す。
    async sync(storage, env, attempts = 1) {
      const { sha, files } = await env.PAMI.definitions(keyTo(env, "pami"));
      // 定義の誤りは、メールの反映の Worker が知らせる。ここでは、何もしない。
      const repo = loadDefinitions(new Map(files));
      if (repo.errors.length > 0) return false;
      const model = repo.model;
      const members = new Map(model.members.map((member) => [member.name, member.github_id]));
      const inboxes = [ADMIN, ...members.keys()];
      const state = await load(storage);
      const lines = [];
      const accepted = new Set();
      let failed = false;

      // メンバーでなくなった人の申請は、捨てる。
      for (const inbox of Object.keys(state.pending)) {
        if (!inboxes.includes(inbox)) delete state.pending[inbox];
      }
      dropExpired(state);

      for (const inbox of inboxes) {
        const revoked = model.mail.revocations[inbox] ?? 0;
        if (revoked > (state.revoke[inbox] ?? 0)) {
          if (!env.XSERVER_API_KEY || !env.XSERVER_SERVER_NAME) {
            lines.push(`- ${inbox} の受信箱のパスワードの失効: エックスサーバーの鍵がまだ置かれていないので、できなかった`);
            failed = true;
            continue;
          }
          try {
            await makeXserver(env).setPassword(address(inbox), randomPassword());
          } catch (error) {
            lines.push(`- ${inbox} の受信箱のパスワードの失効: 失敗した（${error.message}）`);
            failed = true;
            // 失効が済むまで、この受信箱の申請は受け付けない。あとから失効して、申請を消してしまわないため。
            continue;
          }
          state.revoke[inbox] = revoked;
          // 失効の前に受け付けた申請と、発行したパスワードは、使えなくする。
          delete state.pending[inbox];
          if (inbox === ADMIN && state.issued) {
            state.issued = null;
            await storage.deleteAlarm();
          }
          await save(storage, state);
          lines.push(`- ${inbox} の受信箱のパスワードを失効させた`);
        }

        const box = inbox === ADMIN ? model.mail.admin : model.mail.members[inbox];
        const generation = box?.password_generation ?? 0;
        if (generation <= (state.set[inbox] ?? 0)) continue;
        if (inbox === ADMIN) {
          // 申請者は、世代番号を増やした Pull Request を出した人。受付の Worker が、GitHub で調べる。
          const applicant = await env.PAMI.applicant({ path: ADMIN_PATH, generation }, keyTo(env, "pami"));
          if (applicant && [...members.values()].includes(applicant.githubId)) {
            state.pending[inbox] = { kind: "issue", generation, githubId: applicant.githubId, at: now() };
            accepted.add(applicant.githubId);
            lines.push("- admin の受信箱のパスワードの発行を受け付けた。申請者が、PamiBot で受け取る");
          } else {
            lines.push("- admin の受信箱のパスワードの発行: 申請者がメンバーだと確かめられなかったので、受け付けなかった");
          }
        } else {
          state.pending[inbox] = { kind: "set", generation, githubId: members.get(inbox), at: now() };
          accepted.add(members.get(inbox));
          lines.push(`- ${inbox} の受信箱のパスワードの変更を受け付けた。本人が、PamiBot で入力する`);
        }
        state.set[inbox] = generation;
        await save(storage, state);
      }
      await save(storage, state);

      // 受け付けた申請を、PamiBot に知らせる。知らせるのは、申請者の ID だけである。
      for (const githubId of accepted) await tell(env, { type: "request", githubId });

      if (lines.length === 0) return false;
      if (accepted.size > 0) lines.push("", "PamiBot から DM が届かないときは、Discord のサーバーで `/pami` を実行する。");
      const again = failed && attempts < MAX_ATTEMPTS;
      await report(env, {
        sha,
        check: {
          kind: "register",
          conclusion: failed ? "failure" : "success",
          title: failed ? "失敗がある" : "受け付けた",
          summary: ["受信箱のパスワードの申請:", "", ...lines].join("\n"),
        },
        // もう一度試すあいだは、Issue に書かない。
        issue: failed && !again ? notice(lines.filter((line) => line.includes("失敗した") || line.includes("できなかった"))) : undefined,
      });
      return again;
    },

    // そのメンバーが使える申請の一覧。PamiBot が呼ぶ。
    async pending(storage, _env, githubId) {
      const state = await load(storage);
      if (dropExpired(state)) await save(storage, state);
      return Object.entries(state.pending)
        .filter(([, request]) => request.githubId === githubId)
        .map(([inbox, request]) => ({
          inbox,
          kind: request.kind,
          generation: request.generation,
          expiresAt: request.at + REQUEST_MS,
        }));
    },

    // メンバーが入力したパスワードを、本人の受信箱に設定する。PamiBot が呼ぶ。
    async submitPassword(storage, env, githubId, password) {
      const state = await load(storage);
      dropExpired(state);
      const found = Object.entries(state.pending).find(
        ([, request]) => request.kind === "set" && request.githubId === githubId,
      );
      if (!found) return { ok: false, reason: "受け付けている申請がない" };
      const problem = passwordProblem(password);
      if (problem) return { ok: false, reason: problem };
      const [inbox] = found;
      try {
        await makeXserver(env).setPassword(address(inbox), password);
      } catch (error) {
        return { ok: false, reason: `設定できなかった（${error.message}）` };
      }
      delete state.pending[inbox];
      await save(storage, state);
      return { ok: true, inbox };
    },

    // admin の受信箱のパスワードを、乱数で作って発行する。PamiBot が呼ぶ。返した値は、どこにも残さない。
    async issueAdmin(storage, env, githubId) {
      const state = await load(storage);
      dropExpired(state);
      const request = state.pending[ADMIN];
      if (!request || request.kind !== "issue" || request.githubId !== githubId) {
        return { ok: false, reason: "受け付けている申請がない" };
      }
      const previous = state.issued;
      const at = now();
      // 失効の予定を、パスワードを設定する前に書く。設定したあとに書けなければ、失効しないパスワードが残るため。
      state.issued = { at, randomized: false, notified: false };
      delete state.pending[ADMIN];
      await save(storage, state);
      await storage.setAlarm(at + EXPIRE_MS);

      const password = randomPassword();
      try {
        await makeXserver(env).setPassword(address(ADMIN), password);
      } catch (error) {
        // 設定できなかった。前に発行したパスワードが残っていれば、その失効の予定に戻す。申請は、もう一度使えるようにする。
        state.issued = previous;
        state.pending[ADMIN] = request;
        await save(storage, state);
        if (previous) await storage.setAlarm(Math.max(previous.at + EXPIRE_MS, now() + 1000));
        else await storage.deleteAlarm();
        return { ok: false, reason: `発行できなかった（${error.message}）` };
      }
      return { ok: true, password, expiresAt: at + EXPIRE_MS };
    },

    // 発行から 20 分たっても、admin の受信箱のパスワードを失効できていないかどうか。
    // PamiBot が、全員に知らせる前に、合図が本当かどうかを確かめるために呼ぶ。
    async adminOverdue(storage) {
      const { issued } = await load(storage);
      return issued !== null && !issued.randomized && now() >= issued.at + NOTICE_MS;
    },

    // 失効の予定の時刻に動く。admin の受信箱のパスワードを乱数に変え、転送先を確かめる。
    // 失敗しても誤りを投げず、時間を置いて自分でやり直す。成功するまで続ける。
    async alarm(storage, env) {
      const state = await load(storage);
      if (!state.issued) return;
      const due = state.issued.at + EXPIRE_MS;
      if (now() < due) {
        await storage.setAlarm(due);
        return;
      }
      try {
        const client = makeXserver(env);
        if (!state.issued.randomized) {
          await client.setPassword(address(ADMIN), randomPassword());
          state.issued.randomized = true;
          await save(storage, state);
        }
        // 15 分の間に、メールパネルで転送先を足されていないかを確かめる。admin の受信箱には、転送先がないのが正しい。
        const forwarding = await client.getForwarding(address(ADMIN));
        const drift = forwarding.addresses.length > 0;
        if (drift || forwarding.keep === false) {
          await client.setForwarding(address(ADMIN), { addresses: [], keep: true });
        }
        state.issued = null;
        await save(storage, state);
        if (drift) {
          await report(env, {
            issue: notice(["- admin の受信箱に、定義にない転送先があったので、消した。メールが外に出ていたおそれがある"]),
          }).catch((error) => console.error(`expire: ${error.message}`));
        }
      } catch (error) {
        // ログには、誤りの文面だけを書く。文面には、アドレスも鍵も入れていない。
        console.error(`expire: ${error.message}`);
        if (!state.issued.randomized && !state.issued.notified && now() >= state.issued.at + NOTICE_MS) {
          try {
            await report(env, {
              issue: notice([
                "- admin の受信箱のパスワードを、発行から 20 分たっても、乱数に変えられていない。管理者が、エックスサーバーの管理画面でパスワードを変える",
              ]),
            });
            state.issued.notified = true;
            await save(storage, state);
            await tell(env, { type: "alert", kind: "admin-expire" });
          } catch (reportError) {
            console.error(`expire: ${reportError.message}`);
          }
        }
        await storage.setAlarm(now() + RETRY_MS);
      }
    },
  };
}
