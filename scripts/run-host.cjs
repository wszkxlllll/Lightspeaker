const { pathToFileURL } = require("node:url");
const { createServer } = require("node:net");

const [, , entry, ...args] = process.argv;
if (!entry) {
  console.error("Usage: node scripts/run-host.cjs <compiled-host-entry> [...args]");
  process.exit(2);
}

(async () => {
  const module = await import(pathToFileURL(entry).href);
  if (typeof module.main !== "function") throw new Error(`Host entry has no main(): ${entry}`);
  await module.main(args);
  await startControlServer();
})().catch((error) => {
  console.error(`Lightspeaker Host failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

async function startControlServer() {
  const pipe = process.env.LIGHTSPEAKER_HOST_CONTROL_PIPE;
  const controlId = process.env.LIGHTSPEAKER_HOST_CONTROL_ID;
  if (!pipe || !controlId) return;
  const server = createServer((socket) => {
    let body = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      body += chunk;
      if (body.length > 4096) {
        socket.destroy();
        return;
      }
      const lineEnd = body.indexOf("\n");
      if (lineEnd < 0) return;
      const line = body.slice(0, lineEnd).trim();
      let request;
      try { request = JSON.parse(line); } catch { socket.end("denied\n"); return; }
      if (request?.protocol !== "lightspeaker-host-control-v1" || request.controlId !== controlId || request.command !== "shutdown") {
        socket.end("denied\n");
        return;
      }
      socket.end("ok\n", () => {
        // The Host's own SIGTERM handler performs the real graceful shutdown
        // of runtime, browser sessions and listeners. No process tree kill.
        setImmediate(() => process.emit("SIGTERM"));
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipe, () => {
      server.off("error", reject);
      resolve();
    });
  });
}
