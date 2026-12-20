// How a carton feels in the claw. One with something inside holds the jaws
// further apart and adds weight to the arm. An empty one gives way and weighs
// almost nothing. No camera or arm here.
//
// RUA reports each arm motor's load, which it derives from the motor's current,
// and where the claw stopped. It reports no current for the claw's own motor.
// TBD on the real arm: how far apart the two kinds of box read.
import { TaskError } from "./errors.js";

// The joints that carry a held box against gravity.
const LIFTING = ["shoulder_lift", "elbow_flex", "wrist_flex"];
// The least difference between the taught boxes that tells them apart: the
// claw's opening as a share of fully open, and load in percent of rated load.
const LEAST_GAP = { opening: 0.04, load: 1.5 };
const UNSURE = 0.15; // This close to the middle, the answer is a guess.

export const KINDS = { soft: "empty", hard: "with something inside" };

/** The load on each lifting joint, or null if the arm doesn't report any. */
export function loadsOf({ joints = [] }) {
  const loads = LIFTING.map((name) => joints.find((joint) => joint.name === name)?.effort);
  return loads.every(Number.isFinite) ? loads : null;
}

/** The mean of several readings of the load, taken while the arm is at rest. */
export function meanLoads(samples) {
  const known = samples.filter(Boolean);
  if (!known.length) return null;
  return known[0].map((_, joint) => known.reduce((sum, loads) => sum + loads[joint], 0) / known.length);
}

/**
 * What one grip says about a box. `opening` is where the claw stopped on it.
 * `load` is what holding it adds to the lifting joints, from readings at the
 * same height with the claw empty and then full, or null without them.
 */
export function readingOf({ opening, empty, holding }) {
  const round = (value) => Math.round(value * 100) / 100;
  return {
    opening: round(opening),
    load: empty && holding ? round(holding.reduce((sum, load, i) => sum + Math.abs(load - empty[i]), 0)) : null,
  };
}

/** The readings that differ enough between the two taught boxes to be used. */
export function signalsOf(feel) {
  return Object.keys(LEAST_GAP).filter(
    (name) =>
      Number.isFinite(feel?.soft?.[name]) &&
      Number.isFinite(feel?.hard?.[name]) &&
      Math.abs(feel.hard[name] - feel.soft[name]) >= LEAST_GAP[name],
  );
}

/** Why boxes can't be told apart yet, or null if they can. */
export function feelProblem(feel) {
  const missing = Object.keys(KINDS).filter((kind) => !Number.isFinite(feel?.[kind]?.opening));
  if (missing.length)
    return `Not taught yet: a box that is ${missing.map((kind) => KINDS[kind]).join(", and one that is ")}.`;
  if (!signalsOf(feel).length)
    return `The two taught boxes feel the same to the arm (${describe(feel.soft)} and ${describe(feel.hard)}). Teach them again with a fuller box.`;
  return null;
}

/**
 * Whether a box is "hard", with something inside, or "soft". `score` runs from
 * 0, like the empty box, to 1, like the full one. A box in the middle counts
 * as hard: what might be hazardous is treated as hazardous.
 */
export function classify(reading, feel) {
  const problem = feelProblem(feel);
  if (problem) throw new TaskError("feel", problem);
  const signals = signalsOf(feel).filter((name) => Number.isFinite(reading[name]));
  if (!signals.length)
    throw new TaskError("feel", "The arm reported nothing to compare with the taught boxes.");
  const score =
    signals.reduce(
      (sum, name) => sum + (reading[name] - feel.soft[name]) / (feel.hard[name] - feel.soft[name]),
      0,
    ) / signals.length;
  return {
    kind: score >= 0.5 ? "hard" : "soft",
    score: Math.round(score * 100) / 100,
    sure: Math.abs(score - 0.5) >= UNSURE,
  };
}

/** A reading in words, for whoever follows the mission. */
export function describe({ opening, load }) {
  const claw = `claw stopped ${Math.round(opening * 100)}% open`;
  return Number.isFinite(load) ? `${claw}, lifting load +${load}%` : claw;
}
