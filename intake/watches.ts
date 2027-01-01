import { core, Refusal } from "../executor-app/core";
import { recover } from "./recovery";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { directory, sameThread, type Settings, type Destination } from "./config";
import { completed } from "./completion";
import { currentSocketHealth, type SocketMessage } from "./socket";

type Filter = { channel: string; threadTs?: string; since: string };
type Policy = "manual" | "onReceipt" | "onCompletion" | "none";
export type Watch = {
  id: string;
  t3Thread: Destination;
  kind: "conversation" | "thread" | "dm" | "mentions";
  taskId: string;
  scope: string;
  filters: Filter[];
  ackPolicy: Policy;
  includeMessageText: boolean;
  expiresAt: number;
  idempotencyKey?: string;
  label?: string;
  identity: string;
};
type Event = {
  watch: string;
  key: string;
  channel: string;
  parent: string;
  ref: string;
  body: string | null;
  state: string;
  attempts: number;
  failures: number;
  due: number;
  reservation: string | null;
  posted: string | null;
};
type Input = Record<string, unknown>;
export { Refusal };
function requireInput(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Refusal(why);
}
const time = (n: number) => new Date(n).toISOString();

export function watchService(config: Settings) {
  const path = join(directory, "watches.sqlite");
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const info = fstatSync(fd);
  closeSync(fd);
  if (!info.isFile() || info.uid !== process.getuid!() || info.mode & 0o077)
    throw Error("Expected private watch database");
  const db = new Database(path, { strict: true });
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS watch(id TEXT PRIMARY KEY, spec TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS delivery(
      watch TEXT NOT NULL REFERENCES watch(id) ON DELETE CASCADE, key TEXT NOT NULL,
      channel TEXT NOT NULL, parent TEXT NOT NULL, ref TEXT NOT NULL UNIQUE,
      body TEXT, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, reservation TEXT, posted TEXT,
      PRIMARY KEY(watch,key));
    CREATE INDEX IF NOT EXISTS due ON delivery(state,due);
  `);
  const all = (): Watch[] =>
    db
      .query<{ spec: string }, []>("SELECT spec FROM watch")
      .all()
      .map((r) => JSON.parse(r.spec));
  const save = (w: Watch) =>
    db.run("INSERT INTO watch VALUES (?,?) ON CONFLICT(id) DO UPDATE SET spec=excluded.spec", [
      w.id,
      JSON.stringify(w),
    ]);
  const remove = (id: string) => db.run("DELETE FROM watch WHERE id=?", [id]);
  const findRoute = (dest: Destination) => config.routes.find((r) => sameThread(r, dest));
  const policy = {
    teamId: config.teamId, userId: config.userId, appId: config.appId,
    includeOwnMessages: config.includeOwnMessages,
    routes: config.routes.map(({ webhookUrl, ...route }) => route),
  };
  const ack = (id: string, key: string) =>
    db.run(
      "UPDATE delivery SET state='acked',body=NULL WHERE watch=? AND key=? AND state IN ('awaiting_ack','held','exhausted')",
      [id, key],
    ).changes;
  function active() {
    const watches = all();
    const ids = new Set(core<string[]>("active", { config: policy, watches, now: Date.now() }));
    for (const watch of watches) if (!ids.has(watch.id)) remove(watch.id);
    return watches.filter((w) => ids.has(w.id));
  }

  function summary(w: Watch) {
    const { identity, taskId, scope: _scope, expiresAt, ...fields } = w;
    const deliveries = db.query("SELECT state, count(*) AS count FROM delivery WHERE watch=? GROUP BY state").all(w.id);
    return { ...fields, expiresAt: time(expiresAt), deliveries };
  }

  const storeEvent = db.transaction((message: SocketMessage) => {
    for (const watch of active()) {
      const ref = crypto.randomUUID();
      const body = core<{ key: string; channel: string; threadTs: string } | null>("enqueue", {
        config: policy, message, watch, ref,
      });
      if (!body) continue;
      db.run("INSERT OR IGNORE INTO delivery(watch,key,channel,parent,ref,body,due) VALUES (?,?,?,?,?,?,?)", [
        watch.id, body.key, body.channel, body.threadTs, ref, JSON.stringify(body), Date.now(),
      ]);
    }
  });

  function handle(method: string, url: URL, input: Input) {
    const watches = active();
    const now = Date.now();
    const context = { config: policy, watches, input, now, since: (now / 1000).toFixed(6) };
    if (url.pathname === "/watches" && method === "POST") {
      const { watch, created } = core<{ watch: Watch; created: boolean }>("create", {
        ...context, id: crypto.randomUUID(), expiry: Date.parse(String(input.expiresAt)) || 0,
      });
      save(watch);
      return { ...summary(watch), created };
    }
    if (url.pathname === "/watches" && method === "GET") {
      const thread = url.searchParams.get("t3Thread");
      return {
        socket: currentSocketHealth(),
        watches: watches.filter((w) => !thread || thread === w.t3Thread.threadId).map(summary),
      };
    }
    if (url.pathname === "/watches/reply" && method === "POST") {
      const { eventRef, attempt, postedTs } = input;
      const event = typeof eventRef === "string"
        ? db.query<Event, [string]>("SELECT * FROM delivery WHERE ref=?").get(eventRef)
        : null;
      const action = core<string>("reply", {
        input, event, watch: watches.find((w) => w.id === event?.watch),
      });
      if (!event || typeof eventRef !== "string" || typeof attempt !== "string") throw new Refusal("Invalid reservation");
      if (action === "hold") {
        db.run("UPDATE delivery SET state='held',reservation=?,body=NULL WHERE ref=?", [attempt, eventRef]);
        return { reserved: true };
      }
      requireInput(action === "confirm" && typeof postedTs === "string", "Invalid confirmation");
      db.run("UPDATE delivery SET posted=?,state='acked' WHERE ref=?", [postedTs, eventRef]);
      return { acked: [event.key] };
    }
    const match = /^\/watches\/([\da-f-]+)(?:\/(pending|ack|subscribe))?$/.exec(url.pathname);
    requireInput(match, "Invalid watch path");
    const [, id, op] = match;
    const w = watches.find((w) => w.id === id);
    requireInput(w, "Missing or expired watch");
    if (!op && method === "DELETE") {
      remove(id);
      return { deleted: true };
    }
    if (op === "pending" && method === "GET") {
      return {
        id,
        ackPolicy: w.ackPolicy,
        pending: db
          .query("SELECT key,state,attempts,due FROM delivery WHERE watch=? AND state!='acked' ORDER BY due LIMIT 100")
          .all(id),
      };
    }
    requireInput(method === "POST", "Expected POST");
    if (op === "ack") {
      requireInput(
        w.ackPolicy === "manual" &&
          Array.isArray(input.keys) &&
          input.keys.length <= 100 &&
          input.keys.every((k) => typeof k === "string"),
        "Expected manual acknowledgment keys",
      );
      const result: { acked: string[]; unknown: string[] } = { acked: [], unknown: [] };
      for (const key of new Set(input.keys)) {
        const done =
          ack(id, key) || db.query("SELECT 1 FROM delivery WHERE watch=? AND key=? AND state='acked'").get(id, key);
        (done ? result.acked : result.unknown).push(key);
      }
      return result;
    }
    requireInput(op === "subscribe", "Unknown operation");
    const updated = core<Watch>("subscribe", { ...context, id });
    save(updated);
    return summary(updated);
  }

  let checkAt = 0;
  async function deliver() {
    const watches = active();
    db.run("UPDATE delivery SET state='exhausted',body=NULL WHERE state='awaiting_ack' AND attempts>=48 AND due<=?", [
      Date.now(),
    ]);
    if (Date.now() >= checkAt) {
      checkAt = Date.now() + 60_000;
      for (const w of watches) {
        if (
          w.ackPolicy !== "onCompletion" ||
          !db.query("SELECT 1 FROM delivery WHERE watch=? AND state='awaiting_ack'").get(w.id)
        )
          continue;
        try {
          for (const key of completed(findRoute(w.t3Thread)!, w.id)) ack(w.id, key);
        } catch {
          console.error("Cannot verify T3 completion. Check schema and permissions.");
        }
      }
    }
    const due = db
      .query<Event, [number]>(
        "SELECT * FROM delivery WHERE state IN ('pending','awaiting_ack') AND due<=? ORDER BY due LIMIT 10",
      )
      .all(Date.now());
    for (const event of due) {
      const w = active().find((w) => w.id === event.watch);
      if (!w || !event.body) continue;
      const open = "watch=? AND key=? AND state IN ('pending','awaiting_ack')";
      const ids = [w.id, event.key];
      if (!db.query("SELECT 1 FROM delivery WHERE " + open).get(...ids)) continue;
      const { body, ...row } = event;
      const payload = core("delivery", { event: row, body: JSON.parse(body) });
      const route = findRoute(w.t3Thread)!;
      const status = await fetch(route.webhookUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
        .then((r) => {
          void r.body?.cancel();
          return r.status;
        })
        .catch(() => 0);
      const next = core<Pick<Event, "state" | "attempts" | "failures" | "due"> & { scrub: boolean }>("delivery", {
        event: row, policy: w.ackPolicy, status, now: Date.now(),
      });
      if (next.state === "retired") {
        remove(w.id);
        console.error("T3 webhook retired. Check the route before creating a new watch.");
        continue;
      }
      db.run(
        "UPDATE delivery SET state=?,attempts=?,failures=?,due=?,body=CASE WHEN ? THEN NULL ELSE body END WHERE " + open,
        [next.state, next.attempts, next.failures, next.due, Number(next.scrub), ...ids],
      );
    }
  }
  const receive = (m: SocketMessage) => storeEvent.immediate(m);
  return { handle: db.transaction(handle).immediate, receive, deliver, recover: recover(config, active, receive) };
}
