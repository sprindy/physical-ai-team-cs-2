import { parseArgs } from "node:util";
import { address, send } from "./socket.ts";

try {
  const { values, positionals } = parseArgs({
    options: { live: { type: "boolean" } },
    allowPositionals: true,
  });
  if (!positionals.length) throw new Error('Usage: node src/send.ts [--live] "close then open"');
  const reply = await send(address(Boolean(values.live)), positionals.join(" "));
  console.log(JSON.stringify(reply));
  if (!reply.ok) process.exitCode = 1;
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
