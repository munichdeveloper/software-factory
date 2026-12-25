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
| `cancel_worker` | deny | allow for overdue runs | allow for overdue runs |
| `expand_scope` | deny | approval | deny |
| `merge_pr` | deny | deny (override approval/allow) | deny (override allow) |

Overrides replace defaults; technical constraints remain. Advisory and global
disable are absolute zero-mutation boundaries even with an allow override. Dry
run evaluates but never executes. `expand_scope` gates a follow-up explicitly
marked `expandsScope=true`; standalone scope changes are unsupported. PR merging
requires the separate opt-in AI review workflow documented in [merging](../merging/README.md).
`approve_task` marks a well-specified task ready; it never grants worker permission.
`create_followup` answers a finished attempt: it is allowed only when the task's
latest attempt reported `blocked` or `success`, and not while a follow-up of the
task (`Origin: #n`) or a pull request of the task is still open, except for
further parts of a split proposed in the same run. A task that has not run, or whose run failed, is started or
retried itself, never copied. Fields of another operation in a planner proposal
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
