import type { JsonObject } from "apps";
import { core } from "./core";
import { callSlack, SlackApiError, boundedSignal, rejectRedirect, type SlackContext } from "./transport";

type Params = Parameters<typeof callSlack>[2];
type Request = { method: string; params: Params; httpMethod?: "GET" | "POST"; allowError?: string };
type Dm = { channel: string | null };
type Channel = { id: string; name: string; isPrivate: boolean; isMember: boolean; isArchived: boolean };
type User = {
  id: string;
  handle: string;
  realName: string | null;
  displayName: string | null;
  email: string | null;
  isBot: boolean;
  deleted: boolean;
};
type Message = {
  ts: string;
  threadTs: string | null;
  user: string | null;
  text: string;
  replyCount: number;
  subtype: string | null;
  files: { id: string; name: string | null; mimetype: string | null; permalink: string | null }[];
};
type Match = { channel: string | null; ts: string; user: string | null; text: string; permalink: string | null };
type Scheduled = { scheduledMessageId: string; channel: string; postAt: string; textPreview: string };

async function request<T>(ctx: SlackContext, kind: string, plan: Request) {
  const { method, params, httpMethod, allowError } = plan;
  const body = await callSlack(ctx, method, params, httpMethod).catch((error: unknown) => {
    if (allowError && error instanceof SlackApiError && error.code === allowError) return null;
    throw error;
  });
  return core<T>("read.result", { kind, body, params });
}

function single<T>(ctx: SlackContext, kind: string, input: object) {
  return request<T>(ctx, kind, core<Request>("read.request", { kind, input }));
}

async function batch<T>(ctx: SlackContext, kind: string, input: { ids: readonly string[] }) {
  const plan = core<Request & { batch: Params[] }>("read.request", { kind, input });
  return Promise.all(plan.batch.map((params) => request<T>(ctx, kind, { ...plan, params })));
}

type PageResults = { channels: Channel[]; users: User[]; scheduled: Scheduled[]; dm: Dm };
type Row = Record<string, string | boolean | null>;
type Page = { items: Row[]; cursor: string | null } | { result: Dm };

async function pages<K extends keyof PageResults>(ctx: SlackContext, kind: K, input: object): Promise<PageResults[K]>;
async function pages(ctx: SlackContext, kind: keyof PageResults, input: object) {
  const { method, params, pages, sort, first } = core<Request & { pages: number; sort?: string; first?: string }>(
    "read.request",
    { kind, input },
  );
  const rows: Row[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < pages; i++) {
    const body = await callSlack(ctx, method, { ...params, cursor });
    const page = core<Page>("read.page", { kind, input: { ...input, last: i + 1 === pages }, body });
    if ("result" in page) return page.result;
    rows.push(...page.items);
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  if (sort) {
    rows.sort((a, b) => (a[sort] === first ? -1 : b[sort] === first ? 1 : String(a[sort]).localeCompare(String(b[sort]))));
  }
  return rows;
}

export function findChannelsHandler(
  ctx: SlackContext,
  input: { name: string; includeArchived: boolean; includePrivate: boolean; onlyMember: boolean },
) {
  return pages(ctx, "channels", input);
}

export function readHistoryHandler(
  ctx: SlackContext,
  input: { channel: string; limit: number; oldest?: string; latest?: string; cursor?: string },
) {
  return single<{ messages: Message[]; nextCursor: string | null }>(ctx, "history", input);
}

export function readThreadHandler(ctx: SlackContext, input: { channel: string; threadTs: string; limit: number }) {
  return single<{ messages: Message[] }>(ctx, "thread", input);
}

export function searchMessagesHandler(ctx: SlackContext, input: { query: string; count: number; page: number }) {
  return single<Match[]>(ctx, "search", input);
}

export function findUsersHandler(ctx: SlackContext, input: { name: string; includeBots: boolean }) {
  return pages(ctx, "users", input);
}

export function getUsersHandler(ctx: SlackContext, input: { ids: readonly string[] }) {
  return batch<User>(ctx, "user", input);
}

export function getPresenceHandler(ctx: SlackContext, input: { ids: readonly string[] }) {
  return batch<{ id: string; presence: string }>(ctx, "presence", input);
}

export function channelInfoHandler(ctx: SlackContext, input: { channel: string }) {
  return single<{ isMember: boolean; isGroupDm: boolean }>(ctx, "info", input);
}

export function dmChannelHandler(ctx: SlackContext, input: { userId: string }) {
  return pages(ctx, "dm", input);
}

export function whoAmIHandler(ctx: SlackContext) {
  return single<{ userId: string; user: string; team: string; teamId: string; url: string }>(ctx, "identity", {});
}

export function listScheduledMessagesHandler(ctx: SlackContext, input: { channel?: string }) {
  return pages(ctx, "scheduled", input);
}

export async function grantedScopes(ctx: SlackContext, { required }: { required: readonly string[] }) {
  const response = await ctx.fetch("https://slack.com/api/auth.test", {
    method: "POST",
    redirect: "manual",
    signal: boundedSignal(ctx.signal),
    headers: ctx.user.accounts.slack.headers(),
  });
  rejectRedirect(response);
  const body = (await response.json()) as Record<string, unknown>;
  if (body.ok !== true) throw new SlackApiError(`Slack auth.test failed: ${String(body.error)}.`, String(body.error));
  return core<{ scopes: string[]; missing: string[] }>("read.scopes", {
    header: response.headers.get("x-oauth-scopes"),
    required,
  });
}

function delay(ms: number, signal: AbortSignal | undefined) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

type Carrier = {
  message: {
    ts?: string;
    thread_ts?: string;
    user?: string;
    bot_id?: string;
    username?: string;
    text?: string;
    reply_count?: number;
    subtype?: string;
    files?: { id?: string; name?: string; title?: string; mimetype?: string; permalink?: string }[];
  };
  ts: string;
};

export async function confirmShare(
  ctx: SlackContext,
  channel: string,
  threadTs: string | undefined,
  fileIds: readonly string[],
  startedAtSeconds: number,
) {
  const input = { channel, threadTs, fileIds, startedAtSeconds };
  const { method, params, timeoutMs } = core<Request & { timeoutMs: number }>("read.request", { kind: "confirm", input });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let messages: unknown;
    try {
      messages = (await callSlack(ctx, method, params)).messages;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return core<never>("read.confirm", { ...input, reason });
    }
    const result = core<Carrier | { delayMs: number }>("read.confirm", {
      ...input,
      messages,
      remainingMs: deadline - Date.now(),
    });
    if ("ts" in result) return result;
    await delay(result.delayMs, ctx.signal);
  }
}

function base64Of(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

export async function downloadHandler(ctx: SlackContext, input: { file: string; thumbnail?: number }) {
  const { method, params } = core<Request>("read.request", { kind: "download", input });
  const info = (await callSlack(ctx, method, params)).file;
  const { name, fileType, source, size } = core<{ name: string; fileType: string; source: string; size: number | null }>(
    "read.download",
    { input, info },
  );
  const url = new URL(source);
  const maxBytes = core<number>("read.authorize", {
    ...input,
    fileType,
    size,
    protocol: url.protocol,
    host: url.host,
    credentials: Boolean(url.username || url.password),
  });
  const response = await ctx.fetch(url.toString(), {
    signal: boundedSignal(ctx.signal),
    redirect: "manual",
    headers: ctx.user.accounts.slack.headers(),
  });
  rejectRedirect(response);
  const { image, mimeType } = core<{ image: boolean; mimeType: string }>("read.media", {
    ...input,
    fileType,
    status: response.status,
    contentType: response.headers.get("content-type") ?? undefined,
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing file body");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > maxBytes) {
      await reader.cancel();
      throw new Error("File exceeds 20 MiB");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const data = base64Of(bytes);
  const content: JsonObject = image
    ? { type: "image", mimeType, data }
    : { type: "resource", resource: { uri: `file:///${encodeURIComponent(name)}`, mimeType, blob: data } };
  return { id: input.file, name, mimetype: mimeType, bytes: length, thumbnail: input.thumbnail ?? null, content };
}
