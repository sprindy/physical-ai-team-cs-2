// The arm, opened by the dashboard itself. This runs the team's controller
// (../../controller) inside the dashboard, so the page can use the arm without
// a second terminal or a key to copy. It signs in with the saved RUA login, as
// the rua CLI does. RUA still plans, checks and runs every move.
import { randomBytes } from "node:crypto";

// The controller is TypeScript, which Node.js 24 runs as it is.
const source = (name) => import(new URL(`../../controller/src/${name}.ts`, import.meta.url));

/**
 * Connects to `robot` without turning anything on. The returned keys are known
 * to this process only, and the controller's API listens on this computer only.
 */
export async function openArm({ robot, arm, log = () => {} }) {
  const [{ createApi }, { openLive }, { Controller }, { startupLimits }, socket] =
    await Promise.all(["http", "cloud", "controller", "motion", "socket"].map(source));
  const key = () => randomBytes(18).toString("base64url");
  const keys = { control: key(), operator: key() };
  const limits = startupLimits();
  const api = createApi({ mode: "live", keys, log });
  const port = await api.listen(0);
  try {
    const cloud = await openLive(robot, arm, limits, log);
    const controller = new Controller(limits, cloud.arm);
    api.attach(controller);
    // The Commands tab reaches the controller through its socket.
    let stopSharing = () => {};
    try {
      stopSharing = await socket.listen(socket.address(true), (command, expires) =>
        controller.command(command, { expires }),
      );
    } catch {
      log(
        `Another controller holds ${socket.address(true)}, so the Commands tab can't reach this arm. End that process and start the dashboard again.`,
      );
    }
    return {
      name: cloud.name,
      url: `http://127.0.0.1:${port}`,
      keys,
      /** Whether the motors may still be on. */
      isPowered: () => cloud.arm.power !== "off",
      /** Stops a move of ours and leaves the robot. It doesn't turn the motors off. */
      async close() {
        stopSharing();
        api.close();
        await cloud.arm.close();
      },
    };
  } catch (error) {
    api.close();
    throw error;
  }
}
