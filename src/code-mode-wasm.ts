// @ts-expect-error Bun embeds the file in a compiled binary and resolves the import to its path there.
import wasmPath from 'quickjs-wasi/quickjs.wasm' with { type: 'file' };

export default wasmPath as string;
