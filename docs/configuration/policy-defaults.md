## Policy defaults

| Action | Advisory | Supervised | Autonomous |
|---|---|---|---|
| `transition` | deny | allow | allow |
| `close_issue` | deny | allow with verified proof | allow with verified proof |
| `create_followup` | deny | approval | allow |
| `prioritize` | deny | allow | allow |
| `approve_task` | deny | approval | allow |
| `start_worker` | deny | approval | allow |
| `retry_worker` | deny | approval per attempt | allow within retry cap |
| `cancel_worker` | deny | allow for overdue and orphaned runs | allow for overdue and orphaned runs |
| `expand_scope` | deny | approval | deny |
| `merge_pr` | deny | deny (override approval/allow) | deny (override allow) |

Overrides replace defaults; technical constraints remain. Advisory and global
disable are absolute zero-mutation boundaries even with an allow override. Dry
run evaluates but never executes. `expand_scope` gates a follow-up explicitly
marked `expandsScope=true`; standalone scope changes are unsupported. PR merging
requires the separate opt-in AI review workflow documented in [merging](../merging/README.md).
`cancel_worker` covers overdue runs and orphaned runs (an active Temporal run whose issue is closed), the latter
even without a timeout.
`approve_task` marks a well-specified task ready; it never grants worker permission.
`create_followup` answers a finished attempt: it is allowed only when the task's
latest attempt reported `blocked` or `success`. The exception is a split
proposed by the planner for a task that has not run yet and without
`expandsScope`: a risk split (`merge.risk.enabled` with `mode: enforce`) or a
size split (unless `autonomy.splitTasks` is `false`, which denies every size
split). Otherwise a task that has not run, or whose run failed, is started or
retried itself, never copied. No follow-up is created while a pull request of the
task is open, or while a follow-up of the task (`Origin: #n`) is open, except for
further parts of a split proposed in the same run and for the remaining parts of
a size split that an earlier run began. Fields of another operation in a planner proposal
(for example `status` on `start_worker`) are dropped before the policy decides.

```yaml
autonomy:
  profile: autonomous
  overrides:
    create_followup: approval
    retry_worker: deny
    expand_scope: deny
```

Priority labels are `harness:priority-high`, `harness:priority-normal`,
`harness:priority-low`. `static` planning (`llm.provider`, the default; `mock` is
its former name and read as `static`) orders priority then issue number; OpenAI
may recommend a new priority or a necessary follow-up under the same policy.
