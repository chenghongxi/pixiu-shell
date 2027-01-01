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
    if not re.fullmatch(r"(?:(?:python|node(?:js)?|ruby|perl|php)(?:\d+(?:\.\d+)*)?|(?:ba|da|k|z)?sh|busybox)", exe):
        return
    path = args[1].decode()
    parts = path.lstrip("/").split("/")
    if path.startswith("-") or ".." in parts or parts[0] in ("proc", "sys", "dev", "run", "etc"):
        return
    return path, parts


def source():
    script = entry()
    if not script:
        sys.exit(4)
    path, parts = script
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
    lines = data[:8192].decode("utf8", "replace").splitlines()
    numbered = "\n".join("%d: %s" % item for item in enumerate(lines, 1))
    return "{} (static{})\n{}".format(parts[-1], ", truncated" if len(data) > 8192 else "",
                                      numbered[:11000])


def snapshot():
    tasks = {}
    for tid in os.listdir(root + "/task")[:512]:
        try:
            tasks[tid] = counters(root + "/task/" + tid)
        except (OSError, ValueError):
            continue
    return tasks


def jvm_tool():
    if exe != "java":
        return
    if shutil.which("jcmd"):
        return ["jcmd", pid, "Thread.print"]
    if shutil.which("jstack"):
        return ["jstack", pid]
    # Never launch a binary from a target-controlled directory.
    java = initial[0]
    home = os.path.dirname(os.path.dirname(java))
    release = home + "/release"
    if not os.path.samefile(java, root + "/exe") or not os.path.isfile(release):
        return
    path = java
    while path != "/":
        st = os.lstat(path)
        if st.st_uid != 0 or stat.S_ISLNK(st.st_mode):
            return
        if st.st_mode & 0o022 and not (stat.S_ISDIR(st.st_mode) and st.st_mode & stat.S_ISVTX):
            return
        path = os.path.dirname(path)
    if b"jdk.jcmd" in read(release, 16384):
        return [java, "-m", "jdk.jcmd/sun.tools.jcmd.JCmd", pid, "Thread.print"]


def discover():
    methods = []
    if shutil.which("perf"):
        methods.append("cpu")
    if jvm_tool():
        methods.append("jvm")
    if exe.startswith("python") and (shutil.which("py-spy") or sys.version_info >= (3, 14)):
        methods.append("python")
    if entry():
        methods.append("entry")
    return "modes " + " ".join(methods)


def cpu():
    record = ["perf", "record", "-q", "-e", "cpu-clock:u", "-F", "49",
              "--call-graph", "fp", "--no-buildid", "-p", pid, "-o", "-", "--", "sleep", "2"]
    env = dict(os.environ, DEBUGINFOD_URLS="")
    with subprocess.Popen(record, stdout=subprocess.PIPE) as recorder:
        decoded = subprocess.run(["perf", "script", "-i", "-", "--max-stack", "12",
                                  "-F", "pid,tid,ip,sym,dso,srcline"],
                                 stdin=recorder.stdout, stdout=subprocess.PIPE, check=True, env=env)
        if recorder.wait():
            sys.exit(4)
    counts = collections.Counter()
    paths = collections.Counter()
    for block in re.split(r"(?m)(?=^[ \t]*\d+/[ \t]*\d+\s)", decoded.stdout.decode(errors="replace")):
        match = re.match(r"\s*(\d+)/\s*(\d+)\s+", block)
        if not match or match[1] != pid:
            continue
        frames = []
        for line in block[match.end():].splitlines():
            frame = re.match(r"\s*[0-9a-f]+\s+(.+)$", line)
            if frame:
                symbol, sep, module = frame[1].rpartition(" (")
                symbol = re.sub(r"\+0x[0-9a-f]+$", "", symbol if sep else frame[1])
                if not symbol or symbol.startswith(("0x", "[unknown]")):
                    symbol = "[unknown]"
                image = os.path.basename(module.rstrip(")"))[:64] + "!" if sep else ""
                frames.append(image + symbol[:128])
                continue
            location = re.search(r"([^/\s]+:\d+)(?: \(inlined\))?\s*$", line)
            if frames and location and not location[1].startswith("?"):
                frames[-1] += "@" + location[0].strip()[:96]
        if frames:
            counts[(match[2], frames[0])] += 1
            if len(frames) > 1:
                paths[(match[2], " <- ".join(frames)[:850])] += 1
    if not counts:
        sys.exit(4)
    lines = ["user CPU 2s @49Hz samples=%d (top 10)" % sum(counts.values())]
    for (tid, symbol), count in counts.most_common(10):
        lines.append("TID %s %s hits=%d" % (tid, symbol, count))
    for (tid, stack), count in paths.most_common(5):
        lines.append("TID %s stack hits=%d %s" % (tid, count, stack))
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
    cmd = jvm_tool() if java else [spy, "dump", "--pid", pid, "--nonblocking"]
    if java and not cmd:
        sys.exit(4)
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
