import { core } from "../executor-app/core";
export type SocketMessage = {
  channel: string;
  ts: string;
  threadTs: string | null;
  user: string;
  text: string;
  subtype: string | null;
  eventId: string;
};

type RawEvent = {
  type?: string;
  subtype?: string;
  channel?: string;
  ts?: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  edited?: unknown;
  hidden?: boolean;
};
type Envelope = {
  type?: string;
  envelope_id?: string;
  reason?: string;
  payload?: {
    api_app_id?: string;
    authorizations?: { user_id?: string; is_bot?: boolean }[];
    team_id?: string;
    event_id?: string;
    event?: RawEvent;
  };
};

export function socketMessage(envelope: Envelope): SocketMessage | null {
  return core<SocketMessage | null>("message", envelope);
}

export type SocketHealth = {
  connectedAt: number | null;
  lastEventAt: number | null;
  lastPongAt: number | null;
  reconnects: number;
  lastError: string | null;
};

const socketHealth: SocketHealth = {
  connectedAt: null,
  lastEventAt: null,
  lastPongAt: null,
  reconnects: 0,
  lastError: null,
};
export const currentSocketHealth = (): SocketHealth => ({ ...socketHealth });

export type SocketDeps = {
  appId: string;
  userId: string;
  teamId: string;
  appToken: () => Promise<string>;
  onMessage: (message: SocketMessage) => void;
  onConnected?: () => void;
  log: (line: string) => void;
};

// Slack warns about 10 s before a refresh; the replacement opens first and the old socket closes after this overlap.
const refreshOverlapMs = 5_000;
// The backoff resets only after a socket stayed up this long, so a socket that opens and drops at once cannot loop every second.
const stableAfterMs = 30_000;
const pingEveryMs = 30_000;
const pongDeadAfterMs = 90_000;

const parseEnvelope = (data: unknown): Envelope | null => {
  if (typeof data !== "string") return null;
  try {
    return JSON.parse(data) as Envelope;
  } catch {
    return null;
  }
};

// Commit matched events before accepting the envelope. Webhook delivery runs separately.
export function holdSlackSocket(deps: SocketDeps) {
  let failures = 0;
  const retry = () => {
    socketHealth.reconnects++;
    setTimeout(connect, core<number>("reconnect", { failures: failures++ }));
  };
  async function connect() {
    try {
      const response = await fetch("https://slack.com/api/apps.connections.open", {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${await deps.appToken()}` },
        signal: AbortSignal.timeout(15_000),
      });
      const opened = (await response.json()) as { ok?: boolean; url?: string; error?: string };
      if (!opened.ok || !opened.url || new URL(opened.url).protocol !== "wss:")
        throw new Error(`apps.connections.open answered ${opened.error ?? response.status}`);
      const endpoint = new URL(opened.url);
      if (endpoint.username || endpoint.password || endpoint.port || !endpoint.hostname.endsWith(".slack.com"))
        throw Error("Unexpected Socket Mode host");
      let replaced = false;
      let openedAt: number | null = null;
      let pinger: ReturnType<typeof setInterval> | null = null;
      const socket = new WebSocket(opened.url) as WebSocket & { ping(): void; terminate(): void };
      socket.addEventListener("pong", () => {
        socketHealth.lastPongAt = Date.now();
      });
      socket.onopen = () => {
        openedAt = Date.now();
        socketHealth.connectedAt = openedAt;
        socketHealth.lastPongAt = openedAt;
        pinger = setInterval(() => {
          if (replaced) return;
          if (Date.now() - (socketHealth.lastPongAt ?? openedAt!) > pongDeadAfterMs) {
            socketHealth.lastError = "no pong for 90 s";
            deps.log("slack socket silent, reconnecting");
            socket.terminate();
            return;
          }
          socket.ping();
        }, pingEveryMs);
        socketHealth.lastError = null;
        deps.log("slack socket connected");
        try {
          deps.onConnected?.();
        } catch (error) {
          deps.log("connection callback failed");
        }
      };
      // Bun exits on an exception thrown from a WebSocket handler, so nothing may escape this one.
      socket.onmessage = (frame) => {
        try {
          const envelope = parseEnvelope(frame.data);
          if (!envelope) return;

          if (envelope.type === "disconnect" && !replaced) {
            replaced = true;
            deps.log("slack socket refresh");
            void connect();
            setTimeout(() => socket.close(), refreshOverlapMs);
            return;
          }
          const { authorized, message } = core<{ authorized: boolean; message: SocketMessage | null }>("socket", {
            envelope, config: { teamId: deps.teamId, appId: deps.appId, userId: deps.userId },
          });
          if (authorized) socketHealth.lastEventAt = Date.now();
          if (message) deps.onMessage(message);
          if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        } catch (error) {
          socketHealth.lastError = "event handling failed";
          deps.log(`slack socket ${socketHealth.lastError}`);
        }
      };
      socket.onerror = () => {
        socketHealth.lastError = "websocket error";
      };
      socket.onclose = () => {
        if (pinger) clearInterval(pinger);
        if (replaced) return;
        if (openedAt !== null && Date.now() - openedAt >= stableAfterMs) failures = 0;
        socketHealth.connectedAt = null;
        deps.log("slack socket closed, reconnecting");
        retry();
      };
    } catch (error) {
      socketHealth.lastError = "connection failed";
      deps.log(`slack socket connect failed: ${socketHealth.lastError}`);
      retry();
    }
  }
  void connect();
}
