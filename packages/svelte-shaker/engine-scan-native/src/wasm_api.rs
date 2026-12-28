//! What the WebAssembly module exports, driven by `src/wasm-engine.ts`.
//!
//! A call takes the UTF-8 text the host wrote to a buffer from [`alloc`], and returns
//! whether it succeeded; the host then reads the result, or the error message, from
//! [`output_ptr`] and [`output_len`].  One instance holds one session.  A panic traps, and
//! the instance must not be used after that.

use std::cell::RefCell;

use crate::session::ShakeSession;

thread_local! {
    static SESSION: RefCell<Option<ShakeSession>> = const { RefCell::new(None) };
    static OUTPUT: RefCell<String> = const { RefCell::new(String::new()) };
}

/// A buffer for `len` bytes of input, freed by the call it is passed to.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0_u8; len].into_boxed_slice()).cast()
}

/// # Safety
/// `ptr` comes from `alloc(len)` and is passed to one call only.
unsafe fn call(ptr: *mut u8, len: usize, run: impl FnOnce(&str) -> Result<String, String>) -> bool {
    let input = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let result = match std::str::from_utf8(&input) {
        Ok(input) => run(input),
        Err(e) => Err(format!("input: {e}")),
    };
    let succeeded = result.is_ok();
    OUTPUT.set(result.unwrap_or_else(|message| message));
    succeeded
}

#[no_mangle]
pub extern "C" fn output_ptr() -> *const u8 {
    OUTPUT.with_borrow(|output| output.as_ptr())
}

#[no_mangle]
pub extern "C" fn output_len() -> usize {
    OUTPUT.with_borrow(String::len)
}

/// # Safety
/// See [`call`].
#[no_mangle]
pub unsafe extern "C" fn graph_regressions(ptr: *mut u8, len: usize) -> bool {
    call(ptr, len, crate::graph_regressions)
}

/// # Safety
/// See [`call`].
#[no_mangle]
pub unsafe extern "C" fn session_load(ptr: *mut u8, len: usize) -> bool {
    call(ptr, len, |input| {
        let mut session = ShakeSession::new()?;
        let loaded = session.load(input)?;
        SESSION.set(Some(session));
        Ok(loaded)
    })
}

/// # Safety
/// See [`call`].
#[no_mangle]
pub unsafe extern "C" fn session_shake(ptr: *mut u8, len: usize) -> bool {
    call(ptr, len, |options| with_session(|session| session.shake(options)))
}

/// # Safety
/// See [`call`].
#[no_mangle]
pub unsafe extern "C" fn session_explain(ptr: *mut u8, len: usize) -> bool {
    call(ptr, len, |_| with_session(ShakeSession::explain))
}

fn with_session(run: impl FnOnce(&ShakeSession) -> Result<String, String>) -> Result<String, String> {
    SESSION.with_borrow(|session| run(session.as_ref().ok_or("nothing was loaded")?))
}
