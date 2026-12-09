"""Run a command in a pty of a fixed size inside a real terminal (st), relaying
the terminal both ways, and also write any hex bytes appended to a FIFO into
the command's input. st stays the terminal that answers the TUI's queries and
draws it; the FIFO delivers exact key bytes (kitty protocol) that synthetic X
key events can't produce reliably.

  python3 -I inject-relay.py FIFO COLS ROWS CELLFILE -- COMMAND...

Before starting COMMAND it asks st for its cell size (CSI 16t) and writes
"WIDTH HEIGHT" pixels to CELLFILE, so a screenshot can be cropped to the
COLS x ROWS area. Each FIFO line is hex (spaces allowed). RELAY_SAVE=PREFIX
keeps what the TUI wrote (PREFIX.out) and when each chunk arrived
(PREFIX.timing, "MS OFFSET"), for scripts/dev/tui-frames.ts; key lines are
logged with their time in PREFIX.keys.
"""
import fcntl, os, pty, re, select, signal, struct, sys, termios, time, tty

fifo, cols, rows, cellfile = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
save = os.environ.get("RELAY_SAVE")
save_out = open(save + ".out", "wb") if save else None
save_timing = open(save + ".timing", "w") if save else None
save_keys = open(save + ".keys", "w") if save else None
saved = 0
t0 = time.monotonic()
command = sys.argv[sys.argv.index("--") + 1:]

old = termios.tcgetattr(0)
tty.setraw(0)
try:
    os.write(1, b"\x1b[16t")
    reply, deadline = b"", time.time() + 2
    while time.time() < deadline and not re.search(rb"\x1b\[6;\d+;\d+t", reply):
        ready, _, _ = select.select([0], [], [], 0.1)
        if ready:
            reply += os.read(0, 1024)
    match = re.search(rb"\x1b\[6;(\d+);(\d+)t", reply)
    with open(cellfile, "w") as out:
        out.write(f"{int(match.group(2))} {int(match.group(1))}\n" if match else "unknown\n")

    pid, fd = pty.fork()
    if pid == 0:
        os.execvp(command[0], command)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.kill(pid, signal.SIGWINCH)
    if not os.path.exists(fifo):
        os.mkfifo(fifo)
    fifo_fd = os.open(fifo, os.O_RDWR | os.O_NONBLOCK)
    pending = b""
    while True:
        try:
            ready, _, _ = select.select([0, fd, fifo_fd], [], [])
        except InterruptedError:
            continue
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            if save_out:
                save_timing.write(f"{round((time.monotonic() - t0) * 1000)} {saved}\n"); save_timing.flush()
                save_out.write(data); save_out.flush(); saved += len(data)
            while data:
                data = data[os.write(1, data):]
        if 0 in ready:
            data = os.read(0, 65536)
            if data:
                os.write(fd, data)
        if fifo_fd in ready:
            pending += os.read(fifo_fd, 65536)
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                hexed = line.decode().replace(" ", "")
                if hexed:
                    if save_keys:
                        save_keys.write(f"{round((time.monotonic() - t0) * 1000)} {hexed}\n"); save_keys.flush()
                    os.write(fd, bytes.fromhex(hexed))
    os.waitpid(pid, 0)
finally:
    termios.tcsetattr(0, termios.TCSADRAIN, old)
