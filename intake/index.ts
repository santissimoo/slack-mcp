import { core } from "../executor-app/core";
import { timingSafeEqual } from "node:crypto";
import { settings } from "./config";
import { holdSlackSocket } from "./socket";
import { Refusal, watchService } from "./watches";

process.umask(0o077);
const config = (() => {
  try {
    return settings();
  } catch {
    throw Error("Check ~/.config/slack-mcp/config.json, its routes and permissions.");
  }
})();
const service = watchService(config);
const bearer = Buffer.from("Bearer " + config.token);
const reply = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });
Bun.serve({
  hostname: "127.0.0.1",
  port: 4799,
  development: false,
  maxRequestBodySize: 64 * 1024,
  async fetch(request) {
    const h = request.headers;
    const auth = Buffer.from(h.get("authorization") ?? "");
    if (!core<boolean>("access", {
      host: h.get("host"), browser: h.has("origin") || h.has("sec-fetch-site"),
      team: h.get("x-slack-team"), teamId: config.teamId, user: h.get("x-slack-user"), userId: config.userId,
      authenticated: auth.length === bearer.length && timingSafeEqual(auth, bearer),
    }))
      return reply({ error: "Access denied" }, 403);
    try {
      const input = request.method === "POST" ? await request.json() : {};
      if (!input || typeof input !== "object" || Array.isArray(input)) return reply({ error: "Expected object" }, 400);
      return reply(service.handle(request.method, new URL(request.url), input as Record<string, unknown>));
    } catch (e) {
      return e instanceof Refusal ? reply({ error: e.message }, 400) : reply({ error: "Watch request failed" }, 500);
    }
  },
  error: () => reply({ error: "Request failed" }, 500),
});
holdSlackSocket({
  teamId: config.teamId,
  appId: config.appId,
  userId: config.userId,
  appToken: async () => config.appToken,
  onMessage: service.receive,
  onConnected: service.recover,
  log: (line) => console.error(line),
});
if (config.recoveryToken) setInterval(service.recover, 60_000);
async function drain() {
  try {
    await service.deliver();
  } catch {
    console.error("Watch delivery failed. Check the local database.");
  } finally {
    setTimeout(drain, 2000);
  }
}
void drain();
