"""Bounded Linux sampler. Executed on the SSH host, never in the target image."""
import collections
import os
import re
import shutil
import stat
import subprocess
import sys
import time

pid, start, name, mode = sys.argv[1:]
root = "/proc/" + pid


def read(path, size=2048):
    with open(path, "rb") as f:
        return f.read(size)


def counters(path):
    comm, fields = read(path + "/stat").rsplit(b") ", 1)
    fields = fields.split()
    return (comm.split(b"(", 1)[1].decode(), fields[19].decode(),
            fields[0].decode(), int(fields[11]), int(fields[12]))


def identity():
    try:
        if counters(root)[:2] == (name, start):
            return os.readlink(root + "/exe"), read(root + "/cgroup", 65536)
    except (OSError, ValueError):
        pass
    sys.exit(3)


def entry():
    # Only argv[1] of a direct interpreter invocation. Never accept a model path.
    args = read(root + "/cmdline", 4096).split(b"\0")
    if len(args) < 3 or not re.fullmatch(rb"[a-zA-Z0-9_./-]+\.(sh|bash|py|js|mjs|rb|pl|php)", args[1]):
        return
    if not re.fullmatch(r"(?:python[\d.]*|(?:ba|da|k|z)?sh|busybox|node(?:js)?|ruby|perl|php)", exe):
        return
    path = args[1].decode()
    parts = path.lstrip("/").split("/")
    if path.startswith("-") or ".." in parts or parts[0] in ("proc", "sys", "dev", "run", "etc"):
        return
    return path, parts


def source():
    path, parts = entry()
    fd = os.open(root + ("/root" if path.startswith("/") else "/cwd"), os.O_DIRECTORY)
    dev = os.fstat(fd).st_dev
    for i, part in enumerate(parts):
        flags = os.O_NOFOLLOW | (os.O_DIRECTORY if i < len(parts) - 1 else os.O_NONBLOCK)
        child = os.open(part, flags, dir_fd=fd)
        os.close(fd)
        fd = child
        if os.fstat(fd).st_dev != dev:
            sys.exit(4)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        sys.exit(4)
    data = os.read(fd, 8193)
    if not data or b"\0" in data:
        sys.exit(4)
    return "{} (static{})\n{}".format(parts[-1], ", truncated" if len(data) > 8192 else "",
                                      data[:8192].decode("utf8", "replace"))


def snapshot():
    tasks = {}
    for tid in os.listdir(root + "/task")[:512]:
        try:
            tasks[tid] = counters(root + "/task/" + tid)
        except (OSError, ValueError):
            continue
    return tasks


def discover():
    methods = []
    if shutil.which("perf"):
        methods.append("cpu")
    if exe == "java" and shutil.which("jcmd"):
        methods.append("jvm")
    if exe.startswith("python") and (shutil.which("py-spy") or sys.version_info >= (3, 14)):
        methods.append("python")
    if entry():
        methods.append("entry")
    return "modes " + " ".join(methods)


def cpu():
    record = ["perf", "record", "-q", "-e", "cpu-clock:u", "-F", "49",
              "--no-buildid", "-p", pid, "-o", "-", "--", "sleep", "2"]
    with subprocess.Popen(record, stdout=subprocess.PIPE) as recorder:
        decoded = subprocess.run(["perf", "script", "-i", "-", "-F", "pid,tid,ip,sym,dso"],
                                 stdin=recorder.stdout, stdout=subprocess.PIPE, check=True)
        if recorder.wait():
            sys.exit(4)
    counts = collections.Counter()
    for line in decoded.stdout.decode(errors="replace").splitlines():
        match = re.match(r"\s*(\d+)/\s*(\d+)\s+[0-9a-f]+\s+(.*?)\s+\((.*)\)$", line)
        if match and match[1] == pid:
            sym = match[3]
            if not sym or sym.startswith(("0x", "[unknown]")):
                sym = "[unknown]"
            counts[(match[2], sym[:128], os.path.basename(match[4])[:64])] += 1
    if not counts:
        sys.exit(4)
    lines = ["user CPU 2s @49Hz samples=%d (top 10)" % sum(counts.values())]
    for (tid, symbol, module), count in counts.most_common(10):
        lines.append("TID %s %s %s hits=%d" % (tid, module, symbol, count))
    return "\n".join(lines)


def stacks():
    counts = collections.Counter()
    java = mode == "jvm"
    if not (exe == "java" if java else exe.startswith("python")):
        sys.exit(4)
    tids = {}
    for tid in os.listdir(root + "/task")[:512]:
        try:
            ns = re.search(rb"^NSpid:\s*([\d \t]+)", read(root + "/task/" + tid + "/status"), re.M)
            if ns:
                tids[int(ns[1].split()[-1])] = tid
        except OSError:
            pass
    spy = shutil.which("py-spy")
    if not java and not spy:
        import _remote_debugging
        sampler = _remote_debugging.RemoteUnwinder(int(pid), all_threads=True)
    before = snapshot()
    for sample in range(3):
        if sample:
            time.sleep(.25)
        if identity() != initial:
            sys.exit(3)
        if not java and not spy:
            for tid, frames in sampler.get_stack_trace():
                stack = ["%s(%s:%s)" % (f.funcname, os.path.basename(f.filename), f.lineno)
                         for f in frames[:4]]
                if stack:
                    counts[(tids.get(tid, str(tid)), " <- ".join(stack))] += 1
            continue
        cmd = ["jcmd", pid, "Thread.print"] if java else [spy, "dump", "--pid", pid, "--nonblocking"]
        data = subprocess.check_output(cmd, timeout=2).decode(errors="replace")
        for block in re.split(r'(?m)(?=^"|^Thread )', data):
            match = re.search(r"nid=(0x[0-9a-fA-F]+|\d+)" if java else r"^Thread (\d+)", block)
            if not match or (java and "Thread.State: RUNNABLE" not in block):
                continue
            tid = int(match[1], 0)
            frames = re.findall(r"(?m)^\s+at ([^\n]+)" if java else r"(?m)^    ([^\n]+)", block)
            if frames:
                counts[(tids.get(tid, str(tid)), " <- ".join(frames[:4]))] += 1
    if not counts:
        sys.exit(4)
    after = snapshot()

    def priority(item):
        (tid, _), hits = item
        a, b = before.get(tid), after.get(tid)
        ticks = sum(b[3:]) - sum(a[3:]) if a and b and a[1] == b[1] else 0
        return ticks, hits

    return "\n".join("TID %s snapshots=%d/3 %s" % (tid, n, stack[:400])
                     for (tid, stack), n in sorted(counts.items(), key=priority, reverse=True)[:10])


initial = identity()
exe = os.path.basename(initial[0])
try:
    result = {"discover": discover, "cpu": cpu, "entry": source, "jvm": stacks, "python": stacks}[mode]()
except (OSError, ValueError, TypeError, ImportError, AttributeError, RuntimeError, subprocess.SubprocessError):
    sys.exit(4)
if identity() != initial:
    sys.exit(3)
print(result)
