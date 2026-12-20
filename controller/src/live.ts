import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  commandResult,
  commandWasLimited,
  jobOutcome,
  RuaHttpError,
  type ArmState,
  type CommandAnswer,
  type Job,
  type JobRun,
  type RobotArmSchemaType,
  type RobotSchemaType,
  type RobotSessionSchemaType,
  type RobotState,
  type RuaClient,
} from "hebbian-rua";
import { describe, so101Joints, type Action } from "./actions.ts";
import {
  checkPause,
  notLate,
  type Arm,
  type ArmReadiness,
  type MoveOptions,
  type Pause,
  type RequestOptions,
  type ResumeOptions,
  type Snapshot,
} from "./arm.ts";
import { ArmError, messageOf } from "./errors.ts";
import {
  checkDuration,
  degrees,
  estimate,
  plan,
  preview,
  throughJoints,
  radians,
  restingJoints,
  showRange,
  withArmSpeed,
  type Limits,
  type Range,
  type Start,
} from "./motion.ts";

export type Connection = Pick<
  RuaClient,
  | "getSession"
  | "connectToRobot"
  | "disconnectFromRobot"
  | "isConnectedToRobot"
  | "onRobotSession"
  | "onState"
  | "onConnectionChange"
  | "waitForState"
  | "getState"
  | "arm"
  | "previewPoses"
  | "compileJob"
  | "startJobExecution"
  | "waitForJobRun"
  | "inspectRun"
  | "cancelJobRun"
  | "close"
>;
type Mode = ArmState["mode"];
type Options = {
  /** Tells the operator something, such as why the arm paused. */
  notice?: (text: string) => void;
  /** Reads the robot's availability and capabilities again. */
  lookup?: () => Promise<RobotSchemaType>;
  /** Milliseconds until the sign-in expires. RUA cancels a job that outlasts it. */
  signedInFor?: () => number;
  timing?: Partial<typeof timings>;
};

const timings = {
  feedback: 2_500, // How long to wait for the arm to report that it has settled.
  submit: 10_000, // How long a move without a deadline may take to reach RUA.
  stop: 5_000, // How long to wait before telling people a stop isn't confirmed.
  reconnect: 40_000, // RUA keeps a lost connection for 30 s.
  retry: 500,
};
const oldestFeedback = 1_000;
const offModes: Mode[] = ["disabled", "reconnected"];
const CUTOFF = "Use the physical power cutoff if the arm is moving.";

const isStatus = (error: unknown, ...statuses: number[]) =>
  error instanceof RuaHttpError && statuses.includes(error.status);

function confirm(reply: CommandAnswer, role: string) {
  if (reply.status === "refused") throw new ArmError("refused", `RUA refused: ${reply.detail}`);
  const result = commandResult(reply.records.find((r) => r.arm === role)?.record);
  if (result && result.outcome !== "completed")
    throw new ArmError("uncertain", result.detail || "RUA did not confirm the command.", "unknown");
}

async function within<T>(work: Promise<T>, milliseconds: number, late: () => Error): Promise<T> {
  const timer = new AbortController();
  const timeout = sleep(milliseconds, undefined, { signal: timer.signal }).then(() => {
    throw late();
  });
  timeout.catch(() => undefined); // Cancelled below once the work is done.
  try {
    return await Promise.race([work, timeout]);
  } finally {
    timer.abort();
  }
}

/**
 * Reads how a job ended. Returns the steps where the claw met something, or
 * throws an ArmError when the arm is known to be at rest short of its goal. Any
 * other error means the outcome is uncertain.
 */
export function readRun(run: JobRun, role: string, count: number): number[] {
  const result = jobOutcome(run);
  const done = run.steps.length;
  const clean = run.steps.every(
    (step) =>
      step.length === 1 &&
      step[0].arm === role &&
      commandResult(step[0].record)?.outcome === "completed",
  );
  const limited = run.steps.findIndex((step) => step.some(({ record }) => commandWasLimited(record)));
  if (result.kind === "completed" && clean && limited < 0 && done === count)
    return run.steps.flatMap(([{ record }], index) =>
      record.phase.kind === "finished" && record.phase.completion.gripper?.kind === "stopped_short"
        ? [index]
        : [],
    );
  if (result.kind === "refused")
    throw new ArmError("refused", `RUA refused the move, so nothing moved. ${result.detail}`);
  if (result.kind === "stopped" && clean) {
    const { stage, detail } = result.failure;
    const progress = { stepsDone: done, steps: count };
    if (stage === "execution" && limited === done - 1)
      throw new ArmError(
        "limited",
        `Step ${done} of ${count} was cut short to avoid the table or the arm itself.`,
        "yes",
        progress,
      );
    if (limited < 0 && ["preparation", "admission", "dispatch_not_started"].includes(stage))
      throw new ArmError(
        "refused",
        `${done ? `Steps 1 to ${done} ran. ` : "Nothing moved. "}RUA refused step ${done + 1}. ${detail}`,
        done ? "yes" : "no",
        progress,
      );
  }
  const detail =
    "failure" in result ? result.failure.detail : "detail" in result ? result.detail : result.kind;
  throw new Error(`Job ${run.id} did not finish normally. ${detail}`);
}

/**
 * One arm through one RUA connection. RUA plans, checks and runs every move. This
 * keeps the connection, the arm's state and its limits at hand, allows one
 * command at a time, and pauses when an outcome is uncertain.
 */
export class LiveArm implements Arm {
  readonly client: Connection;
  readonly role: string;
  readonly robotId: string;
  readonly limits: Limits;
  readonly name = "CS2-" + randomUUID().slice(0, 8);
  /** Whether this process turned the arm on or took it over with resume. */
  owned = false;
  pause: Pause | null = null;
  ranges: Range[] | null = null;
  private capabilities: RobotArmSchemaType["capabilities"];
  private session: RobotSessionSchemaType | null = null;
  private busy?: AbortController;
  private stopping?: Promise<void>;
  private withdraw?: () => Promise<void>;
  private closed = false;
  private braking = false;
  private lastMove = 0n; // When RUA accepted the newest finished move.
  private leastLag = Infinity;
  private sampledAt = 0;
  private checkedAt = 0;
  private readonly notice: (text: string) => void;
  private readonly lookup?: Options["lookup"];
  private readonly signedInFor: () => number;
  private readonly timing: typeof timings;

  constructor(
    client: Connection,
    robotId: string,
    device: RobotArmSchemaType,
    limits: Limits,
    { notice = () => {}, lookup, signedInFor = () => Infinity, timing }: Options = {},
  ) {
    this.client = client;
    this.role = device.role;
    this.robotId = robotId;
    this.capabilities = device.capabilities;
    this.limits = limits;
    this.notice = notice;
    this.lookup = lookup;
    this.signedInFor = signedInFor;
    this.timing = { ...timings, ...timing };
    client.onRobotSession((session) => {
      this.session = session;
      const problem = this.sessionProblem();
      if (this.owned && problem && !this.pause) this.pauseFor(problem);
    });
    client.onConnectionChange((connected) => {
      if (connected) void this.loadRanges(); // A restarted server may have another calibration.
    });
    client.onState((state) => this.observe(state));
    const state = client.getState();
    if (state) this.observe(state);
    void this.loadRanges();
  }

  get joints(): readonly string[] {
    return this.capabilities?.joint_names ?? so101Joints;
  }

  get occupied() {
    return Boolean(this.busy || this.stopping);
  }

  /**
   * Whether leaving now would abandon an arm only this controller is using. Once
   * the session ended or someone else joined, the arm may be moving for them.
   */
  get inUse() {
    return this.occupied || (this.owned && this.power !== "off" && !this.sessionProblem());
  }

  /** Read from feedback. Anything RUA can't vouch for is unknown, never off. */
  get power(): Snapshot["power"] {
    const arm = this.current();
    if (!arm || !(this.age(arm) <= oldestFeedback)) return "unknown";
    if (offModes.includes(arm.mode)) return "off";
    return arm.mode === "holding" || arm.mode === "moving" ? "on" : "unknown";
  }

  get state(): ArmReadiness {
    if (this.occupied) return "busy";
    if (this.power === "off" || (this.power === "unknown" && !this.owned)) return "off";
    return this.reason ? "paused" : "ready";
  }

  /** Why a move would be refused now. */
  get reason(): string | null {
    if (this.stopping) return "Waiting for RUA to confirm a stop.";
    if (this.busy) return "Another command is running.";
    if (this.power === "off") return "The motors are off.";
    return this.pause?.reason ?? this.problem(this.current(), ["holding"]) ?? this.sessionProblem();
  }

  private find(state: RobotState | null) {
    return state?.arms.find((arm) => arm.arm === this.role);
  }

  private current() {
    return this.find(this.client.getState());
  }

  /**
   * Milliseconds since RUA received this sample, NaN without one. The two clocks
   * can disagree, so it counts from the quickest delivery seen so far. That figure
   * slowly rises to follow clocks that drift apart.
   */
  private age(arm: ArmState) {
    if (!arm.sampled_unix_nano) return NaN;
    const now = performance.now();
    const sampledAt = Number(arm.sampled_unix_nano) / 1e6;
    if (sampledAt < this.sampledAt) {
      // RUA's clock was set back, so earlier times no longer compare.
      this.leastLag = Infinity;
      this.lastMove = 0n;
    }
    this.leastLag = Math.min(this.leastLag + (now - this.checkedAt) / 10_000, now - sampledAt);
    this.sampledAt = sampledAt;
    this.checkedAt = now;
    return now - sampledAt - this.leastLag;
  }

  private problem(arm: ArmState | undefined, modes: Mode[]): string | null {
    if (!arm) return "No feedback from the arm.";
    if (arm.fault) return `The arm reports a fault. ${arm.fault}`;
    if (!(this.age(arm) <= oldestFeedback)) return "Feedback from the arm is more than 1 s old.";
    if (arm.active_trip) return `RUA's protection stopped the arm. ${arm.active_trip}`;
    if (arm.recovery_issue) return `The arm needs recovery. ${arm.recovery_issue.detail}`;
    if (arm.interlocks.length)
      return `RUA is blocking motion (${arm.interlocks.map(({ kind }) => kind).join(", ")}).`;
    if (!modes.includes(arm.mode) || arm.active_command)
      return `The arm is ${arm.mode}, not idle and ${modes[0]}.`;
    if (!arm.measured_joints.length || !arm.measured_joints.every(Number.isFinite))
      return "Missing joint measurements.";
    return null;
  }

  private clients() {
    return (this.session?.clients ?? [])
      .filter((client) => client.disconnected_unix_nano == null)
      .map(({ client }) => client);
  }

  private others() {
    return this.clients().filter((client) => client !== this.name);
  }

  // RUA lets several clients share an arm. One at a time keeps a plan made from
  // this arm's position valid until it runs.
  private sessionProblem(): string | null {
    const { session } = this;
    if (
      !this.client.isConnectedToRobot() ||
      session?.phase.state !== "active" ||
      session.robot_id !== this.robotId
    )
      return "The RUA session ended. The motors may still be on.";
    if (this.others().length) return `Someone else is connected to the arm: ${this.others().join(", ")}.`;
    return null;
  }

  private requireOwner() {
    const problem = this.sessionProblem();
    if (problem) throw new ArmError("paused", problem);
  }

  private pauseFor(reason: string) {
    this.pause = { id: randomUUID(), reason, at: Date.now() };
    this.notice(`Paused. ${reason}`);
  }

  private observe(state: RobotState) {
    const arm = this.find(state);
    if (!arm) return;
    this.age(arm);
    if (this.occupied) return;
    if (this.power === "off") {
      this.owned = false;
      this.pause = null;
    } else if (this.power === "on" && !this.owned && !this.pause)
      this.pauseFor(
        "The motors were already on. Check who is using the arm, then resume to take over or park it.",
      );
  }

  /** Waits until feedback shows the arm idle in one of these modes, after the last move. */
  private async idle(modes: Mode[], signal?: AbortSignal): Promise<ArmState> {
    const settled = (arm: ArmState | undefined) =>
      !this.problem(arm, modes) &&
      // Job results and feedback travel separately. Older feedback may still arrive
      // after a result, and planning from it would undo the move. Only a restarted
      // server has no last command.
      (!arm!.last_command || BigInt(arm!.last_command.accepted_unix_nano) >= this.lastMove) &&
      (!this.braking || arm!.measured_joint_velocities.every((v) => Math.abs(v) < 0.1));
    let arm = this.current();
    if (!settled(arm))
      try {
        arm = this.find(
          await this.client.waitForState((state) => settled(this.find(state)), {
            signal,
            timeoutMilliseconds: this.timing.feedback,
          }),
        );
      } catch {
        signal?.throwIfAborted();
        throw new ArmError(
          "unavailable",
          this.problem(this.current(), modes) ?? "The arm has not settled yet. Try again.",
        );
      }
    this.braking = false;
    return arm!;
  }

  // Never queue a delayed movement. Stop is handled independently of this lock.
  private async exclusive<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    { duringStop = false } = {},
  ) {
    if (this.busy || (this.stopping && !duringStop))
      throw new ArmError("busy", "Busy. Wait, or use stop.");
    this.busy = new AbortController();
    try {
      return await operation(this.busy.signal);
    } finally {
      this.busy = undefined;
    }
  }

  /** Joint limits come from compiling a claw action, which never runs. */
  private async loadRanges() {
    try {
      const outcome = await this.client.compileJob({
        steps: [
          {
            arms: {
              [this.role]:
                this.capabilities?.has_gripper === false
                  ? { kind: "rehome" }
                  : { kind: "gripper", gripper_opening: 0 },
            },
          },
        ],
      });
      const limits =
        outcome.kind === "compiled" ? outcome.artifact.targets[this.role]?.joint_limits : undefined;
      if (limits?.length === this.joints.length)
        this.ranges = limits.map(([min, max]) => ({ min, max }));
    } catch {
      // Callers see unknown limits, and RUA still refuses goals outside them.
    }
  }

  private async lookUp() {
    const robot = await this.lookup?.();
    this.capabilities =
      robot?.arms.find(({ role }) => role === this.role)?.capabilities ?? this.capabilities;
    return robot;
  }

  private async checkAvailable() {
    const robot = await this.lookUp();
    if (!robot) return;
    if (robot.reservation === "reserved" || !["disabled", "ready"].includes(robot.readiness))
      throw new ArmError(
        "unavailable",
        `RUA reports the robot as ${robot.reservation === "reserved" ? "reserved" : robot.readiness}.`,
      );
  }

  /** For steps before anything is sent to the arm, where a failure is just a refusal. */
  private async prepare<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    try {
      return await work;
    } catch (error) {
      signal.throwIfAborted();
      throw error instanceof ArmError
        ? error
        : new ArmError("unavailable", `Nothing moved. RUA didn't answer as expected. ${messageOf(error)}`);
    }
  }

  /**
   * Sends a power change. RUA would treat one that arrives after a stop as new
   * work, so a stop waits until this is no longer being sent and then stops again.
   */
  private async changePower(
    signal: AbortSignal,
    send: (arm: ReturnType<Connection["arm"]>) => Promise<CommandAnswer>,
  ) {
    const work = send(this.client.arm(this.role, { signal }));
    this.withdraw = () =>
      work.then(
        () => this.halt(),
        () => this.halt(),
      );
    try {
      return await work;
    } finally {
      this.withdraw = undefined;
    }
  }

  private async leave() {
    try {
      if (this.client.isConnectedToRobot()) await this.client.disconnectFromRobot();
    } catch (error) {
      this.notice(`Couldn't leave the RUA session. ${messageOf(error)}`);
    }
  }

  /**
   * Makes this the session's only client. With patience it waits for a lost
   * connection of ours, or an ending session, to disappear. Otherwise it refuses
   * a robot that is in use.
   */
  private async join(signal: AbortSignal, patience = 0) {
    const deadline = performance.now() + patience;
    const wait = async () => {
      await sleep(this.timing.retry, undefined, { signal }).catch(() => undefined);
      signal.throwIfAborted();
    };
    const joining = !this.client.isConnectedToRobot();
    if (joining && !patience) {
      const previous = await this.client.getSession();
      if (previous && previous.phase.state !== "ended")
        throw new ArmError("unavailable", "Robot already in use.");
      signal.throwIfAborted();
    }
    try {
      while (!this.client.isConnectedToRobot())
        try {
          this.session = await this.client.connectToRobot({ client: this.name, record: true });
        } catch (error) {
          if (!isStatus(error, 409) || performance.now() > deadline) throw error;
          await wait();
        }
      signal.throwIfAborted();
      if (patience && this.others().length)
        this.notice(`Waiting for ${this.others().join(", ")} to disconnect.`);
      while (this.others().length && performance.now() < deadline) await wait();
      this.requireOwner();
    } catch (error) {
      if (joining) await this.leave();
      throw error;
    }
  }

  async enable({ expires, accepted }: RequestOptions = {}) {
    return this.exclusive(async (signal) => {
      if (this.power === "on")
        throw new ArmError(
          "refused",
          this.owned ? "The motors are already on." : "The motors are already on. Use resume to take over.",
        );
      await this.prepare(Promise.all([this.idle(offModes, signal), this.checkAvailable()]), signal);
      notLate(expires);
      signal.throwIfAborted();
      accepted?.();
      const joining = !this.client.isConnectedToRobot();
      await this.prepare(this.join(signal), signal);
      try {
        const { revision } = await this.idle(offModes, signal);
        this.requireOwner();
        notLate(expires);
        signal.throwIfAborted();
        this.owned = true;
        this.pause = null;
        const answer = await this.changePower(signal, (arm) => arm.enable(revision));
        if (answer.status === "refused") this.owned = false;
        confirm(answer, this.role);
        await this.idle(["holding"], signal);
        this.requireOwner();
        signal.throwIfAborted();
      } catch (error) {
        if (this.owned && !this.pause) this.pauseFor(`Turning the motors on failed. ${messageOf(error)}`);
        if (!this.owned && joining) await this.leave();
        throw error;
      }
      void this.loadRanges();
      return "Holding current pose. Keep clear. Type stop to interrupt.";
    });
  }

  /** Continues after a pause, reconnecting or taking over an arm that was left on. */
  async resume({ pause, expires, accepted }: ResumeOptions = {}) {
    return this.exclusive(async (signal) => {
      checkPause(this.pause, pause);
      if (this.power === "off")
        throw new ArmError("off", "The motors are off. Use enable to turn them on.");
      if (!this.pause) throw new ArmError("refused", "The arm is not paused.");
      notLate(expires);
      if (!this.capabilities) await this.prepare(this.lookUp(), signal);
      accepted?.();
      await this.prepare(this.join(signal, this.timing.reconnect), signal);
      await this.idle(["holding"], signal);
      this.requireOwner();
      signal.throwIfAborted();
      checkPause(this.pause, pause);
      this.pause = null;
      this.owned = true;
      void this.loadRanges();
      return "Ready. No previous work will be replayed.";
    });
  }

  /**
   * Stops whatever moves the arm, whoever started it. Rejects if RUA hasn't
   * confirmed in time, but keeps trying, and refuses everything else until it has.
   */
  async stop(reason = "Stopped by operator.") {
    this.pauseFor(reason);
    this.braking = this.power !== "off";
    this.busy?.abort(new ArmError("stopped", reason, "unknown"));
    if (!this.stopping) {
      // Aborting a client-side wait alone would leave a server job running, or let
      // one still on its way start after the stop.
      const work = Promise.all([this.halt(), this.withdraw?.()]).then(() => undefined);
      this.stopping = work.finally(() => {
        this.stopping = undefined;
      });
      this.stopping.catch((error) => this.notice(`STOP FAILED. ${CUTOFF} ${messageOf(error)}`));
    }
    await within(
      this.stopping,
      this.timing.stop,
      () => new ArmError("stop_unconfirmed", `STOP UNCONFIRMED. ${CUTOFF} Still trying.`, "unknown"),
    );
    return "Stop confirmed. The motors still hold the arm. Check it before resuming.";
  }

  private async halt() {
    for (;;)
      try {
        const answer = await this.client.arm(this.role, { waitForOutcome: false }).stop();
        return confirm(answer, this.role);
      } catch (error) {
        // RUA refuses a stop only while it can't reach the arm, so that is no answer.
        if (this.closed) throw error;
        await sleep(this.timing.retry);
      }
  }

  /** Cancels a job by ID until RUA confirms it. RUA then refuses the ID if it arrives later. */
  private async cancel(id: string) {
    for (;;)
      try {
        return await this.client.cancelJobRun(id);
      } catch (error) {
        if (isStatus(error, 404)) return;
        if (this.closed) throw error;
        await sleep(this.timing.retry);
      }
  }

  private async submit(id: string, job: Job, purpose: string, revision: number, signal: AbortSignal, expires?: number) {
    const left = Math.min(this.timing.submit, (expires ?? Infinity) - Date.now());
    try {
      await this.client.startJobExecution(job, purpose, [], {
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.ceil(left)))]),
        operationId: id,
        expectedRevisions: { [this.role]: revision },
      });
    } catch (error) {
      if (signal.aborted) throw error;
      const refused = new ArmError("refused", `Nothing moved. ${messageOf(error)}`);
      if (isStatus(error, 400, 422)) throw refused;
      // The request may have arrived, or still be on its way. Once its ID is
      // cancelled, RUA either knows the job or never will.
      await within(this.withdraw!(), this.timing.stop, () => new Error("RUA could not be reached."));
      try {
        await this.client.inspectRun(id);
      } catch (unknown) {
        throw isStatus(unknown, 404) ? refused : unknown;
      }
    }
  }

  /** Waits for a job through passing connection and server errors. */
  private async finish(id: string, seconds: number, signal: AbortSignal) {
    const deadline = performance.now() + seconds * 1000;
    for (;;)
      try {
        return await this.client.waitForJobRun(id, {
          signal,
          timeoutMilliseconds: Math.max(1, deadline - performance.now()),
        });
      } catch (error) {
        if (signal.aborted || performance.now() >= deadline || isStatus(error, 404)) throw error;
        await sleep(this.timing.retry);
      }
  }

  private checkSupported(actions: Action[], arm: ArmState) {
    const caps = this.capabilities;
    for (const action of actions) {
      if ("gripper" in action) {
        if (!caps?.has_gripper || arm.gripper_opening == null)
          throw new ArmError("unavailable", "No live gripper.");
      } else if (
        arm.controller !== "ik" ||
        !caps?.supports_joint_moves ||
        (("lift" in action || "shift" in action) && !caps.supports_pose_moves) ||
        arm.measured_joints.length !== caps.joint_count
      )
        throw new ArmError("unavailable", "This arm does not support the planned move.");
    }
  }

  async execute(actions: Action[], options: MoveOptions = {}) {
    const { speed, expires, accepted, longest = Infinity, giveUpAfter = Infinity } = options;
    return this.exclusive(async (signal) => {
      const started = performance.now();
      const arm = await this.ready(signal);
      this.checkSupported(actions, arm);
      const start: Start = {
        arm: this.role,
        names: this.joints,
        joints: restingJoints(arm),
        ranges: this.ranges,
        opening: arm.gripper_opening,
        tool: arm.tool,
      };
      if (!this.ranges) void this.loadRanges();
      const planned = plan(actions, start, withArmSpeed(this.limits, speed));
      const { adjusted, turning } = planned;
      const projected = await this.prepare(
        preview(this.client, planned.job, start, signal, turning),
        signal,
      );
      const { seconds, patience } = estimate(planned.job, start, projected);
      const job = turning ? throughJoints(planned.job, this.role, projected) : planned.job;
      checkDuration(seconds, longest);
      const left = this.signedInFor() / 1000 - 10;
      if (seconds > left)
        throw new ArmError(
          "unavailable",
          `This takes about ${Math.ceil(seconds)} s, and the RUA sign-in is about to be renewed. Try again in a minute.`,
        );
      const latest = this.current();
      if (
        this.problem(latest, ["holding"]) ||
        arm.revision !== latest!.revision ||
        arm.measured_joints.some((q, i) => Math.abs(q - latest!.measured_joints[i]) > radians(1))
      )
        throw new ArmError("unavailable", "The arm changed during planning. Inspect it and try again.");
      this.requireOwner();
      signal.throwIfAborted();
      if (this.pause) throw new ArmError("paused", this.pause.reason);
      notLate(expires);

      const id = randomUUID();
      let cancelled: Promise<void> | undefined;
      this.withdraw = () => (cancelled ??= this.cancel(id));
      try {
        await this.submit(id, job, describe(actions), arm.revision, signal, expires);
        const dispatched = performance.now();
        signal.throwIfAborted();
        accepted?.();
        const run = await this.finish(id, Math.min(patience, giveUpAfter), signal);
        return await this.report(run, job, start, {
          adjusted,
          dispatchMs: Math.round(dispatched - started),
          executionMs: Math.round(performance.now() - dispatched),
        });
      } catch (error) {
        if (signal.aborted)
          throw new ArmError("stopped", `Stopped by operator. Inspect job ${id} before resuming.`, "unknown", { job: id });
        if (error instanceof ArmError) throw error;
        const why = `Inspect job ${id} before resuming. ${messageOf(error)}`;
        await this.stop(why).catch((unconfirmed) => {
          throw new ArmError("stop_unconfirmed", `${messageOf(unconfirmed)} ${why}`, "unknown", { job: id });
        });
        throw new ArmError("uncertain", `Stopped, because the outcome is uncertain. ${why}`, "unknown", { job: id });
      } finally {
        this.withdraw = undefined;
      }
    });
  }

  /** The arm's state if it can move now. */
  private async ready(signal: AbortSignal) {
    if (this.power === "off" || (this.power === "unknown" && !this.owned))
      throw new ArmError("off", "The motors are off or unreachable. Enable the arm first.");
    if (this.pause) throw new ArmError("paused", `Paused. Resume first. ${this.pause.reason}`);
    this.requireOwner();
    return this.idle(["holding"], signal);
  }

  private async report(
    run: JobRun,
    job: Job,
    start: Start,
    { adjusted, dispatchMs, executionMs }: { adjusted: string[]; dispatchMs: number; executionMs: number },
  ) {
    const reached = async () => {
      const record = run.steps.at(-1)?.at(-1)?.record;
      if (record) this.lastMove = BigInt(record.accepted_unix_nano);
      const arm = await this.idle(["holding"]);
      return {
        joints: Object.fromEntries(this.joints.map((name, i) => [name, degrees(arm.measured_joints[i])])),
        gripper: arm.gripper_opening,
      };
    };
    let met: number[];
    try {
      met = readRun(run, this.role, job.steps.length);
    } catch (error) {
      if (!(error instanceof ArmError)) throw error;
      // Stay ready only if feedback agrees that the arm is healthy and at rest.
      const where = await reached().catch((problem) => {
        throw new Error(`${error.message} ${messageOf(problem)}`);
      });
      throw new ArmError(error.code, error.message, error.moved, {
        ...error.details,
        job: run.id,
        reached: where,
      });
    }
    const where = await reached().catch(() => null);
    const notes = [...adjusted];
    const at = where?.gripper == null ? "" : ` at ${Math.round(where.gripper * 100)}% open`;
    let opening = start.opening;
    job.steps.forEach((step, index) => {
      const action = step.arms[this.role];
      if (action.kind !== "gripper") return;
      if (met.includes(index))
        notes.push(
          action.gripper_opening < (opening ?? 1)
            ? `The claw closed on something${at}.`
            : `The claw was blocked before it opened fully${at}.`,
        );
      opening = action.gripper_opening;
    });
    return {
      job: run.id,
      outcome: met.length ? "contact" : "completed",
      steps: run.steps.length,
      dispatchMs,
      executionMs,
      reached: where,
      ...(notes.length ? { note: notes.join(" ") } : {}),
    };
  }

  /** Returns home and turns the motors off. RUA refuses this without healthy feedback. */
  park(options: RequestOptions = {}) {
    return this.powerOff(false, options);
  }

  /** Cuts torque where the arm is. An unsupported arm falls. */
  release() {
    return this.powerOff(true);
  }

  private async powerOff(immediately: boolean, { expires, accepted }: RequestOptions = {}) {
    return this.exclusive(
      async (signal) => {
        if (this.power === "unknown")
          throw new ArmError(
            "unavailable",
            `Can't tell whether the motors are on. ${this.problem(this.current(), ["holding"]) ?? ""} Use the physical power cutoff if needed. After a fault, inspect the arm and type clear fault.`,
          );
        notLate(expires);
        accepted?.();
        if (this.power === "on") {
          // Whatever happens next, nobody should move the arm before looking at it.
          this.pauseFor("The arm is being turned off.");
          // No revision, so a new interlock can't get in the way of turning off.
          const answer = await this.changePower(signal, (arm) => arm.disable({ immediately }));
          signal.throwIfAborted();
          // RUA also refuses after the arm set off for home and didn't get there.
          if (answer.status === "refused" && !immediately)
            throw new ArmError("uncertain", `Not parked. ${answer.detail}`, "unknown");
          confirm(answer, this.role);
        }
        await this.client
          .waitForState((state) => offModes.includes(this.find(state)?.mode ?? "faulted"), {
            signal,
            timeoutMilliseconds: this.timing.feedback,
          })
          .catch(() => {
            signal.throwIfAborted();
            throw new ArmError("uncertain", `RUA did not report the motors as off. ${CUTOFF}`, "unknown");
          });
        this.owned = false;
        this.pause = null;
        this.braking = false;
        await this.leave();
        return "Motors disabled. Session released.";
      },
      { duringStop: immediately },
    );
  }

  /** Acknowledges a fault after someone has inspected the arm. The motors stay off. */
  async clearFault() {
    return this.exclusive(async () => {
      confirm(await this.client.arm(this.role).clearFault(), this.role);
      return "Fault cleared. Check status, then type enable.";
    });
  }

  snapshot(): Snapshot {
    const arm = this.current();
    const age = arm ? this.age(arm) : NaN;
    return {
      robot: this.robotId,
      arm: this.role,
      state: this.state,
      reason: this.reason,
      pause: this.pause,
      power: this.power,
      joints: this.joints.map((name, i) => {
        const range = this.ranges?.[i];
        return {
          name,
          angle: arm ? degrees(arm.measured_joints[i]) : null,
          target: arm?.commanded_joints ? degrees(arm.commanded_joints[i]) : null,
          effort: arm?.measured_joint_efforts?.[i] ?? null,
          ...(range ? showRange(range) : { min: null, max: null }),
        };
      }),
      gripper: arm?.gripper_opening ?? null,
      toolMm: arm?.tool?.position.map((p) => Math.round(p * 10000) / 10) ?? null,
      feedbackMs: Number.isFinite(age) ? Math.round(age) : null,
      clients: this.clients(),
    };
  }

  /** Stops only an arm this controller is using. Someone else's keeps moving. */
  async close() {
    try {
      if (this.inUse) await this.stop("The controller closed.");
    } finally {
      this.closed = true;
      await this.leave();
      this.client.close();
    }
  }
}
