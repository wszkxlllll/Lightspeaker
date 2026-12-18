const { existsSync, readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..");
const forbidden = /(?:browser|execution|review|verify|agent|provider|interaction|phone|host)/i;
const failures = [];

function walk(directory) {
  if (!existsSync(directory)) return [];
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else if (entry.isFile() && path.endsWith(".ts")) files.push(path);
  }
  return files;
}

for (const moduleName of ["task", "store"]) {
  for (const file of walk(join(root, "src", moduleName))) {
    const source = readFileSync(file, "utf8");
    for (const line of source.split(/\r?\n/)) {
      const match = line.match(/from\s+["']([^"']+)["']/);
      if (match && forbidden.test(match[1])) failures.push(`${file}: ${match[1]}`);
    }
  }
}

for (const file of walk(join(root, "src", "shared"))) {
  const source = readFileSync(file, "utf8");
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/from\s+["']([^"']+)["']/);
    if (match && match[1].startsWith("..")) failures.push(`${file}: shared import ${match[1]}`);
  }
}

if (failures.length) {
  console.error("[boundaries] FAIL");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log("[boundaries] OK: task/store do not import driver or upper-layer modules; shared has no local imports");
