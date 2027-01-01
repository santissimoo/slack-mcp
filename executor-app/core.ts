import { create } from "./blood.generated.js";

export class Refusal extends Error {}

export function core<T>(op: string, data: Record<string, unknown>): T {
  const bytes = new TextEncoder().encode(JSON.stringify({ op, data }));
  const blood = create();
  blood.__wasm_call_ctors();
  const input = blood.blood_alloc(bytes.length, 16);
  if (!input) throw new Error("Cannot allocate Slack input");
  new Uint8Array(blood.memory.buffer, input, bytes.length).set(bytes);
  let capacity = Math.max(4096, bytes.length);
  for (let pass = 0; pass < 2; pass++) {
    const output = blood.blood_alloc(capacity, 16);
    if (!output) throw new Error("Cannot allocate Slack output");
    const size = blood.slack_call(input, bytes.length, output, capacity) >>> 0;
    if (!size || size > 128 * 1024 ** 2) throw new Error("Invalid Slack core response");
    if (size > capacity) {
      capacity = size;
      continue;
    }
    const encoded = new Uint8Array(blood.memory.buffer, output, size);
    const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(encoded));
    if (reply.error) throw new Refusal(reply.error);
    if (!Object.hasOwn(reply, "value")) throw new Error("Missing Slack core response");
    return reply.value;
  }
  throw new Error("Inconsistent Slack core response size");
}
