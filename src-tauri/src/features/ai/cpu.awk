# Linux /proc counters, in clock ticks. Guest time is already part of user/nice.
function host(    file, n) {
    file = "/proc/stat"
    if ((getline < file) != 1 || $1 != "cpu" || NF < 9) exit 1
    busy = $2 + $3 + $4 + $7 + $8
    idle = $5
    waitio = $6
    steal = $9
    while ((getline < file) > 0 && $1 ~ /^cpu[0-9]+$/) n++
    close(file)
    if (!n || (cores && cores != n)) exit 1
    cores = n
}

# Require both IDs on the same hierarchy, for cgroupfs and systemd paths.
function member(pid,    file, line, ok) {
    file = "/proc/" pid "/cgroup"
    while ((getline line < file) > 0) {
        if (line ~ podPattern && line ~ containerPattern) { ok = 1; break }
    }
    close(file)
    return ok
}

function identity(    file, row, fields) {
    file = "/proc/" threadPid "/stat"
    if ((getline row < file) != 1) exit 3
    close(file)
    sub(/^[0-9]+ \(/, "", row)
    if (!match(row, /^.*\) /) || ("@" substr(row, 1, RLENGTH - 2)) != ("@" target) ||
        split(substr(row, RLENGTH + 1), fields, " ") < 20 || fields[20] != born) exit 3
}

function processes(second,    list, file, row, pid, name, fields, ticks, scanned) {
    list = "printf \"%s\\n\" /proc/" (threadPid ? threadPid "/task/" : "") "[0-9]*/stat"
    while ((list | getline file) > 0) {
        if (threadPid && ++scanned > 512) break
        # Processes can exit between the glob and the read.
        if ((getline row < file) != 1) { close(file); continue }
        close(file)
        pid = row + 0
        sub(/^[0-9]+ \(/, "", row)
        if (!match(row, /^.*\) /)) continue
        name = substr(row, 1, RLENGTH - 2)
        if (!threadPid && target != "" && ("@" name) != ("@" target)) continue
        if (container != "" && !member(pid)) continue
        # Fields after comm start at state (3): utime, stime, starttime, rss.
        if (split(substr(row, RLENGTH + 1), fields, " ") < 22) continue
        ticks = fields[12] + fields[13]
        if (!second) {
            start[pid] = fields[20]
            before[pid] = ticks
            if (threadPid) user[pid] = fields[12]
        } else if (pid in start && start[pid] == fields[20] && ticks >= before[pid]) {
            cpu[pid] = ticks - before[pid]
            if (threadPid) {
                user[pid] = fields[12] - user[pid]
                states[pid] = fields[1]
                stable++
                if (cpu[pid] || states[pid] !~ /^[SI]$/) active = 1
                continue
            }
            rss[pid] = fields[22] + 0
            names[pid] = name ~ /^[a-zA-Z0-9_.-]+$/ ? name : "?"
            if (target != "" || container != "") states[pid] = fields[1]
        }
    }
    close(list)
    if (threadPid) scannedTasks = scanned
}

function rank(kind, limit, scores,    seen, i, pid, best, mem, file, waitpoint) {
    for (i = 0; i < limit; i++) {
        best = ""
        for (pid in scores)
            if (!(pid in seen) && (best == "" || scores[pid] > scores[best]))
                best = pid
        if (best == "" || (kind == "cpu" && !scores[best])) break
        seen[best] = 1
        if (kind == "thread") {
            file = "/proc/" threadPid "/task/" best "/wchan"
            if ((getline waitpoint < file) != 1 || waitpoint !~ /^[a-zA-Z0-9_.]+$/) waitpoint = "-"
            close(file)
            printf "%d %s %.0f %.0f %.64s\n", best, states[best], user[best], cpu[best]-user[best], waitpoint
            continue
        }
        mem = pages > 0 ? sprintf("%.1f", 100 * rss[best] / pages) : "-"
        printf "%s %.0f %s %s\n", kind, cpu[best], mem, names[best]
    }
}

BEGIN {
    if (threadPid) {
        identity()
        processes(0)
        if ((getline < "/proc/uptime") != 1) exit 4
        then = $1
        close("/proc/uptime")
        if (system("sleep 1") != 0) exit 4
        processes(1)
        if ((getline < "/proc/uptime") != 1 || $1 <= then || !stable) exit 4
        elapsed = $1 - then
        if (("getconf CLK_TCK 2>/dev/null" | getline hz) != 1 || hz <= 0) hz = 0
        printf "threads %.2f %d %d %d %d\n", elapsed, hz, stable, scannedTasks, active+0
        rank("thread", 8, cpu)
        identity()
        exit
    }
    if (container != "") {
        gsub(/-/, "[-_]", pod)
        podPattern = "(/|-)pod" pod "(\\.slice)?/"
        containerPattern = "(/|-)" container "(\\.scope)?(/|$)"
    }
    sampling = cpuLimit || memLimit || target != "" || container != ""
    host()
    if (sampling) processes(0)
    b = busy; d = idle; w = waitio; s = steal
    if (system("sleep 1") != 0) exit 1
    host()
    if (sampling) processes(1)
    if (busy < b || idle < d || steal < s) exit 1
    if (target != "" || container != "") {
        if (waitio < w) exit 1
        if (("getconf PAGESIZE 2>/dev/null" | getline bytes) != 1 || bytes <= 0) bytes = 0
        printf "sample %.0f %.0f", busy-b + idle-d + waitio-w + steal-s, bytes
        if (container != "") printf " %d", cores
        print ""
        for (pid in cpu) {
            if (++matched <= 20)
                printf "pid %d %s %.0f %.0f %.0f %s\n", pid, states[pid], cpu[pid], rss[pid], start[pid], names[pid]
        }
        print "matched", matched+0
        exit
    }
    # Linux iowait can decrease; do not treat a regression as idle time.
    printf "ticks %.0f %.0f %.0f %.0f\n", busy-b, idle-d, (waitio >= w ? waitio-w : 0), steal-s
    if ((getline < "/proc/loadavg") != 1) exit 1
    print "load", cores, $1, $2, $3
    if (cpuLimit || memLimit) {
        if (("getconf PAGESIZE 2>/dev/null" | getline bytes) > 0 && bytes > 0 &&
            (getline < "/proc/meminfo") > 0 && $1 == "MemTotal:")
            pages = $2 * 1024 / bytes
        rank("cpu", cpuLimit, cpu)
        rank("memory", memLimit, rss)
    }
}
