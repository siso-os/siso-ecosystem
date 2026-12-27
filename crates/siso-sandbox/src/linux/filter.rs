use super::{Result, prctl};
use alloc::{vec, vec::Vec};

#[cfg(target_arch = "x86_64")]
const ARCH: (u32, u32, u32) = (0xc000003e, 41, 42);
#[cfg(target_arch = "aarch64")]
const ARCH: (u32, u32, u32) = (0xc00000b7, 198, 203);

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
struct Ins(u16, u8, u8, u32);
#[repr(C)]
struct Program {
    len: u16,
    filter: *const Ins,
}

const ALLOW: Ins = Ins(6, 0, 0, 0x7fff0000);
const DENY: Ins = Ins(6, 0, 0, 0x50001); // SECCOMP_RET_ERRNO | EPERM
fn load(offset: u32) -> Ins {
    Ins(0x20, 0, 0, offset)
}
fn eq(k: u32, yes: u8, no: u8) -> Ins {
    Ins(0x15, yes, no, k)
}

fn program(ports: bool) -> Vec<Ins> {
    let (arch, socket, connect) = ARCH;
    let mut code = vec![
        load(4),
        eq(arch, 1, 0),
        Ins(6, 0, 0, 0x80000000), // kill foreign ABI
        load(0),
        Ins(0x35, 0, 1, 0x40000000),
        DENY, // reject x32
        eq(425, 0, 1),
        DENY, // io_uring_setup
        eq(connect, 0, 1),
        if ports { ALLOW } else { DENY },
        eq(socket, 1, 0),
        ALLOW,
        load(16),
        eq(1, 0, 1),
        ALLOW, // AF_UNIX
    ];
    if ports {
        // Landlock checks the destination port. Allow only TCP streams.
        code.extend([
            eq(2, 1, 0),
            eq(10, 0, 6),
            load(24),
            Ins(0x54, 0, 0, 15),
            eq(1, 0, 3),
            load(32),
            eq(0, 2, 0),
            eq(6, 1, 0),
        ]);
    }
    code.extend([DENY, ALLOW]);
    code
}

pub(super) fn install(ports: bool) -> Result<()> {
    let code = program(ports);
    let prog = Program {
        len: code.len() as u16,
        filter: code.as_ptr(),
    };
    // PR_SET_SECCOMP, SECCOMP_MODE_FILTER. Kernel copies both buffers.
    if unsafe { prctl(22, 2usize, &prog, 0usize, 0usize) } != 0 {
        return Err("seccomp");
    }
    Ok(())
}

#[test]
fn layout() {
    assert_eq!(size_of::<Ins>(), 8);
    for ports in [false, true] {
        let code = program(ports);
        assert_eq!(code[1], eq(ARCH.0, 1, 0));
        assert_eq!(code[9], if ports { ALLOW } else { DENY });
        for (i, Ins(op, t, f, _)) in code.iter().copied().enumerate() {
            if op & 7 == 5 {
                assert!(i + 1 + usize::from(t.max(f)) < code.len());
            }
        }
    }
}
