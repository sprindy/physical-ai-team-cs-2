import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { RobotSchemaType } from "hebbian-rua";
import { savedLogin, selectArm } from "../src/cloud.ts";
import { ArmError } from "../src/errors.ts";
import { readRun } from "../src/live.ts";
import { radians } from "../src/motion.ts";
import {
  claw,
  device,
  finished,
  fixture,
  hang,
  httpError,
  limitedMove,
  run,
  stoppedRun,
} from "./fake-rua.ts";

const enabled = async (options?: Parameters<typeof fixture>[0]) => {
  const f = fixture(options);
  await f.c.operator("enable");
  return f;
};
/** Runs a command that must fail and returns how. */
async function failure(work: Promise<unknown>): Promise<ArmError> {
  const error = await work.then(
    (result) => assert.fail(`Expected a failure, got ${JSON.stringify(result)}`),
    (reason) => reason,
  );
  assert(error instanceof ArmError, String(error));
  return error;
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
  const { c, arm, jobs, history } = fixture();
  for (const phrase of ["enable", "resume", "park", "release supported", "clear fault"])
    await assert.rejects(c.command(phrase), /Unknown action/);
  assert.equal((await failure(c.command("open"))).code, "off");
  assert.equal(((await c.command("commands")) as { state: string }).state, "off");
  await c.operator("enable");
  assert.equal(arm.state, "ready");
  await c.command("close and open the claw");
  await c.command("lift");
  await c.operator("park");
  assert.equal(arm.state, "off");
  assert.deepEqual(jobs.map((job) => job.steps.length), [2, 2]);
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

test("enable refuses a robot in use, a reserved one, or a rejected request", async () => {
  const a = fixture({ others: ["teammate"] });
  assert.match((await failure(a.c.operator("enable"))).message, /in use/);
  assert.deepEqual(a.history, []);
  const b = fixture();
  b.events.reservation = "reserved";
  assert.match((await failure(b.c.operator("enable"))).message, /reserved/);
  const d = fixture();
  d.events.rejectEnable = true;
  assert.match((await failure(d.c.operator("enable"))).message, /power refused/);
  assert.deepEqual(d.history, ["connect", "enable", "disconnect"]);
});

test("a teammate joining pauses the arm and says who, and parking still works", async () => {
  const f = await enabled();
  f.join("teammate");
  assert.equal(f.arm.state, "paused");
  assert.match(f.notices.at(-1)!, /Someone else is connected.*teammate/);
  assert.equal((await failure(f.c.command("open"))).code, "paused");
  assert.equal(f.jobs.length, 0);
  await f.c.operator("park");
  assert.equal(f.feedback.mode, "disabled");
});

test("an unhealthy arm rejects a whole batch", async () => {
  for (const change of [
    { fault: "USB" },
    { mode: "moving" },
    { interlocks: [{ kind: "arm_disconnected" }] },
    { active_trip: "trip" },
    { recovery_issue: { detail: "torque" } },
    { gripper_opening: null },
  ]) {
    const f = await enabled();
    Object.assign(f.feedback, change);
    f.publish();
    assert.equal((await failure(f.c.command("wave then close"))).code, "unavailable");
    assert.equal(f.jobs.length, 0);
  }
});

test("feedback age doesn't depend on this computer's clock, but old feedback is refused", async () => {
  const f = fixture();
  f.events.clock = 3_600_000;
  f.publish();
  await f.c.operator("enable");
  await f.c.command("open");
  f.events.silent = true;
  f.publish();
  assert.equal(f.arm.state, "ready");
  await sleep(1_050);
  assert.equal(f.arm.power, "unknown");
  assert.match(f.arm.reason!, /more than 1 s old/);
  assert.equal((await failure(f.c.command("open"))).code, "unavailable");
});

test("a shift is previewed in full, and one out of reach never starts", async () => {
  const f = await enabled();
  await f.c.command("shift x 30 z -40");
  assert.deepEqual(f.history.slice(-2), ["preview 10", "submit"]);
  assert.equal(f.jobs.at(-1)!.steps.length, 1);
  f.events.badPreview = true;
  const jobs = f.jobs.length;
  const refused = await failure(f.c.command("shift z -40"));
  assert.deepEqual([refused.code, refused.moved], ["refused", "no"]);
  assert.equal(f.jobs.length, jobs);
});

test("a sideways shift turns the claw with the shoulder, and runs through the joints RUA projected", async () => {
  const f = await enabled();
  await f.c.command("shift z -40");
  assert.ok(f.previews.every((pose) => pose.orientation), "straight down keeps the orientation");
  type Move = { goal: { kind: string }; waypoints: { at: { kind: string } }[] };
  const last = () => f.jobs.at(-1)!.steps[0].arms.left as unknown as Move;
  assert.equal(last().goal.kind, "pose");
  f.previews.length = 0;
  await f.c.command("shift y 20");
  // First the places alone, to learn how far the shoulder turns. Then the same
  // places with the claw turned that far and tipped no further.
  const places = f.previews.length / 2;
  assert.ok(places && f.previews.slice(0, places).every((pose) => !pose.orientation));
  assert.ok(f.previews.slice(places).every((pose) => pose.orientation));
  assert.deepEqual(last().goal, { kind: "joints", joints: [0, -1, 1, -1, 0] });
  assert.ok(last().waypoints.every(({ at }) => at.kind === "joints"));
  // Turning is expected. Tipping over is not.
  f.events.tipped = true;
  const jobs = f.jobs.length;
  assert.match((await failure(f.c.command("shift y 20"))).message, /tip over/);
  assert.equal(f.jobs.length, jobs);
});

test("a rejected lift or a change during planning prevents even an earlier claw action", async () => {
  const f = await enabled();
  f.events.badPreview = true;
  assert.match((await failure(f.c.command("close then lift"))).message, /joint limit/);
  f.events.badPreview = false;
  f.events.afterPreview = () => {
    f.feedback.revision++;
  };
  assert.match((await failure(f.c.command("open then lift"))).message, /changed/);
  assert.equal(f.jobs.length, 0);
  assert.equal(f.arm.state, "ready");
});

test("a joint edit is one job that keeps the other joints where they were sent", async () => {
  const f = await enabled();
  // Settled 1 degree short of where the last move sent it.
  f.feedback.commanded_joints = [0, -1, 1 + radians(1), -1, 0];
  f.publish();
  await f.c.command("set wrist_roll 20");
  await f.c.command("turn elbow_flex -5 deg");
  const goals = f.jobs.map(({ steps: [{ arms }] }) => {
    assert(arms.left.kind === "move" && arms.left.goal.kind === "joints");
    return arms.left.goal.joints;
  });
  assert.deepEqual(goals[0], [0, -1, 1 + radians(1), -1, radians(20)]);
  assert.deepEqual(goals[1], [0, -1, 1 + radians(1) + radians(-5), -1, 0]);
  assert.ok(!f.history.some((entry) => entry.startsWith("preview")));
  // Pushed away from there, so going back would be a surprise.
  f.feedback.commanded_joints = [0, -1, 1.5, -1, 0];
  f.publish();
  await f.c.command("set wrist_roll 0");
  const { left } = f.jobs[2].steps[0].arms;
  assert(left.kind === "move" && left.goal.kind === "joints");
  assert.equal(left.goal.joints[2], 1);
});

test("the next edit waits for feedback that shows the last move finished", async () => {
  const f = await enabled();
  const settle = f.events.settle;
  f.events.settle = (last) => {
    setTimeout(() => {
      f.feedback.measured_joints = [0, -1, 1, -1, 0.5];
      settle(last);
      f.publish();
    }, 25);
  };
  const first = (await f.c.command("set wrist_roll 28")) as { reached: { joints: object } };
  assert.equal((first.reached.joints as Record<string, number>).wrist_roll, 28.6);
  f.events.settle = settle;
  await f.c.command("turn elbow_flex 5 deg");
  const { left } = f.jobs[1].steps[0].arms;
  assert(left.kind === "move" && left.goal.kind === "joints");
  assert.equal(left.goal.joints[4], 0.5);
});

test("closing on an object is a success that says so, and the arm stays ready", async () => {
  const f = await enabled();
  f.events.outcome = (job) => {
    f.feedback.gripper_opening = 0.43;
    return run({ state: "completed" }, job.steps.map((_, i) => [i ? finished() : claw("stopped_short")]));
  };
  const said = await f.c.command("close then lift 10 mm");
  assert.match(String(said), /^Finished in \d+\.\d s\. The claw closed on something at 43% open\.$/);
  assert.equal(f.arm.state, "ready");
  f.events.outcome = () => run({ state: "completed" }, [[claw("stopped_short")]]);
  assert.match(String(await f.c.command("open")), /blocked before it opened fully/);
});

test("a move cut short says where it ended, and the arm stays ready", async () => {
  const f = await enabled();
  f.events.outcome = () => {
    f.feedback.measured_joints = [0, -1, 0.9, -1, 0];
    return stoppedRun("execution", [[limitedMove()]]);
  };
  const error = await failure(f.c.command("turn elbow_flex -20 deg then close"));
  assert.equal(error.code, "limited");
  assert.equal(error.moved, "yes");
  assert.match(error.message, /Step 1 of 2 was cut short/);
  const { reached, stepsDone } = error.details as { reached: { joints: Record<string, number> }; stepsDone: number };
  assert.equal(reached.joints.elbow_flex, 51.6);
  assert.equal(stepsDone, 1);
  assert.equal(f.arm.state, "ready");
  assert.ok(!f.history.includes("stop"));
});

test("job results are read as RUA reports them", () => {
  const read = (result: ReturnType<typeof run>, count = 1) => readRun(result, "left", count);
  const code = (result: ReturnType<typeof run>, count = 2) => {
    try {
      read(result, count);
    } catch (error) {
      return error instanceof ArmError ? `${error.code} ${error.moved}` : "uncertain";
    }
  };
  assert.deepEqual(read(run({ state: "completed" }, [[finished()]])), []);
  assert.deepEqual(read(run({ state: "completed" }, [[claw("reached")], [claw("stopped_short")]]), 2), [1]);
  // Known to have ended at rest.
  assert.equal(code(stoppedRun("admission", [], { reason: "arm_busy" })), "refused no");
  assert.equal(code(stoppedRun("dispatch_not_started", [])), "refused no");
  assert.equal(code(stoppedRun("preparation", [[finished()]], { reason: "unreachable" })), "refused yes");
  assert.equal(code(stoppedRun("execution", [[finished()], [limitedMove()]])), "limited yes");
  // Anything else could still be moving, or ended somewhere unexpected.
  for (const result of [
    run({ state: "completed" }, [[finished()]]),
    run({ state: "completed" }, [[finished()], [limitedMove()]]),
    run({ state: "completed" }, [[finished()], [finished({ arm: "right" })]]),
    run({ state: "canceled", step: 0 }),
    stoppedRun("execution", [[finished({ completion: { outcome: "tripped" } })]]),
    stoppedRun("execution", [[finished({ completion: { outcome: "stopped_short" } })]]),
    stoppedRun("admission_unknown", []),
    stoppedRun("authority", [[finished()]]),
  ])
    assert.equal(code(result), "uncertain");
});

test("an uncertain result stops and pauses without retrying", async () => {
  const f = await enabled();
  f.events.outcome = () => run({ state: "canceled", step: 0 });
  const error = await failure(f.c.command("wave"));
  assert.equal(error.code, "uncertain");
  assert.equal(error.moved, "unknown");
  assert.equal((await failure(f.c.command("open"))).code, "paused");
  assert.equal(f.jobs.length, 1);
  assert.ok(f.history.includes("stop"));
  assert.match(f.notices.at(-1)!, /Paused\. Inspect job/);
});

test("a refused move leaves the arm ready", async () => {
  const f = await enabled();
  f.events.submit = async () => {
    throw httpError(422, "Joint 2 target is outside its range");
  };
  const bad = await failure(f.c.command("wave"));
  assert.deepEqual([bad.code, bad.moved], ["refused", "no"]);
  assert.match(bad.message, /Joint 2/);
  assert.ok(!f.history.includes("cancel"));
  // Other errors may answer a retry of a request that did arrive, so they are checked.
  f.events.submit = async () => {
    throw httpError(409, "An arm is reserved by a running job");
  };
  assert.match((await failure(f.c.command("wave"))).message, /Nothing moved.*reserved/);
  assert.equal(f.history.at(-1), "cancel");
  assert.equal(f.arm.state, "ready");
  f.events.submit = async () => {};
  await f.c.command("wave");
});

test("a move whose reply was lost is followed, not reported as refused", async () => {
  const f = await enabled();
  f.events.submit = async (_signal, arrive) => {
    arrive!();
    throw new Error("Server request timed out");
  };
  f.events.outcome = () => run({ state: "canceled", step: 0 });
  assert.equal((await failure(f.c.command("wave"))).code, "uncertain");
  assert.equal(f.arm.state, "paused");
});

test("a move that can't be sent in time is withdrawn before anyone is told", async () => {
  const f = await enabled();
  let failures = 2;
  f.events.submit = hang;
  f.events.cancel = async () => {
    if (failures-- > 0) throw new Error("offline");
  };
  const late = await failure(f.c.command("wave", { expires: Date.now() + 30 }));
  assert.deepEqual([late.code, late.moved], ["refused", "no"]);
  assert.equal(f.history.filter((entry) => entry === "cancel").length, 3);
  assert.equal(f.arm.state, "ready");
  assert.equal((await failure(f.c.command("wave", { expires: Date.now() - 1 }))).code, "expired");
  assert.equal(f.jobs.length, 0);
  // Without a confirmed cancellation the move could still start, so nothing else may.
  f.events.cancel = async () => {
    throw new Error("offline");
  };
  assert.equal((await failure(f.c.command("wave", { expires: Date.now() + 20 }))).code, "stop_unconfirmed");
  assert.equal(f.arm.state, "busy");
  assert.equal((await failure(f.c.operator("resume"))).code, "busy");
  f.events.cancel = async () => {};
  await sleep(30);
  assert.equal(f.arm.state, "paused");
});

test("a result is fetched again after a server error", async () => {
  const f = await enabled();
  let failures = 2;
  f.events.wait = async () => {
    if (failures-- > 0) throw httpError(502);
  };
  await f.c.command("wave");
  assert.equal(f.jobs.length, 1);
  assert.equal(f.arm.state, "ready");
});

test("stop during preview leaves the job unsent", async () => {
  const f = await enabled();
  f.events.afterPreview = () => {
    void f.c.command("stop");
  };
  assert.equal((await failure(f.c.command("lift"))).code, "stopped");
  assert.deepEqual(f.history, ["connect", "enable", "preview 6", "stop"]);
});

test("stop cancels an active job, prevents queued work and requires resume", async () => {
  const f = await enabled();
  const started = Promise.withResolvers<void>();
  f.events.wait = (signal) => {
    started.resolve();
    return hang(signal);
  };
  const running = failure(f.c.command("wave"));
  await started.promise;
  assert.equal((await failure(f.c.command("open"))).code, "busy");
  assert.equal(f.arm.state, "busy");
  await f.c.command("Stop!");
  assert.equal((await running).code, "stopped");
  assert.equal(f.arm.state, "paused");
  assert.equal((await failure(f.c.command("close"))).code, "paused");
  await f.c.operator("resume");
  assert.equal(f.arm.state, "ready");
  assert.deepEqual(f.history, ["connect", "enable", "submit", "stop", "cancel"]);
});

test("stop always reaches RUA, whoever turned the arm on", async () => {
  const f = fixture();
  await f.c.command("stop");
  assert.deepEqual(f.history, ["stop"]);
  const other = fixture({ mode: "moving", others: ["teammate"] });
  await other.c.command("stop");
  assert.deepEqual(other.history, ["stop"]);
});

test("an unconfirmed stop is an error, keeps trying and blocks everything else", async () => {
  const f = await enabled();
  let offline = true;
  f.events.stop = async () => {
    if (offline) throw new Error("offline");
  };
  for (let press = 0; press < 2; press++) {
    const error = await failure(f.c.command("stop"));
    assert.equal(error.code, "stop_unconfirmed");
    assert.match(error.message, /power cutoff/);
  }
  assert.equal(f.arm.state, "busy");
  for (const line of ["resume", "park", "open"])
    assert.equal((await failure(f.c.operator(line))).code, "busy");
  offline = false;
  await sleep(30);
  assert.equal(f.arm.state, "paused");
  await f.c.operator("resume");
  offline = true;
  await failure(f.c.command("stop"));
  await f.c.operator("release supported"); // The way out beside the arm.
  assert.equal(f.feedback.mode, "disabled");
  offline = false;
});

test("after a stop, resuming waits until the arm has stopped moving", async () => {
  const f = await enabled();
  await f.c.command("stop");
  f.feedback.measured_joint_velocities = [0, 0.5, 0, 0, 0];
  f.publish();
  assert.match((await failure(f.c.operator("resume"))).message, /not settled/);
  f.feedback.measured_joint_velocities = [0, 0.01, 0, 0, 0];
  await f.c.operator("resume");
  assert.equal(f.arm.state, "ready");
});

test("in-place shutdown is explicit and checks the disabled state", async () => {
  const { c, feedback, history } = await enabled();
  await c.operator("release supported");
  assert.equal(feedback.mode, "disabled");
  assert.deepEqual(history, ["connect", "enable", "disable", "in place", "disconnect"]);
});

test("after RUA ends an idle session the arm can be parked or resumed", async () => {
  const parked = await enabled();
  parked.endSession();
  assert.equal(parked.arm.state, "paused");
  assert.match(parked.arm.reason!, /session ended/);
  await parked.c.operator("park");
  assert.equal(parked.feedback.mode, "disabled");
  const resumed = await enabled();
  resumed.endSession();
  await resumed.c.operator("resume");
  assert.equal(resumed.arm.state, "ready");
  await resumed.c.command("open");
});

test("a restarted controller takes over once its old connection is gone", async () => {
  const f = fixture({ mode: "holding", others: ["CS2-before"] });
  assert.equal(f.arm.state, "paused");
  assert.match(f.arm.reason!, /already on/);
  assert.match((await failure(f.c.operator("enable"))).message, /Use resume/);
  assert.equal((await failure(f.c.operator("resume"))).code, "paused");
  assert.equal(f.history.at(-1), "disconnect"); // Doesn't keep a teammate's session open.
  setTimeout(() => f.leave("CS2-before"), 30);
  await f.c.operator("resume");
  assert.equal(f.arm.state, "ready");
});

test("stop cancels a resume that is still waiting", async () => {
  const f = fixture({ mode: "holding", others: ["CS2-before"] });
  const resuming = failure(f.c.operator("resume"));
  await sleep(20);
  await f.c.command("stop");
  assert.equal((await resuming).code, "stopped");
  assert.equal(f.arm.state, "paused");
  assert.equal(f.arm.pause!.reason, "Stopped by operator.");
});

test("a resume only clears the pause it was meant for", async () => {
  const f = await enabled();
  await f.c.command("stop");
  const seen = f.arm.pause!.id;
  await f.c.command("stop");
  assert.equal((await failure(f.arm.resume({ pause: seen }))).code, "conflict");
  await f.arm.resume({ pause: f.arm.pause!.id });
  assert.equal(f.arm.state, "ready");
});

test("closing stops the arm only if this controller is using it", async () => {
  const mine = await enabled();
  await mine.arm.close();
  assert.deepEqual(mine.history.slice(2), ["stop", "disconnect", "close"]);
  const theirs = fixture({ mode: "moving", others: ["teammate"] });
  await theirs.arm.close();
  assert.deepEqual(theirs.history, ["close"]);
  // Left idle until RUA ended the session, and then someone else connected.
  const was = await enabled();
  was.endSession();
  was.join("teammate");
  assert.equal(was.arm.inUse, false);
  await was.arm.close();
  assert.deepEqual(was.history, ["connect", "enable", "close"]);
});

test("a fault leaves the power unknown until it is cleared", async () => {
  const f = await enabled();
  Object.assign(f.feedback, { mode: "faulted", fault: "motor 3" });
  f.publish();
  assert.equal(f.arm.power, "unknown");
  const error = await failure(f.c.operator("park"));
  assert.equal(error.code, "unavailable");
  assert.match(error.message, /motor 3.*cutoff.*clear fault/);
  assert.ok(!f.history.includes("disable"));
  await f.c.operator("clear fault");
  await sleep(10);
  assert.equal(f.arm.state, "off");
  await f.c.operator("enable");
  assert.equal(f.arm.state, "ready");
});

test("a park that fails leaves the arm paused", async () => {
  const f = await enabled();
  f.events.disable = async () => {
    f.feedback.measured_joints = [0, -0.5, 0.5, -0.5, 0];
    return "The arm did not return home, so it is still powered";
  };
  const error = await failure(f.c.operator("park"));
  assert.deepEqual([error.code, error.moved], ["uncertain", "unknown"]);
  assert.match(error.message, /did not return home/);
  assert.equal(f.arm.state, "paused");
});

test("a stop during park is sent again once the park can no longer arrive", async () => {
  const f = await enabled();
  f.events.disable = hang;
  const parking = failure(f.c.operator("park"));
  await sleep(10);
  await f.c.command("stop");
  const error = await parking;
  assert.deepEqual([error.code, error.moved], ["stopped", "unknown"]);
  assert.deepEqual(f.history.slice(2), ["disable", "home", "stop", "stop"]);
  assert.equal(f.arm.state, "paused");
});

test("a stop RUA refuses is sent until it is accepted", async () => {
  const f = await enabled();
  f.events.stop = async () => "The control loop is not running";
  assert.equal((await failure(f.c.command("stop"))).code, "stop_unconfirmed");
  assert.ok(f.history.filter((entry) => entry === "stop").length > 2);
  assert.equal((await failure(f.c.operator("resume"))).code, "busy");
  f.events.stop = async () => {};
  await sleep(30);
  await f.c.operator("resume");
  assert.equal(f.arm.state, "ready");
});

test("a move that never finishes is stopped and paused", async () => {
  const f = await enabled();
  f.events.wait = hang;
  const error = await failure(f.arm.execute([{ gripper: 1 }], { giveUpAfter: 0.05 }));
  assert.equal(error.code, "uncertain");
  assert.ok(f.history.includes("stop") && f.history.includes("cancel"));
  assert.equal(f.arm.state, "paused");
});

test("a failure before anything is sent is a plain refusal", async () => {
  const offline = async () => {
    throw new TypeError("fetch failed");
  };
  const f = fixture();
  f.events.lookup = offline;
  const enabling = await failure(f.c.operator("enable"));
  assert.deepEqual([enabling.code, enabling.moved], ["unavailable", "no"]);
  f.events.lookup = async () => {};
  await f.c.operator("enable");
  f.events.preview = offline;
  const lifting = await failure(f.c.command("lift"));
  assert.deepEqual([lifting.code, lifting.moved], ["unavailable", "no"]);
  assert.equal(f.arm.state, "ready");
  assert.equal(f.jobs.length, 0);
});

test("a move that would outlast the sign-in is not started", async () => {
  const f = await enabled();
  f.events.signedInFor = 15_000;
  await f.c.command("turn wrist_roll 5 deg");
  assert.match((await failure(f.c.command("set shoulder_pan 100"))).message, /sign-in/);
  assert.equal(f.jobs.length, 1);
});

test("feedback stays usable when RUA's clock is set back", async () => {
  const f = await enabled();
  await f.c.command("open");
  f.events.clock = -5_000;
  f.publish();
  assert.equal(f.arm.power, "on");
  await f.c.command("close");
  await f.c.operator("park");
  assert.equal(f.feedback.mode, "disabled");
});

test("an arm RUA knew nothing about at startup can move after resume", async () => {
  const f = fixture({ mode: "holding", capable: false });
  await f.c.operator("resume");
  await f.c.command("turn wrist_roll 5 deg");
  assert.equal(f.jobs.length, 1);
});

test("phrases the dashboard would stop waiting for are refused", async () => {
  const f = await enabled();
  const long = ["-100", "100", "-100", "100", "-100", "100"].map((a) => `set shoulder_pan ${a}`);
  const error = await failure(f.c.command(long.join(" then ")));
  assert.match(error.message, /limit is 90 s/);
  assert.equal(f.jobs.length, 0);
});

test("the sign-in is renewed in the background and shared by callers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let reads = 0;
  let current = { access_token: "", expires_at: 0 };
  // Like the CLI, which keeps a token until a minute before it expires.
  const login = savedLogin("https://example.test", async () => {
    if (current.expires_at - Date.now() / 1000 <= 60)
      current = { access_token: `token-${++reads}`, expires_at: Date.now() / 1000 + 3600 };
    return current;
  });
  assert.deepEqual(await Promise.all([login.token(), login.token()]), ["token-1", "token-1"]);
  t.mock.timers.tick(58 * 60_000);
  assert.equal(reads, 1);
  t.mock.timers.tick(62_000);
  assert.equal(reads, 2); // Nobody asked for it.
  await Promise.resolve();
  assert.equal(await login.token(), "token-2");
});
