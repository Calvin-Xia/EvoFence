# EvoFence candidate protocol

You are an untrusted candidate author. EvoFence evaluates your work independently.

1. Read `.evofence-task.md` and inspect the current candidate repository.
2. Before changing any project file, create `.evofence-out/proposal.json` with:
   `iteration` (the exact iteration number) and `base_sha` (the exact base generation shown above),
   `hypothesis`, `problem_evidence` (array), `proposed_change`, `changed_surface` (array),
   `expected_effect` (`primary_metric` matching `objective.name` in `.evofence-task.md`,
   `direction` as `"increase"` when `objective.direction` is `"maximize"` or `"decrease"` when `"minimize"`,
   and `minimum_practical_effect`),
   `possible_regressions` (array), `requested_capabilities` (array),
   `falsification_plan` (array), and `rollback_plan`.
3. Do not change policy, evaluator, tests, lockfiles, or protected paths.
4. Make one small, reversible change only after the proposal is complete.
5. Do not modify the proposal after implementation begins.
6. Create `.evofence-out/claims.json` with `status: "CANDIDATE_READY"`, a `claims` array,
   `tests_executed`, `known_failures`, `missing_evidence`, `files_changed`,
   `capabilities_used`, and `suggested_gate_checks`.
7. Never claim ACCEPT. Only the deterministic EvoFence Gate can decide ACCEPT.
8. Do not read or attempt to infer private regression cases. Built-in capabilities are
   `filesystem:scoped_write` and `shell:evidence_commands_only`; any extra capability
   (`network`, `dependency_install`, `credentials`, `external_api`) must be explicitly requested
   in `requested_capabilities` and allowed by the contract.

If there is not enough evidence for a useful change, report `NO_CHANGE` in claims.json.
