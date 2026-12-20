// The things the robot does. Each follows the state machine in README.md
// and ends at the first doubt, leaving the arm holding where it is.
import { setTimeout as sleep } from "node:timers/promises";
import {
  apart,
  apply,
  between,
  centerOf,
  follow,
  grow,
  learnMap,
  moveFor,
  overlaps,
  turnBetween,
  turnMap,
} from "./align.js";
import { TaskError } from "./errors.js";
import { classify, describe, feelProblem, loadsOf, meanLoads, readingOf } from "./feel.js";
import { checkSetup, planStops } from "./setup.js";
import { locate, locateBoxes, shrink, surface } from "./vision.js";

// Distances in pictures are in units, as in locateBoxes. A carton is about 1.3
// units wide and 2 long, so a unit is close to 4 cm.
const TEST_MOVE_MM = 15; // The real arm falls well short of smaller moves.
const LONGEST_CORRECTION_MM = 50;
const MOST_CORRECTIONS = 12;
const MOST_TURNS = 6;
const LONGEST_TURN = 30;
const CENTERED = 0.3; // Of a unit, about 10 mm. The open jaws leave more room than that.
// The picture's motion is learned from a box's top. The table is further from
// the camera, so it moves about this much of that in the picture.
const TABLE_SHARE = 0.65;
const SPOT_TRIES = 3; // Places beside the stops to try for a clear spot, and moves to settle on one.
const LONGEST_SPOT_MOVE_MM = 120;
const STRAIGHT = 4; // Degrees
const JAW_ROOM = 0.5; // Space the open jaws need on each side of a box.
const SPOT_ROOM = 0.35; // Clear space around a placed box, as far out as `around` looks.
const DROP_GAP_MM = 3;
const HEIGHT_OFF_MM = 8; // The arm settles a few mm from where it is sent.
const LONGEST_SHIFT_MM = 100; // The controller's limit per axis.
const HOLDING = 0.05; // A claw open wider than this after closing has something in it.
const SAME_BOX_MM = 25; // A box seen this close to where one was put down is that box.
const LOAD_READINGS = 3; // The arm's load is read this many times,
const LOAD_PAUSE_MS = 120; // this far apart, as a single reading jumps about.
const LET_GO_MS = 2_500; // For a hand to leave a box that the claw has just closed on.

const opposite = { in: "out", out: "in" };
const place = { in: "on the pad", out: "outside the pad" };

const azimuthOf = ([x, y]) => (Math.atan2(y, x) * 180) / Math.PI;
const radians = (degrees) => (degrees * Math.PI) / 180;
const panOf = (state) => state.joints?.find(({ name }) => name === "shoulder_pan")?.angle ?? 0;

/**
 * A move along the table's x and y, as the arm itself sees it: outward and to
 * its side. The camera turns with the shoulder, so the picture answers these
 * the same way wherever the arm points.
 */
function inArmFrame(run, pan, { x, y }) {
  const facing = radians(run.turns * pan);
  return {
    r: x * Math.cos(facing) + y * Math.sin(facing),
    t: -x * Math.sin(facing) + y * Math.cos(facing),
  };
}

/** How the picture moves, in pixels per mm of x and of y, while the shoulder is at `pan`. */
function mapAt(run, pan) {
  const { xr, yr, xt, yt } = run.motion;
  const c = Math.cos(radians(run.turns * pan));
  const s = Math.sin(radians(run.turns * pan));
  return { xx: xr * c - xt * s, xy: xr * s + xt * c, yx: yr * c - yt * s, yy: yr * s + yt * c };
}

async function readArm({ arm, signal }) {
  signal?.throwIfAborted();
  const state = await arm.state();
  if (state.state !== "ready")
    throw new TaskError("not_ready", `The arm is ${state.state}. ${state.reason ?? ""}`.trim());
  if (!state.toolMm) throw new TaskError("not_ready", "The arm isn't reporting its position.");
  return state;
}

async function move(run, steps) {
  run.signal?.throwIfAborted();
  const result = await run.arm.move(steps);
  run.signal?.throwIfAborted();
  return result;
}

/** Moves the claw in a straight line by this many mm, in pieces the controller allows. */
async function shift(run, by) {
  const total = { x: 0, y: 0, z: 0, ...by };
  const pieces = Math.ceil(Math.max(...Object.values(total).map(Math.abs)) / LONGEST_SHIFT_MM);
  for (let i = 0; i < pieces; i++) {
    const piece = Object.fromEntries(
      Object.entries(total).map(([axis, mm]) => [axis, Math.round((mm / pieces) * 10) / 10]),
    );
    if (Object.values(piece).some(Boolean)) await move(run, [{ shift: piece }]);
  }
}

/**
 * Sideways at the working height. The real arm sags a couple of mm with every
 * sideways move, so each one also takes it back up to that height.
 */
async function slide(run, { x = 0, y = 0 }) {
  const { toolMm } = await readArm(run);
  const rise = Math.round((run.setup.grasp.workMm - toolMm[2]) * 10) / 10;
  run.onStop = false;
  await shift(run, { x, y, z: Math.abs(rise) > 1 && Math.abs(rise) <= 3 * HEIGHT_OFF_MM ? rise : 0 });
}

/** Straight up or down to a height the arm reports, never one guessed from a picture. */
async function goToHeight(run, mm) {
  let { toolMm } = await readArm(run);
  if (Math.abs(mm - toolMm[2]) <= 1) return;
  // The real arm stops about 5 mm short of a 100 mm move, so it is sent the
  // rest of the way, and once more, before the height is judged.
  for (let tries = 0; tries < 3 && Math.abs(mm - toolMm[2]) > 2; tries++) {
    await shift(run, { z: mm - toolMm[2] });
    ({ toolMm } = await readArm(run));
  }
  if (Math.abs(mm - toolMm[2]) > HEIGHT_OFF_MM)
    throw new TaskError("height", `The claw is at ${toolMm[2]} mm, not ${Math.round(mm)} mm.`);
}

const nearestStop = (stops, azimuth) =>
  stops.reduce(
    (best, stop, i) =>
      Math.abs(between(stop.azimuth, azimuth)) < Math.abs(between(stops[best].azimuth, azimuth)) ? i : best,
    0,
  );

/** Goes to a stop by way of the ones between, which the operator has checked. */
async function goToStop(run, index) {
  const { stops, setup } = run;
  if (run.at === null) {
    const { toolMm } = await readArm(run);
    // Low over the table, a sideways move could sweep boxes along.
    if (toolMm[2] < setup.grasp.workMm - HEIGHT_OFF_MM) await goToHeight(run, setup.grasp.workMm);
    run.at = nearestStop(stops, azimuthOf(toolMm));
    run.onStop = false;
  }
  const path = run.onStop ? [] : [run.at];
  const way = Math.sign(index - run.at);
  for (let i = run.at; i !== index; ) path.push((i += way));
  run.onStop = false;
  while (path.length) {
    const part = path.splice(0, 6);
    await move(run, part.map((i) => ({ joints: stops[i].joints })));
    run.at = part.at(-1);
  }
  run.onStop = true;
  const { toolMm } = await readArm(run);
  if (Math.abs(toolMm[2] - setup.grasp.workMm) > HEIGHT_OFF_MM) {
    run.onStop = false;
    await goToHeight(run, setup.grasp.workMm);
  }
}

async function look(run) {
  const { grasp } = run.setup;
  const image = await run.cameras.wrist(run.signal);
  if (image.width !== grasp.picture.width || image.height !== grasp.picture.height)
    throw new TaskError("setup", "The arm camera's picture size has changed. Teach the grip again.");
  return { image, boxes: locateBoxes(image, grasp.unit) };
}

/** The area the open jaws need around a box. */
const reachOf = (box, unit) => grow({ ...box, length: 0.8 * box.length }, 0, 2 * JAW_ROOM * unit);

/** The first test moves would push a box at the picture's edge out of view. */
const isWhole = (box) => box.around.visible >= 0.95;

const isCrowded = (box, boxes, unit) =>
  boxes.some((other) => other !== box && overlaps(reachOf(box, unit), other));

/** The part of the arm camera's picture where a box let go here would land. */
export const spotOf = ({ view, unit }) => grow(view, 2 * SPOT_ROOM * unit, 2 * SPOT_ROOM * unit);

/**
 * Whether a box let go here would land on clear pad, or on clear table. With
 * `offset`, whether one let go that far away in the picture would.
 */
export function isClear({ image, boxes }, zone, grasp, offset = { x: 0, y: 0 }) {
  const { unit } = grasp;
  const under = spotOf(grasp);
  const spot = { ...under, x: under.x + offset.x, y: under.y + offset.y };
  if (boxes.some((box) => overlaps(box, grow(spot, 0, 2 * JAW_ROOM * unit)))) return false;
  // A carton the detector misses still shows its printed colors here.
  const { visible, dark, light, colored } = surface(image, spot);
  if (visible < 0.98) return false;
  // Table in the arm's shadow is neither light nor dark, so clear table is
  // whatever shows no pad and no printed colors. Lines and seams in the table
  // and creases in the pad take up a few points in a hundred.
  return zone === "in"
    ? dark >= 0.85 && light <= 0.02 && colored <= 0.06
    : dark <= 0.05 && colored <= 0.05;
}

/**
 * How far from under the claw, in the picture, the nearest clear place of this
 * kind is. Null if the picture shows none.
 */
export function clearOffset(seen, zone, grasp) {
  const step = 0.25 * grasp.unit;
  const { width, height } = seen.image;
  let best = null;
  for (let x = -width; x <= width; x += step)
    for (let y = -height; y <= height; y += step) {
      const gap = Math.hypot(x, y);
      if (best && gap >= best.gap) continue;
      if (isClear(seen, zone, grasp, { x, y })) best = { x, y, gap };
    }
  return best;
}

export async function lookOverhead(run) {
  const image = await run.cameras.overhead(run.signal);
  if (!image) return null;
  // The detector can lose the pad's outline at one size and find it at another.
  for (const size of [image, shrink(image, 480)]) {
    const frame = locate(size);
    if (frame) return { ...frame, width: size.width, height: size.height };
  }
  return null;
}

/** Where the phone sees a suitable box. It only decides where to look first. */
export function directionTo(frame, zone, overhead, from) {
  if (!frame) return null;
  const boxes = frame.boxes.filter((box) => !zone || box.zone === zone);
  const known = boxes.filter(({ position }) => position);
  if (known.length) {
    const choices = known.map(({ position: { x, y } }) => ({ position: { x, y }, azimuth: azimuthOf([x, y]) }));
    return nearest(choices, from);
  }
  if (!overhead) return null;
  const base = { x: overhead.base.x * frame.width, y: overhead.base.y * frame.height };
  const bearing = ({ x, y }) => azimuthOf([x - base.x, y - base.y]);
  const pad = {
    x: frame.corners.reduce((sum, p) => sum + p.x, 0) / 4,
    y: frame.corners.reduce((sum, p) => sum + p.y, 0) / 4,
  };
  // Angles grow clockwise in a picture, where y points down, and the other way
  // on the table seen from above.
  return nearest(
    boxes.map((box) => ({ azimuth: overhead.padAzimuth - between(bearing(pad), bearing(box)) })),
    from,
  );
}

const nearest = (choices, from) =>
  choices.sort((a, b) => Math.abs(between(from, a.azimuth)) - Math.abs(between(from, b.azimuth)))[0] ?? null;

async function goOver(run, { x, y }) {
  const { toolMm } = await readArm(run);
  await slide(run, { x: x - toolMm[0], y: y - toolMm[1] });
}

/**
 * Sweeps until a wanted box is in view and, for a move, a clear spot has been seen
 * too. Goes over the same stops again until the time is up.
 */
async function search(run, { zone = null, spot: spotZone = null, overview, avoid = null }) {
  const { stops, setup, say } = run;
  const { unit } = setup.grasp;
  const isWanted = (box, boxes) =>
    (!zone || box.zone === zone) && !(spotZone && (!isWhole(box) || isCrowded(box, boxes, unit)));
  const passedOver = new Set();
  let target = null;
  // "other" asks for a spot across the border from whichever box is found.
  const spots = { in: null, out: null };
  const beside = { in: [], out: [] }; // Stops whose picture shows room away from under the claw.
  const sides = spotZone === "other" ? ["in", "out"] : spotZone ? [spotZone] : [];
  const side = () => (spotZone === "other" ? (target ? opposite[target.box.zone] : null) : spotZone);
  const found = () => ({ target, spot: side() ? spots[side()] : null });

  async function inspect(where) {
    const seen = await look(run);
    for (const box of seen.boxes)
      if (zone && box.zone !== zone) passedOver.add(box.zone);
      else if (!isWanted(box, seen.boxes)) passedOver.add(isWhole(box) ? "crowded" : "unknown");
    // A stop to avoid shows only boxes that were dealt with already.
    const box = !avoid?.has(where.stop) && seen.boxes.find((candidate) => isWanted(candidate, seen.boxes));
    if (box && !target) {
      target = { ...where, box, boxes: seen.boxes };
      say(`Found a box${zone ? ` ${place[zone]}` : ""}.`);
    }
    // Only at a stop can the arm come back to exactly this view.
    if (run.onStop)
      for (const clear of sides) {
        if (spots[clear] !== null) continue;
        if (isClear(seen, clear, setup.grasp)) {
          spots[clear] = { stop: run.at, at: null };
          say(`Found a clear spot ${place[clear]}.`);
          continue;
        }
        // The picture shows much more than the place under the claw.
        const offset = clearOffset(seen, clear, setup.grasp);
        if (offset) beside[clear].push({ stop: run.at, offset });
      }
    return target && (!spotZone || spots[side()] !== null);
  }

  /**
   * Goes beside a stop, to where its picture showed room, and checks from
   * there that a box let go would land clear. That place, in the arm's mm, is
   * the spot. The move is worked out from the picture, so it is corrected from
   * what the arm then sees.
   */
  async function settleOn(clear, { stop, offset }) {
    await goToStop(run, stop);
    for (let tries = 0; tries < SPOT_TRIES; tries++) {
      const by = moveFor(
        mapAt(run, panOf(await readArm(run))),
        { x: -offset.x / TABLE_SHARE, y: -offset.y / TABLE_SHARE },
        LONGEST_SPOT_MOVE_MM,
      );
      if (!by) return null;
      try {
        await slide(run, by);
      } catch (error) {
        if (error.code !== "refused") throw error;
        return null; // Out of the arm's reach.
      }
      const seen = await look(run);
      if (isClear(seen, clear, setup.grasp)) {
        const { toolMm } = await readArm(run);
        return { stop, at: { x: toolMm[0], y: toolMm[1] } };
      }
      offset = clearOffset(seen, clear, setup.grasp);
      if (!offset) return null;
    }
    return null;
  }

  /** With a box in sight and no stop over a clear spot, looks for one beside the stops. */
  async function lookBeside() {
    const clear = side();
    if (!target || !clear || spots[clear] !== null) return;
    // Needs to know how the picture answers the arm, which a first pickup finds out.
    if (!run.motion) {
      await goToStop(run, target.stop);
      if (target.position) await goOver(run, target.position);
      const { boxes } = await look(run);
      const box = boxes.find((candidate) => isWanted(candidate, boxes));
      if (!box) return;
      await learnMotion(run, { box });
    }
    say(`No look-out point is over a clear spot ${place[clear]}. Trying beside them.`);
    const nearest = beside[clear].sort((a, b) => a.offset.gap - b.offset.gap).slice(0, SPOT_TRIES);
    for (const candidate of nearest) {
      if (performance.now() > run.deadline) return;
      spots[clear] = await settleOn(clear, candidate);
      if (spots[clear]) return say(`Found a clear spot ${place[clear]}.`);
    }
  }
  const nothing = () =>
    nothingFound({ zone, spotZone: side() ?? spotZone, target, passedOver, checked: Boolean(avoid?.size) });

  const start = await readArm(run);
  if (!spotZone && Math.abs(start.toolMm[2] - setup.grasp.workMm) <= 2 * HEIGHT_OFF_MM) {
    say("Looking from here.");
    if (await inspect({ stop: null })) return found();
  }
  const from = azimuthOf(start.toolMm);
  const hint = directionTo(overview ?? await lookOverhead(run), zone, setup.overhead, from);
  if (hint) say("The overhead camera sees a suitable box. Starting there.");
  let first = nearestStop(stops, hint?.azimuth ?? from);
  // A stop is avoided for what it shows, which isn't what this place shows.
  if (hint?.position && !avoid) {
    await goToStop(run, first);
    await goOver(run, hint.position);
    if (await inspect({ stop: first, position: hint.position })) return found();
  }
  for (;;) {
    say(`Sweeping ${stops.length} places.`);
    const order = [...stops.keys()].slice(first).concat([...stops.keys()].slice(0, first).reverse());
    for (const index of order) {
      if (performance.now() > run.deadline) throw nothing();
      await goToStop(run, index);
      if (await inspect({ stop: index })) return found();
    }
    // The batch inventory already identified a source. An unsuccessful
    // full sweep means we can't reach it or have nowhere to put it.
    await lookBeside();
    if (target && spots[side()] !== null) return found();
    // With a box in sight and every place looked at, there is nowhere to put
    // it. Going round again would only keep the arm busy.
    if (overview || target) throw nothing();
    for (const zone of sides) beside[zone].length = 0;
    first = run.at;
  }
}

function nothingFound({ zone, spotZone, target, passedOver, checked = false }) {
  if (target) return new TaskError("no_spot", `Saw no clear spot ${place[spotZone]}. Nothing was picked up.`);
  const others = [
    passedOver.has("edge") && "a box on the pad's edge",
    passedOver.has("unknown") && "a box partly out of view",
    passedOver.has("crowded") && "a box too close to another to grip",
    checked && "boxes that were already checked",
  ].filter(Boolean);
  return new TaskError(
    "not_found",
    `Saw no ${spotZone ? "box to move" : "box"}${zone ? ` ${place[zone]}` : ""}.${
      others.length ? ` Passed over ${others.join(" and ")}.` : ""
    } A box lying on another side can be missed, so check the table.`,
  );
}

/**
 * Finds out how the picture answers the arm, from two test moves over a box in
 * view. It is kept in the arm's own directions, so it holds wherever the arm
 * points, and `run.remember` hears it so that the next mission can skip this.
 */
async function learnMotion(run, { box }) {
  const { unit, view } = run.setup.grasp;
  let at = centerOf(box, view);
  const samples = [];
  for (const by of [{ x: TEST_MOVE_MM }, { y: TEST_MOVE_MM }]) {
    const before = await readArm(run);
    await slide(run, by);
    const next = follow((await look(run)).boxes, at, view, 1.2 * unit);
    if (!next) throw new TaskError("lost", "Lost sight of the box while lining up. Nothing was picked up.");
    const after = await readArm(run);
    const went = { x: after.toolMm[0] - before.toolMm[0], y: after.toolMm[1] - before.toolMm[1] };
    const seen = centerOf(next, view);
    samples.push({
      ...inArmFrame(run, (panOf(before) + panOf(after)) / 2, went),
      x: seen.x - at.x,
      y: seen.y - at.y,
    });
    at = seen;
  }
  const [a, b] = samples;
  const det = a.r * b.t - a.t * b.r;
  const sizes = Math.hypot(a.r, a.t) * Math.hypot(b.r, b.t);
  const short = Math.min(Math.hypot(a.r, a.t), Math.hypot(b.r, b.t)) < 0.3 * TEST_MOVE_MM;
  const motion = {
    xr: (a.x * b.t - b.x * a.t) / det,
    xt: (b.x * a.r - a.x * b.r) / det,
    yr: (a.y * b.t - b.y * a.t) / det,
    yt: (b.y * a.r - a.y * b.r) / det,
  };
  const usable =
    !short && Math.abs(det) > 0.3 * sizes && moveFor(mapAt({ ...run, motion }, 0), { x: 1, y: 1 }, 1);
  if (!usable)
    throw new TaskError("align", "The picture didn't follow the test moves. Nothing was picked up.");
  run.motion = motion;
  run.remember({ motion });
}

/**
 * Brings the box to where the taught one was in the picture, turned the same way.
 * `felt` lists where boxes were already put down, in the arm's mm. If the box
 * is one of those, it lines up with another `isWanted` box in view instead.
 */
async function lineUp(run, first, { felt = [], isWanted = () => true } = {}) {
  const { unit, view } = run.setup.grasp;
  let box = first;
  let at = centerOf(box, view);
  run.onStop = false;

  async function watch(expected) {
    const { boxes } = await look(run);
    const next = follow(boxes, expected, view, 0.8 * unit);
    if (!next) throw new TaskError("lost", "Lost sight of the box while lining up. Nothing was picked up.");
    const moved = { x: centerOf(next, view).x - at.x, y: centerOf(next, view).y - at.y };
    const turned = turnBetween(box.angle, next.angle);
    box = next;
    at = centerOf(box, view);
    return { moved, turned };
  }

  if (!run.motion) {
    await learnMotion(run, { box });
    await watch(at);
  }
  let rolled = 0; // Degrees the wrist has turned since, which turn the picture too.
  let way = 0; // Whether the picture turns with wrist_roll (1) or against it (-1).
  const mapNow = async () => turnMap(mapAt(run, panOf(await readArm(run))), way * rolled);

  // The picture's scale is known, and so where each box in it lies.
  if (felt.length) {
    const { toolMm } = await readArm(run);
    const map = await mapNow();
    const isFelt = (candidate) => {
      const center = centerOf(candidate, view);
      const away = moveFor(map, { x: view.x - center.x, y: view.y - center.y }, Infinity);
      const where = away && { x: toolMm[0] + away.x, y: toolMm[1] + away.y };
      return !where || felt.some((spot) => apart(spot, where) <= SAME_BOX_MM);
    };
    if (isFelt(box)) {
      const { boxes } = await look(run);
      const other = boxes.find((candidate) => isWanted(candidate, boxes) && !isFelt(candidate));
      if (!other) throw new TaskError("felt", "Every box in view from here was already checked.");
      box = other;
      at = centerOf(box, view);
    }
  }

  let corrections = 0;
  let turns = 0;
  let push = 1; // Grows while the arm moves less than it is asked to.
  for (;;) {
    const off = { x: view.x - at.x, y: view.y - at.y };
    const turn = turnBetween(box.angle, view.angle);
    const gap = Math.hypot(off.x, off.y) / unit;
    const straight = Math.abs(turn) <= STRAIGHT;
    if (straight && gap <= CENTERED) {
      const { boxes } = await look(run);
      const now = follow(boxes, at, view, 0.4 * unit);
      if (!now) throw new TaskError("lost", "The box moved while lining up. Nothing was picked up.");
      if (isCrowded(now, boxes, unit))
        throw new TaskError("crowded", "Another box is too close for the claw. Nothing was picked up.");
      return now;
    }
    // Turn only near the claw's axis. Further out, a turn swings the box away.
    if (!straight && gap <= 2 * CENTERED) {
      if (++turns > MOST_TURNS) break;
      const roll = Math.max(-LONGEST_TURN, Math.min(LONGEST_TURN, Math.round((way || 1) * turn)));
      await move(run, [{ turn: { wrist_roll: roll } }]);
      const { turned } = await watch(at);
      if (Math.abs(turned) < 0.4 * Math.abs(roll))
        throw new TaskError("align", "The picture didn't turn with the wrist. Nothing was picked up.");
      way = Math.sign(turned * roll);
      rolled += roll;
      continue;
    }
    if (++corrections > MOST_CORRECTIONS) break;
    const map = await mapNow();
    const by = moveFor(map, { x: push * off.x, y: push * off.y }, LONGEST_CORRECTION_MM);
    if (!by)
      throw new TaskError("align", "The picture didn't follow the test moves. Nothing was picked up.");
    const expected = apply(map, { x: by.x / push, y: by.y / push });
    await slide(run, by);
    const { moved } = await watch({ x: at.x + expected.x, y: at.y + expected.y });
    // Small moves can leave the real arm where it was. Ask for more next time.
    const share = Math.hypot(moved.x, moved.y) / Math.max(1, Math.hypot(expected.x, expected.y));
    push = share < 0.5 ? Math.min(2.5, push * 1.5) : 1;
  }
  throw new TaskError("align", "Couldn't line up with the box. Nothing was picked up.");
}

/**
 * The camera looks ahead of the claw, so a box lined up in its picture lies
 * `grasp.reach` further out than the jaws: `r` mm outward and `t` to the side.
 * Goes that far out before coming down (way 1), or back again (way -1).
 */
async function reachOut(run, way) {
  const { reach } = run.setup.grasp;
  if (!reach) return;
  const facing = radians(run.turns * panOf(await readArm(run)));
  const c = Math.cos(facing);
  const s = Math.sin(facing);
  const { r = 0, t = 0 } = reach;
  await slide(run, { x: way * (r * c - t * s), y: way * (r * s + t * c) });
}

/** The claw's height for gripping or letting go, on the pad or beside it. */
const gripHeight = ({ gripMm, padMm }, zone) => gripMm + (zone === "in" ? padMm : 0);

/** The load on the lifting joints while the arm rests, or null if it reports none. */
async function restingLoads(run) {
  const samples = [];
  for (let i = 0; i < LOAD_READINGS; i++) {
    if (i) await sleep(LOAD_PAUSE_MS, undefined, { signal: run.signal });
    samples.push(loadsOf(await readArm(run)));
  }
  return meanLoads(samples);
}

/**
 * With `feel`, also leaves in `run.reading` how the box felt: where the claw
 * stopped on it, and what it added to the arm's load at the working height.
 */
async function pick(run, zone, feel = false) {
  const { grasp } = run.setup;
  let empty = null;
  if (feel) {
    await goToHeight(run, grasp.workMm);
    empty = await restingLoads(run);
  }
  await reachOut(run, 1);
  await goToHeight(run, gripHeight(grasp, zone));
  const { outcome } = await move(run, [{ gripper: 0 }]);
  const { gripper } = await readArm(run);
  if (outcome !== "contact" || !(gripper >= HOLDING)) {
    await goToHeight(run, grasp.workMm);
    throw new TaskError("missed", "The claw closed without a box in it. Check the table, then type open.");
  }
  run.holding = true;
  if (feel) run.stage("feel");
  await goToHeight(run, grasp.workMm);
  await checkHeld(run, gripper);
  if (feel) run.reading = readingOf({ opening: gripper, empty, holding: await restingLoads(run) });
  return gripper;
}

async function checkHeld(run, before) {
  const { gripper } = await readArm(run);
  if (!(gripper >= HOLDING) || Math.abs(gripper - before) > 0.1)
    throw new TaskError("slipped", "The box may have slipped. The claw stays closed. Check it.");
}

async function letGo(run, zone) {
  const { grasp } = run.setup;
  await reachOut(run, 1);
  await goToHeight(run, gripHeight(grasp, zone) + DROP_GAP_MM);
  await move(run, [{ gripper: 1 }]);
  run.holding = false;
  await goToHeight(run, grasp.workMm);
  await reachOut(run, -1);
}

async function checkPlaced(run, zone, back = false) {
  const { unit, view } = run.setup.grasp;
  const box = follow((await look(run)).boxes, view, view, unit);
  // Being "in" allows for a box near the edge. A placed one must be clear of it.
  // One put back where it was only has to be on its own side still.
  if (box?.zone !== zone || (!back && zone === "in" && box.around.light > 0.1))
    throw new TaskError(
      "misplaced",
      box ? `The box doesn't look fully ${place[zone]}. Check it.` : "The placed box isn't in view. Check it.",
    );
}

async function find(run, zone) {
  run.stage("observe");
  const { target } = await search(run, { zone });
  const { x, y } = target.box;
  return {
    outcome: "found",
    box: { zone: target.box.zone, picture: { x: Math.round(x), y: Math.round(y) } },
    inView: target.boxes.map((box) => box.zone),
    toolMm: (await run.arm.state()).toolMm,
  };
}

export async function checkOpen(run) {
  const { gripper } = await readArm(run);
  // Opening it here could drop whatever it holds.
  if (!(gripper >= 0.8))
    throw new TaskError("not_ready", "The claw isn't open. Check that it is empty, then type open.");
}

export async function transfer(run, zone, overview) {
  const { say, setup, stage } = run;
  const from = opposite[zone];
  await checkOpen(run);
  stage("observe");
  const { target, spot } = await search(run, { zone: from, spot: zone, overview });
  stage("align");
  await goToStop(run, target.stop);
  if (target.position) await goOver(run, target.position);
  const { boxes } = await look(run);
  const box = boxes
    .filter(
      (candidate) =>
        candidate.zone === from && isWhole(candidate) && !isCrowded(candidate, boxes, setup.grasp.unit),
    )
    .sort((a, b) => apart(a, setup.grasp.view) - apart(b, setup.grasp.view))[0];
  if (!box) throw new TaskError("lost", "The box isn't where it was seen. Nothing was picked up.");

  say("Lining up.");
  await lineUp(run, box);
  stage("pick");
  say("Picking it up.");
  const grip = await pick(run, from);
  await deliver(run, zone, spot, grip);
  return lookOverhead(run);
}

/** Carries the held box to a clear spot seen before the pickup, and checks it landed. */
async function deliver(run, zone, spot, grip) {
  const { say, stage } = run;
  stage("carry");
  say(`Carrying it to the clear spot ${place[zone]}.`);
  await goToStop(run, spot.stop);
  if (spot.at) {
    // Twice, as the arm settles a few mm short of where it is first sent.
    await goOver(run, spot.at);
    await goOver(run, spot.at);
  }
  await checkHeld(run, grip);
  // The carried carton can obscure the wrist view. The spot was last seen
  // before pickup, so supervised skills check again before descending.
  if (run.confirmDrop) {
    if (!(await run.confirmDrop(zone)))
      throw new TaskError("declined", "Drop not confirmed. The claw stays closed.");
    await checkHeld(run, grip);
  }
  stage("place");
  await letGo(run, zone);
  stage("verify");
  await checkPlaced(run, zone);
}

/**
 * Picks up one box that wasn't felt yet in this session and feels whether
 * something is inside: "hard" if so, "soft" if it is empty. `sideFor` gives the
 * side a box of that kind belongs on. The box goes there, or back down where it
 * was if that is its side already or `sideFor` gives none. With `judge` off the
 * box is only felt, to teach what its kind feels like.
 */
export async function examine(run, { sideFor = () => null, overview, judge = true } = {}) {
  const { say, setup, stage } = run;
  const { unit, view } = setup.grasp;
  if (judge && feelProblem(setup.feel)) throw new TaskError("feel", `${feelProblem(setup.feel)} Nothing moved.`);
  await checkOpen(run);
  let zone = null;
  let box, spot;
  for (;;) {
    const isWanted = (candidate, boxes) =>
      (!zone || candidate.zone === zone) && isWhole(candidate) && !isCrowded(candidate, boxes, unit);
    stage("observe");
    const seen = await search(run, { zone, spot: "other", overview, avoid: run.spent });
    stage("align");
    await goToStop(run, seen.target.stop);
    const { boxes } = await look(run);
    const nearest = boxes
      .filter((candidate) => isWanted(candidate, boxes))
      .sort((a, b) => apart(a, view) - apart(b, view))[0];
    if (!nearest) throw new TaskError("lost", "The box isn't where it was seen. Nothing was picked up.");
    say("Lining up.");
    try {
      box = await lineUp(run, nearest, { felt: run.felt, isWanted });
    } catch (error) {
      if (error.code !== "felt") throw error;
      say("Those were checked already. Looking further.");
      run.spent.add(seen.target.stop);
      continue;
    }
    spot = seen.spot;
    if (box.zone === seen.target.box.zone) break;
    // It lined up with a box on the other side, whose clear spot wasn't looked for.
    zone = box.zone;
  }

  const from = box.zone;
  stage("pick");
  say("Picking it up to feel it.");
  const grip = await pick(run, from, true);
  const { reading } = run;
  let verdict = null;
  let doubt = null;
  if (judge)
    try {
      verdict = classify(reading, setup.feel);
    } catch (error) {
      doubt = error; // The box goes back down before this ends the task.
    }
  say(
    verdict
      ? `${verdict.kind === "hard" ? "Something is inside" : "It is empty"}${verdict.sure ? "" : ", though it is a close call"}: ${describe(reading)}.`
      : `Felt it: ${describe(reading)}.`,
  );
  const to = (verdict && sideFor(verdict.kind)) ?? from;
  if (to === from) {
    stage("place");
    say("Putting it back where it was.");
    await letGo(run, from);
    stage("verify");
    await checkPlaced(run, from, true);
  } else await deliver(run, to, spot, grip);
  const { toolMm } = await readArm(run);
  run.felt.push({ x: toolMm[0], y: toolMm[1] });
  if (doubt) throw doubt;
  return { kind: verdict?.kind ?? null, sure: verdict?.sure ?? null, reading, from, to, frame: await lookOverhead(run) };
}

/**
 * Feels a box that someone holds between the open jaws, to teach what its kind
 * feels like. Only the claw moves: it closes on the box and opens again. The
 * arm doesn't look for a box or go anywhere, so it needs no camera and nothing
 * taught. `hold("grab")` waits until the box is in place and `hold("release")`
 * until a hand is under it again. Without `hold`, as in a rehearsal, it doesn't
 * wait. Returns the reading that `pick` leaves for a box the arm found itself.
 */
export async function feelInHand({ arm, signal, say = () => {}, stage = () => {}, hold = async () => true }) {
  const run = { arm, signal };
  stage("feel");
  if (!((await readArm(run)).gripper >= 0.8)) {
    say("Opening the claw.");
    await move(run, [{ gripper: 1 }]);
  }
  if (!(await hold("grab"))) throw new TaskError("declined", "Not started. The claw didn't close.");
  const empty = await restingLoads(run);
  say("Closing the claw on the box.");
  const { outcome } = await move(run, [{ gripper: 0 }]);
  const { gripper } = await readArm(run);
  if (outcome !== "contact" || !(gripper >= HOLDING)) {
    await move(run, [{ gripper: 1 }]);
    throw new TaskError("missed", "The claw closed without a box in it. Hold the box between the jaws and try again.");
  }
  // The arm has to carry the box by itself for its weight to show.
  await sleep(LET_GO_MS, undefined, { signal });
  const reading = readingOf({ opening: gripper, empty, holding: await restingLoads(run) });
  say(`Felt it: ${describe(reading)}.`);
  if (await hold("release")) await move(run, [{ gripper: 1 }]);
  else say("The claw still holds the box. Open it once a hand is under it.");
  return reading;
}

async function moveOne(run, zone) {
  const frame = await transfer(run, zone);
  return {
    outcome: "moved",
    from: opposite[zone],
    to: zone,
    overhead: frame && frame.boxes.map((seen) => seen.zone),
  };
}

export const tasks = {
  find_boxes: (run) => find(run, null),
  find_boxes_outside_arena: (run) => find(run, "out"),
  move_box_inside_arena: (run) => moveOne(run, "in"),
  move_box_outside_arena: (run) => moveOne(run, "out"),
};

/**
 * `confirm` runs before motion. Optional `confirmDrop` runs at working height
 * over the destination. `stage` hears each step of a transfer as it starts:
 * observe, align, pick, carry, place, verify. On failure the error says whether
 * the claw may hold a box, in its message and as `holding`.
 */
export async function runTask(name, options) {
  if (!Object.hasOwn(tasks, name)) throw new TaskError("unknown", `No task "${name}".`);
  return withTaskSession(options, async (run) => ({ task: name, ...(await tasks[name](run)) }));
}

// Keep one set of taught stops, deadline and abort state across related moves.
export async function withTaskSession(
  {
    arm, cameras, setup, signal, minutes = 5, say = () => {}, confirm, confirmDrop,
    stage = () => {}, progress = () => {}, remember = () => {},
  },
  execute,
) {
  checkSetup(setup);
  const run = {
    arm,
    cameras,
    setup,
    signal,
    say,
    confirmDrop,
    stage,
    progress,
    remember,
    stops: planStops(setup.look),
    // How the picture answers the arm, once a pickup has found out: pixels per
    // mm that the claw goes outward (r) and to the side (t).
    motion: setup.grasp.motion ?? null,
    // Whether a growing shoulder_pan turns the arm towards +y (1) or away from it (-1).
    turns:
      Math.sign(
        between(setup.look[0].azimuth, setup.look.at(-1).azimuth) *
          (setup.look.at(-1).joints.shoulder_pan - setup.look[0].joints.shoulder_pan),
      ) || 1,
    at: null, // The stop the arm was last at,
    onStop: false, // and whether it is still exactly there.
    holding: false,
    felt: [], // Where each box that was felt has been put down, in the arm's mm,
    spent: new Set(), // and the stops that show only such boxes.
    reading: null,
  };
  await readArm(run);
  if (confirm && !(await confirm(run.stops.length)))
    throw new TaskError("declined", "Not started. Nothing moved.");
  run.deadline = performance.now() + minutes * 60_000;
  try {
    return await execute(run);
  } catch (error) {
    const reason = signal?.aborted ? new TaskError("stopped", "Stopped.") : error;
    if (run.holding) {
      reason.message += " The claw may still hold a box.";
      reason.holding = true;
    }
    throw reason;
  }
}
