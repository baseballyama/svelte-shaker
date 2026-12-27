//! Room for recursion as deep as an AST (`MAX_AST_DEPTH`) or a chain of modules.

#[cfg(not(target_arch = "wasm32"))]
const BYTES_PER_LEVEL: usize = 64 << 10;

/// Threads whose stack holds the deepest AST the engine accepts.
#[cfg(not(target_arch = "wasm32"))]
pub struct DeepStack(rayon::ThreadPool);

#[cfg(not(target_arch = "wasm32"))]
impl DeepStack {
    /// How rayon spells one thread per core.
    pub const ALL_CORES: usize = 0;

    pub fn new(threads: usize) -> Result<Self, String> {
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .stack_size(crate::parse::MAX_AST_DEPTH * BYTES_PER_LEVEL)
            .build()
            .map(DeepStack)
            .map_err(|e| format!("thread pool: {e}"))
    }

    pub fn run<T: Send>(&self, work: impl FnOnce() -> T + Send) -> T {
        self.0.install(work)
    }
}

/// WebAssembly has the one thread, whose stack the JS host limits: exceeding it throws a
/// `RangeError` instead of ending the process.
#[cfg(target_arch = "wasm32")]
pub struct DeepStack;

#[cfg(target_arch = "wasm32")]
impl DeepStack {
    pub const ALL_CORES: usize = 0;

    pub fn new(_threads: usize) -> Result<Self, String> {
        Ok(DeepStack)
    }

    pub fn run<T>(&self, work: impl FnOnce() -> T) -> T {
        work()
    }
}
