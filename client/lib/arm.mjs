// The arm, opened by the dashboard itself. This runs the team's controller
// (../../controller) inside the dashboard, so the page can use the arm without
// a second terminal or a key to copy. It signs in with the saved RUA login, as
// the rua CLI does. RUA still plans, checks and runs every move.
import { randomBytes } from "node:crypto";

// The controller is TypeScript, which Node.js 24 runs as it is.
const source = (name) => import(new URL(`../../controller/src/${name}.ts`, import.meta.url));

const USUAL_PORT = 8796; // Where the task terminal looks for the controller.

/**
 * Connects to `robot` without turning anything on. The controller's API listens
 * on this computer only. Its control key is `controlKey`, or a new one. The
 * task terminal needs that key and the port to teach the arm, so both are
 * returned. The key that switches the motors stays in this process.
 */
export async function openArm({ robot, arm, controlKey = "", log = () => {} }) {
  const [{ createApi }, { openLive }, { Controller }, { startupLimits }, socket] =
    await Promise.all(["http", "cloud", "controller", "motion", "socket"].map(source));
  if (controlKey && controlKey.length < 16)
    throw new Error("CONTROLLER_KEY needs at least 16 characters.");
  const key = () => randomBytes(18).toString("base64url");
  const keys = { control: controlKey || key(), operator: key() };
  const limits = startupLimits();
  let api = createApi({ mode: "live", keys, log });
  // Another controller may have the usual port. Any free one will do then.
  const port = await api.listen(USUAL_PORT).catch(() => {
    api = createApi({ mode: "live", keys, log });
    return api.listen(0);
  });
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
      isUsualPort: port === USUAL_PORT,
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
