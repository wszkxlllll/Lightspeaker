import { join } from "node:path";
import { SqliteStore } from "../store/sqlite.js";
import { asTaskId } from "../shared/ids.js";

/** Driver-free smoke entry used by the product launcher before Host integration exists. */
const dataDirectory = process.env.LIGHTSPEAKER_DATA_DIR ?? argumentValue("--data-dir") ?? join(process.cwd(), ".lightspeaker");
const taskId = asTaskId(process.env.LIGHTSPEAKER_TASK_ID ?? "standalone-core");
const store = new SqliteStore(join(dataDirectory, "state.sqlite"));

try {
  let state = store.getTaskState(taskId);
  if (!state) state = store.createTask(taskId, "core startup self-check").state;
  console.log(
    JSON.stringify({
      ready: true,
      driver: false,
      taskId: state.taskId,
      revision: state.revision,
      controlGeneration: state.controlGeneration,
      status: state.status,
      dataDirectory,
    }),
  );
} finally {
  store.close();
}

function argumentValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : undefined;
}
