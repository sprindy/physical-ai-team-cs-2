// A stand-in for the RUA API with the same routes and payload shapes. It
// records every request so tests can check the load the client creates.
import { createServer } from "node:http";

export const ARM = "left-arm";
export const CAMERA = "wrist";

export const URDF = `<robot name="test">
  <joint name="tip" type="fixed"><parent link="a"/><child link="b"/></joint>
  <joint name="shoulder_pan" type="revolute"><limit effort="10" velocity="10" lower="-1.5707963" upper="1.5707963" /></joint>
  <joint name="elbow_flex" type="revolute"><limit effort="10" velocity="10" lower="0" upper="3.1415927" /></joint>
</robot>`;

export function createArm(overrides = {}) {
  return {
    arm: ARM,
    mode: "holding",
    fault: null,
    active_trip: null,
    recovery_issue: null,
    interlocks: [],
    active_command: null,
    last_command: null,
    controller: "ik",
    measured_joints: [0.5, 1],
    commanded_joints: [0.25, 1],
    measured_joint_velocities: [0.1, 0],
    measured_joint_efforts: [1.234, 0],
    gripper_opening: 0.5,
    sampled_unix_nano: "1000",
    tool: {
      position: [0.2, 0.1, 0.05],
      quaternion: [1, 0, 0, 0],
      orientation: { radians_from_down: 0, jaw_yaw_radians: 1.5707963 },
      model_points: [
        [0.04, 0, 0.06],
        [0.2, 0.1, 0.05],
      ],
    },
    ...overrides,
  };
}

export async function startFakeRobot() {
  const robot = {
    requests: [],
    cameraInFlight: 0,
    mostCamerasInFlight: 0,
    arm: createArm(),
    stateDelayMs: 0,
    statesInFlight: 0,
    mostStatesInFlight: 0,
    session: null, // replaces the normal answer
    freezeArm: false,
    freezeCamera: false,
    failing: new Map(), // path suffix -> [status, detail]
    acceptToken: () => true,
    record: {
      id: "robot-1",
      workspace_id: "private-workspace",
      alias: null,
      location_name: "bench",
      readiness: "ready",
      reservation: "available",
      can_control: true,
      arms: [{ id: "x", name: ARM, role: ARM, feedback_fresh: true }],
      cameras: [{ name: CAMERA, available: true }],
    },
  };
  let tick = 1_000;

  async function answer(request, response) {
    const path = request.url.replace("/v1/robots/robot-1", "");
    robot.requests.push({
      method: request.method,
      path,
      headers: request.headers,
    });
    const json = (value, status = 200) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(value));
    if (!robot.acceptToken(request.headers.authorization))
      return json({ detail: "no" }, 401);
    if (robot.failing.has(path)) {
      const [status, detail] = robot.failing.get(path);
      return json({ detail }, status);
    }
    if (path === "/v1/robots") return json([robot.record]);
    if (path === "") return json(robot.record);
    if (path === "/state") {
      robot.statesInFlight++;
      robot.mostStatesInFlight = Math.max(
        robot.mostStatesInFlight,
        robot.statesInFlight,
      );
      await new Promise((resolve) => setTimeout(resolve, robot.stateDelayMs));
      robot.statesInFlight--;
      if (!robot.freezeArm) robot.arm.sampled_unix_nano = String(++tick);
      return json({
        robot: "so101",
        description: "private description",
        joint_names: ["shoulder_pan", "elbow_flex"],
        max_joint_speed: 3.1415927,
        surface_guard: { surface_height_meters: 0, leeway_meters: 0.01 },
        arms: [robot.arm],
      });
    }
    if (path === "/controller") return json({ phase: "online" });
    if (path === "/recording/status") return json({ state: "idle" });
    if (path === "/job-runs/latest") return json(null);
    if (path === "/session")
      return json(robot.session ?? {
        id: "s",
        started_unix_nano: "1797737879475289350",
        phase: { state: "active" },
        clients: [
          { client: "ana@laptop", disconnected_unix_nano: null },
          { client: "ben@laptop", disconnected_unix_nano: "1" },
        ],
      });
    if (path === `/model/${ARM}/robot.urdf`) return response.end(URDF);
    if (path === `/cameras/${CAMERA}` || path === "/cameras/overhead") {
      robot.cameraInFlight++;
      robot.mostCamerasInFlight = Math.max(
        robot.mostCamerasInFlight,
        robot.cameraInFlight,
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      robot.cameraInFlight--;
      const stamp = robot.freezeCamera ? "frozen" : String(++tick);
      return response
        .writeHead(200, {
          "content-type": "image/jpeg",
          "x-captured-at-unix-ns": stamp,
        })
        .end(`jpeg ${stamp}`);
    }
    return json({ detail: "Not found" }, 404);
  }

  const server = createServer(answer);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  robot.url = `http://127.0.0.1:${server.address().port}`;
  robot.close = () => {
    server.close();
    server.closeAllConnections();
  };
  return robot;
}
