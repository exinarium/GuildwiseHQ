"""Runs a command with no network: a seccomp filter makes socket() (except AF_UNIX) and io_uring_setup() fail with EPERM.

Usage: python net-jail.py -- <program> [args...]

The filter is installed on this process, probed (opening an AF_INET or AF_INET6 socket must fail, an AF_UNIX
socket must work), and then the command is exec'd. The filter survives exec and is inherited by every thread and child.
Standard library only. AF_UNIX is allowed because libcuda opens local sockets: without it torch.cuda.is_available() is False. Network isolation is unchanged: an AF_UNIX socket cannot
leave the machine, and every other family (AF_INET, AF_INET6, AF_NETLINK, AF_PACKET ...) still fails with EPERM.
If anything fails, it writes {"error":"isolation_unavailable","reason":...} to stderr and exits 97: the command never
runs without the filter.
"""

import ctypes
import json
import os
import platform
import socket
import struct
import sys

JAIL_EXIT = 97

# platform.machine() -> (AUDIT_ARCH, nr(socket), nr(io_uring_setup), has_x32)
ARCHES = {
    'x86_64': (0xC000003E, 41, 425, True),
    'aarch64': (0xC00000B7, 198, 425, False),
}

PR_SET_NO_NEW_PRIVS = 38
PR_SET_SECCOMP = 22
SECCOMP_MODE_FILTER = 2
SECCOMP_RET_KILL_PROCESS = 0x80000000
SECCOMP_RET_ERRNO = 0x00050000
SECCOMP_RET_ALLOW = 0x7FFF0000
EPERM = 1
AF_UNIX = 1
ARGS0_LOW = 16  # seccomp_data.args[0], low 32 bits (little endian): the socket() family
X32_SYSCALL_BIT = 0x40000000

BPF_LD_W_ABS = 0x20
BPF_JEQ_K = 0x15
BPF_JGE_K = 0x35
BPF_RET_K = 0x06


def refuse(reason):
    sys.stderr.write(json.dumps({'error': 'isolation_unavailable', 'reason': reason}) + '\n')
    sys.stderr.flush()
    os._exit(JAIL_EXIT)


def program(audit_arch, nr_socket, nr_io_uring, has_x32):
    errno = SECCOMP_RET_ERRNO | EPERM
    prog = [
        (BPF_LD_W_ABS, 0, 0, 4),  # A = arch
        (BPF_JEQ_K, 1, 0, audit_arch),  # native: skip the kill
        (BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS),  # a foreign ABI (i386 socketcall ...): kill
        (BPF_LD_W_ABS, 0, 0, 0),  # A = syscall nr
    ]
    if has_x32:
        prog += [(BPF_JGE_K, 0, 1, X32_SYSCALL_BIT), (BPF_RET_K, 0, 0, errno)]
    prog += [
        (BPF_JEQ_K, 0, 1, nr_io_uring),
        (BPF_RET_K, 0, 0, errno),
        (BPF_JEQ_K, 0, 3, nr_socket),  # socket(): allow only AF_UNIX
        (BPF_LD_W_ABS, 0, 0, ARGS0_LOW),
        (BPF_JEQ_K, 1, 0, AF_UNIX),
        (BPF_RET_K, 0, 0, errno),
        (BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW),
    ]
    return prog


class SockFprog(ctypes.Structure):
    _fields_ = [('len', ctypes.c_ushort), ('filter', ctypes.c_void_p)]


def install():
    arch = ARCHES.get(platform.machine())
    if arch is None:
        refuse('unsupported architecture ' + platform.machine())
    if not sys.platform.startswith('linux'):
        refuse('not Linux')
    prog = program(*arch)
    raw = b''.join(struct.pack('HBBI', *ins) for ins in prog)
    buf = ctypes.create_string_buffer(raw, len(raw))
    fprog = SockFprog(len(prog), ctypes.cast(buf, ctypes.c_void_p))
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong]
    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, None, 0, 0) != 0:
        refuse('PR_SET_NO_NEW_PRIVS failed: errno %d' % ctypes.get_errno())
    if libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.addressof(fprog), 0, 0) != 0:
        refuse('PR_SET_SECCOMP failed: errno %d' % ctypes.get_errno())


def probe():
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            s = socket.socket(family, socket.SOCK_STREAM)
        except PermissionError:
            continue
        except OSError as e:
            refuse('socket probe failed unexpectedly: %s' % e.__class__.__name__)
        s.close()
        refuse('socket probe succeeded: the filter does not hold')
    try:
        socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).close()
    except OSError as e:
        refuse('AF_UNIX probe failed: %s' % e.__class__.__name__)


def main(argv):
    if '--' not in argv:
        refuse('usage: net-jail.py -- <program> [args...]')
    cmd = argv[argv.index('--') + 1:]
    if not cmd:
        refuse('no command')
    try:
        install()
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001 - any failure refuses
        refuse('filter failed: %s' % e.__class__.__name__)
    probe()
    try:
        os.execv(cmd[0], cmd)
    except OSError as e:
        refuse('exec failed: %s' % e.strerror)


if __name__ == '__main__':
    main(sys.argv[1:])
