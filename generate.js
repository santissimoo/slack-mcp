const source = await Bun.file("build/raw.js").text();
const end = source.indexOf("export var memory = retasmFunc.memory;");
if (end < 0 || !source.includes("export var slack_call = retasmFunc.slack_call;"))
  throw new Error("Unexpected wasm2js export format");

// A trap can leave the runtime stack or allocator inconsistent. Each call owns its heap.
await Bun.write("build/isolated.js", "export function create() {\n" + source.slice(0, end) + "\nreturn retasmFunc;\n}\n");
