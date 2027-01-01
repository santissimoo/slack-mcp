import { core } from "../executor-app/core";
import type { Settings } from "./config";
import type { SocketMessage } from "./socket";
import type { Watch } from "./watches";

type Progress = { last: number; since: string; cursor: string; highWater: string; pending: string };
type Read = {
  key: string;
  since: string;
  pending: string;
  params: { channel: string; oldest: string; limit: string; ts?: string; cursor?: string };
  pages: number;
};
type Plan = { keys: string[]; reads: Read[] };
type Page = Pick<Progress, "cursor" | "pending" | "highWater"> & { messages: SocketMessage[] };
type Method = "auth.test" | "conversations.history" | "conversations.replies";

export function recover(config: Settings, active: () => Watch[], receive: (m: SocketMessage) => void): () => Promise<void> {
  const token = config.recoveryToken;
  if (!token) return async () => {};
  const state = new Map<string, Progress>();
  const retryAt = new Map<Method, number>();
  let subscriptions = new Set<string>();
  let busy = false;

  async function request(method: Method, params?: Read["params"]) {
    const url = new URL("https://slack.com/api/" + method);
    if (params) url.search = new URLSearchParams(params).toString();
    const response = await fetch(url, {
      method: params ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 429) {
      const seconds = Number(response.headers.get("retry-after"));
      retryAt.set(method, Date.now() + (seconds > 0 ? seconds : 60) * 1000);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw Error("Slack recovery request failed");
    }
    const body = (await response.json()) as Record<string, unknown>;
    if (body.ok !== true) {
      if (body.error === "invalid_cursor" && params) delete params.cursor;
      throw Error("Slack recovery request refused");
    }
    return body;
  }

  return async () => {
    if (busy) return;
    busy = true;
    try {
      const currentSubscriptions = new Set<string>();
      const filters = active().flatMap((watch) => {
        for (const filter of watch.filters) {
          const key = filter.channel + ":" + (filter.threadTs ?? "");
          const subscription = watch.id + ":" + key;
          currentSubscriptions.add(subscription);
          const saved = state.get(key);
          // A second watch can start behind a shared scan even when the earliest filter is unchanged.
          if (saved && !subscriptions.has(subscription) && (saved.cursor || filter.since < saved.highWater)) {
            const boundary = filter.since < saved.highWater ? filter.since : saved.highWater;
            state.set(key, { ...saved, highWater: boundary, pending: boundary, cursor: "" });
          }
        }
        return watch.filters;
      });
      subscriptions = currentSubscriptions;
      const plan = core<Plan>("recover.plan", { filters, state: Object.fromEntries(state) });
      const current = new Set(plan.keys);
      for (const key of state.keys()) if (!current.has(key)) state.delete(key);
      if (!plan.reads.length || Date.now() < (retryAt.get("auth.test") ?? 0)) return;
      const auth = await request("auth.test");
      if (auth.team_id !== config.teamId || auth.user_id !== config.userId || auth.bot_id) {
        console.error("Slack recovery identity mismatch. Check the recovery user and workspace.");
        return;
      }

      let failed = false;
      for (const { key, params, pages, since, pending } of plan.reads) {
        const method = params.ts ? "conversations.replies" : "conversations.history";
        if (Date.now() < (retryAt.get(method) ?? 0)) continue;
        // Mark attempts before I/O so an inaccessible thread cannot starve the others.
        const progress: Progress = {
          last: Date.now(), since, highWater: params.oldest, pending, cursor: params.cursor ?? "",
        };
        state.set(key, progress);
        const messages = new Map<string, SocketMessage>();
        let next = progress;
        try {
          for (let i = 0; i < pages; i++) {
            const body = await request(method, params);
            const page = core<Page>("recover.page", { params, body, pending: next.pending });
            next = { last: progress.last, since, cursor: page.cursor, pending: page.pending, highWater: page.highWater };
            for (const m of page.messages) messages.set(m.ts, m);
            if (!page.cursor) {
              delete params.cursor;
              break;
            }
            params.cursor = page.cursor;
          }
        } catch {
          failed = true;
        }
        // A later page can be rate limited. Commit earlier pages before advancing the cursor.
        try {
          for (const m of [...messages.values()].sort((a, b) => a.ts.localeCompare(b.ts))) receive(m);
          // Slack can invalidate a cursor. Restart at the last completed boundary.
          if (next.cursor && !params.cursor) next = { ...progress, cursor: "", pending: progress.highWater };
          state.set(key, next);
        } catch {
          failed = true;
        }
      }
      if (failed) console.error("Some Slack recovery reads failed. Check access and rate limits.");
    } catch {
      console.error("Slack recovery failed. Check the recovery token and watch configuration.");
    } finally {
      busy = false;
    }
  };
}
