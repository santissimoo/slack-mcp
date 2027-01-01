import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Destination = { environmentId: string; threadId: string };
export type Route = Destination & {
  taskId: string;
  webhookUrl: string;
  channels: string[];
  senders?: string[];
  allowText?: boolean;
};
export type Settings = {
  appId: string;
  teamId: string;
  userId: string;
  appToken: string;
  includeOwnMessages?: boolean;
  recoveryToken?: string;
  token: string;
  routes: Route[];
};
export const directory = join(homedir(), ".config", "slack-mcp");
export const channelId = /^[CDG][A-Z0-9]{2,30}$/;
export const sameThread = (a: Destination, b: Destination) =>
  a.threadId === b.threadId && a.environmentId === b.environmentId;

export function settings(): Settings {
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid!() || dir.mode & 0o077)
    throw Error("Expected a private directory");
  const fd = openSync(join(directory, "config.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== dir.uid || info.mode & 0o077 || info.size > 128 * 1024)
      throw Error("Expected mode 0600");
    const config: Settings = JSON.parse(readFileSync(fd, "utf8"));
    const { teamId, userId, token, appToken, routes } = config;
    if (
      !/^A[A-Z0-9]+$/.test(config.appId) ||
      !/^T[A-Z0-9]+$/.test(teamId) ||
      !/^[UW][A-Z0-9]+$/.test(userId) ||
      !/^[a-f0-9]{64}$/.test(token) ||
      !appToken.startsWith("xapp-") ||
      (config.includeOwnMessages !== undefined && typeof config.includeOwnMessages !== "boolean") ||
      (config.recoveryToken !== undefined && !/^xoxp-[^\s]+$/.test(config.recoveryToken)) ||
      !Array.isArray(routes) ||
      !routes.length
    )
      throw Error("Invalid configuration");
    for (const r of routes) {
      const u = new URL(r.webhookUrl);
      if (
        u.origin !== "https://relay.t3.codes" ||
        u.username ||
        u.password ||
        u.hash ||
        u.pathname === "/" ||
        ![r.taskId, r.threadId, r.environmentId].every(
          (v) => typeof v === "string" && v.length > 0 && v.length <= 512,
        ) ||
        !Array.isArray(r.channels) ||
        !r.channels.length ||
        !r.channels.every((c) => typeof c === "string" && channelId.test(c)) ||
        (r.senders !== undefined &&
          (!Array.isArray(r.senders) ||
            !r.senders.length ||
            !r.senders.every((id) => typeof id === "string" && /^[UW][A-Z0-9]+$/.test(id)))) ||
        routes.some(
          (other) =>
            other !== r &&
            (sameThread(r, other) || r.taskId === other.taskId || u.href === new URL(other.webhookUrl).href),
        )
      ) {
        throw Error("Invalid or duplicate destination");
      }
    }
    return config;
  } finally {
    closeSync(fd);
  }
}
