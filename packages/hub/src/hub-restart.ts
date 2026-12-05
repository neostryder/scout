import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

// What the watchdog does to a hub that has stopped answering: confirm the process in the heartbeat file is really the hub, end it, and make sure the supervisor or the logon task starts it again.
// The hub's own supervisor (tools/run-hub.ps1) restarts it ten seconds after it exits, and the scheduled task repeats every five minutes as a second net. Jobs that were running are requeued or marked interrupted when the hub starts.

export interface RunResult { code: number | null; stdout: string }
export type RunCommand = (file: string, args: string[], timeoutMs: number) => Promise<RunResult>;

export interface RestartDeps {
  platform?: NodeJS.Platform;
  run?: RunCommand;
  kill?: (pid: number) => void;
  /** The scheduled task that runs the hub supervisor. Windows only; null skips the explicit start. */
  hubTask?: string | null;
  log?: (line: string) => void;
}

export interface RestartResult { ok: boolean; detail: string }

/** The hub is `node src/main.ts --production ...` run from packages/hub. */
const HUB_COMMAND = /node(?:\.exe)?"?\s.*src[\\/]main\.ts/i;

export const defaultRun: RunCommand = (file, args, timeoutMs) => new Promise((resolve) => {
  execFile(file, args, { timeout: timeoutMs, windowsHide: true, encoding: "utf8", maxBuffer: 1_000_000 }, (error, stdout) => {
    const code = error === null ? 0 : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? (error as unknown as { code: number }).code : null;
    resolve({ code, stdout: String(stdout ?? "") });
  });
});

/** True when the process with this id is a running Scout hub. A recycled process id belongs to something else and must never be ended. */
export async function isHubProcess(pid: number, deps: RestartDeps = {}): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const run = deps.run ?? defaultRun;
  const windows = (deps.platform ?? process.platform) === "win32";
  const result = windows
    ? await run("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], 20_000)
    : await run("ps", ["-o", "args=", "-p", String(pid)], 10_000);
  const line = result.stdout.trim();
  return line.length > 0 && HUB_COMMAND.test(line) && /--production|--live/.test(line);
}

/** Ends the hub process named by the heartbeat and asks Windows to start the supervisor again. Returns what happened for the log. */
export async function restartHub(pid: number | null, deps: RestartDeps = {}): Promise<RestartResult> {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? defaultRun;
  const steps: string[] = [];
  let killed = false;
  if (pid !== null && await isHubProcess(pid, deps)) {
    try {
      if (platform === "win32") {
        // No /T: update and scan children finish on their own, and the hub marks any job that was running as interrupted when it starts.
        const result = await run("taskkill", ["/PID", String(pid), "/F"], 20_000);
        killed = result.code === 0;
        steps.push(killed ? `ended hub process ${pid}` : `taskkill could not end process ${pid}`);
      } else {
        (deps.kill ?? ((target) => process.kill(target, "SIGKILL")))(pid);
        killed = true;
        steps.push(`ended hub process ${pid}`);
      }
    } catch (error) { steps.push(`could not end process ${pid} (${error instanceof Error ? error.message : "unknown error"})`); }
  } else {
    steps.push(pid === null ? "the heartbeat names no process" : `process ${pid} is not a running hub`);
  }
  let started = false;
  if (platform === "win32" && deps.hubTask) {
    // The supervisor holds a mutex, so this does nothing while a healthy supervisor is already waiting to restart the hub.
    const result = await run("schtasks", ["/Run", "/TN", deps.hubTask], 20_000);
    started = result.code === 0;
    steps.push(started ? `asked Task Scheduler to start "${deps.hubTask}"` : `Task Scheduler would not start "${deps.hubTask}"`);
  }
  return { ok: killed || started, detail: steps.join("; ") };
}

/** True when anything answers on the hub's port within the timeout, whatever the status: a refused host header still proves the event loop is turning. */
export async function probeHub(port: number, timeoutMs = 10_000, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    await fetchImpl(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    return true;
  } catch { return false; }
}

/** The hub task name the installer recorded, or null when the install file is missing or unreadable. */
export function installedHubTask(installPath: string, read: (path: string) => string = (path) => readFileSync(path, "utf8")): string | null {
  try {
    const name = (JSON.parse(read(installPath)) as { hubTask?: unknown }).hubTask;
    return typeof name === "string" && name.trim() !== "" ? name : null;
  } catch { return null; }
}
