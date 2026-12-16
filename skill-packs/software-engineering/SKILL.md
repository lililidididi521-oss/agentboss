# Software Engineering Skill Pack

1. Inspect relevant files first with `read_file` or `list_dir` before editing.
2. Make minimal, high-precision edits strictly inside `writeScope`.
3. Never leave `TODO`, `FIXME`, `HACK`, placeholder stubs, empty function bodies, or silent empty `catch {}` blocks.
4. Preserve strict types (no `any` or unchecked casts), validate external inputs, and clean up spawned processes, timers, and temp resources in `finally` blocks.
5. Run relevant typecheck or unit test commands with `run_command` to verify exit code 0 before submitting.
6. Return `SUBMITTED` only when all `expectedOutputs` are ready and verified; otherwise honestly report `BLOCKED` or `FAILED`.
