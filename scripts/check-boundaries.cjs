const { existsSync, readdirSync, readFileSync } = require("node:fs");
const { dirname, join, relative, resolve, sep } = require("node:path");

const root = join(__dirname, "..");

// These are module roots, not a substring blacklist.  A type-only Task
// contract remains legal at the Interaction edge; implementations do not.
const forbidden = {
  task: new Set(["agent", "browser", "execution", "host", "interaction", "phone", "provider", "review", "verify"]),
  store: new Set(["agent", "browser", "execution", "host", "interaction", "phone", "provider", "review", "verify"]),
  interaction: new Set(["agent", "execution", "task"]),
  review: new Set(["agent", "browser", "execution", "host", "interaction", "phone", "provider", "store", "task", "verify"]),
};

function walk(directory, extension = ".ts") {
  if (!existsSync(directory)) return [];
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(file, extension));
    else if (entry.isFile() && file.endsWith(extension)) files.push(file);
  }
  return files;
}

function localTarget(file, specifier, projectRoot) {
  if (!specifier.startsWith(".")) return undefined;
  const parts = relative(projectRoot, resolve(dirname(file), specifier)).split(sep);
  if (parts[0] === "src" && parts[1]) return { module: parts[1], path: parts.join("/") };
  if (parts[0] === "web") return { module: "web", path: parts.join("/") };
  return { module: "outside", path: parts.join("/") };
}

function imports(source) {
  // Remove comments but keep line breaks for readable diagnostics.
  const clean = source
    .replace(/\/\*[\s\S]*?\*\//g, (value) => value.replace(/[^\r\n]/g, " "))
    .replace(/\/\/[^\r\n]*/g, (value) => " ".repeat(value.length));
  const result = [];
  const pattern = /\b(?:from\s+|import\s*(?:\(\s*)?|require\s*\(\s*)["']([^"']+)["']/gu;
  for (const match of clean.matchAll(pattern)) {
    const line = clean.slice(0, match.index ?? 0).split(/\r?\n/u).length;
    const start = Math.max(clean.lastIndexOf("import", match.index), clean.lastIndexOf("export", match.index));
    result.push({
      specifier: match[1],
      line,
      typeOnly: /^import\s+type\b[\s\S]*$/u.test(clean.slice(start, match.index)),
    });
  }
  return result;
}

function isTaskTypeContract(target) {
  return target.path.replace(/\.(?:ts|js)$/u, "") === "src/task/types";
}

function isAgentContract(target) {
  return target.path.replace(/\.(?:ts|js)$/u, "") === "src/agent/contracts";
}

function addFailure(failures, file, line, message, projectRoot) {
  failures.push(`${relative(projectRoot, file).split(sep).join("/")}:${line}: ${message}`);
}

function scanSourceDirectory(moduleName, projectRoot, failures) {
  for (const file of walk(join(projectRoot, "src", moduleName))) {
    const source = readFileSync(file, "utf8");
    for (const edge of imports(source)) {
      const target = localTarget(file, edge.specifier, projectRoot);
      if (target === undefined) continue;
      if (target.module === "web") {
        const message = moduleName === "host" ? "Host must compose web assets without importing web code" : `${moduleName} cannot import web or UI implementation`;
        addFailure(failures, file, edge.line, `${message} (${edge.specifier})`, projectRoot);
        continue;
      }
      if (moduleName === "shared" && target.module !== "outside") {
        addFailure(failures, file, edge.line, `shared cannot import local module (${edge.specifier})`, projectRoot);
        continue;
      }
      if (!forbidden[moduleName]?.has(target.module)) continue;
      if (moduleName === "interaction" && edge.typeOnly && (isTaskTypeContract(target) || isAgentContract(target))) continue;
      const label = moduleName === "interaction" ? "Interaction cannot import implementation" : `${moduleName[0].toUpperCase()}${moduleName.slice(1)} cannot import upper-layer implementation`;
      addFailure(failures, file, edge.line, `${label} (${edge.specifier})`, projectRoot);
    }
  }
}

function checkBoundaries({ projectRoot, root: rootOverride } = {}) {
  const checkedRoot = projectRoot ?? rootOverride ?? root;
  const failures = [];
  for (const moduleName of ["task", "store", "shared", "interaction", "review", "host"]) scanSourceDirectory(moduleName, checkedRoot, failures);
  for (const file of walk(join(checkedRoot, "web"), ".js")) {
    const source = readFileSync(file, "utf8");
    for (const edge of imports(source)) {
      const target = localTarget(file, edge.specifier, checkedRoot);
      if (target !== undefined && target.module !== "web") addFailure(failures, file, edge.line, `web module must use only web-local imports (${edge.specifier})`, checkedRoot);
    }
  }
  return failures;
}

if (require.main === module) {
  const failures = checkBoundaries();
  if (failures.length) {
    console.error("[boundaries] FAIL");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log("[boundaries] OK: task/store stay below upper layers; interaction uses public contracts; web stays browser-local");
}

module.exports = { checkBoundaries, imports, localTarget, walk };
