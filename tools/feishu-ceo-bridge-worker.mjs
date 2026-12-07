import { once } from "node:events";
import { createServer } from "node:net";
import { main } from "./feishu-ceo-bridge.mjs";

const [, , configPath] = process.argv;
const token = process.env.HA_FEISHU_BRIDGE_TOKEN;
delete process.env.HA_FEISHU_BRIDGE_TOKEN;
if (!configPath || !token || !process.send) throw new Error("Missing managed Feishu bridge launch parameters.");

process.once("disconnect", () => process.exit(1));
process.once("message", (message) => {
  if (message !== "persisted") process.exit(1);
  process.removeAllListeners("disconnect");
  process.disconnect();
});

const server = createServer((socket) => {
  let request = "";
  socket.setTimeout(3_000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  socket.setEncoding("utf8").on("data", (chunk) => {
    request += chunk;
    if (request === token + "status") {
      socket.end("OK");
    } else if (request === token + "stop") {
      socket.write("OK", () => process.exit(0));
    } else if (!(token + "status").startsWith(request) && !(token + "stop").startsWith(request)) {
      socket.destroy();
    }
  });
});

try {
  await main(["--config", configPath], {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.send(server.address().port);
} catch (error) {
  console.error(`[feishu-ceo-bridge] Startup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
