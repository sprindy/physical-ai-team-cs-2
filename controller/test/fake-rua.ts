import assert from "node:assert/strict";
import {
  armPowerCommands,
  RuaHttpError,
  type ArmState,
  type Job,
  type JobRun,
  type RobotArmSchemaType,
  type RobotSessionSchemaType,
  type RobotState,
} from "hebbian-rua";
import { so101Joints } from "../src/actions.ts";
import { Controller } from "../src/controller.ts";
import { LiveArm, type Connection } from "../src/live.ts";
import { speedLimits } from "../src/motion.ts";

// The account-visible name and controller role can be different.
export const device: RobotArmSchemaType = {
  name: "robot17-arm1",
  role: "left",
  id: "arm-id",
  feedback_fresh: true,
  capabilities: {
    joint_count: 5,
    joint_names: so101Joints,
    supports_joint_moves: true,
    supports_pose_moves: true,
    has_gripper: true,
  },
};
export const limits = speedLimits(1);
export const httpError = (status: number, message = `HTTP ${status}`) =>
  new RuaHttpError(status, "", message);

let accepted = 1_000;
type Change = { command?: object; completion?: object; arm?: string };
/** A finished command as RUA records it. */
export function finished({ command, completion, arm = "left" }: Change = {}) {
  return {
    arm,
    record: {
      command: { kind: "move", ...command },
      command_id: `command-${++accepted}`,
      accepted_unix_nano: String(accepted),
      phase: { kind: "finished", completion: { outcome: "completed", ...completion } },
    },
  };
}
export const limitedMove = () => finished({ command: { path_limited: { reason: "table" } } });
export const claw = (kind: "reached" | "stopped_short") =>
  finished({ command: { kind: "gripper" }, completion: { gripper: { kind } } });
export const run = (phase: object, steps: object[][] = []) =>
  ({ id: "job", phase, steps }) as unknown as JobRun;
/** How RUA ends a job early. It never calls one with a limited move completed. */
export const stoppedRun = (stage: string, steps: object[][], more: object = {}) =>
  run({ state: "stopped", failure: { stage, step: steps.length, detail: "why", ...more } }, steps);

/** A robot that answers like RUA, with hooks for what can go wrong. */
export function fixture({ mode = "disabled", others = [] as string[], capable = true } = {}) {
  const history: string[] = [];
  const jobs: Job[] = [];
  const previews: { orientation?: unknown }[] = [];
  const notices: string[] = [];
  const known = new Set<string>(); // Jobs that reached the server.
  let session = null as null | {
    phase: { state: string };
    robot_id: string;
    clients: { client: string; disconnected_unix_nano?: string }[];
  };
  const join = (client: string) => {
    session ??= { phase: { state: "active" }, robot_id: "robot-id", clients: [] };
    session.clients.push({ client });
    notify(connected ? session : null);
  };
  const leave = (client: string) => {
    const gone = session?.clients.find((c) => c.client === client);
    if (gone) gone.disconnected_unix_nano = "9";
    notify(connected ? session : null);
  };
  let connected = false;
  let sessionListener: (s: RobotSessionSchemaType | null) => void = () => {};
  const notify = (value: typeof session) =>
    sessionListener(value as unknown as RobotSessionSchemaType | null);
  const feedback = {
    arm: "left",
    mode,
    controller: "ik",
    revision: 11,
    fault: null,
    active_trip: null,
    recovery_issue: null,
    active_command: null,
    last_command: null,
    measured_joints: [0, -1, 1, -1, 0],
    commanded_joints: null,
    measured_joint_velocities: [0, 0, 0, 0, 0],
    gripper_opening: 0.5,
    tool: { position: [0.16, 0.01, 0.29], quaternion: [0, 0, 0, 1] },
    interlocks: [],
    sampled_unix_nano: null,
  } as unknown as ArmState;
  const events = {
    silent: false, // No new samples.
    clock: 0, // How far the server's clock is ahead, in milliseconds.
    signedInFor: Infinity,
    reservation: "available",
    readiness: "disabled",
    rejectEnable: false,
    badPreview: false,
    tipped: false,
    afterPreview: () => {},
    submit: async (_signal?: AbortSignal, _arrive?: () => void) => {},
    wait: async (_signal?: AbortSignal) => {},
    outcome: (job: Job): JobRun => run({ state: "completed" }, job.steps.map(() => [finished()])),
    settle: (last: object | undefined) => {
      feedback.last_command = (last ?? null) as ArmState["last_command"];
    },
    /** Returns why RUA refuses the stop, if it does. */
    stop: async (): Promise<string | void> => {},
    cancel: async () => {},
    preview: async () => {},
    lookup: async () => {},
    /** Returns why the arm stays powered, if it does. */
    disable: async (_signal?: AbortSignal): Promise<string | void> => {},
    ranges: [[-1.92, 1.92], [-1.75, 1.75], [-1.69, 1.69], [-1.66, 1.66], [-2.74, 2.84]],
  };
  let state: RobotState | null = null;
  const stateListeners = new Set<(s: RobotState) => void>();
  const publish = () => {
    if (!events.silent)
      feedback.sampled_unix_nano = String(BigInt(Date.now() + events.clock) * 1_000_000n);
    state = { arms: [structuredClone(feedback)] } as unknown as RobotState;
    for (const listener of stateListeners) listener(state);
  };
  const timer = setInterval(publish, 4);
  timer.unref();
  publish();
  const client = {
    async getSession() {
      return session;
    },
    async connectToRobot(options: { client: string; record: boolean }) {
      assert.equal(options.record, true);
      history.push("connect");
      connected = true;
      join(options.client);
      return session;
    },
    async disconnectFromRobot() {
      history.push("disconnect");
      connected = false;
      for (const c of session?.clients ?? []) if (c.client.startsWith("CS2-")) c.disconnected_unix_nano = "9";
      if (session?.clients.every((c) => c.disconnected_unix_nano)) session = null;
      notify(null);
    },
    onRobotSession(listener: typeof sessionListener) {
      sessionListener = listener;
      listener(null);
      return () => {};
    },
    onConnectionChange: () => () => {},
    onState(listener: (s: RobotState) => void) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    isConnectedToRobot: () => connected,
    close() {
      history.push("close");
      clearInterval(timer);
    },
    getState: () => state,
    waitForState(good: (s: RobotState) => boolean, options: { signal?: AbortSignal; timeoutMilliseconds: number }) {
      if (state && good(state)) return Promise.resolve(state);
      return new Promise<RobotState>((resolve, reject) => {
        const done = (act: () => void) => {
          stateListeners.delete(look);
          clearTimeout(late);
          act();
        };
        const look = (s: RobotState) => good(s) && done(() => resolve(s));
        const late = setTimeout(() => done(() => reject(new Error("late"))), options.timeoutMilliseconds);
        options.signal?.addEventListener("abort", () => done(() => reject(options.signal!.reason)));
        stateListeners.add(look);
      });
    },
    arm(role: string, options?: { signal?: AbortSignal }) {
      assert.equal(role, "left");
      return armPowerCommands(async (command, revision) => {
        history.push(command.kind);
        if (command.kind === "enable") {
          assert.equal(revision, 11);
          if (events.rejectEnable) return { status: "refused", detail: "power refused" };
          feedback.mode = "holding";
        }
        if (command.kind === "disable") {
          // A new interlock changes the revision and must not get in the way.
          assert.equal(revision, undefined);
          history.push(command.immediately ? "in place" : "home");
          const detail = await events.disable(options?.signal);
          publish();
          if (detail) return { status: "refused", detail };
          feedback.mode = "disabled";
        }
        if (command.kind === "clear_fault") {
          feedback.fault = null;
          feedback.mode = "disabled";
        }
        if (command.kind === "stop") {
          const detail = await events.stop();
          if (detail) return { status: "refused", detail };
        }
        const done = finished({ command: { kind: "control" } });
        events.settle(done.record);
        publish();
        return { status: "accepted", records: [done] };
      });
    },
    async compileJob(job: Job) {
      assert.equal(job.steps[0].arms.left.kind, "gripper");
      return { kind: "compiled", artifact: { targets: { left: { joint_limits: events.ranges } } } };
    },
    async previewPoses({ arm, poses }: Parameters<Connection["previewPoses"]>[0]) {
      assert.equal(arm, "left");
      history.push("preview " + poses.length);
      previews.push(...poses.map(({ pose }) => pose));
      await events.preview();
      events.afterPreview();
      publish();
      return {
        results: poses.map(({ id }) => ({
          id,
          answer: {
            status: "projected",
            projection: {
              outcome: {
                kind: "projected",
                within_tolerance: !events.badPreview,
                reason: "joint limit",
                pose: {
                  position_error_meters: 0.0001,
                  orientation_error_radians: 0,
                  joints: [0, -1, 1, -1, 0],
                  // Turned about the vertical, and tipped if the test asks for it.
                  quaternion: events.tipped ? [0.1, 0, 0.1, 0.99] : [0, 0, 0.1, 0.995],
                },
              },
            },
          },
        })),
      };
    },
    async startJobExecution(
      job: Job,
      purpose: string,
      _cameras: string[],
      options: NonNullable<Parameters<Connection["startJobExecution"]>[3]>,
    ) {
      assert.ok(purpose.trim());
      assert.deepEqual(options.expectedRevisions, { left: 11 });
      const arrive = () => {
        known.add(options.operationId!);
        jobs.push(job);
        history.push("submit");
      };
      await events.submit(options.signal, arrive);
      if (!known.has(options.operationId!)) arrive();
      return { id: options.operationId };
    },
    async waitForJobRun(_id: string, options: { signal?: AbortSignal; timeoutMilliseconds: number }) {
      const late = AbortSignal.timeout(Math.ceil(options.timeoutMilliseconds));
      await events.wait(options.signal ? AbortSignal.any([options.signal, late]) : late);
      const result = events.outcome(jobs.at(-1)!);
      events.settle(result.steps.at(-1)?.at(-1)?.record);
      publish();
      return result;
    },
    async inspectRun(id: string) {
      if (!known.has(id)) throw httpError(404);
      return run({ state: "running", step: 0 });
    },
    async cancelJobRun() {
      history.push("cancel");
      await events.cancel();
    },
  };
  for (const name of others) join(name);
  const arm = new LiveArm(client as unknown as Connection, "robot-id", capable ? device : { ...device, capabilities: null }, limits, {
    notice: (text) => notices.push(text),
    lookup: async () => {
      await events.lookup();
      return { arms: [device], reservation: events.reservation, readiness: events.readiness } as never;
    },
    signedInFor: () => events.signedInFor,
    timing: { feedback: 80, submit: 400, stop: 60, reconnect: 150, retry: 5 },
  });
  const c = new Controller(limits, arm);
  return {
    c,
    arm,
    feedback,
    events,
    jobs,
    previews,
    history,
    notices,
    join,
    leave,
    publish,
    /** RUA dropped our connection, as after 30 idle minutes. */
    endSession() {
      connected = false;
      session = null;
      notify(null);
    },
  };
}

/** Waits forever, or until the caller gives up. */
export const hang = (signal?: AbortSignal) =>
  new Promise<void>((_resolve, reject) =>
    signal?.addEventListener("abort", () => reject(signal.reason)),
  );
