export function hasDiagnosticPrompt(raw: string): boolean {
  /* oxlint-disable eslint/no-control-regex */
  const text = raw
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n");
  /* oxlint-enable eslint/no-control-regex */
  const line = text.slice(text.lastIndexOf("\n") + 1).trimEnd();
  return (
    /(?:^|\s)[\w.-]+@[\w.-]+:\s*(?:\/|~)[^\s]*?[#$%]\s*$/.test(line) ||
    /(?:^|\s)(?:\/|~)[^\s]*?\s*[#$%]\s*$/.test(line) ||
    /(?:^|\s)(?:➜|❯)\s+[~/.][^\s]*\s*$/u.test(line)
  );
}
const processSorts = ["sort -k3nr", "sort -k4nr"];
export function isAutomaticReadOnly(value: string): boolean {
  if (value === "docker ps -a --format '{{.Names}} {{.State}} {{.Ports}}'")
    return true;
  if (!value || value.length > 2000 || /[\r\n'"`$\\(){}[\]*?!#]/.test(value))
    return false;
  if (
    /^ps -eo pcpu=,pmem=,comm= --sort=-p(?:cpu|mem) \| head -n (?:[1-9]|1\d|20)$/.test(
      value,
    )
  )
    return true;
  // Only allow output to be discarded or stderr to be merged into stdout.
  const stripped = value.replace(
    /(?:^|\s)(?:2>&1|2?>\s*\/dev\/null)(?=\s|$)/g,
    " ",
  );
  if (/[<>]/.test(stripped)) return false;
  const parts = stripped.split(/(\|\||&&|[|;])/);
  if (parts.length > 19 || parts.some((part) => !part.trim())) return false;
  const commands = parts
    .filter((_, index) => index % 2 === 0)
    .map((command) => command.trim().replace(/\s+/g, " "));
  const allowed = [
    /^(?:hostname|whoami|uptime)$/,
    /^vmstat 1 2$/,
    /^uname(?: -[asnrvmo]+)?$/,
    /^df(?: -[hTi]+)?$/,
    /^free(?: -[hbmkg]+)?$/,
    /^lsblk(?: -[abdfilmnoPrst]+)?$/,
    /^ps (?:aux|-ef)$/,
    /^ss(?: -[tulnpanroes46]+)?$/,
    /^ip (?:-br )?(?:addr|address|link|route)(?: show)?$/,
    /^systemctl list-units --type=service --state=failed --no-pager$/,
    /^systemctl show --no-pager --property=LoadState,ActiveState,SubState(?:,NRestarts,Result)? [A-Za-z0-9_.@][A-Za-z0-9_.@-]{0,127}$/,
    /^systemctl (?:is-active|is-failed) [A-Za-z0-9_.@][A-Za-z0-9_.@-]*$/,
    /^systemctl status --no-pager(?: --lines=0)? [A-Za-z0-9_.@][A-Za-z0-9_.@-]*$/,
    /^journalctl --no-pager -n (?:[1-9]|[1-9][0-9]|100) -u [A-Za-z0-9_.@][A-Za-z0-9_.@-]*$/,
    /^docker (?:ps|container ls)(?: -a| --all)?$/,
    /^docker stats --no-stream$/,
    /^grep(?: -[iv]+)? [A-Za-z0-9_.:/@][A-Za-z0-9_.:/@-]*$/,
    /^(?:head|tail)(?: -n (?:[1-9]|[1-9][0-9]|100))?$/,
    /^wc -l$/,
    /^(?:sort|uniq)$/,
  ];
  return commands.every((command, index) => {
    if (
      /^(?:grep|head|tail|wc|sort|uniq)\b/.test(command) &&
      parts[index * 2 - 1] !== "|"
    )
      return false;
    if (processSorts.includes(command))
      return parts[index * 2 - 1] === "|" && commands[index - 1] === "ps aux";
    return allowed.some((pattern) => pattern.test(command));
  });
}
