// メールアプリの自動設定を返す Worker（pami-autoconfig）の入り口。中身は ../src/autoconfig.mjs にある。

import { createAutoconfig } from "../src/autoconfig.mjs";

const autoconfig = createAutoconfig();

export default {
  fetch: (request, env) => autoconfig.fetch(request, env),
};
