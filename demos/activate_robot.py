"""Activate and verify an SO-101 robot arm via Hebbian RUA.

Works with both Hebbian RUA Cloud (set RUA_API_URL, RUA_ROBOT, RUA_API_TOKEN)
and a local RUA station (default http://127.0.0.1:8792).

Safety:
  - Always verify workspace clearance before enabling or moving the arm.
  - Keep the physical power cutoff accessible.
  - Start with `--status-only` to verify telemetry before powering motors.
"""

from __future__ import annotations

import os
from typing import Annotated
from uuid import uuid4

from cyclopts import App, Parameter

from hebbian_rua import RuaClient
from hebbian_rua.client.contract.server_api import (
    ArmMode,
    ArmState,
    JobGripper,
    JobMove,
    JobPoseGoal,
    JobRehome,
    JobRunCompleted,
    PosePreviewCandidate,
    PreviewPose,
    PreviewRefused,
    ProjectedPoseOutcome,
    QuaternionOrientation,
    UnavailableProjection,
)
from hebbian_rua.client.environment import load_environment
from hebbian_rua.client.rua_client import (
    JointSpeedRadiansPerSecond,
    WorldPositionMeters,
)

app = App(
    help=(
        "Activate an SO-101 robot arm through Hebbian RUA, preview a safe target, "
        "execute a gentle move, and cycle the gripper."
    ),
    version_flags=(),
)


def print_arm_state(label: str, state: ArmState) -> None:
    tool_pos = (
        [round(coord, 4) for coord in state.tool.position]
        if state.tool is not None
        else None
    )
    joints = [round(angle, 4) for angle in state.measured_joints]
    gripper = (
        round(state.gripper_opening, 3)
        if state.gripper_opening is not None
        else None
    )
    print(f"[{label}] arm={state.arm} mode={state.mode.value} rev={state.revision}")
    print(f"  joints (rad): {joints}")
    print(f"  tool (m):     {tool_pos}")
    print(f"  gripper:      {gripper}")
    if state.fault:
        print(f"  fault:        {state.fault}")


@app.default
async def main(
    *,
    arm: Annotated[
        str | None,
        Parameter(name="--arm", help="Arm name. Defaults to the server's sole arm."),
    ] = None,
    server: Annotated[
        str | None,
        Parameter(name="--server", help="RUA API URL. Overrides RUA_API_URL."),
    ] = None,
    robot: Annotated[
        str | None,
        Parameter(name="--robot", help="Robot ID or alias. Overrides RUA_ROBOT."),
    ] = None,
    status_only: Annotated[
        bool,
        Parameter(
            name="--status-only",
            help="Read arm state and available cameras without enabling torque.",
        ),
    ] = False,
    enable_only: Annotated[
        bool,
        Parameter(
            name="--enable-only",
            help="Enable motor torque so the arm holds pose, without running motion.",
        ),
    ] = False,
    x: Annotated[
        float,
        Parameter(name="--x", help="Target world X position in meters."),
    ] = 0.18,
    y: Annotated[
        float,
        Parameter(name="--y", help="Target world Y position in meters."),
    ] = 0.0,
    z: Annotated[
        float,
        Parameter(name="--z", help="Target world Z position in meters."),
    ] = 0.16,
    speed: Annotated[
        float,
        Parameter(
            name="--speed",
            help="Max joint speed in radians/second (keep low for first tests).",
        ),
    ] = 0.25,
    rehome: Annotated[
        bool,
        Parameter(
            name="--rehome",
            help="Return the arm to its saved rest pose after the demo.",
        ),
    ] = False,
    disable: Annotated[
        bool,
        Parameter(
            name="--disable",
            help="Return home and turn motor torque off when finished.",
        ),
    ] = False,
    record: Annotated[
        bool,
        Parameter(help="Record the robot session in MCAP format on the server."),
    ] = True,
) -> int | None:
    load_environment()

    async with RuaClient(
        server,
        robot=robot,
        bearer_token=os.environ.get("RUA_API_TOKEN"),
    ) as client:
        try:
            arm_name = await client.resolve_arm_name(arm)
        except ValueError as error:
            app.error_console.print(str(error), markup=False)
            return 2

        target_arm = client.arm(arm_name)
        initial_state = await target_arm.state()
        print_arm_state("initial", initial_state)

        cameras = await client.camera_names()
        print(f"Available cameras: {cameras or ['(none)']}")

        if status_only:
            return 0

        async with client.session(record=record):
            # 1. Activate (enable motor torque so the arm holds its current pose).
            current_state = await target_arm.state()
            if current_state.mode != ArmMode.holding:
                print(f"Enabling torque on arm '{arm_name}'...")
                enabled = await target_arm.enable()
                if not enabled.completed:
                    raise SystemExit(f"Could not enable arm '{arm_name}': {enabled}")
            print_arm_state("activated", await target_arm.state())

            if enable_only:
                if disable:
                    print("Returning home and disabling torque...")
                    disabled = await target_arm.disable()
                    if not disabled.completed:
                        raise SystemExit(f"Could not disable arm: {disabled}")
                    print_arm_state("disabled", await target_arm.state())
                return 0

            # 2. Preview the target pose before sending any motion job.
            target = WorldPositionMeters([x, y, z])
            print(f"Previewing target pose {[x, y, z]} m...")
            batch = await target_arm.preview_poses(
                [
                    PosePreviewCandidate(
                        id=str(uuid4()),
                        pose=PreviewPose(position=target),
                    )
                ]
            )
            [candidate] = batch.results
            answer = candidate.answer
            if isinstance(answer, PreviewRefused):
                raise SystemExit(f"Preview refused: {answer.reason}: {answer.detail}")

            match answer.projection.outcome:
                case ProjectedPoseOutcome(pose=pose, within_tolerance=True):
                    orientation = QuaternionOrientation(quaternion=pose.quaternion)
                case ProjectedPoseOutcome(reason=reason):
                    raise SystemExit(
                        f"Preview only found an approximate pose: {reason}"
                    )
                case UnavailableProjection(reason=reason):
                    raise SystemExit(f"Preview is unavailable: {reason}")

            # 3. Move gently to the previewed pose.
            print(f"Moving to {[x, y, z]} m at {speed} rad/s...")
            move_result = await target_arm.run_job(
                [
                    JobMove(
                        goal=JobPoseGoal(position=target, orientation=orientation),
                        max_joint_speed=JointSpeedRadiansPerSecond(speed),
                    )
                ],
                purpose="Move to the previewed activation pose",
            )
            if not isinstance(move_result.phase, JobRunCompleted):
                raise SystemExit(f"Move job did not complete: {move_result.phase}")

            # 4. Exercise the gripper (open -> gentle close -> open).
            print("Testing gripper (open -> partial close -> open)...")
            gripper_result = await target_arm.run_job(
                [
                    JobGripper(gripper_opening=1.0),
                    JobGripper(gripper_opening=0.35),
                    JobGripper(gripper_opening=1.0),
                ],
                purpose="Activation gripper wave check",
            )
            if not isinstance(gripper_result.phase, JobRunCompleted):
                raise SystemExit(
                    f"Gripper job did not complete: {gripper_result.phase}"
                )

            if rehome:
                print("Returning to rest pose...")
                rehome_result = await target_arm.run_job(
                    [JobRehome()],
                    purpose="Return arm to saved rest pose",
                )
                if not isinstance(rehome_result.phase, JobRunCompleted):
                    raise SystemExit(
                        f"Rehome job did not complete: {rehome_result.phase}"
                    )

            if disable:
                print("Returning home and disabling torque...")
                disabled = await target_arm.disable()
                if not disabled.completed:
                    raise SystemExit(f"Could not disable arm: {disabled}")

            print_arm_state("final", await target_arm.state())

    return 0


if __name__ == "__main__":
    app()
