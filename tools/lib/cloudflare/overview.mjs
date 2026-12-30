// 手元のコマンドが出す、することの一覧と、知らせることの一覧。

import { describeResource, emptyMemory, planData, planWorkerCleanup, planWorkers, reconcile, removalProblem } from "./plan.mjs";

export function overview(cloudflare, state) {
  const memory = emptyMemory();
  const data = planData(cloudflare, state);
  const workers = planWorkers(cloudflare, state, memory);
  const cleanup = planWorkerCleanup(cloudflare, state, memory);
  const texts = (actions) => actions.filter((action) => action.text).map((action) => action.text);
  const isTag = (action) => action.op === "tags";

  const actions = [
    ...data.create.map((item) => `${describeResource(item)} を作る`),
    ...texts(workers.actions.filter((action) => !isTag(action))),
    ...texts(cleanup.actions),
    ...data.remove.map((item) => `${describeResource(item)} を消す`),
  ];
  // 持ち主のタグは、取り込んだあとの初めての反映で、すべての Worker に付く。作る操作や消す操作と混ざらないように分ける。
  const tags = texts(workers.actions.filter(isTag));
  const { notices } = reconcile(cloudflare, state);
  notices.push(...workers.notices);
  const problem = removalProblem(cloudflare, [...cleanup.removals, ...data.remove]);
  if (problem) notices.unshift(problem);

  const section = (title, items) => [`### ${title}: ${items.length} 件`, "", ...items.map((item) => `- ${item}`), ...(items.length ? [""] : [])];
  return {
    actions,
    tags,
    notices,
    lines: [...section("すること", actions), ...section("持ち主のタグを直す", tags), ...section("知らせること", notices)],
  };
}
