export function create(): {
  memory: { readonly buffer: ArrayBuffer };
  __wasm_call_ctors(): void;
  blood_alloc(size: number, alignment: number): number;
  slack_call(input: number, bytes: number, output: number, capacity: number): number;
};
