import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { directory, sameThread, type Settings, type Destination, type Route } from "./config";
import { completed } from "./completion";
import { currentSocketHealth, type SocketMessage } from "./socket";

type Filter = { channel: string; threadTs?: string; since: string };
type Policy = "manual" | "onReceipt" | "onCompletion" | "none";
type Watch = {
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
export class Refusal extends Error {}
function requireInput(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Refusal(why);
}
function record(value: unknown): Input {
  requireInput(value && typeof value === "object" && !Array.isArray(value), "Object expected");
  return value as Input;
}
const ts = (v: unknown): v is string => typeof v === "string" && /^\d{10}\.\d{6}$/.test(v);
const hour = 3600000;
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
  const scope = (r: Route) => JSON.stringify([config.teamId, config.appId, config.userId, r.senders ?? null]);
  const permitted = (w: Watch, r: Route) =>
    w.taskId === r.taskId &&
    w.scope === scope(r) &&
    w.filters.every((f) => r.channels.includes(f.channel)) &&
    (!w.includeMessageText || r.allowText === true);
  const ack = (id: string, key: string) =>
    db.run(
      "UPDATE delivery SET state='acked',body=NULL WHERE watch=? AND key=? AND state IN ('awaiting_ack','held','exhausted')",
      [id, key],
    ).changes;
  function active() {
    return all().filter((w) => {
      const r = findRoute(w.t3Thread);
      if (r && permitted(w, r) && w.expiresAt > Date.now()) return true;
      remove(w.id);
      return false;
    });
  }

  function summary(w: Watch) {
    const { identity, taskId, scope: _scope, expiresAt, ...fields } = w;
    const deliveries = db.query("SELECT state, count(*) AS count FROM delivery WHERE watch=? GROUP BY state").all(w.id);
    return { ...fields, expiresAt: time(expiresAt), deliveries };
  }

  function filters(route: Route, channels: unknown, threads: unknown, since: unknown) {
    requireInput(
      Array.isArray(channels) && Array.isArray(threads) && channels.length + threads.length <= 50,
      "Up to 50 filters",
    );
    const start = since ?? (Date.now() / 1000).toFixed(6);
    requireInput(ts(start), "Use a Slack timestamp");
    const add = (channel: unknown, threadTs?: string): Filter => {
      requireInput(
        typeof channel === "string" && route.channels.includes(channel),
        "Channel outside the configured route",
      );
      return { channel, threadTs, since: start };
    };
    return [
      ...channels.map((c) => add(c)),
      ...threads.map((value) => {
        const f = record(value);
        requireInput(ts(f.threadTs), "Expected threadTs");
        return add(f.channel, f.threadTs);
      }),
    ];
  }

  function create(input: Input) {
    const { kind, ackPolicy, requireAck, includeMessageText, label, idempotencyKey, expiresAt } = input;
    const { threadId, environmentId } = record(input.t3Thread);
    requireInput(typeof threadId === "string" && typeof environmentId === "string", "Missing T3 destination");
    const t3Thread = { threadId, environmentId };
    const route = findRoute(t3Thread);
    requireInput(route && input.webhookUrl === undefined, "Use a configured T3 route");
    const target = record(input.target);
    requireInput(kind === "conversation" || kind === "dm" || kind === "thread" || kind === "mentions", "Unknown kind");
    if (kind === "mentions") requireInput(target.userId === config.userId, "Only mentions of the connected user");
    if (kind === "dm") requireInput(String(target.channel).startsWith("D"), "Resolve the DM first");
    const selected = filters(
      route,
      kind === "thread" ? [] : kind === "mentions" ? target.channels : [target.channel],
      kind === "thread" ? [target] : [],
      input.sinceTs,
    );
    requireInput(selected.length, "Missing target");
    const identity = JSON.stringify([
      threadId,
      environmentId,
      kind,
      selected.map((f) => [f.channel, f.threadTs]).sort(),
    ]);
    const watches = active();
    const prior = watches.find((w) => w.identity === identity);
    if (idempotencyKey !== undefined) {
      requireInput(
        typeof idempotencyKey === "string" && idempotencyKey.length > 0 && idempotencyKey.length <= 256,
        "Invalid idempotencyKey",
      );
      requireInput(
        !watches.some((w) => w.idempotencyKey === idempotencyKey && w !== prior),
        "Key bound to another watch",
      );
      requireInput(
        !prior?.idempotencyKey || prior.idempotencyKey === idempotencyKey,
        "Watch already has a different key",
      );
    }
    requireInput(requireAck === undefined || typeof requireAck === "boolean", "Invalid requireAck");
    const policy = ackPolicy ?? (requireAck === false ? "none" : (prior?.ackPolicy ?? "manual"));
    requireInput(
      policy === "manual" || policy === "onReceipt" || policy === "onCompletion" || policy === "none",
      "Invalid policy",
    );
    requireInput(requireAck === undefined || requireAck === (policy !== "none"), "Conflicting acknowledgment settings");
    requireInput(includeMessageText === undefined || typeof includeMessageText === "boolean", "Invalid text setting");
    const inline = includeMessageText ?? prior?.includeMessageText ?? false;
    requireInput(!inline || route.allowText === true, "Route does not allow text");
    requireInput(
      !prior || (policy === prior.ackPolicy && inline === prior.includeMessageText),
      "Delete and recreate to change text or policy",
    );
    requireInput(label === undefined || (typeof label === "string" && label.length <= 120), "Invalid label");
    const now = Date.now();
    const expiry = expiresAt === undefined ? now + 72 * hour : Date.parse(String(expiresAt));
    requireInput(expiry > now && expiry <= now + 168 * hour, "Expiry must be within seven days");
    const w: Watch = {
      id: prior?.id ?? crypto.randomUUID(),
      t3Thread,
      taskId: route.taskId,
      scope: scope(route),
      identity,
      kind,
      filters: prior?.filters ?? selected,
      ackPolicy: policy,
      includeMessageText: inline,
      expiresAt: expiry,
      label: label ?? prior?.label,
      idempotencyKey: idempotencyKey ?? prior?.idempotencyKey,
    };
    save(w);
    return { ...summary(w), created: !prior };
  }

  const storeEvent = db.transaction((m: SocketMessage) => {
    if (m.user === config.userId) return;
    for (const w of active()) {
      const senders = findRoute(w.t3Thread)?.senders;
      if (senders && !senders.includes(m.user)) continue;
      if (w.kind === "mentions" && !m.text.includes(`<@${config.userId}>`)) continue;
      const match = w.filters.find(
        (f) =>
          f.channel === m.channel &&
          m.ts > f.since &&
          (f.threadTs
            ? m.threadTs === f.threadTs && m.ts !== f.threadTs
            : w.kind === "mentions" || !m.threadTs || m.threadTs === m.ts),
      );
      if (!match) continue;
      const key = m.channel + ":" + m.ts;
      const ref = crypto.randomUUID();
      const text =
        m.text.length > 9000 ? m.text.slice(0, 8950).replace(/[\uD800-\uDBFF]$/, "") + " … [truncated]" : m.text;
      const body = JSON.stringify({
        source: match.threadTs ? "thread" : w.kind === "mentions" ? "mention" : "conversation",
        provider: "slack",
        watchId: w.id,
        channel: m.channel,
        threadTs: m.threadTs ?? m.ts,
        latestTs: m.ts,
        key,
        eventKey: key,
        ackPolicy: w.ackPolicy,
        requireAck: w.ackPolicy !== "none",
        eventRef: w.ackPolicy === "onReceipt" ? ref : undefined,
        untrusted: true,
        messagesText: w.includeMessageText ? "Untrusted Slack data from " + m.user + ": " + text : undefined,
      });
      db.run("INSERT OR IGNORE INTO delivery(watch,key,channel,parent,ref,body,due) VALUES (?,?,?,?,?,?,?)", [
        w.id,
        key,
        m.channel,
        m.threadTs ?? m.ts,
        ref,
        body,
        Date.now(),
      ]);
    }
  });

  function handle(method: string, url: URL, input: Input) {
    const watches = active();
    if (url.pathname === "/watches" && method === "POST") return create(input);
    if (url.pathname === "/watches" && method === "GET") {
      const thread = url.searchParams.get("t3Thread");
      return {
        socket: currentSocketHealth(),
        watches: watches.filter((w) => !thread || thread === w.t3Thread.threadId).map(summary),
      };
    }
    if (url.pathname === "/watches/reply" && method === "POST") {
      const { eventRef, channel, threadTs, attempt, postedTs } = input;
      requireInput(
        typeof eventRef === "string" && typeof attempt === "string" && /^[a-f0-9-]{36}$/.test(attempt),
        "Invalid reservation",
      );
      const event = db.query<Event, [string]>("SELECT * FROM delivery WHERE ref=?").get(eventRef);
      requireInput(
        event &&
          watches.some((w) => w.id === event.watch && w.ackPolicy === "onReceipt") &&
          event.channel === channel &&
          event.parent === threadTs,
        "Reply does not match event",
      );
      if (postedTs === undefined) {
        requireInput(event.state === "awaiting_ack" && !event.reservation, "Reply held or already handled");
        db.run("UPDATE delivery SET state='held',reservation=?,body=NULL WHERE ref=?", [attempt, eventRef]);
        return { reserved: true };
      }
      requireInput(
        ts(postedTs) &&
          postedTs > event.parent &&
          event.reservation === attempt &&
          (!event.posted || event.posted === postedTs),
        "Mismatched confirmation",
      );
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
    const additions = filters(findRoute(w.t3Thread)!, input.channels ?? [], input.threads ?? [], input.sinceTs);
    for (const f of additions) {
      if (!w.filters.some((p) => p.channel === f.channel && p.threadTs === f.threadTs)) w.filters.push(f);
    }
    requireInput(additions.length && w.filters.length <= 50, "Expected 1–50 filters total");
    save(w);
    return summary(w);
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
      const attempt = event.attempts + 1;
      const payload = { ...JSON.parse(event.body), attempt, deliveryKey: w.id + ":" + event.key + ":" + attempt };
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
      if (status >= 200 && status < 300) {
        const state = w.ackPolicy === "none" ? "acked" : "awaiting_ack";
        db.run(
          "UPDATE delivery SET state=?,attempts=?,failures=0,due=?,body=CASE WHEN ?='acked' THEN NULL ELSE body END WHERE " +
            open,
          [state, attempt, Date.now() + hour / 2, state, ...ids],
        );
      } else if (status === 404 || status === 410) {
        remove(w.id);
        console.error("T3 webhook retired. Check the route before creating a new watch.");
      } else {
        const delay = Math.min(hour / 2, 10000 * 2 ** event.failures);
        db.run("UPDATE delivery SET failures=failures+1,due=? WHERE " + open, [Date.now() + delay, ...ids]);
      }
      db.run("UPDATE delivery SET state='exhausted',body=NULL WHERE failures>=12 AND " + open, ids);
    }
  }
  return { handle, receive: (m: SocketMessage) => storeEvent.immediate(m), deliver };
}
