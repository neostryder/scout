import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FleetNotice, OutageNotice } from "@scout/core";

// Notices leave the hub two ways: a Discord webhook whose address lives only in the environment (SCOUT_DISCORD_WEBHOOK), and a desktop
// notification on the hub machine. Neither address nor text is ever written to a tracked file, and the webhook address is never logged.

export interface ChannelResult { channel: "discord" | "desktop" | "cresset"; ok: boolean; error: string | null }
export interface NotifierOptions {
  webhook?: () => string | undefined;
  readStored?: () => string | undefined;
  fetch?: typeof fetch;
  desktop?: (notice: OutageNotice) => Promise<void>;
  /** Sends the notice to Cresset. Resolves false when Cresset did not take it: Scout is not a sender, or the kit kept the post for later. */
  cresset?: (notice: OutageNotice) => Promise<boolean>;
  log?: (line: string) => void;
  /** Overrides the mode read from the kit config. */
  cressetOnly?: () => boolean;
}

export interface NoticeChannels { discord: boolean; desktop: boolean; cressetOnly?: boolean }

const WEBHOOK = /^https:\/\/(?:discord(?:app)?\.com)\/api\/webhooks\/\d+\/[\w-]+$/;

/** The script reads its text from the environment, so nothing a notice says can become a command. Windows needs no module: a tray balloon shows as a toast. */
const WINDOWS_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing",
  "$n = New-Object System.Windows.Forms.NotifyIcon",
  "$n.Icon = [System.Drawing.SystemIcons]::Warning; $n.Visible = $true",
  "$n.ShowBalloonTip(15000, $env:SCOUT_NOTICE_TITLE, $env:SCOUT_NOTICE_BODY, [System.Windows.Forms.ToolTipIcon]::Warning)",
  "Start-Sleep -Seconds 16; $n.Dispose()",
].join("; ");

const MAC_SCRIPT = 'display notification (system attribute "SCOUT_NOTICE_BODY") with title (system attribute "SCOUT_NOTICE_TITLE")';

export function desktopNotice(notice: OutageNotice): Promise<void> {
  const title = notice.title.slice(0, 120);
  const body = notice.body.slice(0, 400);
  const env = { ...process.env, SCOUT_NOTICE_TITLE: title, SCOUT_NOTICE_BODY: body };
  const [file, args]: [string, string[]] =
    process.platform === "win32" ? ["pwsh", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT]] :
    process.platform === "darwin" ? ["osascript", ["-e", MAC_SCRIPT]] :
    ["notify-send", [title, body]];
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, windowsHide: true, stdio: "ignore", detached: process.platform !== "win32" });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

/** On Windows the address may sit in .scout-data/discord-webhook.dpapi, encrypted for this user with DPAPI, so no logon-task script has to hold it. */
const STORED_WEBHOOK = join(dirname(fileURLToPath(import.meta.url)), "../../../.scout-data/discord-webhook.dpapi");
const DECRYPT_SCRIPT = "[Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR((ConvertTo-SecureString (Get-Content -Raw -LiteralPath $env:SCOUT_STORED_WEBHOOK).Trim())))";

export function readStoredWebhook(path: string = STORED_WEBHOOK, decrypt: (path: string) => string = decryptWithDpapi): string | undefined {
  if (process.platform !== "win32" || !existsSync(path)) return undefined;
  try { return decrypt(path).trim() || undefined; } catch { return undefined; }
}

function decryptWithDpapi(path: string): string {
  return execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", DECRYPT_SCRIPT], { env: { ...process.env, SCOUT_STORED_WEBHOOK: path }, encoding: "utf8", windowsHide: true, timeout: 15_000 });
}

let storedMemo: { value: string | undefined } | undefined;

export function resetStoredWebhook(): void {
  storedMemo = undefined;
}

/** The sender name Scout posts under. Cresset takes notices only from a sender that the client kit config lists for it. */
export const CRESSET_SENDER = "scout-notify";
const CRESSET_SEVERITY = { high: "error", warn: "warning", info: "info" } as const;

interface CressetKit { kit: string; sender: string; mode?: "both" | "cresset" }

/** The client kit and sender to use, or null while the kit config has no active `scout-notify` sender (absent, or mode direct). */
export function cressetKit(env: NodeJS.ProcessEnv = process.env, read: (path: string) => string = (path) => readFileSync(path, "utf8")): CressetKit | null {
  const home = env["CRESSET_HOME"] ?? join(homedir(), ".cresset");
  const configPath = env["CRESSET_CONFIG"] ?? join(home, "cresset.json");
  try {
    const config = JSON.parse(read(configPath)) as { default_mode?: unknown; senders?: Record<string, { mode?: unknown }> };
    const entry = config.senders?.[CRESSET_SENDER];
    if (!entry) return null;
    const mode = typeof entry.mode === "string" ? entry.mode : typeof config.default_mode === "string" ? config.default_mode : "direct";
    return mode === "direct" ? null : { kit: join(dirname(configPath), "cresset-notify.mjs"), sender: CRESSET_SENDER, mode: mode === "cresset" ? "cresset" : "both" };
  } catch { return null; }
}

const FLEET_SEVERITY = { critical: "critical", warning: "warning", info: "info" } as const;

/** Sends one fleet notice to Cresset with its incident fields, so Cresset can merge repeats by fingerprint and close the event when the incident recovers. */
export async function cressetFleetNotice(notice: FleetNotice, kit: CressetKit | null = cressetKit()): Promise<"sent" | "spooled" | "off"> {
  if (kit === null) return "off";
  const incident = notice.incident;
  const args = ["send", "--sender", kit.sender, "--title", notice.title.slice(0, 120), "--description", notice.body.slice(0, 1000), "--severity", FLEET_SEVERITY[notice.severity], "--component", incident?.component ?? "scout", "--class", incident?.failureClass ?? notice.kind];
  if (notice.body.length > 1000) args.push("--body", notice.body.slice(0, 8000));
  if (incident) {
    const fingerprint = `scout-fleet:${incident.fingerprint}`.slice(0, 256);
    args.push("--host", incident.host);
    if (notice.kind === "recovered") args.push("--kind", "status", "--recovers", fingerprint);
    else args.push("--fingerprint", fingerprint);
  }
  return (await runCressetKit(kit, args)) ? "sent" : "spooled";
}

/** Runs the client kit once. Resolves true when Cresset took the post and false when the kit spooled it for its next run (exit 1); only a usage or config error (2) rejects. */
function runCressetKit(kit: CressetKit, args: string[]): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [kit.kit, ...args], { windowsHide: true, timeout: 30_000 }, (error) => {
      if (!error) resolve(true);
      else if ((error as { code?: unknown }).code === 1) resolve(false);
      else reject(error);
    });
  });
}

/** Hands one notice to the Cresset client kit. Resolves false when Scout is not a Cresset sender, or when Cresset could not be reached and the kit kept the post for its next run. */
export async function cressetNotice(notice: OutageNotice, kit: CressetKit | null = cressetKit()): Promise<boolean> {
  if (kit === null) return false;
  return runCressetKit(kit, ["send", "--sender", kit.sender, "--title", notice.title, "--description", notice.body, "--severity", CRESSET_SEVERITY[notice.severity], "--component", "scout", "--class", "outage"]);
}

export class Notifier {
  private options: NotifierOptions;

  constructor(options: NotifierOptions = {}) {
    this.options = options;
  }

  private webhook(): string | undefined {
    if (this.options.webhook !== undefined) return this.options.webhook()?.trim() || undefined;
    const fromEnv = process.env["SCOUT_DISCORD_WEBHOOK"]?.trim();
    if (fromEnv) return fromEnv;
    storedMemo ??= { value: (this.options.readStored ?? readStoredWebhook)() };
    return storedMemo.value;
  }

  /** In `cresset` mode Cresset delivers each notice, and Scout's own channels run only when the kit cannot hand it over. */
  private cressetOnly(): boolean {
    if (this.options.cressetOnly) return this.options.cressetOnly();
    return this.options.cresset === undefined && this.options.desktop === undefined && this.options.fetch === undefined && cressetKit()?.mode === "cresset";
  }

  /** Which channels are set up, for the page. */
  channels(): NoticeChannels {
    return { discord: this.webhook() !== undefined, desktop: true, ...(this.cressetOnly() ? { cressetOnly: true } : {}) };
  }

  async send(notice: OutageNotice): Promise<ChannelResult[]> {
    const results: ChannelResult[] = [];
    const only = this.cressetOnly();
    const cresset = this.options.cresset ?? (only || (this.options.desktop === undefined && this.options.fetch === undefined) ? cressetNotice : undefined);
    const post = async (): Promise<void> => {
      if (!cresset) return;
      try { if (await cresset(notice)) results.push({ channel: "cresset", ok: true, error: null }); }
      catch (err) { results.push({ channel: "cresset", ok: false, error: err instanceof Error ? err.message : "cresset send failed" }); }
    };
    if (only) {
      await post();
      if (results.some((result) => result.ok)) return results;
    }
    const url = this.webhook();
    if (url !== undefined) {
      try {
        if (!WEBHOOK.test(url)) throw new Error("SCOUT_DISCORD_WEBHOOK is not a Discord webhook address");
        const response = await (this.options.fetch ?? fetch)(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: `**${notice.title}**\n${notice.body}`.slice(0, 1900), allowed_mentions: { parse: [] } }), signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error(`Discord answered ${response.status}`);
        results.push({ channel: "discord", ok: true, error: null });
      } catch (err) { results.push({ channel: "discord", ok: false, error: err instanceof Error ? err.message : "send failed" }); }
    }
    try {
      await (this.options.desktop ?? desktopNotice)(notice);
      results.push({ channel: "desktop", ok: true, error: null });
    } catch (err) { results.push({ channel: "desktop", ok: false, error: err instanceof Error ? err.message : "notification failed" }); }
    if (!only) await post();
    for (const result of results) if (!result.ok) (this.options.log ?? console.error)(`notice not delivered (${result.channel}): ${result.error}`);
    return results;
  }
}
