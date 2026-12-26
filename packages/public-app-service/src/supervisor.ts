/**
 * The supervisor of the public app service (change public-apps, design.md, D2, D4, and D9).
 *
 * For each public app that the public app registry says must run, the supervisor gives the folder to
 * the Linux user of the public app, starts the outbound proxy on `out.sock`, and starts the app
 * sandbox script with the start command of `joshu-app.json`. It starts a public app again when its
 * process ends, with a wait that grows from 1 second to 60 seconds. After 5 ends within 10 minutes it
 * sets the mark failing and waits for a restart request. It measures the memory of each public app
 * every 10 seconds and restarts a public app that is over its memory share for 30 seconds.
 *
 * The supervisor never runs a start command outside the app sandbox script, and it starts nothing
 * when the host test failed (D10).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import type http from "node:http";
import net from "node:net";
import { promisify } from "node:util";

import { buildAppEnv, parseSecretsEnv, redactor } from "./appEnv.js";
import type { ServiceConfig } from "./config.js";
import { createOutboundProxy, type BoxHostnames } from "./outboundProxy.js";
import { OutputLog } from "./outputLog.js";
import { memoryMbOfUser, signalUser } from "./processes.js";
import { appPaths, outputLogFile, type AppPaths } from "./shared/paths.js";
import { appShouldRun, type PublicApp, type RegistryFile } from "./shared/registryModel.js";
import type { AppExit, AppStatus } from "./shared/status.js";

const execFileAsync = promisify(execFile);

/** The exit code of the app sandbox script when the app sandbox could not be built. */
export const SANDBOX_FAILED_EXIT = 70;

export type Timings = {
  backoffFirstMs: number;
  backoffMaxMs: number;
  /** `failLimit` ends of the process within `failWindowMs` set the mark failing. */
  failWindowMs: number;
  failLimit: number;
  memoryCheckMs: number;
  /** The number of memory checks in a row over the memory share before a restart. */
  memoryOverChecks: number;
  probeStartingMs: number;
  probeRunningMs: number;
  stopGraceMs: number;
};

export const DEFAULT_TIMINGS: Timings = {
  backoffFirstMs: 1_000,
  backoffMaxMs: 60_000,
  failWindowMs: 10 * 60_000,
  failLimit: 5,
  memoryCheckMs: 10_000,
  memoryOverChecks: 3,
  probeStartingMs: 1_000,
  probeRunningMs: 10_000,
  stopGraceMs: 2_000,
};

/** When to start a public app again after its process ended (design.md, D9). */
export class RestartPolicy {
  private ends: number[] = [];
  private waitMs: number;

  constructor(
    private readonly timings: Pick<Timings, "backoffFirstMs" | "backoffMaxMs" | "failWindowMs" | "failLimit">,
    private readonly now: () => number = Date.now,
  ) {
    this.waitMs = timings.backoffFirstMs;
  }

  /** Record that the process ended after `ranMs`. Returns the wait before the next start, or the mark failing. */
  recordEnd(ranMs: number): { failing: boolean; waitMs: number } {
    const now = this.now();
    // A process that ran for the whole window was a good start: the wait starts small again.
    if (ranMs >= this.timings.failWindowMs) this.waitMs = this.timings.backoffFirstMs;
    this.ends = this.ends.filter((at) => now - at < this.timings.failWindowMs);
    this.ends.push(now);
    const waitMs = this.waitMs;
    this.waitMs = Math.min(this.waitMs * 2, this.timings.backoffMaxMs);
    return { failing: this.ends.length >= this.timings.failLimit, waitMs };
  }

  reset(): void {
    this.ends = [];
    this.waitMs = this.timings.backoffFirstMs;
  }
}

export type LaunchInput = { app: PublicApp; paths: AppPaths; command: string; env: Record<string, string> };

/** The parts of the box that the supervisor uses. Tests replace them. */
export type SupervisorSystem = {
  /** Start the process of one public app. The default runs the app sandbox script. */
  launch: (input: LaunchInput) => ChildProcess;
  /** Give the folder of the public app to its Linux user. */
  giveFolder: (paths: AppPaths, uid: number) => Promise<void>;
  /** True when the public app gives an HTTP answer through `in.sock`. */
  probe: (paths: AppPaths, uid: number) => Promise<boolean>;
  memoryMb: (uid: number) => number;
  signalAll: (uid: number, signal: NodeJS.Signals) => number;
};

export type SupervisorDeps = {
  config: ServiceConfig;
  log: (line: string) => void;
  /** False when the host test failed. Then no public app starts. */
  hostOk: () => boolean;
  boxHostnames: () => BoxHostnames;
  system?: Partial<SupervisorSystem>;
  timings?: Partial<Timings>;
  now?: () => number;
  /** Called when the status of a public app changed. */
  onChange?: () => void;
};

const DAY_MS = 24 * 3_600_000;

type Runner = {
  app: PublicApp;
  paths: AppPaths;
  policy: RestartPolicy;
  output: OutputLog;
  nonce: number;
  child: ChildProcess | null;
  proxy: http.Server | null;
  startedAt: number;
  starts: number;
  /** The times of the starts that came after a stop, for the last 24 hours. */
  restartTimes: number[];
  answering: boolean;
  failing: boolean;
  lastExit?: AppExit;
  memoryMb?: number;
  overChecks: number;
  memoryKill: boolean;
  stopping: boolean;
  restartTimer: ReturnType<typeof setTimeout> | null;
  probeTimer: ReturnType<typeof setTimeout> | null;
  /** The start and stop steps of one public app run one after the other. */
  tail: Promise<void>;
  onExit: (() => void) | null;
};

/** The start command of a public app, from `joshu-app.json`, or the reason why there is none. */
export function readStartCommand(manifestFile: string): { command: string } | { problem: string } {
  let text: string;
  try {
    text = readFileSync(manifestFile, "utf8");
  } catch {
    return { problem: "The app has no file joshu-app.json. Write {\"start\": \"<start command>\"} to app/joshu-app.json." };
  }
  try {
    const start = (JSON.parse(text) as { start?: unknown }).start;
    if (typeof start === "string" && start.trim()) return { command: start.trim() };
  } catch {
    return { problem: "joshu-app.json is not valid JSON." };
  }
  return { problem: "joshu-app.json has no start command. Write {\"start\": \"<start command>\"}." };
}

const isRoot = (): boolean => typeof process.getuid === "function" && process.getuid() === 0;

/** Make the Linux user of a public app when the box does not have it (design.md, D2). */
async function ensureUser(uid: number, log: (line: string) => void): Promise<void> {
  try {
    await execFileAsync("getent", ["passwd", String(uid)]);
    return;
  } catch {
    // No user with this number yet.
  }
  try {
    await execFileAsync("useradd", ["--no-create-home", "--no-user-group", "--uid", String(uid), "--shell", "/usr/sbin/nologin", `joshu-app-${uid}`]);
  } catch (error) {
    // The app sandbox works with the number alone. The name only helps a person who reads `ps`.
    log(`useradd for user ${uid} failed: ${(error as Error).message.split("\n")[0]}`);
  }
}

function defaultSystem(config: ServiceConfig, log: (line: string) => void): SupervisorSystem {
  return {
    launch: ({ app, paths, command, env }) =>
      spawn("sh", [config.sandboxScript, "--uid", String(app.uid), "--app-dir", paths.dir, "--bridge", config.bridgeScript, "--", "sh", "-c", command], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    giveFolder: async (paths, uid) => {
      if (!isRoot()) return;
      await ensureUser(uid, log);
      await execFileAsync("chown", ["-R", `${uid}:${uid}`, paths.dir]);
      chmodSync(paths.dir, 0o700);
      if (existsSync(paths.secrets)) chmodSync(paths.secrets, 0o600);
    },
    probe: (paths, uid) => probeSocket(paths.inSock, isRoot() ? uid : undefined),
    memoryMb: (uid) => memoryMbOfUser(uid),
    signalAll: (uid, signal) => signalUser(uid, signal),
  };
}

/**
 * True when the socket at `socketPath` is a Unix socket of user `uid` and a web server answers an
 * HTTP request through it. The owner check keeps the gate away from a link that the public app put
 * in the place of its socket.
 */
export function probeSocket(socketPath: string, uid?: number, timeoutMs = 3_000): Promise<boolean> {
  return new Promise((resolve) => {
    if (!isOwnSocket(socketPath, uid)) {
      resolve(false);
      return;
    }
    const socket = net.connect({ path: socketPath });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on("connect", () => socket.write("GET / HTTP/1.0\r\nHost: localhost\r\n\r\n"));
    socket.on("data", (data) => finish(data.toString("latin1").startsWith("HTTP/")));
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
  });
}

/** True when `socketPath` is a Unix socket and not a link, and it belongs to user `uid` when `uid` is given. */
export function isOwnSocket(socketPath: string, uid?: number): boolean {
  try {
    // lstat does not follow a link, so a link to another socket is not a socket here.
    const stat = lstatSync(socketPath);
    return stat.isSocket() && (uid === undefined || stat.uid === uid);
  } catch {
    return false;
  }
}

export class Supervisor {
  private readonly runners = new Map<string, Runner>();
  private readonly system: SupervisorSystem;
  private readonly timings: Timings;
  private readonly now: () => number;
  private memoryTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(private readonly deps: SupervisorDeps) {
    this.system = { ...defaultSystem(deps.config, deps.log), ...deps.system };
    this.timings = { ...DEFAULT_TIMINGS, ...deps.timings };
    this.now = deps.now ?? Date.now;
  }

  /** Start the memory checks. */
  start(): void {
    this.memoryTimer = setInterval(() => this.checkMemory(), this.timings.memoryCheckMs);
    this.memoryTimer.unref?.();
  }

  /** End each process of each public app of the registry that a former run of the service left. */
  endLeftovers(registry: RegistryFile): void {
    for (const app of registry.apps) {
      const count = this.system.signalAll(app.uid, "SIGKILL");
      if (count) this.deps.log(`ended ${count} leftover process(es) of public app ${app.name}`);
    }
  }

  /** Bring the running public apps in line with the registry. Call it after each change and on a timer. */
  reconcile(registry: RegistryFile): void {
    if (this.closed) return;
    const now = this.now();
    const names = new Set(registry.apps.map((a) => a.name));
    for (const [name, runner] of this.runners) {
      if (names.has(name)) continue;
      this.runners.delete(name);
      this.enqueue(runner, () => this.stop(runner));
    }
    for (const app of registry.apps) {
      let runner = this.runners.get(app.name);
      if (!runner) {
        runner = this.newRunner(app);
        this.runners.set(app.name, runner);
      }
      runner.app = app;
      const wanted = this.deps.hostOk() && appShouldRun(app, now);
      const restartAsked = app.restartNonce !== runner.nonce;
      if (restartAsked) {
        runner.nonce = app.restartNonce;
        runner.policy.reset();
        runner.failing = false;
      }
      const active = runner.child !== null || runner.restartTimer !== null;
      const current = runner;
      if (!wanted) {
        if (active) this.enqueue(current, () => this.stop(current));
      } else if (restartAsked && active) {
        this.enqueue(current, async () => {
          await this.stop(current);
          await this.launchApp(current);
        });
      } else if (!active && !runner.failing) {
        this.enqueue(current, () => this.launchApp(current));
      }
    }
  }

  status(): Record<string, Omit<AppStatus, "visitorsToday">> {
    const out: Record<string, Omit<AppStatus, "visitorsToday">> = {};
    for (const [name, r] of this.runners) {
      out[name] = {
        running: r.child !== null,
        answering: r.answering,
        failing: r.failing,
        starts: r.starts,
        restartsLastDay: r.restartTimes.filter((at) => at > this.now() - DAY_MS).length,
        restartNonce: r.nonce,
        ...(r.child ? { startedAt: new Date(r.startedAt).toISOString() } : {}),
        ...(r.lastExit ? { lastExit: r.lastExit } : {}),
        ...(r.memoryMb !== undefined ? { memoryMb: r.memoryMb } : {}),
      };
    }
    return out;
  }

  /** Stop each public app. The service calls it when it ends. */
  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.memoryTimer) clearInterval(this.memoryTimer);
    await Promise.all([...this.runners.values()].map((runner) => this.enqueue(runner, () => this.stop(runner))));
  }

  private newRunner(app: PublicApp): Runner {
    return {
      app,
      paths: appPaths(this.deps.config.appsRoot, app.name),
      policy: new RestartPolicy(this.timings, this.now),
      output: new OutputLog(outputLogFile(this.deps.config.joshuStateDir, app.name)),
      nonce: app.restartNonce,
      child: null,
      proxy: null,
      startedAt: 0,
      starts: 0,
      restartTimes: [],
      answering: false,
      failing: false,
      overChecks: 0,
      memoryKill: false,
      stopping: false,
      restartTimer: null,
      probeTimer: null,
      tail: Promise.resolve(),
      onExit: null,
    };
  }

  private enqueue(runner: Runner, step: () => Promise<void>): Promise<void> {
    const run = runner.tail.then(step).catch((error) => this.deps.log(`public app ${runner.app.name}: ${(error as Error).message}`));
    runner.tail = run;
    return run;
  }

  private changed(): void {
    this.deps.onChange?.();
  }

  /** `afterWait` is true when the wait after an end of the process is over. Another caller does not cut that wait short. */
  private async launchApp(runner: Runner, afterWait = false): Promise<void> {
    if (this.closed || runner.child || runner.failing) return;
    if (runner.restartTimer && !afterWait) return;
    // The registry may have changed while this step waited in the queue.
    if (!this.deps.hostOk() || !appShouldRun(runner.app, this.now()) || this.runners.get(runner.app.name) !== runner) return;

    const { app, paths } = runner;
    runner.output.clear();
    runner.answering = false;
    runner.memoryKill = false;
    runner.overChecks = 0;
    runner.stopping = false;
    runner.startedAt = this.now();
    runner.restartTimes = runner.restartTimes.filter((at) => at > runner.startedAt - DAY_MS);
    if (runner.starts > 0) runner.restartTimes.push(runner.startedAt);
    runner.starts += 1;

    let child: ChildProcess;
    try {
      for (const dir of [paths.dir, paths.code, paths.data, paths.run]) mkdirSync(dir, { recursive: true });
      for (const sock of [paths.inSock, paths.outSock]) rmSync(sock, { force: true });
      const started = readStartCommand(paths.manifest);
      if ("problem" in started) throw new Error(started.problem);
      const secrets = existsSync(paths.secrets) ? parseSecretsEnv(readFileSync(paths.secrets, "utf8")) : {};
      runner.output.setRedactor(redactor(secrets));
      await this.system.giveFolder(paths, app.uid);
      runner.proxy = await this.startProxy(runner);
      child = this.system.launch({ app, paths, command: started.command, env: buildAppEnv(secrets, process.env.TZ) });
    } catch (error) {
      runner.output.note(`The app did not start: ${(error as Error).message}`);
      this.closeProxy(runner);
      this.afterEnd(runner, null);
      return;
    }

    runner.child = child;
    child.stdout?.on("data", (chunk: Buffer) => runner.output.append(chunk));
    child.stderr?.on("data", (chunk: Buffer) => runner.output.append(chunk));
    child.on("error", (error) => runner.output.note(`The app sandbox script did not start: ${error.message}`));
    child.once("close", (code) => {
      if (runner.child !== child) return;
      runner.child = null;
      this.closeProxy(runner);
      // No process of the public app stays after its main process.
      this.system.signalAll(app.uid, "SIGKILL");
      if (runner.probeTimer) clearTimeout(runner.probeTimer);
      runner.probeTimer = null;
      runner.answering = false;
      runner.output.flush();
      const stopped = runner.stopping;
      runner.onExit?.();
      runner.onExit = null;
      if (!stopped) this.afterEnd(runner, code);
      this.changed();
    });
    this.deps.log(`started public app ${app.name} (start ${runner.starts})`);
    this.scheduleProbe(runner, this.timings.probeStartingMs);
    this.changed();
  }

  /** The process ended and nobody asked for it: record the end, then wait and start again, or mark failing. */
  private afterEnd(runner: Runner, code: number | null): void {
    const reason: AppExit["reason"] = runner.memoryKill ? "memory" : code === SANDBOX_FAILED_EXIT ? "sandbox" : "exit";
    runner.lastExit = { at: new Date(this.now()).toISOString(), code, reason };
    if (reason === "sandbox") runner.output.note("The box could not build the app sandbox, so the app did not run.");
    if (reason === "memory") runner.output.note(`The app used more than its memory share of ${this.deps.config.memoryMb} MB, so the box restarted it.`);
    runner.output.flush();
    const { failing, waitMs } = runner.policy.recordEnd(this.now() - runner.startedAt);
    if (failing) {
      runner.failing = true;
      this.deps.log(`public app ${runner.app.name} is failing: ${this.timings.failLimit} ends within ${Math.round(this.timings.failWindowMs / 60_000)} minutes`);
    } else if (!this.closed) {
      this.deps.log(`public app ${runner.app.name} ended (${reason}, code ${code}); next start in ${waitMs} ms`);
      const timer = setTimeout(() => {
        void this.enqueue(runner, async () => {
          if (runner.restartTimer !== timer) return; // A stop or a restart request came first.
          runner.restartTimer = null;
          await this.launchApp(runner, true);
        });
      }, waitMs);
      runner.restartTimer = timer;
    }
    this.changed();
  }

  private async stop(runner: Runner): Promise<void> {
    if (runner.restartTimer) clearTimeout(runner.restartTimer);
    runner.restartTimer = null;
    if (runner.probeTimer) clearTimeout(runner.probeTimer);
    runner.probeTimer = null;
    const child = runner.child;
    if (!child) return;
    runner.stopping = true;
    const exited = new Promise<void>((resolve) => {
      runner.onExit = resolve;
    });
    // The watched process of an app sandbox ignores SIGTERM, so the signal goes to each process of
    // the Linux user. A process that does not end in time gets SIGKILL.
    this.system.signalAll(runner.app.uid, "SIGTERM");
    child.kill("SIGTERM");
    const force = setTimeout(() => {
      this.system.signalAll(runner.app.uid, "SIGKILL");
      child.kill("SIGKILL");
    }, this.timings.stopGraceMs);
    await exited;
    clearTimeout(force);
    this.deps.log(`stopped public app ${runner.app.name}`);
  }

  private startProxy(runner: Runner): Promise<http.Server> {
    const proxy = createOutboundProxy({
      boxHostnames: this.deps.boxHostnames,
      log: (line) => this.deps.log(`public app ${runner.app.name}: outbound proxy ${line}`),
    });
    return new Promise((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(runner.paths.outSock, () => {
        try {
          if (isRoot()) chownSync(runner.paths.outSock, runner.app.uid, runner.app.uid);
          chmodSync(runner.paths.outSock, 0o600);
          resolve(proxy);
        } catch (error) {
          proxy.close();
          reject(error as Error);
        }
      });
    });
  }

  private closeProxy(runner: Runner): void {
    runner.proxy?.close();
    runner.proxy?.closeAllConnections?.();
    runner.proxy = null;
  }

  private scheduleProbe(runner: Runner, delayMs: number): void {
    if (runner.probeTimer) clearTimeout(runner.probeTimer);
    runner.probeTimer = setTimeout(() => {
      runner.probeTimer = null;
      if (!runner.child) return;
      void this.system.probe(runner.paths, runner.app.uid).then((answering) => {
        if (!runner.child) return;
        if (answering !== runner.answering) {
          runner.answering = answering;
          this.changed();
        }
        this.scheduleProbe(runner, answering ? this.timings.probeRunningMs : this.timings.probeStartingMs);
      });
    }, delayMs);
    runner.probeTimer.unref?.();
  }

  private checkMemory(): void {
    for (const runner of this.runners.values()) {
      if (!runner.child || runner.stopping) continue;
      const mb = this.system.memoryMb(runner.app.uid);
      runner.memoryMb = mb;
      runner.overChecks = mb > this.deps.config.memoryMb ? runner.overChecks + 1 : 0;
      if (runner.overChecks >= this.timings.memoryOverChecks && !runner.memoryKill) {
        runner.memoryKill = true;
        this.deps.log(`public app ${runner.app.name} uses ${mb} MB, over its memory share of ${this.deps.config.memoryMb} MB: restart`);
        this.system.signalAll(runner.app.uid, "SIGKILL");
        runner.child.kill("SIGKILL");
      }
    }
  }
}
