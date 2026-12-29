// PamiBot（pami-bot）の入り口。中身は ../src/bot.mjs にある。

import { createBot } from "../src/bot.mjs";

const bot = createBot();

export default {
  fetch: (request, env, ctx) => bot.fetch(request, env, ctx),

  async queue(batch, env) {
    for (const message of batch.messages) {
      try {
        const again = await bot.handle(message.body, env);
        if (again) message.retry({ delaySeconds: 60 });
        else message.ack();
      } catch (error) {
        // ログには、誤りの文面だけを書く。文面には、ID も値も入れていない。
        console.error(`queue: ${error.message}`);
        message.retry({ delaySeconds: 60 });
      }
    }
  },
};
