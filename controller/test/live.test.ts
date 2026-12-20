import { test } from "node:test";
import assert from "node:assert/strict";
import {
  armPowerCommands,
  type ArmState,
  type Job,
  type JobRun,
  type RobotArmSchemaType,
  type RobotSchemaType,
  type RobotSessionSchemaType,
} from "hebbian-rua";
import { Controller } from "../src/controller.ts";
import { selectArm } from "../src/cloud.ts";
import { LiveArm, type Connection, checkRun } from "../src/live.ts";
import { speedLimits } from "../src/motion.ts";

// The account-visible name and controller role can be different.
const device: RobotArmSchemaType = {
  name: "robot17-arm1",
  role: "left",
  id: "arm-id",
  feedback_fresh: true,
  capabilities: {
    joint_count: 5,
    joint_names: ["pan", "shoulder", "elbow", "pitch", "wrist_roll"],
    supports_joint_moves: true,
    supports_pose_moves: true,
    has_gripper: true,
  },
};
const limits = speedLimits(1);
function finished() {
  return {
    arm: "left",
    record: {
      command: { kind: "move" },
      phase: { kind: "finished", completion: { outcome: "completed" } },
    },
  };
}
function fixture() {
  const history: string[] = [];
  const jobs: Job[] = [];
  const session = {
    phase: { state: "active" },
    robot_id: "robot-id",
    clients: [],
  } as unknown as RobotSessionSchemaType;
  let notify!: (s: RobotSessionSchemaType | null) => void;
  let connected = false;
  const feedback = {
    arm: "left",
    mode: "disabled",
    controller: "ik",
    revision: 11,
    measured_joints: [0, -1, 1, -1, 0],
    gripper_opening: 0.5,
    tool: { position: [0.16, 0.01, 0.29], quaternion: [0, 0, 0, 1] },
    interlocks: [],
    sampled_unix_nano: String(Date.now()) + "000000",
  } as unknown as ArmState;
  const events = {
    inUse: false,
    rejectEnable: false,
    badPreview: false,
    badJob: false,
    afterPreview: () => {},
    wait: async (_signal?: AbortSignal) => {},
  };
  const client = {
    async getSession() {
      return events.inUse ? session : null;
    },
    async connectToRobot(options: { client: string; record: boolean }) {
      assert.equal(options.record, true);
      history.push("connect");
      connected = true;
      session.clients.push({ client: options.client, connected_unix_nano: "123" });
      notify(session);
      return session;
    },
    async disconnectFromRobot() {
      connected = false;
      notify(null);
      history.push("disconnect");
    },
    onRobotSession(fn: typeof notify) {
      notify = fn;
    },
    isConnected: () => true,
    isConnectedToRobot: () => connected,
    close() {
      history.push("close");
    },
    async waitForState(_pred: unknown, options: { fresh: boolean }) {
      assert(options.fresh);
      return { arms: [structuredClone(feedback)] };
    },
    getState() {
      return { arms: [feedback] };
    },
    arm(role: string) {
      assert.equal(role, "left");
      return armPowerCommands(async (command, revision) => {
        if (command.kind !== "stop") assert.equal(revision, 11);
        history.push(command.kind);
        if (command.kind === "enable") {
          if (events.rejectEnable) return { status: "refused", detail: "power refused" };
          feedback.mode = "holding";
        }
        if (command.kind === "disable") {
          history.push(command.immediately ? "in place" : "home");
          feedback.mode = "disabled";
        }
        return { status: "accepted", records: [finished()] };
      });
    },
    async previewPoses({ arm, poses }: Parameters<Connection["previewPoses"]>[0]) {
      assert.equal(arm, "left");
      history.push("preview " + poses.length);
      events.afterPreview();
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
                },
              },
            },
          },
        })),
      };
    },
    async startJobExecution(
      job: Job,
      _purpose: string,
      _cameras: string[],
      options: NonNullable<Parameters<Connection["startJobExecution"]>[3]>,
    ) {
      history.push("submit");
      assert.deepEqual(options.expectedRevisions, { left: 11 });
      jobs.push(job);
      return {
        id: "test-job",
        cancel: async () => {
          history.push("cancel");
        },
        wait: async () => {
          await events.wait(options.signal);
          return {
            phase: { state: events.badJob ? "canceled" : "completed" },
            id: "test-job",
            steps: job.steps.map(() => [finished()]),
          };
        },
      };
    },
  };
  const arm = new LiveArm(client as unknown as Connection, "robot-id", device, limits);
  const c = new Controller(limits, arm);
  return {
    c,
    arm,
    feedback,
    events,
    jobs,
    history,
    join: () => {
      session.clients.push({ client: "teammate", connected_unix_nano: "456" });
      notify(session);
    },
  };
}

test("select exactly one arm, translating the display name into its role", () => {
  const robot = {
    arms: [device, { ...device, role: "right", name: "robot17-arm2" }],
  } as RobotSchemaType;
  assert.throws(() => selectArm(robot), /Choose one/);
  assert.equal(selectArm(robot, "robot17-arm1").role, "left");
  assert.equal(selectArm(robot, "right").name, "robot17-arm2");
  assert.throws(() => selectArm(robot, "other"));
});

test("enable once, reuse one session for two requests, park, then release only this connection", async () => {
  const { c, jobs, history } = fixture();
  await assert.rejects(c.command("enable", true));
  await assert.rejects(c.command("open"), /Enable/);
  assert.equal(((await c.command("commands", true)) as { state: string }).state, "off");
  await c.command("enable");
  await c.command("close and open the claw", true);
  await c.command("lift", true);
  await assert.rejects(c.command("release supported", true));
  await c.command("park");
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].steps.length, 2);
  assert.equal(jobs[1].steps.length, 2);
  assert.deepEqual(history, [
    "connect",
    "enable",
    "submit",
    "preview 6",
    "submit",
    "disable",
    "home",
    "disconnect",
  ]);
});

test("in-place shutdown is explicit and checks the disabled state", async () => {
  const { c, feedback, history } = fixture();
  await c.command("enable");
  await c.command("release supported");
  assert.equal(feedback.mode, "disabled");
  assert.deepEqual(history, ["connect", "enable", "disable", "in place", "disconnect"]);
});

test("refuse an existing session, another connected user, or a rejected enable", async () => {
  const a = fixture();
  a.events.inUse = true;
  await assert.rejects(a.c.command("enable"), /in use/);
  assert.deepEqual(a.history, []);
  const b = fixture();
  await b.c.command("enable");
  b.join();
  await assert.rejects(b.c.command("open"));
  assert.equal(b.jobs.length, 0);
  const d = fixture();
  d.events.rejectEnable = true;
  await assert.rejects(d.c.command("enable"), /power refused/);
  assert.deepEqual(d.history, ["connect", "enable", "disconnect"]);
});

test("stale, faulted, busy and interlocked state reject a whole batch", async () => {
  for (const change of [
    { sampled_unix_nano: "1" },
    { fault: "USB" },
    { mode: "moving" },
    { interlocks: [{}] },
    { active_trip: "trip" },
    { recovery_issue: {} },
    { gripper_opening: null },
  ]) {
    const f = fixture();
    await f.c.command("enable");
    Object.assign(f.feedback, change);
    await assert.rejects(f.c.command("wave then close"));
    assert.equal(f.jobs.length, 0);
  }
});

test("a rejected lift or changed revision prevents even an earlier claw action", async () => {
  const f = fixture();
  await f.c.command("enable");
  f.events.badPreview = true;
  await assert.rejects(f.c.command("close then lift"), /joint limit/);
  f.events.badPreview = false;
  f.events.afterPreview = () => {
    f.feedback.revision++;
  };
  await assert.rejects(f.c.command("open then lift"), /changed/);
  assert.equal(f.jobs.length, 0);
});

test("stop during preview leaves the job unsent", async () => {
  const f = fixture();
  await f.c.command("enable");
  f.events.afterPreview = () => {
    void f.c.command("stop");
  };
  await assert.rejects(f.c.command("lift"), /Stopped/);
  assert.deepEqual(f.history, ["connect", "enable", "preview 6", "stop"]);
});

test("stop cancels an active job, prevents queued work and requires local resume", async () => {
  const f = fixture();
  await f.c.command("enable");
  const started = Promise.withResolvers<void>();
  f.events.wait = async (signal) => {
    started.resolve();
    await new Promise((_resolve, reject) =>
      signal!.addEventListener("abort", () => reject(signal!.reason)),
    );
  };
  const running = assert.rejects(f.c.command("wave"), /Stopped by operator/);
  await started.promise;
  await assert.rejects(f.c.command("open"), /Busy/);
  assert.equal(f.arm.state, "busy");
  await f.c.command("stop", true);
  await running;
  assert.equal(f.arm.state, "paused");
  await assert.rejects(f.c.command("close"), /resume/);
  await assert.rejects(f.c.command("resume", true));
  await f.c.command("resume");
  assert.equal(f.arm.paused, false);
  assert.equal(f.arm.state, "ready");
  assert.deepEqual(f.history, ["connect", "enable", "submit", "cancel", "stop"]);
});

test("a failed execution pauses and stops without retrying", async () => {
  const f = fixture();
  f.events.badJob = true;
  await f.c.command("enable");
  await assert.rejects(f.c.command("wave"), /incomplete/);
  await assert.rejects(f.c.command("open"), /resume/);
  assert.equal(f.jobs.length, 1);
  assert.equal(f.history.at(-1), "stop");
});

test("completed phase cannot mask missing, limited or stopped-short results", () => {
  const run = (record: unknown) => ({ phase: { state: "completed" }, steps: [[record]] }) as JobRun;
  checkRun(run(finished()), "left", 1);
  assert.throws(() => checkRun(run(finished()), "left", 2));
  const limited = finished();
  Object.assign(limited.record.command, { pose_limited: {} });
  assert.throws(() => checkRun(run(limited), "left", 1));
  const short = finished();
  Object.assign(short.record.phase.completion, { gripper: { kind: "stopped_short" } });
  assert.throws(() => checkRun(run(short), "left", 1));
});
