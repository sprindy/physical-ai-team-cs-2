"""Minimal OpenAI Robot-Use Agent (RUA) loop for the SO-101 arm.

Connects to a Hebbian RUA server (Cloud or local), activates the arm, observes
joint state + camera feeds, and lets an OpenAI Responses model invoke RUA robot
tools until the task finishes.
"""

from __future__ import annotations

import json
import os
import sys
from typing import Annotated
from uuid import uuid4

from cyclopts import App, Parameter
from openai import AsyncOpenAI
from openai.types.responses import ResponseInputItemParam

from hebbian_rua import (
    RobotTools,
    RuaClient,
    TaskOutcome,
    agent_task,
    filter_job_actions,
)
from hebbian_rua.client.contract.server_api import ArmMode
from hebbian_rua.client.environment import load_environment
from hebbian_rua.client.llm.openai import OpenAIRobotTools

DEFAULT_MODEL = "gpt-6.3-astra"

app = App(
    help="Run a conversational OpenAI Robot-Use Agent on the SO-101 arm.",
    version_flags=(),
)


@app.default
async def main(
    task: str = "Describe what you see and report the current arm pose. Keep the arm still.",
    /,
    *,
    model: Annotated[
        str,
        Parameter(name="--model", help="OpenAI model ID for Responses API."),
    ] = DEFAULT_MODEL,
    arm: Annotated[
        str | None,
        Parameter(name="--arm", help="Arm name. Defaults to the server's sole arm."),
    ] = None,
    camera: Annotated[
        tuple[str, ...],
        Parameter(
            name="--camera",
            help="Camera name to include in observations (repeatable).",
            negative=False,
        ),
    ] = (),
    server: Annotated[
        str | None,
        Parameter(name="--server", help="RUA API URL. Overrides RUA_API_URL."),
    ] = None,
    robot: Annotated[
        str | None,
        Parameter(name="--robot", help="Robot ID or alias. Overrides RUA_ROBOT."),
    ] = None,
    max_turns: Annotated[
        int,
        Parameter(name="--max-turns", help="Maximum agent turns before stopping."),
    ] = 10,
    record: Annotated[
        bool,
        Parameter(help="Record the robot session in MCAP format on the server."),
    ] = True,
) -> int | None:
    load_environment()
    if not os.environ.get("OPENAI_API_KEY"):
        app.error_console.print("Set OPENAI_API_KEY in your environment or .env first.")
        return 2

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

        cameras = list(camera) or await client.camera_names()
        print(f"Using arm='{arm_name}', cameras={cameras}, model='{model}'")

        async with (
            client.session(record=record),
            agent_task(
                client,
                task,
                report_error=lambda msg: print(msg, file=sys.stderr),
            ) as lifecycle,
        ):
            target_arm = client.arm(arm_name)
            if (await target_arm.state()).mode != ArmMode.holding:
                enabled = await target_arm.enable()
                if not enabled.completed:
                    raise SystemExit(f"Could not enable arm '{arm_name}': {enabled}")

            robot_interface = lifecycle.robot_tools(
                RobotTools(client, arm_name, optional_cameras=cameras).map_tools(
                    filter_job_actions(lambda action: action != "joints")
                )
            )
            adapter = OpenAIRobotTools(robot_interface)
            instructions = (
                "You are controlling an SO-101 robot arm in a supervised workspace "
                "using Hebbian RUA tools. In the standard world frame, +X is forward, "
                "+Y is left, and +Z is up. Preview uncertain poses before moving, keep "
                "motions slow and safe, and stop once the task is complete. "
                "Robot context: " + json.dumps(await robot_interface.context())
            )

            prompt_cache_key = f"team-cs-2-{uuid4()}"
            previous_response_id: str | None = None
            pending_input: list[ResponseInputItemParam] = [
                {"role": "user", "content": task}
            ]

            async with AsyncOpenAI() as openai_client:
                for turn_idx in range(1, max_turns + 1):
                    observation = await adapter.observe(wait_for_recovery=True)
                    pending_input.append(observation.message)

                    response = await openai_client.responses.create(
                        model=model,
                        instructions=instructions,
                        tools=adapter.tools,
                        input=pending_input,
                        previous_response_id=previous_response_id,
                        context_management=[{"type": "compaction"}],
                        store=True,
                        prompt_cache_key=prompt_cache_key,
                    )
                    previous_response_id = response.id

                    turn = await adapter.execute(
                        response,
                        expected_revisions=observation.revisions,
                        include_model_output=False,
                    )
                    print(f"--- Turn {turn_idx}: {len(turn.results)} tool call(s) ---")
                    for result in turn.results:
                        print(f"  [{result.call.name}] {result.text}")

                    if turn.should_stop or not turn.results:
                        if response.output_text:
                            print("\nAgent:", response.output_text)
                        lifecycle.outcome = (
                            TaskOutcome.failed
                            if turn.should_stop
                            else TaskOutcome.succeeded
                        )
                        lifecycle.detail = response.output_text or "Completed"
                        break

                    pending_input = list(turn.messages)

    return 0


if __name__ == "__main__":
    app()
