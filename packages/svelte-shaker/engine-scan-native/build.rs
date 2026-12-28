/// WebAssembly reserves the stack up front. The JS host's own limit on nested calls is
/// reached first, and exceeding that one throws instead of corrupting memory.
const WASM_STACK_BYTES: usize = 64 << 20;

fn main() {
    if std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32") {
        println!("cargo:rustc-link-arg=-zstack-size={WASM_STACK_BYTES}");
    } else {
        napi_build::setup();
    }
}
