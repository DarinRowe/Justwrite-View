/** Build-time Brotli-compressed WASM, encoded as base64. */
declare module "silk-wasm/lib/silk.wasm" {
	const compressedSilkWasm: string;
	export default compressedSilkWasm;
}
