import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OutageNotice } from "@scout/core";
import { Notifier } from "../src/notify.ts";
import { Watchdog, type HealOptions } from "../src/watchdog.ts";
import { installedHubTask, isHubProcess, probeHub, restartHub, type RunCommand } from "../src/hub-restart.ts";

function setup(options: { answers?: boolean; restartOk?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "scout-heal-"));
  const path = join(dir, "heartbeat.json");
  const sent: OutageNotice[] = [];
  const restarted: (number | null)[] = [];
  let probes = 0;
  let answers = options.answers ?? false;
  let now = Date.parse("2026-12-05T08:00:00.000Z");
  const beat = (at: number, pid = 4242) => writeFileSync(path, JSON.stringify({ at: new Date(at).toISOString(), pid, startedAt: "x" }));
  const heal: HealOptions = {
    probe: async () => { probes += 1; return answers; },
    restart: async (pid) => { restarted.push(pid); return options.restartOk === false ? { ok: false, detail: "nothing to end" } : { ok: true, detail: `ended hub process ${pid}` }; },
  };
  const watchdog = new Watchdog({ heartbeatPath: path, heal, notifier: new Notifier({ webhook: () => undefined, desktop: async (notice) => { sent.push(notice); }, cresset: async () => false, log: () => {} }), now: () => now, log: () => {} });
  return { dir, watchdog, sent, restarted, beat, advance: (ms: number) => { now += ms; }, now: () => now, probes: () => probes, answer: (value: boolean) => { answers = value; } };
}

test("a hub that is silent past the limit and does not answer its port is restarted once, with the pid from the heartbeat", async () => {
  const t = setup();
  try {
    t.beat(t.now(), 777);
    t.advance(100_000);
    assert.equal(await t.watchdog.check(), null, "100 s of silence is within the limit");
    assert.deepEqual(t.restarted, []);
    t.advance(30_000);
    assert.equal(await t.watchdog.check(), "restarted");
    assert.deepEqual(t.restarted, [777]);
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0]!.title, /restarted/);
    t.advance(60_000);
    assert.equal(await t.watchdog.check(), "silent", "the plain outage notice still goes out at 180 s");
    assert.deepEqual(t.restarted, [777], "the grace period holds off a second restart");
    t.beat(t.now(), 888);
    assert.equal(await t.watchdog.check(), "recovered");
    assert.match(t.sent.at(-1)!.body, /watchdog restarted it/);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("a hub whose port still answers is left alone until the heartbeat is ten minutes old", async () => {
  const t = setup({ answers: true });
  try {
    t.beat(t.now());
    t.advance(150_000);
    await t.watchdog.check();
    assert.deepEqual(t.restarted, []);
    assert.equal(t.probes(), 1);
    t.advance(460_000);
    await t.watchdog.check();
    assert.deepEqual(t.restarted, [4242], "ten minutes without a beat means the outage checks are dead even if the port answers");
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("restarts stop after three in half an hour, with one notice, and start again once the hub recovers", async () => {
  const t = setup();
  try {
    t.beat(t.now());
    t.advance(130_000);
    for (let i = 0; i < 3; i += 1) {
      await t.watchdog.check();
      t.advance(250_000);
    }
    assert.equal(t.restarted.length, 3);
    await t.watchdog.check();
    t.advance(250_000);
    await t.watchdog.check();
    assert.equal(t.restarted.length, 3, "no fourth restart inside the window");
    assert.equal(t.sent.filter((notice) => /keeps hanging/.test(notice.title)).length, 1, "the give-up notice goes out once");
    t.beat(t.now());
    assert.equal(await t.watchdog.check(), "recovered");
    t.advance(1_900_000);
    await t.watchdog.check();
    assert.equal(t.restarted.length, 4, "a later hang, after the window, is restarted again");
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("a restart that cannot end anything is reported as a failure and still counts against the budget", async () => {
  const t = setup({ restartOk: false });
  try {
    t.beat(t.now());
    t.advance(130_000);
    assert.equal(await t.watchdog.check(), null, "a failed restart is not reported as one");
    assert.deepEqual(t.restarted, [4242]);
    assert.match(t.sent[0]!.title, /restart failed/);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test("without heal options the watchdog never restarts anything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-heal-"));
  try {
    const path = join(dir, "heartbeat.json");
    let now = Date.parse("2026-12-05T08:00:00.000Z");
    writeFileSync(path, JSON.stringify({ at: new Date(now).toISOString(), pid: 1, startedAt: "x" }));
    const watchdog = new Watchdog({ heartbeatPath: path, notifier: new Notifier({ webhook: () => undefined, desktop: async () => {}, cresset: async () => false, log: () => {} }), now: () => now, log: () => {} });
    now += 700_000;
    assert.equal(await watchdog.check(), "silent");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const hubLine = String.raw`"C:\My Programs\nvm4w\nodejs\node.exe" src/main.ts --production --schedule-models`;

test("a process counts as the hub only when its command line is the production hub", async () => {
  const answer = (stdout: string): RunCommand => async () => ({ code: 0, stdout });
  assert.equal(await isHubProcess(10, { platform: "win32", run: answer(hubLine) }), true);
  assert.equal(await isHubProcess(10, { platform: "linux", run: answer("node src/main.ts --live") }), true);
  assert.equal(await isHubProcess(10, { platform: "win32", run: answer(String.raw`"C:\x\node.exe" src/server.js`) }), false, "another node program that reused the id");
  assert.equal(await isHubProcess(10, { platform: "win32", run: answer("") }), false, "no such process");
  assert.equal(await isHubProcess(-1, { platform: "win32", run: answer(hubLine) }), false);
});

test("restarting on Windows ends only a verified hub and asks Task Scheduler to start the supervisor", async () => {
  const calls: string[] = [];
  const run: RunCommand = async (file, args) => { calls.push([file, ...args].join(" ")); return { code: 0, stdout: file === "pwsh" ? hubLine : "" }; };
  const result = await restartHub(63780, { platform: "win32", run, hubTask: "Scout Version Tracker (scout.rpgm.tools)" });
  assert.equal(result.ok, true);
  assert.ok(calls.some((c) => c === "taskkill /PID 63780 /F"));
  assert.ok(calls.some((c) => c === "schtasks /Run /TN Scout Version Tracker (scout.rpgm.tools)"));
  const other: string[] = [];
  const stranger: RunCommand = async (file, args) => { other.push(file); return { code: 0, stdout: file === "pwsh" ? String.raw`"C:\x\node.exe" src/server.js` : "" }; };
  const refused = await restartHub(63780, { platform: "win32", run: stranger, hubTask: null });
  assert.equal(refused.ok, false);
  assert.ok(!other.includes("taskkill"), "a recycled process id is never ended");
});

test("restarting on Linux kills the verified process and does not touch Task Scheduler", async () => {
  const killed: number[] = [];
  const run: RunCommand = async () => ({ code: 0, stdout: "node src/main.ts --production" });
  const result = await restartHub(55, { platform: "linux", run, kill: (pid) => { killed.push(pid); }, hubTask: "ignored" });
  assert.deepEqual(killed, [55]);
  assert.equal(result.ok, true);
});

test("the probe treats any answer as alive and a refused or timed-out connection as hung", async () => {
  assert.equal(await probeHub(4870, 100, (async () => new Response("no", { status: 403 })) as typeof fetch), true);
  assert.equal(await probeHub(4870, 100, (async () => { throw new TypeError("fetch failed"); }) as typeof fetch), false);
});

test("the hub task name comes from the install record", () => {
  assert.equal(installedHubTask("x", () => JSON.stringify({ hubTask: "Scout Hub" })), "Scout Hub");
  assert.equal(installedHubTask("x", () => "not json"), null);
  assert.equal(installedHubTask("x", () => JSON.stringify({ hubTask: "" })), null);
});
