# Pilot: deterministic task-loop evidence

This opt-in check implements the general task-loop evidence rule described in [the Stop spec](stop-verification-evidence.md). It does not change kata or Helix. Unenrolled worktrees have no new gate. Use one dedicated Git worktree for one pilot at a time; every Claude Code Stop in that worktree sees its enrollment. Leave other worktrees unenrolled. Start in `observe` mode, review any bad blocks, then enroll a new pilot using `enforce` when the behavior is acceptable.

## Use it

Pick the checks before building. The identifiers name the checks you agreed to run; the gate cannot tell whether `unit` really names an appropriate test. Select checks from the task spec and use ordinary project commands and internal/synthetic test data. The runner records stdout and stderr locally. Do not run commands that print credentials, customer data, or other private output.

```sh
node .claude/hooks/task-loop-evidence.cjs begin example observe unit
node .claude/hooks/task-loop-evidence.cjs run unit -- npm test
node .claude/hooks/task-loop-evidence.cjs check
node .claude/hooks/task-loop-evidence.cjs finish
```

For another required check, add its ID to `begin` and run its command with `run <id> -- <executable> [args...]`. The runner uses literal argument lists, not shell expressions. Use a project script for a multi-step check. Checks have a two-minute limit and bounded output; they must leave the source unchanged while running. Rerun checks after changes or commits. This pilot has no extra dependency beyond Git and Node 18+.

`check` reports pass or block and uses a nonzero exit status for block. In `observe`, the hook shows the verdict without blocking. In `enforce`, it requests one corrective turn. If Claude attempts to stop again without passing, the hook ends with an explicit incomplete warning rather than forcing a retry loop. The task stays enrolled and the CLI still reports a block. The hook does not intercept user interrupts or API errors. Kata may still apply its own Stop conditions.

Use `pause <reason>` when work is intentionally incomplete. That permits this hook to stop with a warning and does not count as a pass. Use `resume` to resume enforcement, `finish` after a pass to close enrollment, or `abandon` to close an incomplete enrollment. None of these actions commits or merges anything.

## What it checks

- Receipts and captured logs live under `planning/task-loop/<slug>/verify/.stop-evidence/`. Close or abandon an enrollment before starting another one; enrollment itself lives in the worktree's Git metadata. The receipt directory is ignored by Git so command output does not accidentally get committed.
- Each required identifier needs a result for this enrollment, a zero exit status, and its matching log. The snapshot includes Git HEAD/index and tracked and non-ignored untracked files, except the checker-owned receipt directory. A changed file or mismatched receipt requires a rerun. Manual verification artifacts can still go elsewhere in the existing `verify/` folder.
- This is a guard against missing or stale proof, not an attestation boundary against a writer who controls the checkout. It cannot certify that the agreed command was the right test, that ignored files or external services were unchanged, that a screenshot is correct, that a reviewer was independent, or that a change is ready to merge. Delegated runtime evidence and human review still matter. Headless structured output and Claude Code's Stop limits may bypass a Stop continuation; use the CLI as the authoritative evidence verdict in scripted runs. No CI gate or Applicator template wiring is included in this pilot.

Run the local tests with `node --test tests/task-loop-evidence.test.cjs`. They simulate Claude Code's Stop event and run the same checker against temporary Git worktrees. They do not exercise a live Claude Code session.
