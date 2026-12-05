import { readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Notifier } from "./notify.ts";
import { formatLocal } from "@scout/core";
import { installedHubTask, probeHub, restartHub, type RestartResult } from "./hub-restart.ts";

// Watches the hub from outside it. The hub writes .scout-data/heartbeat.json every 30 seconds; this process alerts when the file goes quiet and again when it moves.
// When the file stays quiet and the hub's port does not answer either, it restarts the hub: it ends the process named in the file, and the hub's supervisor (or its scheduled task) starts it again.
// It runs on Windows, macOS, and Linux, uses the same Discord and desktop channels as the hub, and never reads the catalog.

export const STALE_SECONDS = 180;
export const INTERVAL_SECONDS = 60;
/** A hub silent this long with an unanswered port is restarted. Four missed beats; stalls that end sooner are left alone. */
export const HEAL_AFTER_SECONDS = 120;
/** After a restart, wait this long for the first new heartbeat before trying again. */
export const HEAL_GRACE_SECONDS = 240;
/** At most this many restarts in HEAL_WINDOW_MINUTES; a hub that keeps hanging after that needs a person. */
export const HEAL_MAX_RESTARTS = 3;
export const HEAL_WINDOW_MINUTES = 30;
/** A heartbeat this old is restarted even when the port still answers, because the outage checks are not running. */
export const HEAL_FORCE_SECONDS = 600;

export interface HealOptions {
  /** True when the hub's port answers. */
  probe: () => Promise<boolean>;
  /** Ends the hub process with this id (null when the heartbeat names none) and starts the supervisor again. */
  restart: (pid: number | null) => Promise<RestartResult>;
  afterSeconds?: number;
  graceSeconds?: number;
  maxRestarts?: number;
  windowMinutes?: number;
  forceSeconds?: number;
}

export interface WatchdogOptions {
  heartbeatPath: string;
  notifier: Notifier;
  staleSeconds?: number;
  heal?: HealOptions;
  now?: () => number;
  log?: (line: string) => void;
}

export function formatSpan(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export class Watchdog {
  private silentSince: number | null = null;
  private restarts: number[] = [];
  private restartedInSilence = 0;
  private exhaustedAnnounced = false;
  private options: WatchdogOptions;

  constructor(options: WatchdogOptions) {
    this.options = options;
  }

  private beat(): { at: number; pid: number | null } | null {
    try {
      const data = JSON.parse(readFileSync(this.options.heartbeatPath, "utf8")) as { at?: unknown; pid?: unknown };
      const at = Date.parse(data.at as string);
      if (!Number.isFinite(at)) return null;
      return { at, pid: typeof data.pid === "number" && Number.isInteger(data.pid) && data.pid > 0 ? data.pid : null };
    } catch { return null; }
  }

  /** Restarts a hub that stays silent. Returns true when it ended the hub or asked for a restart. */
  private async heal(beat: { at: number; pid: number | null }, age: number, now: number): Promise<boolean> {
    const heal = this.options.heal;
    if (!heal) return false;
    const log = this.options.log ?? console.error;
    if (age <= (heal.afterSeconds ?? HEAL_AFTER_SECONDS) * 1000) return false;
    const last = this.restarts[this.restarts.length - 1];
    if (last !== undefined && now - last < (heal.graceSeconds ?? HEAL_GRACE_SECONDS) * 1000) return false;
    const windowMs = (heal.windowMinutes ?? HEAL_WINDOW_MINUTES) * 60_000;
    this.restarts = this.restarts.filter((at) => now - at < windowMs);
    if (this.restarts.length >= (heal.maxRestarts ?? HEAL_MAX_RESTARTS)) {
      if (!this.exhaustedAnnounced) {
        this.exhaustedAnnounced = true;
        log(`not restarting the hub again: ${this.restarts.length} restarts in the last ${Math.round(windowMs / 60_000)} min did not bring it back`);
        await this.options.notifier.send({ title: "Scout hub keeps hanging", body: `I've restarted the hub ${this.restarts.length} times in ${Math.round(windowMs / 60_000)} minutes, and it still isn't writing heartbeats. Restarts are paused until the hub writes a heartbeat again or the ${Math.round(windowMs / 60_000)}-minute window passes. Check \`.scout-data/hub.log\`, where the \`[lag]\` lines show when the event loop was blocked.`, severity: "high" });
      }
      return false;
    }
    if (age < (heal.forceSeconds ?? HEAL_FORCE_SECONDS) * 1000 && await heal.probe()) return false;
    const span = formatSpan(age);
    log(`hub silent for ${span} and its port does not answer; restarting it`);
    let result: RestartResult;
    try { result = await heal.restart(beat.pid); } catch (error) { result = { ok: false, detail: error instanceof Error ? error.message : "restart failed" }; }
    this.restarts.push(now);
    this.restartedInSilence += 1;
    log(`restart ${result.ok ? "requested" : "failed"}: ${result.detail}`);
    await this.options.notifier.send(result.ok
      ? { title: "Scout hub restarted", body: `The hub went ${span} without a heartbeat and its port stopped answering, so I restarted it (${result.detail}). You'll get a recovered notice when the new hub writes its first heartbeat.`, severity: "warn" }
      : { title: "Scout hub restart failed", body: `The hub has not responded for ${span}, and the watchdog could not restart it: ${result.detail}. Restart the hub by hand and check \`.scout-data/hub.log\`.`, severity: "high" });
    return result.ok;
  }

  /** One look at the heartbeat. Returns what it announced or did, if anything. */
  async check(): Promise<"silent" | "recovered" | "restarted" | null> {
    const beat = this.beat();
    if (beat === null) return null;
    const at = beat.at;
    const now = (this.options.now ?? Date.now)();
    const age = now - at;
    const limit = (this.options.staleSeconds ?? STALE_SECONDS) * 1000;
    const log = this.options.log ?? console.error;
    const restarted = await this.heal(beat, age, now);
    if (age > limit && this.silentSince === null) {
      this.silentSince = at;
      log(`heartbeat is ${Math.round(age / 1000)} s old`);
      await this.options.notifier.send({ title: "Scout hub is not responding", body: `The hub has not written a heartbeat since ${formatLocal(new Date(at).toISOString())}. Outage checks are not running.`, severity: "high" });
      return "silent";
    }
    if (age <= limit && this.silentSince !== null) {
      const span = formatSpan(at - this.silentSince);
      const healed = this.restartedInSilence > 0 ? " The watchdog restarted it." : "";
      this.silentSince = null;
      log(`heartbeat resumed after ${span}`);
      await this.options.notifier.send({ title: "Scout hub recovered", body: `The hub is writing heartbeats again after ${span}.${healed}`, severity: "info" });
      this.reset();
      return "recovered";
    }
    // A heartbeat written after the last restart means the hub came back, even if the silence never reached the announcement limit.
    const last = this.restarts[this.restarts.length - 1];
    if (last !== undefined && at > last && (this.restartedInSilence > 0 || this.exhaustedAnnounced)) this.reset();
    return restarted ? "restarted" : null;
  }

  private reset(): void {
    this.restartedInSilence = 0;
    this.exhaustedAnnounced = false;
  }
}

function main(): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const args = process.argv.slice(2);
  const option = (name: string, fallback: number): number => {
    const index = args.indexOf(name);
    const value = index >= 0 ? Number(args[index + 1]) : fallback;
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const logPath = join(root, ".scout-data", "watch-hub.log");
  mkdirSync(dirname(logPath), { recursive: true });
  const log = (line: string): void => { try { appendFileSync(logPath, `[watchdog] ${new Date().toISOString()} ${line}\n`); } catch { /* the log is a convenience */ } };
  const port = option("--port", 4870);
  const hubTask = installedHubTask(join(root, ".scout-data", "install.json"));
  const heal: HealOptions | undefined = args.includes("--no-heal") ? undefined : {
    probe: () => probeHub(port),
    restart: (pid) => restartHub(pid, { hubTask, log }),
    afterSeconds: option("--heal-after", HEAL_AFTER_SECONDS),
  };
  const watchdog = new Watchdog({ heartbeatPath: join(root, ".scout-data", "heartbeat.json"), notifier: new Notifier({ log }), staleSeconds: option("--stale", STALE_SECONDS), ...(heal ? { heal } : {}), log });
  const every = option("--interval", INTERVAL_SECONDS) * 1000;
  log("started");
  const tick = (): void => { watchdog.check().catch(() => log("a check failed")).finally(() => setTimeout(tick, every)); };
  tick();
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
