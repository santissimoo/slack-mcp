export function rejectRedirect(response: Response) {
  if (response.status >= 300 && response.status < 400) throw new Error("Unexpected HTTP redirect.");
}

export type SlackParams = Record<string, string | number | boolean | undefined>;

export class SlackApiError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export type SlackContext = {
  fetch(input: string, init: RequestInit): Promise<Response>;
  signal?: AbortSignal;
  user: { accounts: { slack: { headers(): Record<string, string> } } };
};

// Bound network calls across system sleep and connection loss.
const requestTimeoutMs = 20_000;
export const boundedSignal = (signal: AbortSignal | undefined) =>
  AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(requestTimeoutMs)]);

// FORM posts urlencoded fields: files.* methods read array arguments such as `files` only as JSON strings in a form body.
export async function callSlack(
  ctx: SlackContext,
  method: string,
  params: SlackParams,
  httpMethod: "GET" | "POST" | "FORM" = "GET",
) {
  const definedParams = Object.entries(params).filter(([, value]) => value !== undefined) as [
    string,
    string | number | boolean,
  ][];
  const encoded = new URLSearchParams(definedParams.map(([key, value]) => [key, String(value)]));
  const url = `https://slack.com/api/${method}`;
  const response =
    httpMethod === "GET"
      ? await ctx.fetch(`${url}?${encoded}`, {
          redirect: "manual",
          signal: boundedSignal(ctx.signal),
          headers: ctx.user.accounts.slack.headers(),
        })
      : httpMethod === "FORM"
        ? await ctx.fetch(url, {
            method: "POST",
            redirect: "manual",
            signal: boundedSignal(ctx.signal),
            headers: { ...ctx.user.accounts.slack.headers(), "content-type": "application/x-www-form-urlencoded" },
            body: encoded.toString(),
          })
        : await ctx.fetch(url, {
            method: "POST",
            redirect: "manual",
            signal: boundedSignal(ctx.signal),
            headers: { ...ctx.user.accounts.slack.headers(), "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify(Object.fromEntries(definedParams)),
          });
  rejectRedirect(response);
  if (response.status === 429)
    throw new SlackApiError(
      `Slack rate limited ${method}; retry after ${response.headers.get("retry-after") ?? "a few"} seconds.`,
      "ratelimited",
    );
  const body = (await response.json()) as Record<string, unknown>;
  if (body.ok !== true) {
    const needed = typeof body.needed === "string" ? ` (needs scope ${body.needed})` : "";
    throw new SlackApiError(`Slack ${method} failed: ${String(body.error)}${needed}.`, String(body.error));
  }
  return body;
}
