use core::{
    alloc::{GlobalAlloc, Layout},
    ffi::c_void,
    ptr,
};

#[link(name = "c")]
unsafe extern "C" {
    fn posix_memalign(out: *mut *mut c_void, align: usize, size: usize) -> i32;
    fn free(p: *mut c_void);
    fn _exit(status: i32) -> !;
}

struct System;
#[global_allocator]
static ALLOC: System = System;

// POSIX accepts power-of-two alignments at least one pointer wide and
// guarantees that successful allocations can be released with free.
unsafe impl GlobalAlloc for System {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let mut p = ptr::null_mut();
        if unsafe {
            posix_memalign(
                &mut p,
                layout.align().max(size_of::<usize>()),
                layout.size(),
            )
        } != 0
        {
            return ptr::null_mut();
        }
        p.cast()
    }
    unsafe fn dealloc(&self, p: *mut u8, _: Layout) {
        unsafe { free(p.cast()) }
    }
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unsafe { _exit(78) }
}

// Precompiled alloc can still reference the unwind ABI in abort builds.
// No unwinding may cross the launcher entry point.
#[unsafe(no_mangle)]
extern "C" fn rust_eh_personality() -> ! {
    unsafe { _exit(78) }
}
// The static musl build has no unwinder library to take this from.
#[unsafe(no_mangle)]
extern "C" fn _Unwind_Resume() -> ! {
    unsafe { _exit(78) }
}
