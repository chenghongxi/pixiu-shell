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

function processes(second,    list, file, row, pid, name, fields, ticks) {
    list = "printf \"%s\\n\" /proc/[0-9]*/stat"
    while ((list | getline file) > 0) {
        # Processes can exit between the glob and the read.
        if ((getline row < file) != 1) { close(file); continue }
        close(file)
        pid = row + 0
        sub(/^[0-9]+ \(/, "", row)
        if (!match(row, /^.*\) /)) continue
        name = substr(row, 1, RLENGTH - 2)
        if (target != "" && ("@" name) != ("@" target)) continue
        # Fields after comm start at state (3): utime, stime, starttime, rss.
        if (split(substr(row, RLENGTH + 1), fields, " ") < 22) continue
        ticks = fields[12] + fields[13]
        if (!second) {
            start[pid] = fields[20]
            before[pid] = ticks
        } else if (pid in start && start[pid] == fields[20] && ticks >= before[pid]) {
            cpu[pid] = ticks - before[pid]
            rss[pid] = fields[22] + 0
            names[pid] = name ~ /^[a-zA-Z0-9_.-]+$/ ? name : "?"
            if (target != "") states[pid] = fields[1]
        }
    }
    close(list)
}

function rank(kind, limit, scores,    seen, i, pid, best, mem) {
    for (i = 0; i < limit; i++) {
        best = ""
        for (pid in scores)
            if (!(pid in seen) && (best == "" || scores[pid] > scores[best]))
                best = pid
        if (best == "" || (kind == "cpu" && !scores[best])) break
        seen[best] = 1
        mem = pages > 0 ? sprintf("%.1f", 100 * rss[best] / pages) : "-"
        printf "%s %.0f %s %s\n", kind, cpu[best], mem, names[best]
    }
}

BEGIN {
    sampling = cpuLimit || memLimit || target != ""
    host()
    if (sampling) processes(0)
    b = busy; d = idle; w = waitio; s = steal
    if (system("sleep 1") != 0) exit 1
    host()
    if (sampling) processes(1)
    if (busy < b || idle < d || steal < s) exit 1
    if (target != "") {
        if (waitio < w || ("getconf PAGESIZE 2>/dev/null" | getline bytes) != 1 || bytes <= 0) exit 1
        printf "sample %.0f %.0f\n", busy-b + idle-d + waitio-w + steal-s, bytes
        for (pid in cpu) {
            if (++matched <= 20)
                printf "pid %d %s %.0f %.0f\n", pid, states[pid], cpu[pid], rss[pid]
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
