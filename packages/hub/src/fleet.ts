import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import {
  FAILURE_CLASSES,
  SEVERITIES,
  acknowledge,
  beginInvestigation,
  buildDiagnosticArgv,
  digest,
  discardInvestigation,
  expectedKey,
  expectedPackets,
  explainIncident,
  fingerprint,
  finishInvestigation,
  heartbeatMetaKey,
  inQuietHours,
  incidentByFingerprint,
  incidentById,
  ingest,
  investigationForIncident,
  investigationUsage,
  listIncidents,
  loadFleetConfig,
  matchDiagnostics,
  muteRule,
  parsePacket,
  redact,
  resolvePolicy,
  dataAtRisk,
  ruleKey,
  runArgv,
  snooze,
  sweepEscalations,
  type Db,
  type Exec,
  type FailureClass,
  type FleetDecision,
  type FleetDiagnosticConfig,
  type FleetFile,
  type FleetHealerConfig,
  type FleetIncident,
  type FleetInvestigator,
  type FleetInvestigationConfig,
  type FleetNotice,
  type FleetNotifier,
  type FleetTriage,
  type FleetTriageResult,
  type IncidentPacket,
  type Severity,
  type Transport,
} from "@scout/core";
import { readJson } from "./services-api.ts";
import { cressetFleetNotice, desktopNotice } from "./notify.ts";

export interface TimerHandle { stop(): void }

export interface FleetServiceOptions {
  configPath: string;
  env?: (name: string) => string | undefined;
  log?: (line: string) => void;
  now?: () => Date;
  fetch?: typeof fetch;
  run?: (program: string, args: string[], stdin: string, timeoutMs: number) => Promise<{ code: number | null; error: string | null }>;
  runCapture?: (program: string, args: string[], stdin: string, timeoutMs: number) => Promise<{ code: number | null; stdout: string; error: string | null }>;
  desktop?: (notice: { title: string; body: string; severity: "high" | "info" }) => Promise<void>;
  later?: (fn: () => void, ms: number) => TimerHandle;
  every?: (fn: () => void, ms: number) => TimerHandle;
  investigator?: FleetInvestigator;
  triage?: FleetTriage;
  machines?: () => { id: string; transport: Transport }[];
  exec?: Exec;
}

type SendJson = (res: ServerResponse, status: number, value: unknown) => void;

interface Outbound { notice: FleetNotice; incidentId: number | null }
interface TriageCacheEntry { result: FleetTriageResult; expires: number; noiseRecorded?: boolean }
interface DiagnosticResult { id: string; description: string; args: Record<string, string>; exitCode: number | null; output: string; error: string | null }
interface AvailableDiagnostic { id: string; description: string; params: string[] }
interface InvestigationView {
  status: "running" | "done" | "incomplete" | "failed";
  startedAt: string;
  finishedAt: string | null;
  actor: string | null;
  cause: string | null;
  evidence: string | null;
  proposedFix: string | null;
  needsHuman: boolean;
  heal: string | null;
  proposedActions: string[];
  rounds: number;
  costUsd: number;
  error: string | null;
}
interface Finding {
  status: "done" | "incomplete" | "failed";
  cause: string | null;
  evidence: string | null;
  proposedFix: string | null;
  needsHuman: boolean;
  heal: string | null;
  proposedActions: string[];
  costUsd: number;
  rounds: number;
  actor: string | null;
}

const ACTIONS: FleetNotice["actions"] = [
  { id: "investigate", label: "Investigate" },
  { id: "snooze", label: "Snooze" },
  { id: "mute", label: "Mute" },
];

const PACKET_LIMIT = 2_000_000;
const SWEEP_MS = 60_000;
const RETRY_MS = 60_000;
const CLASSES = new Set<string>(FAILURE_CLASSES);
const SEVERITY_SET = new Set<string>(SEVERITIES);
const TRIAGE_CACHES = new WeakMap<FleetTriage, Map<string, TriageCacheEntry>>();
const KILL_SWITCH = "investigation.off";
const RUNNING_LIMIT = 2;
const DIAGNOSTIC_LIMIT = 6;
const DIAGNOSTIC_CONCURRENCY = 3;
const REQUEST_LIMIT = 4;
const OUTPUT_LIMIT = 4_000;
const ANALYST_INPUT_LIMIT = 200_000;
const BODY_LIMIT = 3_900;
const HOOK_TIMEOUT_MS = 90_000;

function safeError(error: string): string {
  return error
    .replace(/https?:\/\/\S+/gi, "[redacted:url]")
    .replace(/\bBearer\s+\S+/gi, "[redacted:bearer]")
    .replace(/(?:github_pat_|ghp_|gho_)\S+/g, "[redacted:github]")
    .slice(0, 200);
}

/** Text from the analyst is redacted and cut to the length the finding keeps. */
function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return redact(value.replace(/[\x00-\x1f\x7f]/g, " ")).text.slice(0, max);
}

function analystCost(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1000 ? value : 0;
}

function stringArgs(args: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) if (typeof value === "string") out[key] = value;
  return out;
}

function summariseRuns(runs: DiagnosticResult[]): string {
  return runs.map((row) => `${row.id}: ${row.error ?? `exit ${row.exitCode ?? "null"}`}${row.output ? `\n${row.output}` : ""}`).join("\n").slice(0, 1500);
}

/** The param names of a diagnostic; a diagnostic without params takes none. */
function paramNames(diagnostic: FleetDiagnosticConfig): string[] {
  const params: Record<string, string> | undefined = diagnostic.params;
  return Object.keys(params ?? {});
}

function findingBody(finding: Finding): string {
  const lines: string[] = [];
  if (finding.cause) lines.push(`Cause: ${finding.cause}`);
  if (finding.evidence) lines.push(`Evidence: ${finding.evidence}`);
  if (finding.proposedFix) lines.push(`Proposed fix: ${finding.proposedFix}`);
  if (finding.proposedActions.length > 0) lines.push(`Proposed actions: ${finding.proposedActions.join("; ")}`);
  if (finding.heal) lines.push(`Healer: ${finding.heal}`);
  if (finding.needsHuman) lines.push("Needs a human: yes");
  return lines.join("\n").slice(0, BODY_LIMIT);
}

/** The investigator hook reads the finding, so it gets its own payload and keeps the old reply contract. */
async function runFindingCommand(run: NonNullable<FleetServiceOptions["runCapture"]>, command: string[], stdin: string): Promise<{ ok: boolean; reference: string | null; error: string | null }> {
  const [program, ...args] = command;
  if (!program) return { ok: false, reference: null, error: "command is empty" };
  try {
    const result = await run(program, args, stdin, HOOK_TIMEOUT_MS);
    if (result.error || result.code !== 0) return { ok: false, reference: null, error: safeError(result.error ?? `exit ${result.code ?? "null"}`) };
    const last = result.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).at(-1) ?? "";
    let parsed: unknown;
    try { parsed = JSON.parse(last); } catch {
      return { ok: true, reference: result.stdout.slice(0, 200), error: null };
    }
    if (!parsed || typeof parsed !== "object" || !("ok" in parsed) || typeof parsed.ok !== "boolean") return { ok: false, reference: null, error: "invalid investigator response" };
    const reference = "reference" in parsed && typeof parsed.reference === "string" ? parsed.reference : null;
    const error = "error" in parsed && typeof parsed.error === "string" ? parsed.error : "investigation failed";
    return { ok: parsed.ok, reference, error: parsed.ok ? null : safeError(error) };
  } catch (error) {
    return { ok: false, reference: null, error: safeError(error instanceof Error ? error.message : "investigation failed") };
  }
}

function sameToken(expected: string, presented: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(presented);
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

function bearer(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(value);
  return match?.[1] ?? null;
}

function clock(now: Date): { day: string; hm: string } {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const date = String(now.getDate()).padStart(2, "0");
  const hours = String(now.getHours()).padStart(2, "0");
  const minutes = String(now.getMinutes()).padStart(2, "0");
  return { day: `${year}-${month}-${date}`, hm: `${hours}:${minutes}` };
}

function defaultLater(fn: () => void, ms: number): TimerHandle {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return { stop: () => clearTimeout(timer) };
}

function defaultEvery(fn: () => void, ms: number): TimerHandle {
  const timer = setInterval(fn, ms);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

/** On Windows a detached child is not tied to the stdin pipe, so a command we wait on stays hidden without being detached. */
export function runCommand(program: string, args: string[], stdin: string, timeoutMs: number): Promise<{ code: number | null; error: string | null }> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number | null, error: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, error });
    };
    const child = spawn(program, args, { windowsHide: true, detached: process.platform !== "win32", shell: false, stdio: ["pipe", "ignore", "ignore"] });
    timer = setTimeout(() => {
      child.kill();
      finish(null, "timeout");
    }, timeoutMs);
    child.once("error", (error) => finish(null, error.message));
    child.once("close", (code) => finish(code, code === 0 ? null : `exit ${code ?? "null"}`));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(stdin);
  });
}

export function runCommandCapture(program: string, args: string[], stdin: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; error: string | null }> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (code: number | null, error: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks).toString("utf8"), error });
    };
    const child = spawn(program, args, { windowsHide: true, detached: process.platform !== "win32", shell: false, stdio: ["pipe", "pipe", "ignore"] });
    child.stdout.on("data", (chunk: Buffer) => {
      const kept = chunk.subarray(0, Math.max(0, 65_536 - size));
      if (kept.length > 0) chunks.push(kept);
      size += kept.length;
    });
    timer = setTimeout(() => {
      child.kill();
      finish(null, "timeout");
    }, timeoutMs);
    child.once("error", (error) => finish(null, error.message));
    child.once("close", (code) => finish(code, code === 0 ? null : `exit ${code ?? "null"}`));
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
}

export function commandInvestigator(config: { command: string[]; run?: FleetServiceOptions["runCapture"] }): FleetInvestigator {
  const run = config.run ?? runCommandCapture;
  const [program, ...args] = config.command;
  return {
    async investigate(incident, packet) {
      if (!program) return { ok: false, reference: null, error: "command is empty" };
      const { id, host, component, failureClass, severity, state, firstSeen, lastSeen, count } = incident;
      try {
        const result = await run(program, args, JSON.stringify({ incident: { id, host, component, failureClass, severity, state, firstSeen, lastSeen, count }, packet }), 90_000);
        if (result.error || result.code !== 0) return { ok: false, reference: null, error: safeError(result.error ?? `exit ${result.code ?? "null"}`) };
        const last = result.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).at(-1) ?? "";
        let parsed: unknown;
        try { parsed = JSON.parse(last); } catch {
          return { ok: true, reference: result.stdout.slice(0, 200), error: null };
        }
        if (!parsed || typeof parsed !== "object" || !("ok" in parsed) || typeof parsed.ok !== "boolean") return { ok: false, reference: null, error: "invalid investigator response" };
        const reference = "reference" in parsed && typeof parsed.reference === "string" ? parsed.reference : null;
        const error = "error" in parsed && typeof parsed.error === "string" ? parsed.error : "investigation failed";
        return { ok: parsed.ok, reference, error: parsed.ok ? null : safeError(error) };
      } catch (error) {
        return { ok: false, reference: null, error: safeError(error instanceof Error ? error.message : "investigation failed") };
      }
    },
  };
}

function triageKey(packet: IncidentPacket): string {
  return JSON.stringify([packet.fingerprint, packet.summary.slice(0, 200).replace(/\d+/g, "#")]);
}

export function commandTriage(config: { command: string[]; run?: FleetServiceOptions["runCapture"]; now?: () => Date; ttlMs?: number; timeoutMs?: number }): FleetTriage {
  const run = config.run ?? runCommandCapture;
  const now = config.now ?? (() => new Date());
  const ttlMs = config.ttlMs ?? 6 * 60 * 60_000;
  const [program, ...args] = config.command;
  const cache = new Map<string, TriageCacheEntry>();
  const pending = new Map<string, Promise<FleetTriageResult>>();
  const classify = async (packet: IncidentPacket): Promise<FleetTriageResult> => {
    let verdict: FleetTriageResult = { noise: false };
    let success = false;
    try {
      if (!program) throw new Error("command is empty");
      const result = await run(program, args, JSON.stringify({ packet }), config.timeoutMs ?? 30_000);
      if (result.error || result.code !== 0) throw new Error("triage failed");
      const last = result.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).at(-1) ?? "";
      const parsed: unknown = JSON.parse(last);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("noise" in parsed) || typeof parsed.noise !== "boolean") throw new Error("invalid triage response");
      const row = parsed as Record<string, unknown>;
      verdict = { noise: parsed.noise };
      if (typeof row.failureClass === "string" && CLASSES.has(row.failureClass)) verdict.failureClass = row.failureClass as FailureClass;
      if (typeof row.severity === "string" && SEVERITY_SET.has(row.severity)) verdict.severity = row.severity as Severity;
      if (typeof row.ownerChat === "string") verdict.ownerChat = row.ownerChat.slice(0, 200);
      if (typeof row.groupWith === "string") verdict.groupWith = row.groupWith;
      if (typeof row.healSafe === "boolean") verdict.healSafe = row.healSafe;
      if (typeof row.cause === "string") verdict.cause = row.cause.slice(0, 300);
      success = true;
    } catch {
      verdict = { noise: false };
    }
    const key = triageKey(packet);
    cache.delete(key);
    cache.set(key, { result: verdict, expires: now().getTime() + (success ? ttlMs : 5 * 60_000) });
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    return verdict;
  };
  const triage: FleetTriage = {
    classify(packet) {
      const key = triageKey(packet);
      const hit = cache.get(key);
      if (hit && hit.expires > now().getTime()) return Promise.resolve(hit.result);
      const active = pending.get(key);
      if (active) return active;
      const promise = classify(packet).finally(() => { pending.delete(key); });
      pending.set(key, promise);
      return promise;
    },
  };
  TRIAGE_CACHES.set(triage, cache);
  return triage;
}

export function webhookNotifier(config: { id: string; url: () => string | undefined; fetch?: typeof fetch }): FleetNotifier {
  const fetchImpl = config.fetch ?? fetch;
  return {
    id: config.id,
    async send(notice: FleetNotice) {
      const url = config.url();
      if (!url) return { ok: false, error: "webhook url is not set" };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await fetchImpl(url, {
          method: "POST",
          redirect: "error",
          signal: controller.signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: notice.title, body: notice.body, severity: notice.severity, kind: notice.kind, incidentId: notice.incidentId, actions: notice.actions }),
        });
        if (!response.ok) return { ok: false, error: `webhook status ${response.status}` };
        return { ok: true, error: null };
      } catch (error) {
        const message = error instanceof Error ? error.message : "webhook failed";
        return { ok: false, error: safeError(message) };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function commandNotifier(config: { id: string; command: string[]; run: FleetServiceOptions["run"] }): FleetNotifier {
  const run = config.run ?? runCommand;
  const [program, ...args] = config.command;
  return {
    id: config.id,
    async send(notice: FleetNotice) {
      if (!program) return { ok: false, error: "command is empty" };
      const result = await run(program, args, JSON.stringify(notice), 15_000);
      if (result.error || result.code !== 0) return { ok: false, error: safeError(result.error ?? `exit ${result.code ?? "null"}`) };
      return { ok: true, error: null };
    },
  };
}

/** Posts a fleet notice to Cresset through the client kit, keyed by the incident fingerprint so repeats merge and a recovery closes the open event. */
export function cressetNotifier(config: { id: string; send?: typeof cressetFleetNotice }): FleetNotifier {
  const post = config.send ?? cressetFleetNotice;
  return {
    id: config.id,
    async send(notice: FleetNotice) {
      try {
        const sent = await post(notice);
        return sent === "off" ? { ok: false, error: "Cresset client kit is not set up for Scout" } : { ok: true, error: null };
      } catch (error) {
        return { ok: false, error: safeError(error instanceof Error ? error.message : "cresset send failed") };
      }
    },
  };
}

export function desktopNotifier(config: { id: string; desktop?: FleetServiceOptions["desktop"] }): FleetNotifier {
  const desktop = config.desktop ?? ((notice: { title: string; body: string; severity: "high" | "info" }) => desktopNotice(notice));
  return {
    id: config.id,
    async send(notice: FleetNotice) {
      try {
        await desktop({ title: notice.title, body: notice.body, severity: notice.severity === "info" ? "info" : "high" });
        return { ok: true, error: null };
      } catch (error) {
        return { ok: false, error: safeError(error instanceof Error ? error.message : "desktop notice failed") };
      }
    },
  };
}

async function readLimited(req: IncomingMessage, limit: number): Promise<{ ok: true; raw: string } | { ok: false; status: number; error: string }> {
  const type = req.headers["content-type"];
  if (typeof type !== "string" || !type.startsWith("application/json")) return { ok: false, status: 415, error: "content type must be application/json" };
  let raw = "";
  for await (const chunk of req) {
    raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (raw.length > limit) return { ok: false, status: 413, error: "body too large" };
  }
  return { ok: true, raw };
}

export class FleetService {
  private db: Db;
  private configPath: string;
  private env: (name: string) => string | undefined;
  private log: (line: string) => void;
  private now: () => Date;
  private fetchImpl: typeof fetch | undefined;
  private run: NonNullable<FleetServiceOptions["run"]>;
  private runCapture: NonNullable<FleetServiceOptions["runCapture"]>;
  private desktop: NonNullable<FleetServiceOptions["desktop"]> | undefined;
  private later: NonNullable<FleetServiceOptions["later"]>;
  /** Incident notices waiting out a healer's hold window, by incident id. */
  private held = new Map<number, Outbound>();
  private every: NonNullable<FleetServiceOptions["every"]>;
  private investigator: FleetInvestigator | undefined;
  private triage: FleetTriage | undefined;
  private machines: NonNullable<FleetServiceOptions["machines"]>;
  private exec: Exec;
  private pending = new Set<Promise<void>>();
  private configuredTriage: { key: string; triage: FleetTriage } | undefined;
  private triageNoise = new Map<string, number>();
  private healing = new Set<number>();
  private cached: FleetFile | null = null;
  private configErrors = new Set<string>();
  private stamp = "";
  private timer: TimerHandle | undefined;
  private retries: TimerHandle[] = [];
  private wasQuiet: boolean | null = null;
  private digestSlot = "";

  constructor(db: Db, options: FleetServiceOptions) {
    this.db = db;
    this.configPath = options.configPath;
    this.env = options.env ?? ((name: string) => process.env[name]);
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? (() => new Date());
    this.fetchImpl = options.fetch;
    this.run = options.run ?? runCommand;
    this.runCapture = options.runCapture ?? runCommandCapture;
    this.desktop = options.desktop;
    this.later = options.later ?? defaultLater;
    this.every = options.every ?? defaultEvery;
    this.investigator = options.investigator;
    this.triage = options.triage;
    this.machines = options.machines ?? (() => []);
    this.exec = options.exec ?? runArgv;
  }

  start(): void {
    if (this.timer) return;
    this.timer = this.every(() => this.tick(), SWEEP_MS);
  }

  stop(): void {
    this.timer?.stop();
    this.timer = undefined;
    for (const retry of this.retries) retry.stop();
    this.retries = [];
  }

  config(): FleetFile {
    let stamp = "missing";
    try {
      const stat = statSync(this.configPath);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      stamp = "missing";
    }
    if (!this.cached || stamp !== this.stamp) {
      this.stamp = stamp;
      this.cached = loadFleetConfig(this.configPath, this.env);
      if (this.cached.fileError) {
        const detail = this.cached.fileErrorDetail ?? this.cached.fileError;
        if (!this.configErrors.has(detail)) {
          this.configErrors.add(detail);
          this.log(`fleet file ignored: ${detail}`);
        }
      }
    }
    return this.cached;
  }

  authorize(header: string | string[] | undefined): "ok" | "unauthorized" | "unconfigured" {
    const file = this.config();
    if (file.fileError || !file.ingestTokenEnv) return "unconfigured";
    const expected = this.env(file.ingestTokenEnv);
    if (!expected) return "unconfigured";
    const presented = bearer(header);
    if (presented === null || !sameToken(expected, presented)) return "unauthorized";
    return "ok";
  }

  tick(): void {
    try {
      this.tickInner();
    } catch (error) {
      this.log(`fleet tick failed: ${safeError(error instanceof Error ? error.message : "failed")}`);
    }
  }

  async accept(items: unknown[]): Promise<{ accepted: number; rejected: { index: number; error: string }[] }> {
    const rejected: { index: number; error: string }[] = [];
    const decisions: FleetDecision[] = [];
    let accepted = 0;
    for (let index = 0; index < items.length; index += 1) {
      const parsed = parsePacket(items[index]);
      if (!parsed.ok) {
        rejected.push({ index, error: parsed.error });
        continue;
      }
      try {
        decisions.push(...await this.take(parsed.packet));
        accepted += 1;
      } catch {
        rejected.push({ index, error: "ingest failed" });
      }
    }
    void this.dispatchDecisions(decisions).catch((error: unknown) => {
      this.log(`fleet dispatch failed: ${safeError(error instanceof Error ? error.message : "failed")}`);
    });
    return { accepted, rejected };
  }

  async handleAction(incidentId: number, action: "investigate" | "snooze" | "mute", actor?: string): Promise<{ ok: boolean; error: string | null; reference?: string | null }> {
    const incident = incidentById(this.db, incidentId);
    if (!incident) return { ok: false, error: "not found" };
    const now = this.now().toISOString();
    if (action === "investigate") return this.investigate(incident, actor ?? null);
    if (action === "snooze") {
      snooze(this.db, incidentId, new Date(this.now().getTime() + 60 * 60_000).toISOString(), now);
      return { ok: true, error: null };
    }
    muteRule(this.db, ruleKey(incident.host, incident.component, incident.failureClass), actor === undefined ? "muted from channel" : `muted from channel by ${actor}`, now);
    return { ok: true, error: null };
  }

  async investigateHttp(id: number): Promise<{ status: number; body: unknown }> {
    const incident = incidentById(this.db, id);
    if (!incident) return { status: 404, body: { error: "not found" } };
    const result = await this.investigate(incident, null);
    if (!result.ok && result.error === "no investigator configured") return { status: 501, body: { error: "no investigator configured" } };
    return { status: 200, body: result };
  }

  /** Resolves when no investigation is running, so a caller can wait for a finding. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  incidents(filter: { state?: "open" | "acknowledged" | "resolved"; host?: string; failureClass?: string; limit?: number }): FleetIncident[] {
    return listIncidents(this.db, filter);
  }

  incident(id: number): { incident: FleetIncident; events: { at: string; kind: string; detail: string }[]; investigation: InvestigationView | null } | null {
    const incident = incidentById(this.db, id);
    if (!incident) return null;
    const events = this.db.prepare(`SELECT at, kind, detail FROM (
      SELECT id, at, kind, detail FROM fleet_events WHERE incident_id = ? ORDER BY at DESC, id DESC LIMIT 200
    ) ORDER BY at, id`).all(id) as { at: string; kind: string; detail: string }[];
    const row = investigationForIncident(this.db, { id: incident.id, fingerprint: incident.fingerprint, openedAt: incident.openedAt });
    const investigation: InvestigationView | null = row ? {
      status: row.status,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      actor: row.actor,
      cause: row.cause,
      evidence: row.evidence,
      proposedFix: row.proposedFix,
      needsHuman: row.needsHuman,
      heal: row.heal,
      proposedActions: row.proposedActions,
      rounds: row.rounds,
      costUsd: row.costUsd,
      error: row.error,
    } : null;
    return { incident, events, investigation };
  }

  ack(id: number): FleetIncident | null {
    return acknowledge(this.db, id, this.now().toISOString());
  }

  snoozeFor(id: number, minutes: number): FleetIncident | null {
    const now = this.now();
    return snooze(this.db, id, new Date(now.getTime() + minutes * 60_000).toISOString(), now.toISOString());
  }

  muteIncident(id: number, reason: string): { incident: FleetIncident; ruleKey: string } | null {
    const existing = incidentById(this.db, id);
    if (!existing) return null;
    const key = ruleKey(existing.host, existing.component, existing.failureClass);
    const now = this.now().toISOString();
    muteRule(this.db, key, reason, now);
    const incident = incidentById(this.db, id);
    if (!incident) return null;
    return { incident, ruleKey: key };
  }

  private currentInvestigator(): FleetInvestigator | undefined {
    if (this.investigator) return this.investigator;
    const config = this.config().investigator;
    return config ? commandInvestigator({ command: config.command, run: this.runCapture }) : undefined;
  }

  private currentTriage(): FleetTriage | undefined {
    if (this.triage) return this.triage;
    const config = this.config().triage;
    if (!config) {
      this.configuredTriage = undefined;
      return undefined;
    }
    const key = JSON.stringify(config.command);
    if (this.configuredTriage?.key !== key) this.configuredTriage = { key, triage: commandTriage({ command: config.command, run: this.runCapture, now: this.now }) };
    return this.configuredTriage.triage;
  }

  private switchedOff(): boolean {
    return existsSync(join(dirname(this.configPath), KILL_SWITCH));
  }

  /** The headless path runs alone; without it the tap keeps its old hand-off to the investigator hook. */
  private async investigate(incident: FleetIncident, actor: string | null): Promise<{ ok: boolean; error: string | null; reference?: string | null }> {
    const config = this.config().investigation ?? null;
    if (config && config.enabled && !this.switchedOff()) return this.startInvestigation(incident, actor, config);
    const investigator = this.currentInvestigator();
    if (!investigator) return { ok: false, error: config ? "investigations are switched off" : "no investigator configured" };
    const result = await investigator.investigate(incident, incident.packet);
    this.record(incident.id, "investigate", result.ok ? (result.reference ?? "") : safeError(result.error ?? "failed"));
    return { ok: result.ok, error: result.error, reference: result.reference };
  }

  private startInvestigation(incident: FleetIncident, actor: string | null, config: FleetInvestigationConfig): { ok: boolean; error: string | null; reference?: string | null } {
    const now = this.now();
    const existing = investigationForIncident(this.db, { id: incident.id, fingerprint: incident.fingerprint, openedAt: incident.openedAt });
    if (existing) {
      if (existing.status === "done" || existing.status === "incomplete") return { ok: true, error: null, reference: "already investigated" };
      if (existing.status === "running") {
        const stale = now.getTime() - Date.parse(existing.startedAt) > (config.timeoutSeconds * config.maxRounds + 120) * 1000;
        if (!stale) return { ok: true, error: null, reference: "already running" };
      }
      // A failed run and a run the hub abandoned mid way are replaced by this one.
      discardInvestigation(this.db, existing.id);
    }
    const usage = investigationUsage(this.db, new Date(now.getTime() - 24 * 60 * 60_000).toISOString());
    if (usage.running >= RUNNING_LIMIT) return { ok: false, error: "too many investigations running" };
    if (usage.started >= config.maxPerDay) return { ok: false, error: "daily investigation limit reached" };
    if (config.maxCostUsdPerDay !== null && usage.costUsd >= config.maxCostUsdPerDay) return { ok: false, error: "daily investigation cost limit reached" };
    let row: { id: number };
    try {
      row = beginInvestigation(this.db, incident, actor, now.toISOString());
    } catch (error) {
      this.log(`fleet investigation could not start: ${safeError(error instanceof Error ? error.message : "failed")}`);
      return { ok: false, error: "an investigation is already running" };
    }
    const task = this.runInvestigation(row.id, incident, config, actor).catch((error: unknown) => {
      const message = safeError(error instanceof Error ? error.message : "failed");
      this.log(`fleet investigation failed: ${message}`);
      try { finishInvestigation(this.db, row.id, { status: "failed", rounds: 0, costUsd: 0, error: message }, this.now().toISOString()); } catch { /* the row is already finished */ }
    });
    this.pending.add(task);
    void task.finally(() => { this.pending.delete(task); });
    return { ok: true, error: null, reference: "investigation started" };
  }

  private async runInvestigation(id: number, incident: FleetIncident, config: FleetInvestigationConfig, actor: string | null): Promise<void> {
    const matching = matchDiagnostics(config, incident);
    const plain = matching.filter((row) => paramNames(row).length === 0).slice(0, DIAGNOSTIC_LIMIT);
    const parameterised = matching.filter((row) => paramNames(row).length > 0);
    const available: AvailableDiagnostic[] = parameterised.map((row) => ({ id: row.id, description: row.description ?? "", params: paramNames(row) }));
    const ran: DiagnosticResult[] = [];
    let results = await this.runPlainDiagnostics(plain);
    ran.push(...results);
    let status: "done" | "incomplete" | "failed" = "failed";
    let cause: string | null = null;
    let evidence: string | null = null;
    let proposedFix: string | null = null;
    let needsHuman = false;
    let proposedActions: string[] = [];
    let healRequested = false;
    let costUsd = 0;
    let rounds = 0;
    let error: string | null = null;
    for (let round = 1; round <= config.maxRounds; round += 1) {
      rounds = round;
      const reply = await this.callAnalyst(config, incident, results, available, round);
      if (!reply.ok) {
        error = reply.error;
        break;
      }
      const parsed = reply.reply;
      costUsd += analystCost(parsed.costUsd);
      if (parsed.final === true) {
        if (typeof parsed.cause !== "string") {
          error = "invalid analyst response";
          break;
        }
        cause = cleanText(parsed.cause, 300);
        evidence = cleanText(parsed.evidence, 1500) || null;
        proposedFix = cleanText(parsed.proposedFix, 600) || null;
        needsHuman = parsed.needsHuman === true;
        healRequested = parsed.heal === true;
        proposedActions = (Array.isArray(parsed.proposedActions) ? parsed.proposedActions : [])
          .filter((item): item is string => typeof item === "string")
          .slice(0, 5)
          .map((item) => cleanText(item, 200))
          .filter((item) => item.length > 0);
        status = "done";
        break;
      }
      if (round === config.maxRounds) {
        status = "incomplete";
        cause = "The analyst did not reach a conclusion.";
        evidence = summariseRuns(ran);
        break;
      }
      const next = await this.runRequestedDiagnostics(parameterised, parsed.run);
      ran.push(...next);
      results = next;
    }
    const heal = status === "done" && healRequested ? await this.heal(incident.id) : null;
    finishInvestigation(this.db, id, { status, cause, evidence, proposedFix, needsHuman, heal, proposedActions, rounds, costUsd, error }, this.now().toISOString());
    this.record(incident.id, "investigation", cause ?? error ?? "investigation finished");
    if (heal) this.record(incident.id, "investigation-heal", heal);
    const finding: Finding = { status, cause, evidence, proposedFix, needsHuman, heal, proposedActions, costUsd, rounds, actor };
    const notice: FleetNotice = status === "failed"
      ? { title: `investigation failed: ${incident.host} ${incident.component}`.slice(0, 200), body: error ?? "investigation failed", severity: incident.severity, incidentId: incident.id, kind: "investigation", actions: [] }
      : { title: `finding: ${incident.host} ${incident.component}`.slice(0, 200), body: findingBody(finding), severity: incident.severity, incidentId: incident.id, kind: "investigation", actions: [] };
    await this.sendNotice({ incidentId: incident.id, notice }, true);
    await this.runFindingHook(incident, finding);
  }

  private async runPlainDiagnostics(list: FleetDiagnosticConfig[]): Promise<DiagnosticResult[]> {
    const results: DiagnosticResult[] = new Array(list.length);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < list.length) {
        const index = cursor++;
        const diagnostic = list[index]!;
        results[index] = await this.runDiagnostic(diagnostic, diagnostic.argv, {});
      }
    };
    await Promise.all(Array.from({ length: Math.min(DIAGNOSTIC_CONCURRENCY, list.length) }, () => worker()));
    return results;
  }

  /** Only a diagnostic the operator declared for this incident may run, and only with arguments its own rules accept. */
  private async runRequestedDiagnostics(list: FleetDiagnosticConfig[], requested: unknown): Promise<DiagnosticResult[]> {
    const rows = Array.isArray(requested) ? requested.slice(0, REQUEST_LIMIT) : [];
    const results: DiagnosticResult[] = new Array(rows.length);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < rows.length) {
        const index = cursor++;
        const request = rows[index] && typeof rows[index] === "object" ? rows[index] as Record<string, unknown> : {};
        const id = typeof request.id === "string" ? request.id : "";
        const diagnostic = list.find((row) => row.id === id);
        if (!diagnostic) {
          results[index] = { id, description: "", args: {}, exitCode: null, output: "", error: "no such diagnostic" };
          continue;
        }
        const args = request.args && typeof request.args === "object" && !Array.isArray(request.args) ? request.args as Record<string, unknown> : {};
        const argv = buildDiagnosticArgv(diagnostic, args);
        if (!argv) {
          results[index] = { id, description: diagnostic.description ?? "", args: {}, exitCode: null, output: "", error: "invalid arguments" };
          continue;
        }
        results[index] = await this.runDiagnostic(diagnostic, argv, stringArgs(args));
      }
    };
    await Promise.all(Array.from({ length: Math.min(DIAGNOSTIC_CONCURRENCY, rows.length) }, () => worker()));
    return results;
  }

  private async runDiagnostic(diagnostic: FleetDiagnosticConfig, argv: string[], args: Record<string, string>): Promise<DiagnosticResult> {
    const id = diagnostic.id;
    const description = diagnostic.description ?? "";
    let machine: { id: string; transport: Transport } | undefined;
    try {
      machine = this.machines().find((row) => row.id === diagnostic.machine);
    } catch (error) {
      return { id, description, args, exitCode: null, output: "", error: safeError(error instanceof Error ? error.message : "the machine list is unreadable") };
    }
    if (!machine) return { id, description, args, exitCode: null, output: "", error: `machine ${diagnostic.machine} is not known` };
    try {
      const result = await this.exec(machine.transport, argv, diagnostic.timeoutSeconds * 1000, undefined, undefined, { maxOutputBytes: 65_536 });
      const output = redact(`${result.stdout}${result.stderr}`.slice(0, OUTPUT_LIMIT)).text;
      const error = result.exitCode === -1 ? "timeout" : result.spawnError ? `the command could not start (${result.spawnError})` : null;
      return { id, description, args, exitCode: result.exitCode, output, error };
    } catch (error) {
      return { id, description, args, exitCode: null, output: "", error: safeError(error instanceof Error ? error.message : "diagnostic failed") };
    }
  }

  private async callAnalyst(config: FleetInvestigationConfig, incident: FleetIncident, diagnostics: DiagnosticResult[], available: AvailableDiagnostic[], round: number): Promise<{ ok: true; reply: Record<string, unknown> } | { ok: false; error: string }> {
    const stdin = this.analystInput(incident, diagnostics, available, round, config.maxRounds);
    const [program, ...args] = config.analyst.command;
    if (!program) return { ok: false, error: "the analyst command is empty" };
    let result: { code: number | null; stdout: string; error: string | null };
    try {
      result = await this.runCapture(program, args, stdin, config.timeoutSeconds * 1000);
    } catch (error) {
      return { ok: false, error: safeError(error instanceof Error ? error.message : "the analyst failed") };
    }
    if (result.error || result.code !== 0) return { ok: false, error: safeError(result.error ?? `exit ${result.code ?? "null"}`) };
    const last = result.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).at(-1) ?? "";
    if (!last) return { ok: false, error: "the analyst returned nothing" };
    let parsed: unknown;
    try { parsed = JSON.parse(last); } catch { return { ok: false, error: "invalid analyst response" }; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, error: "invalid analyst response" };
    return { ok: true, reply: parsed as Record<string, unknown> };
  }

  /** The analyst payload is capped, and the oldest diagnostic output gives up its room first. */
  private analystInput(incident: FleetIncident, diagnostics: DiagnosticResult[], available: AvailableDiagnostic[], round: number, maxRounds: number): string {
    const { id, host, component, failureClass, severity, state, firstSeen, lastSeen, count } = incident;
    const rows = diagnostics.map((row) => ({ ...row }));
    const build = (): string => JSON.stringify({
      incident: { id, host, component, failureClass, severity, state, firstSeen, lastSeen, count },
      packet: incident.packet,
      diagnostics: rows,
      available,
      round,
      roundsLeft: maxRounds - round,
    });
    let text = build();
    while (text.length > ANALYST_INPUT_LIMIT && rows.length > 0) {
      const oldest = rows[0]!;
      oldest.output = oldest.output.slice(0, Math.floor(oldest.output.length / 2));
      if (oldest.output.length === 0) rows.shift();
      text = build();
    }
    return text.length > ANALYST_INPUT_LIMIT ? text.slice(0, ANALYST_INPUT_LIMIT) : text;
  }

  private async runFindingHook(incident: FleetIncident, finding: Finding): Promise<void> {
    const hook = this.config().investigator;
    if (!hook) return;
    const { id, host, component, failureClass, severity, state, firstSeen, lastSeen, count } = incident;
    const stdin = JSON.stringify({
      incident: { id, host, component, failureClass, severity, state, firstSeen, lastSeen, count },
      packet: incident.packet,
      finding,
      actor: finding.actor,
    });
    const result = await runFindingCommand(this.runCapture, hook.command, stdin);
    this.record(incident.id, "investigate", result.ok ? (result.reference ?? "") : safeError(result.error ?? "failed"));
  }

  private tickInner(): void {
    const file = this.config();
    const nowDate = this.now();
    const now = nowDate.toISOString();
    const policy = resolvePolicy(file.policy);
    const decisions: FleetDecision[] = [];
    const configFingerprint = fingerprint("Eru", "fleet config", "dead");
    const configIncident = incidentByFingerprint(this.db, configFingerprint);
    if (file.fileError || (configIncident && configIncident.state !== "resolved")) {
      const packet: IncidentPacket = {
        version: 1,
        host: "Eru",
        component: "fleet config",
        severity: "critical",
        failureClass: "dead",
        firstSeen: configIncident?.firstSeen ?? now,
        lastSeen: now,
        count: 1,
        fingerprint: configFingerprint,
        summary: file.fileError ? `fleet.json is invalid and ignored: ${file.fileErrorDetail ?? file.fileError}` : "fleet.json loaded cleanly",
        evidence: {},
        redaction: { applied: false, rules: [] },
        ownerChat: null,
        runbook: null,
        recovered: !file.fileError,
      };
      decisions.push(...ingest(this.db, packet, now, file.policy));
    }
    decisions.push(...sweepEscalations(this.db, now, file.policy));
    const lastSeen = new Map<string, string | null>();
    for (const row of file.expected) {
      const meta = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(heartbeatMetaKey(row.host, row.component)) as { value: string } | undefined;
      lastSeen.set(expectedKey(row.host, row.component), meta?.value ?? null);
    }
    const due = expectedPackets(file.expected, lastSeen, now);
    const keep = new Set(due.map((packet) => packet.fingerprint));
    for (const packet of due) decisions.push(...ingest(this.db, packet, now, file.policy));
    const watched = new Set(file.expected.map((row) => expectedKey(row.host, row.component)));
    if (watched.size > 0) {
      for (const state of ["open", "acknowledged"] as const) {
        for (const incident of listIncidents(this.db, { state, limit: 500 })) {
          if (!watched.has(expectedKey(incident.host, incident.component))) continue;
          decisions.push(...this.recoverOne(incident, now, keep));
        }
      }
    }
    const quiet = inQuietHours(nowDate, policy.quietHours);
    const outbound: Outbound[] = [];
    if (this.wasQuiet === true && !quiet) outbound.push(...this.digestOutbound(digest(this.db, now, file.policy)));
    this.wasQuiet = quiet;
    const slot = clock(nowDate);
    if (file.digestTimes.includes(slot.hm)) {
      const key = `${slot.day} ${slot.hm}`;
      if (key !== this.digestSlot) {
        this.digestSlot = key;
        outbound.push(...this.digestOutbound(digest(this.db, now, file.policy)));
      }
    }
    void this.dispatchDecisions(decisions, outbound).catch((error: unknown) => {
      this.log(`fleet dispatch failed: ${safeError(error instanceof Error ? error.message : "failed")}`);
    });
  }

  private async take(packet: IncidentPacket): Promise<FleetDecision[]> {
    const file = this.config();
    const now = this.now().toISOString();
    if (packet.evidence.snapshot?.heartbeat === true) {
      ingest(this.db, packet, now, file.policy);
      return this.recoverHost(packet.host, packet.component, now, new Set());
    }
    let next = packet;
    let cause: string | undefined;
    const triage = this.currentTriage();
    if (triage) {
      const result = await triage.classify(packet);
      if (result.noise) {
        const key = triageKey(packet);
        const cached = TRIAGE_CACHES.get(triage)?.get(key);
        if (cached ? !cached.noiseRecorded : (this.triageNoise.get(key) ?? 0) <= this.now().getTime()) {
          this.record(null, "triage-noise", `${packet.host} ${packet.component}: ${result.cause ?? ""}`);
          if (cached) cached.noiseRecorded = true;
          else {
            this.triageNoise.delete(key);
            this.triageNoise.set(key, this.now().getTime() + 6 * 60 * 60_000);
            if (this.triageNoise.size > 500) this.triageNoise.delete(this.triageNoise.keys().next().value!);
          }
        }
        return [];
      }
      cause = result.cause?.slice(0, 300);
      if (result.failureClass && CLASSES.has(result.failureClass) && result.failureClass !== next.failureClass) {
        next = { ...next, failureClass: result.failureClass, fingerprint: fingerprint(next.host, next.component, result.failureClass) };
      }
      if (result.severity && SEVERITY_SET.has(result.severity)) next = { ...next, severity: result.severity };
      if (typeof result.ownerChat === "string" && result.ownerChat.length > 0 && result.ownerChat.length <= 200) next = { ...next, ownerChat: result.ownerChat };
    }
    const decisions = ingest(this.db, next, now, file.policy);
    if (cause) {
      const incident = incidentByFingerprint(this.db, next.fingerprint);
      if (incident && !this.db.prepare("SELECT 1 FROM fleet_events WHERE incident_id = ? AND kind = 'triage' AND detail = ?").get(incident.id, cause)) this.record(incident.id, "triage", cause);
    }
    return decisions;
  }

  private recoverHost(host: string, component: string, now: string, keep: ReadonlySet<string>): FleetDecision[] {
    const decisions: FleetDecision[] = [];
    for (const state of ["open", "acknowledged"] as const) {
      for (const incident of listIncidents(this.db, { state, host, limit: 500 })) {
        if (incident.component !== component) continue;
        decisions.push(...this.recoverOne(incident, now, keep));
      }
    }
    return decisions;
  }

  private recoverOne(incident: FleetIncident, now: string, keep: ReadonlySet<string>): FleetDecision[] {
    if (incident.failureClass !== "never-ran" && incident.failureClass !== "wedged") return [];
    if (keep.has(incident.fingerprint)) return [];
    const packet: IncidentPacket = { ...incident.packet, recovered: true, lastSeen: now };
    return ingest(this.db, packet, now, this.config().policy);
  }

  private digestOutbound(built: ReturnType<typeof digest>): Outbound[] {
    if (built.groups.length === 0) return [];
    const lines = built.groups.map((group) => {
      const items = group.incidents.map((incident) => `- ${incident.component}: ${incident.summary}${incident.state === "resolved" ? " (recovered)" : ""}`).join("\n");
      return `${group.host} (${group.count})\n${items}`;
    });
    let severity: Severity = "info";
    for (const group of built.groups) {
      for (const incident of group.incidents) {
        if (incident.state === "resolved") continue;
        if (incident.severity === "critical") severity = "critical";
        else if (incident.severity === "warning" && severity === "info") severity = "warning";
      }
    }
    return [{
      incidentId: null,
      notice: { title: "fleet digest", body: lines.join("\n").slice(0, 4000), severity, incidentId: null, kind: "digest", actions: [] },
    }];
  }

  private noticeFor(decision: FleetDecision): Outbound | null {
    if (decision.kind === "digest") return null;
    if (decision.kind === "suppressed" && decision.reason !== "flapping") return null;
    const incident = decision.incident;
    const kind = decision.kind === "notify-now" ? "incident" : decision.kind === "escalate" ? "escalation" : decision.kind === "recovered" ? "recovered" : decision.kind === "capped" ? "capped" : "flapping";
    const prefix = kind === "incident" ? incident.severity : kind === "escalation" ? "escalate" : kind;
    const file = this.config();
    const body = explainIncident({ db: this.db, incident, now: this.now().toISOString(), notes: file.components ?? [], policy: resolvePolicy(file.policy), kind });
    return {
      incidentId: incident.id,
      notice: {
        title: `${prefix}: ${incident.host} ${incident.component}`.slice(0, 200),
        body,
        severity: incident.severity,
        incidentId: incident.id,
        kind,
        actions: kind === "recovered" || kind === "flapping" ? [] : ACTIONS,
        incident: { fingerprint: incident.fingerprint, host: incident.host, component: incident.component, failureClass: incident.failureClass, state: incident.state },
      },
    };
  }

  private notifiers(): FleetNotifier[] {
    const built: FleetNotifier[] = [];
    for (const row of this.config().notifiers) {
      if (row.type === "webhook") built.push(webhookNotifier({ id: row.id, url: () => row.url(), ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}) }));
      else if (row.type === "command" && row.command) built.push(commandNotifier({ id: row.id, command: row.command, run: this.run }));
      else if (row.type === "desktop") built.push(desktopNotifier({ id: row.id, ...(this.desktop ? { desktop: this.desktop } : {}) }));
      else if (row.type === "cresset") built.push(cressetNotifier({ id: row.id }));
    }
    return built;
  }

  private async dispatchDecisions(decisions: FleetDecision[], extra: Outbound[] = []): Promise<void> {
    const outbound: Outbound[] = [...extra];
    const holding = new Map<number, { notice: Outbound; healer: FleetHealerConfig }>();
    for (const decision of decisions) {
      const notice = this.noticeFor(decision);
      if (!notice) continue;
      const id = decision.incident.id;
      if (decision.kind === "recovered" && this.held.delete(id)) {
        this.record(id, "notice-dropped", "recovered while the notice was held");
        continue;
      }
      if (decision.kind === "notify-now" && this.holdForConfirm(decision.incident, notice)) continue;
      const healer = decision.kind === "notify-now" ? this.healerFor(decision.incident) : undefined;
      if (healer && healer.holdMinutes > 0 && decision.incident.severity !== "critical") holding.set(id, { notice, healer });
      else outbound.push(notice);
    }
    await Promise.allSettled(outbound.map((item) => this.sendNotice(item, true)));
    for (const decision of decisions) {
      if (decision.kind !== "notify-now" && decision.kind !== "escalate") continue;
      const id = decision.incident.id;
      const hold = holding.get(id);
      const run = hold ? this.healThenNotify(id, hold.notice, hold.healer) : this.heal(id).then(() => undefined);
      void run.catch((error: unknown) => {
        this.log(`fleet heal failed: ${safeError(error instanceof Error ? error.message : "failed")}`);
      });
    }
  }

  /** Holds a new critical incident's first notice for `confirmMinutes`, so a fault that clears on its own tells nobody. Its healer still runs at once. */
  private holdForConfirm(incident: FleetIncident, notice: Outbound): boolean {
    const minutes = resolvePolicy(this.config().policy).confirmMinutes;
    if (minutes === 0 || incident.severity !== "critical" || dataAtRisk(incident.packet)) return false;
    this.record(incident.id, "notice-held", `confirm ${minutes} min`);
    this.held.set(incident.id, notice);
    this.retries.push(this.later(() => {
      void this.releaseConfirmed(incident.id);
    }, minutes * 60_000));
    return true;
  }

  private async releaseConfirmed(incidentId: number): Promise<void> {
    const notice = this.held.get(incidentId);
    if (!notice) return;
    this.held.delete(incidentId);
    if (incidentById(this.db, incidentId)?.state !== "open") {
      this.record(incidentId, "notice-dropped", "the incident closed while the notice was held");
      return;
    }
    await this.sendNotice(notice, true);
  }

  private healerFor(incident: FleetIncident): FleetHealerConfig | undefined {
    return this.config().healers.find((row) => row.host === incident.host && row.component === incident.component && row.failureClass === incident.failureClass);
  }

  /** Runs the healer before anyone is told. A heal that did not run or failed sends the notice at once; one that ran holds it for the healer's window and sends it only if the incident is still open then. */
  private async healThenNotify(incidentId: number, notice: Outbound, healer: FleetHealerConfig): Promise<void> {
    const result = await this.heal(incidentId, true);
    if (!result.startsWith("ran ")) {
      await this.sendNotice(notice, true);
      return;
    }
    this.record(incidentId, "notice-held", `${healer.id} ${healer.holdMinutes} min`);
    this.held.set(incidentId, notice);
    this.retries.push(this.later(() => {
      void this.releaseHeld(incidentId, healer);
    }, healer.holdMinutes * 60_000));
  }

  private async releaseHeld(incidentId: number, healer: FleetHealerConfig): Promise<void> {
    const notice = this.held.get(incidentId);
    if (!notice) return;
    this.held.delete(incidentId);
    const incident = incidentById(this.db, incidentId);
    if (!incident || incident.state !== "open") {
      this.record(incidentId, "notice-dropped", "the incident closed while the notice was held after a heal");
      return;
    }
    const body = `The healer ${healer.id} ran ${healer.holdMinutes} minutes ago and the incident is still open.\n${notice.notice.body}`.slice(0, 4000);
    await this.sendNotice({ ...notice, notice: { ...notice.notice, body } }, true);
  }

  /** Runs the one healer the allowlist names for the incident and says what it did. */
  private async heal(incidentId: number, quiet = false): Promise<string> {
    if (this.healing.has(incidentId)) return "skipped: a heal is already running";
    const incident = incidentById(this.db, incidentId);
    if (!incident || incident.state !== "open") return "skipped: incident is not open";
    const healer = this.config().healers.find((row) => row.host === incident.host && row.component === incident.component && row.failureClass === incident.failureClass);
    if (!healer) return "no healer configured";
    const now = this.now();
    const key = `${ruleKey(incident.host, incident.component, incident.failureClass)} `;
    const attempts = this.db.prepare("SELECT at FROM fleet_events WHERE kind IN ('heal', 'heal-failed') AND instr(detail, ?) = 1 AND at > ? ORDER BY at DESC").all(key, new Date(now.getTime() - 24 * 60 * 60_000).toISOString()) as { at: string }[];
    if (attempts.length >= healer.maxPerDay) {
      const day = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
      if (!this.db.prepare("SELECT 1 FROM fleet_events WHERE incident_id = ? AND kind = 'heal-skipped' AND at >= ?").get(incidentId, day)) this.record(incidentId, "heal-skipped", `${key}daily limit`);
      return "skipped: cooldown or daily limit";
    }
    if (attempts[0] && now.getTime() - Date.parse(attempts[0].at) < healer.cooldownMinutes * 60_000) return "skipped: cooldown or daily limit";
    this.healing.add(incidentId);
    try {
      this.record(incidentId, "heal-start", `${key}${healer.id}`);
      const { id, host, component, failureClass, severity, state, firstSeen, lastSeen, count, packet } = incident;
      let ok = false;
      let error: string | null = null;
      try {
        const [program, ...args] = healer.command;
        if (!program) throw new Error("command is empty");
        const result = await this.runCapture(program, args, JSON.stringify({ incident: { id, host, component, failureClass, severity, state, firstSeen, lastSeen, count }, packet }), healer.timeoutSeconds * 1000);
        if (result.error || result.code !== 0) throw new Error(result.error ?? `exit ${result.code ?? "null"}`);
        const last = result.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).at(-1) ?? "";
        let parsed: unknown;
        try { parsed = JSON.parse(last); } catch { ok = true; }
        if (!ok) {
          if (!parsed || typeof parsed !== "object" || !("ok" in parsed) || typeof parsed.ok !== "boolean") throw new Error("invalid healer response");
          ok = parsed.ok;
          if (!ok) error = "error" in parsed && typeof parsed.error === "string" ? parsed.error : "heal failed";
        }
      } catch (caught) {
        error = caught instanceof Error ? caught.message : "heal failed";
      }
      error = error === null ? null : safeError(error);
      this.record(incidentId, ok ? "heal" : "heal-failed", `${key}${ok ? healer.id : error}`);
      if (!(ok && quiet)) await this.sendNotice({ incidentId, notice: {
        title: `${ok ? "healed attempt" : "heal failed"}: ${host} ${component}`.slice(0, 200),
        body: ok ? "The heal command completed. The next check will determine recovery." : error ?? "heal failed",
        severity: ok ? "info" : "warning",
        incidentId,
        kind: ok ? "healed" : "heal-failed",
        actions: ok ? [] : ACTIONS,
      } }, true);
      return ok ? `ran ${healer.id}` : `failed ${error ?? "heal failed"}`;
    } finally {
      this.healing.delete(incidentId);
    }
  }

  private async sendNotice(outbound: Outbound, retry: boolean): Promise<void> {
    const targets = this.notifiers();
    await Promise.allSettled(targets.map(async (notifier) => {
      const result = await notifier.send(outbound.notice);
      if (result.ok) {
        this.record(outbound.incidentId, "delivered", notifier.id);
        return;
      }
      const error = safeError(result.error ?? "failed");
      this.record(outbound.incidentId, "delivery-failed", `${notifier.id}: ${error}`);
      this.log(`fleet notice not delivered (${notifier.id}): ${error}`);
      if (!retry) return;
      const handle = this.later(() => {
        void this.sendNotice(outbound, false);
      }, RETRY_MS);
      this.retries.push(handle);
    }));
  }

  private record(incidentId: number | null, kind: string, detail: string): void {
    this.db.prepare("INSERT INTO fleet_events (incident_id, at, kind, detail) VALUES (?, ?, ?, ?)").run(incidentId, this.now().toISOString(), kind, detail.slice(0, 500));
  }
}

export async function fleetActions(service: FleetService, req: IncomingMessage, res: ServerResponse, json: SendJson): Promise<void> {
  if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
  const auth = service.authorize(req.headers.authorization);
  if (auth === "unconfigured") return json(res, 503, { error: "ingest token is not configured" });
  if (auth !== "ok") return json(res, 401, { error: "unauthorized" });
  const body = await readLimited(req, 4096);
  if (!body.ok) return json(res, body.status, { error: body.error });
  if (Buffer.byteLength(body.raw, "utf8") > 4096) return json(res, 413, { error: "body too large" });
  let parsed: unknown;
  try { parsed = JSON.parse(body.raw); } catch { return json(res, 400, { error: "invalid json" }); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json(res, 400, { error: "body must be an object" });
  const { incidentId, action, actor } = parsed as Record<string, unknown>;
  if (typeof incidentId !== "number" || !Number.isSafeInteger(incidentId) || incidentId <= 0) return json(res, 400, { error: "incidentId must be a positive safe integer" });
  if (action !== "investigate" && action !== "snooze" && action !== "mute") return json(res, 400, { error: "action is invalid" });
  if (actor !== undefined && (typeof actor !== "string" || /^[A-Za-z0-9 _.-]{1,40}$/.exec(actor)?.[0] !== actor)) return json(res, 400, { error: "actor is invalid" });
  const result = await service.handleAction(incidentId, action, actor ?? "api");
  const reference = result.reference?.trim().slice(0, 120);
  const message = result.ok
    ? action === "investigate" ? reference === "investigation started" ? "Investigation started. The finding will be posted here when it is ready." : reference ? `Investigation started: ${reference}` : "Investigation started." : action === "snooze" ? "Snoozed for an hour." : "Muted this rule."
    : result.error ?? "failed";
  return json(res, 200, { ok: result.ok, message });
}

export async function fleetPackets(service: FleetService, req: IncomingMessage, res: ServerResponse, json: SendJson): Promise<void> {
  const auth = service.authorize(req.headers.authorization);
  if (auth === "unconfigured") return json(res, 503, { error: "ingest token is not configured" });
  if (auth !== "ok") return json(res, 401, { error: "unauthorized" });
  const body = await readLimited(req, PACKET_LIMIT);
  if (!body.ok) return json(res, body.status, { error: body.error });
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.raw);
  } catch {
    return json(res, 400, { error: "invalid json" });
  }
  if (Array.isArray(parsed)) {
    if (parsed.length > 100) return json(res, 400, { error: "at most 100 packets" });
    return json(res, 200, await service.accept(parsed));
  }
  if (!parsed || typeof parsed !== "object") return json(res, 400, { error: "body must be a packet or an array" });
  return json(res, 200, await service.accept([parsed]));
}

export async function fleetApi(service: FleetService, req: IncomingMessage, url: URL, res: ServerResponse, hostAllowed: (host: string | undefined) => boolean, json: SendJson): Promise<void> {
  if (url.pathname === "/api/fleet/incidents") {
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });
    const state = url.searchParams.get("state");
    const host = url.searchParams.get("host");
    const failureClass = url.searchParams.get("class");
    const limitRaw = url.searchParams.get("limit");
    if (state !== null && state !== "open" && state !== "acknowledged" && state !== "resolved") return json(res, 400, { error: "state is invalid" });
    if (host !== null && (host.length === 0 || host.length > 200)) return json(res, 400, { error: "host is invalid" });
    if (failureClass !== null && !CLASSES.has(failureClass)) return json(res, 400, { error: "class is invalid" });
    let limit = 50;
    if (limitRaw !== null) {
      if (!/^\d+$/.test(limitRaw)) return json(res, 400, { error: "limit must be a whole number from 1 to 200" });
      limit = Number(limitRaw);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) return json(res, 400, { error: "limit must be a whole number from 1 to 200" });
    }
    const incidents = service.incidents({
      ...(state ? { state } : {}),
      ...(host ? { host } : {}),
      ...(failureClass ? { failureClass: failureClass as FailureClass } : {}),
      limit,
    });
    return json(res, 200, { incidents });
  }
  const detail = /^\/api\/fleet\/incidents\/(\d+)$/.exec(url.pathname);
  if (detail?.[1]) {
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });
    const id = Number(detail[1]);
    if (!Number.isSafeInteger(id) || id <= 0) return json(res, 404, { error: "not found" });
    const result = service.incident(id);
    return result ? json(res, 200, result) : json(res, 404, { error: "not found" });
  }
  const match = /^\/api\/fleet\/incidents\/(\d+)\/(ack|snooze|mute|investigate)$/.exec(url.pathname);
  if (!match || !match[1] || !match[2]) return json(res, 404, { error: "no such route" });
  if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id) || id <= 0) return json(res, 404, { error: "not found" });
  if (match[2] === "investigate") {
    const result = await service.investigateHttp(id);
    return json(res, result.status, result.body);
  }
  const body = await readJson(req, res, hostAllowed, json);
  if (!body) return;
  if (match[2] === "ack") {
    const incident = service.ack(id);
    return incident ? json(res, 200, { incident }) : json(res, 404, { error: "not found" });
  }
  if (match[2] === "snooze") {
    const minutes = body.minutes;
    if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 10080) return json(res, 400, { error: "minutes must be a whole number from 1 to 10080" });
    const incident = service.snoozeFor(id, minutes);
    return incident ? json(res, 200, { incident }) : json(res, 404, { error: "not found" });
  }
  const reason = body.reason;
  if (typeof reason !== "string" || reason.trim().length === 0 || reason.trim().length > 500) return json(res, 400, { error: "reason is required" });
  const muted = service.muteIncident(id, reason.trim());
  return muted ? json(res, 200, muted) : json(res, 404, { error: "not found" });
}
