// The parts of Bun's FFI that `processes.ts` uses; the project doesn't depend on Bun's types.
declare module "bun:ffi" {
  type Type = "ptr" | "i32" | "u32";
  export function dlopen<Symbols extends Record<string, { args: Type[]; returns: Type }>>(
    library: string,
    symbols: Symbols,
  ): { symbols: Record<keyof Symbols, (...args: (number | ArrayBufferView | null)[]) => number> };
  export function ptr(view: ArrayBufferView): number;
}
