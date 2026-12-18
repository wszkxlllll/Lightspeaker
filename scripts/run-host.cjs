const { pathToFileURL } = require("node:url");

const [, , entry, ...args] = process.argv;
if (!entry) {
  console.error("Usage: node scripts/run-host.cjs <compiled-host-entry> [...args]");
  process.exit(2);
}

(async () => {
  const module = await import(pathToFileURL(entry).href);
  if (typeof module.main !== "function") throw new Error(`Host entry has no main(): ${entry}`);
  await module.main(args);
})().catch((error) => {
  console.error(`Lightspeaker Host failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
