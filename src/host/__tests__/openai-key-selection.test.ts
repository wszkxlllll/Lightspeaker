import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHostConfig } from "../config.js";

async function withKeySelector<T>(selector: string | undefined, action: () => Promise<T>): Promise<T> {
  const previous = process.env.LIGHTSPEAKER_OPENAI_KEY_NAME;
  if (selector === undefined) delete process.env.LIGHTSPEAKER_OPENAI_KEY_NAME;
  else process.env.LIGHTSPEAKER_OPENAI_KEY_NAME = selector;
  try {
    return await action();
  } finally {
    if (previous === undefined) delete process.env.LIGHTSPEAKER_OPENAI_KEY_NAME;
    else process.env.LIGHTSPEAKER_OPENAI_KEY_NAME = previous;
  }
}

test("OpenAI key selector chooses one numbered env key without changing default precedence", async () => {
  const root = await mkdtemp(join(tmpdir(), "lightspeaker-openai-key-selection-"));
  const envFile = join(root, "user.env");
  await writeFile(envFile, [
    "OPENAI_API_KEY=base-fixture-key",
    "OPENAI_API_KEY7=selected-fixture-key",
    "OPENAI_API_KEY9=other-fixture-key",
    "OPENAI_BASE_URL=https://api.example.invalid/v1",
  ].join("\n"), "utf8");

  const selected = await withKeySelector("OPENAI_API_KEY7", async () => loadHostConfig(["--env-file", envFile, "--data-dir", root], root));
  assert.equal(selected.apiKey, "selected-fixture-key");
  assert.equal(selected.baseUrl, "https://api.example.invalid/v1");

  const unchanged = await withKeySelector(undefined, async () => loadHostConfig(["--env-file", envFile, "--data-dir", root], root));
  assert.equal(unchanged.apiKey, "base-fixture-key");

  await assert.rejects(
    withKeySelector("OPENAI_API_KEY8", async () => loadHostConfig(["--env-file", envFile, "--data-dir", root], root)),
    /Selected OpenAI key OPENAI_API_KEY8 was not found or is empty/u,
  );
  await assert.rejects(
    withKeySelector("OPENAI_API_KEY_NAME=OPENAI_API_KEY7", async () => loadHostConfig(["--env-file", envFile, "--data-dir", root], root)),
    /LIGHTSPEAKER_OPENAI_KEY_NAME must be/u,
  );
  await assert.rejects(
    withKeySelector("OPENAI_API_KEY7", async () => loadHostConfig(["--data-dir", root], root)),
    /LIGHTSPEAKER_OPENAI_KEY_NAME requires --env-file/u,
  );
});
