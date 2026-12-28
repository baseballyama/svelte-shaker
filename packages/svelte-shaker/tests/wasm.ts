/** `SHAKER_TEST_ENGINE=wasm` runs the tests on the WebAssembly build of the engine. */
export const TESTS_WASM = process.env['SHAKER_TEST_ENGINE'] === 'wasm';
