# Experience core wiring contract

`deriveExperienceFromReceipt` and `ExperienceCore.learn` consume a redacted success receipt. The adapter must provide:

- `authorizationSubject`, `backendId`, and explicit `sourceId` from the selected durable scope;
- normalized `intent.family` and `intent.facets` tokens, not the request text;
- equal current/evidence `revision` and `controlGeneration`;
- ordered `stages` from `ExperienceStageEvidence`: fixed-safe read actions only, `effect: "read"`, `status: "executed"`, `dispatched: true`, `verified: true`.

The core maps raw `observe`/`find`/`search`/`query`/`locate`/`scroll`/`click`/`open`/`navigate`/`readText`/`readback` names to `find`, `scroll`, `open`, and `read`. It rejects body-only observation, writes, unknown/failed/not-dispatched/unverified stages, and stale revision or control generation. A reusable trajectory must end in verified `read` and contain a specific phase, so `observe → scroll → click → observe` is distinct from plain body reading.

Intent matching hashes safe facets locally and ignores only broad tokens such as `public`, `read`, `lookup`, and `observe` for similarity. A same-source hit therefore still needs a discriminating shared feature; source/site identity alone or a generic `public-read` family cannot retrieve a method.

`clear()` is serialized with learning, closes the core gate, and replaces the method set with an empty disabled snapshot. Single-method removal keeps a content-free tombstone; removal/deactivation also invalidates in-flight retrieval generations. `setEnabled(true)` is an explicit re-enable; the Host management layer must persist the disabled switch across restart and avoid awaiting sidecar I/O in the Agent turn.

Full clear uses an empty snapshot plus the persisted disabled gate rather than one tombstone per method, so the bounded store can be explicitly re-enabled and learn new evidence after a restart. Single-method removal keeps its tombstone and never evicts unrelated entries for capacity.
