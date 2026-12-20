import { randomUUID } from "node:crypto";
import {
  commandResult,
  commandWasLimited,
  jobOutcome,
  type ArmState,
  type CommandAnswer,
  type JobRun,
  type RobotArmSchemaType,
  type RobotSessionSchemaType,
  type RuaClient,
} from "hebbian-rua";
import { describe, type Action } from "./commands.ts";
import { plan, preview, radians, type Limits } from "./motion.ts";

export type Connection = Pick<
  RuaClient,
  | "getSession"
  | "connectToRobot"
  | "disconnectFromRobot"
  | "isConnectedToRobot"
  | "onRobotSession"
  | "isConnected"
  | "waitForState"
  | "getState"
  | "arm"
  | "previewPoses"
  | "startJobExecution"
  | "close"
>;

export function checkFeedback(state: ArmState | undefined, mode: "disabled" | "holding") {
  if (!state) throw new Error("No feedback for this arm.");
  if (
    state.mode !== mode ||
    state.fault ||
    state.interlocks.length ||
    state.active_trip ||
    state.recovery_issue ||
    state.active_command
  )
    throw new Error(
      state.fault || state.active_trip || "Expected an idle, healthy arm in " + mode + " mode.",
    );
  const age = Date.now() - Number(state.sampled_unix_nano) / 1e6;
  if (!state.sampled_unix_nano || !Number.isFinite(age) || Math.abs(age) > 1000)
    throw new Error("Feedback older than 1 s or clock out of sync.");
  if (!state.measured_joints.length || !state.measured_joints.every(Number.isFinite))
    throw new Error("Missing joint measurements.");
  return state;
}

function checkControl(reply: CommandAnswer, role: string) {
  if (reply.status === "refused") throw new Error(reply.detail);
  const result = commandResult(reply.records.find((r) => r.arm === role)?.record);
  if (result?.outcome !== "completed")
    throw new Error(result?.detail || "RUA did not confirm the power or stop command.");
}

export function checkRun(run: JobRun, role: string, count: number) {
  const result = jobOutcome(run);
  if (result.kind !== "completed") {
    const detail =
      "failure" in result ? result.failure.detail : "detail" in result ? result.detail : result.kind;
    throw new Error("Job " + run.id + " incomplete. " + detail);
  }
  if (
    run.steps.length !== count ||
    run.steps.some(
      (s) =>
        s.length !== 1 ||
        s[0].arm !== role ||
        commandResult(s[0].record)?.outcome !== "completed" ||
        commandWasLimited(s[0].record) ||
        (s[0].record.phase.kind === "finished" &&
          s[0].record.phase.completion.gripper?.kind === "stopped_short"),
    )
  )
    throw new Error("Job " + run.id + " has a limited, missing or incomplete step.");
}

function activeClients(session: RobotSessionSchemaType) {
  return session.clients.filter((c) => c.disconnected_unix_nano == null);
}

export class LiveArm {
  readonly client: Connection;
  readonly role: string;
  readonly robotId: string;
  readonly limits: Limits;
  readonly device: RobotArmSchemaType;
  readonly name = "CS2-" + randomUUID().slice(0, 8);
  session: RobotSessionSchemaType | null = null;
  // True from the first enable attempt until a positive disabled reading.
  powered = false;
  paused = false;
  private busy?: AbortController;
  private stopping?: Promise<string>;
  private cancel?: () => Promise<void>;

  constructor(client: Connection, robotId: string, device: RobotArmSchemaType, limits: Limits) {
    this.client = client;
    this.role = device.role;
    this.robotId = robotId;
    this.device = device;
    this.limits = limits;
    client.onRobotSession((session) => {
      this.session = session;
      if (
        this.powered &&
        (!session || session.phase.state !== "active" || activeClients(session).length !== 1)
      )
        this.paused = true;
    });
  }

  get occupied() {
    return Boolean(this.busy || this.stopping);
  }

  /** Whether a command would be accepted now, and if not, why. */
  get state(): "ready" | "busy" | "paused" | "off" {
    if (this.occupied) return "busy";
    if (!this.powered) return "off";
    return this.paused ? "paused" : "ready";
  }

  private ensureOwner() {
    const s = this.session;
    if (
      !this.client.isConnectedToRobot() ||
      !s ||
      s.phase.state !== "active" ||
      s.robot_id !== this.robotId ||
      activeClients(s).length !== 1 ||
      activeClients(s)[0].client !== this.name
    )
      throw new Error("No exclusive session. Check RUA session status with your teammate.");
  }

  private current() {
    return this.client.getState()?.arms.find((a) => a.arm === this.role);
  }

  private async fresh(signal?: AbortSignal) {
    const frame = await this.client.waitForState(() => true, {
      fresh: true,
      signal,
      timeoutMilliseconds: 2500,
    });
    return frame.arms.find((a) => a.arm === this.role);
  }

  status() {
    const a = this.current();
    return {
      robot: this.robotId,
      arm: this.role,
      connected: this.client.isConnectedToRobot(),
      mode: a?.mode ?? "unknown",
      fault: a?.fault,
      interlocks: a?.interlocks,
      ageMs: a?.sampled_unix_nano ? Math.round(Date.now() - Number(a.sampled_unix_nano) / 1e6) : null,
      opening: a?.gripper_opening,
      xyzMm: a?.tool?.position.map((p) => Math.round(p * 10000) / 10),
      busy: this.occupied,
      paused: this.paused,
    };
  }

  // Never queue a delayed movement. Stop is handled independently of this lock.
  private async exclusive<T>(operation: (signal: AbortSignal) => Promise<T>) {
    if (this.occupied) throw new Error("Busy. Wait, or use stop.");
    this.busy = new AbortController();
    try {
      return await operation(this.busy.signal);
    } finally {
      this.busy = undefined;
    }
  }

  async enable() {
    return this.exclusive(async (signal) => {
      if (this.powered) throw new Error("Already enabled or power uncertain. Check status.");
      const previous = await this.client.getSession();
      if (previous && previous.phase.state !== "ended") throw new Error("Robot already in use.");
      signal.throwIfAborted();
      try {
        this.session = await this.client.connectToRobot({ client: this.name, record: true });
        const state = checkFeedback(await this.fresh(signal), "disabled");
        this.ensureOwner();
        signal.throwIfAborted();
        this.paused = false;
        this.powered = true;
        const answer = await this.client.arm(this.role).enable(state.revision);
        if (answer.status === "refused") this.powered = false;
        checkControl(answer, this.role);
        checkFeedback(await this.fresh(), "holding");
        signal.throwIfAborted();
        this.ensureOwner();
        return "Holding current pose. Keep clear. Type stop to interrupt.";
      } catch (error) {
        this.paused = true;
        if (!this.powered && this.client.isConnectedToRobot()) await this.client.disconnectFromRobot();
        throw error;
      }
    });
  }

  async resume() {
    return this.exclusive(async (signal) => {
      if (!this.powered || !this.paused) throw new Error("No paused arm to resume.");
      checkFeedback(await this.fresh(signal), "holding");
      this.ensureOwner();
      signal.throwIfAborted();
      this.paused = false;
      return "Ready. No previous work will be replayed.";
    });
  }

  stop() {
    this.paused = true;
    this.busy?.abort(new Error("Stopped by operator."));
    if (this.stopping) return this.stopping;
    if (!this.powered) return Promise.resolve("No arm enabled by this controller.");
    // Aborting a client-side wait alone would leave a server job running.
    const cancel = this.cancel?.().catch(() => undefined);
    this.stopping = (async () => {
      const answer = await this.client.arm(this.role).stop();
      checkControl(answer, this.role);
      await cancel;
      return "Stop confirmed. Motors may still be holding. Check status before resume.";
    })().finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  async execute(actions: Action[]) {
    return this.exclusive(async (signal) => {
      if (!this.powered || this.paused)
        throw new Error("Enable or resume in the operator terminal first.");
      this.ensureOwner();
      const started = performance.now();
      const state = checkFeedback(await this.fresh(signal), "holding");
      const caps = this.device.capabilities;
      for (const action of actions) {
        if (action.kind === "open" || action.kind === "close") {
          if (!caps?.has_gripper || state.gripper_opening == null) throw new Error("No live gripper.");
        } else if (
          state.controller !== "ik" ||
          !caps?.supports_joint_moves ||
          (action.kind === "lift" && !caps.supports_pose_moves) ||
          state.measured_joints.length !== caps.joint_count
        )
          throw new Error("This arm does not support the planned move.");
      }
      const job = plan(actions, state, caps?.joint_names.indexOf("wrist_roll") ?? -1, this.limits);
      await preview(this.client, job, state, signal);
      const latest = checkFeedback(this.current(), "holding");
      if (
        state.revision !== latest.revision ||
        !this.client.isConnected() ||
        state.measured_joints.some((q, i) => Math.abs(q - latest.measured_joints[i]) > radians(1))
      )
        throw new Error("Feedback changed during planning. Inspect the arm.");
      this.ensureOwner();
      signal.throwIfAborted();
      if (this.paused) throw new Error("Session interrupted.");
      const operationId = randomUUID();
      try {
        const run = await this.client.startJobExecution(job, describe(actions), [], {
          signal,
          operationId,
          expectedRevisions: { [this.role]: state.revision },
          onSubmission: (cancel) => {
            this.cancel = cancel;
          },
        });
        this.cancel = () => run.cancel();
        const accepted = performance.now();
        signal.throwIfAborted();
        const result = await run.wait({ signal, timeoutMilliseconds: 90000 });
        checkRun(result, this.role, job.steps.length);
        return {
          job: run.id,
          steps: result.steps.length,
          dispatchMs: Math.round(accepted - started),
          executionMs: Math.round(performance.now() - accepted),
        };
      } catch (error) {
        if (!signal.aborted) {
          try {
            await this.stop();
          } catch {
            throw new Error("STOP UNCONFIRMED. Check physical cutoff and RUA job " + operationId);
          }
        }
        throw new Error("Inspect job " + operationId + " before resuming. " + String(error));
      } finally {
        this.cancel = undefined;
      }
    });
  }

  async disable(supported: boolean) {
    return this.exclusive(async (signal) => {
      if (!this.powered) throw new Error("No arm enabled by this controller.");
      const a = await this.fresh(signal);
      if (a?.mode !== "disabled") {
        const state = checkFeedback(a, "holding");
        this.ensureOwner();
        signal.throwIfAborted();
        checkControl(
          await this.client.arm(this.role).disable({ immediately: supported }, state.revision),
          this.role,
        );
        checkFeedback(await this.fresh(), "disabled");
      } else checkFeedback(a, "disabled");
      this.powered = false;
      await this.client.disconnectFromRobot();
      return "Motors disabled. Session released.";
    });
  }

  async close() {
    try {
      if (this.powered || this.occupied) await this.stop();
      if (this.client.isConnectedToRobot()) await this.client.disconnectFromRobot();
    } finally {
      this.client.close();
    }
  }
}
