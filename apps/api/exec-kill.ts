export const EXEC_KILL_GRACE_S = 1;

export function buildWrappedExecCmd(command: string, pidFile: string): string[] {
  return [
    "sh",
    "-c",
    `echo $$ > ${pidFile} 2>/dev/null; exec "$@"`,

    "moor-exec",
    "sh",
    "-c",
    command,
  ];
}

export function buildKillScript(pidFile: string, graceSeconds = EXEC_KILL_GRACE_S): string {
  const lines = [
    `pid=$(cat ${pidFile} 2>/dev/null)`,
    'if [ -z "$pid" ]; then echo "no-pid"; exit 0; fi',
    'all="$pid"',
    'frontier="$pid"',
    'while [ -n "$frontier" ]; do',
    '  next=""',
    "  for parent in $frontier; do",
    "    for d in /proc/[0-9]*; do",
    "      cpid=${d#/proc/}",
    '      case " $all " in *" $cpid "*) continue;; esac',
    "      ppid=$(awk '/^PPid:/{print $2}' \"$d/status\" 2>/dev/null)",
    '      if [ "$ppid" = "$parent" ]; then',
    '        all="$all $cpid"',
    '        next="$next $cpid"',
    "      fi",
    "    done",
    "  done",
    '  frontier="$next"',
    "done",
    'for p in $all; do kill -TERM "$p" 2>/dev/null; done',
    `sleep ${graceSeconds}`,
    'for p in $all; do kill -KILL "$p" 2>/dev/null; done',
    "sleep 0.2",
    "live=0",
    "for p in $all; do",
    '  [ -d "/proc/$p" ] || continue',
    "  st=$(awk '/^State:/{print $2}' \"/proc/$p/status\" 2>/dev/null)",
    '  case "$st" in',
    '    Z|X|"") ;;',
    "    *) live=$((live+1));;",
    "  esac",
    "done",
    `rm -f ${pidFile}`,
    'echo "kill-sent-$pid;live=$live"',
  ];
  return lines.join("\n");
}

export function parseKillResult(stdout: string): { sentTo: string | null; live: number } {
  const trimmed = stdout.trim();
  if (trimmed === "no-pid" || trimmed === "") return { sentTo: null, live: 0 };
  const m = trimmed.match(/^kill-sent-(\d+);live=(\d+)$/);
  const pid = m?.[1];
  const live = m?.[2];
  if (pid === undefined || live === undefined) return { sentTo: null, live: 0 };
  return { sentTo: pid, live: Number.parseInt(live, 10) };
}
