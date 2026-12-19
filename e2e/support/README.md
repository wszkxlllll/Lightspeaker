# E2E process lifecycle

`lifecycle.mjs` is the shared teardown boundary for tests that create a real
Host or Edge. It deliberately has no force-kill fallback.

`controlled-responses.mjs` is the mock Responses boundary used by the slow
working-interruption run. It fixes the endpoint to `/responses`, lets the test
select only the required model/Qwen environment fields, and reduces child
output to phases and error codes rather than retaining raw logs or paths.

- Create a run-owned root with `createPrivateWorkspace()`. It is below the OS
  temporary directory and has a marker that makes cleanup refuse unrelated
  paths.
- Start a Host with `spawnOwnedHost(...)`. It includes a Node IPC channel;
  close it with `requestOwnedHostShutdown(child)`, which sends exactly
  `{ type: "lightspeaker.shutdown" }` and waits for exit.
- Start an independent Edge with `spawnOwnedEdge(...)`, passing the exact
  `--user-data-dir=<workspace child>` argument. Connect to the browser-level
  CDP socket from `waitForDevToolsActivePort(...).browserWebSocketUrl` and
  close it with `closeOwnedEdge(...)` (`Browser.close`, then process exit).
- A `ManagedBrowserHost` session can use `closeManagedBrowserSession(...)`.

If a graceful close cannot be proven, the helper reports the failure and keeps
the owned directory for recovery. It never targets an arbitrary port, profile,
or process. New E2E runners should use this module before adding another
teardown implementation.

The voice runners `formal-host-fake-media.mjs`, `formal-host-approval.mjs`,
`formal-phone-mail.mjs`, and `mobile-host-slow-controlled.mjs`, plus the formal
mail, public-phone, performance, and pairing review runners, use the helper.
The mail-lab supervisor still owns its Java/PHP service children. The
long-lived `mail-lab/portable-drill.mjs` cross-process `stop` command needs a
dedicated supervisor IPC handoff before it can replace its legacy ownership
stop path; it is intentionally not treated as a safe Host teardown here.
