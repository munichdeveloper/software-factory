# Slack notifications

Notifications belong to Software Factory, never to the execution Harness. They
are optional and disabled by default. Who delivers them, and with which token,
depends on `execution.engine`:

- **GitHub Actions:** configure one Slack bot connection using the target repository
  Actions secret `SLACK_BOT_TOKEN` and pass it to the SF Action as
  `slack-bot-token: ${{ secrets.SLACK_BOT_TOKEN }}`. It is supplied only to trusted
  manager/notify execution, never to Codex, repository code, or the planner.
- **Temporal:** the broker also delivers notifications, after each reconciliation,
  with its own bot token `SLACK_BOT_TOKEN` (see [Temporal runtime](temporal-runtime.md)).
  The Actions secret covers only the Actions path.

## Slack app setup

Create a Slack app, add **Bot Token Scope `chat:write`**, install it in the desired
workspace, and invite the bot to the destination channel. No User Token Scopes,
history access, or channel-listing scopes are needed. Store the Bot User OAuth
Token as the Actions secret (for the broker: as its `SLACK_BOT_TOKEN`), never in YAML. Prefer the channel ID from Slack's
channel details; a `#channel-name` is also accepted by configuration.

```yaml
notifications:
  slack:
    enabled: true
    channel: C0CGJKK3EKS
    maxPerRun: 20
    since: '2026-11-07T00:00:00Z' # Optional UTC cutoff; null includes earlier provable SF events.
    events:
      run_started: # Optional; leave it out to keep it off.
        enabled: true
        channel: null
      approval_required: # Optional; leave it out to keep it off.
        enabled: true
        channel: null
      risk_handover_required: # Optional; leave it out to keep it off.
        enabled: true
        channel: null
      grant_required: # Optional; leave it out to keep it off.
        enabled: true
        channel: null
      handover_required: # Optional; leave it out to keep it off.
        enabled: true
        channel: null
      validation_failed: # Optional; leave it out to keep it off. Posted by the broker.
        enabled: false
        channel: null
      start_refused: # Optional; leave it out to keep it off. Posted by the broker.
        enabled: true
        channel: null
      attention_required: # Optional; leave it out to keep it off. Posted by the broker.
        enabled: true
        channel: null
      issue_created:
        enabled: true
        channel: null # Optional override; null inherits the default channel.
      pr_merged:
        enabled: true
        channel: null
        actors: [] # Optional further restriction, e.g. ['github-actions[bot]'].
```

Each event can be enabled independently and routed to a different channel. Bot
authentication comes from the secret; arbitrary API endpoints and tokens in the
project config are deliberately unsupported. Unknown event names fail validation.
Changing notification settings does not invalidate task approvals or active worker
authorization. Existing installations continue with notifications disabled.

## What triggers a message

- `run_started`: a Factory run has started on a task. It counts as started once
  the Temporal runtime (or, for Actions dispatch, the workflow run) confirmed it
  with a trusted receipt on the task's Issue; an intent alone never notifies, since
  the start can still be refused. The message names the repository, the Issue
  number and title, and links the Issue. Each run is announced once: a retry or
  rework of the same task is a new run and is announced again. Starts older than
  24 hours are never announced, so turning the event on later does not replay
  history. Since Factory 0.11.1 the message also says why the run started, taken
  from the task's trusted journal only: the first run of the task, a further
  attempt ("Versuch 2 von 3") after the previous run failed, ended without a
  result, was blocked or refused by the runtime (with its fixed error code, never
  worker text), a new start that costs no attempt (failure before the agent
  started), or a new run for a changed task. A start announced more than ten
  minutes after it happened (the first pass after turning the event on, or after
  the broker was down) is marked "Nachmeldung" with how long ago it started.
  Leaving `run_started` out of the configuration keeps it off and leaves
  the configuration hash, and with it running executions, unchanged.
- `approval_required`: the risk gate of the AI-reviewed merge (`merge.risk` with
  `mode: enforce` and `aboveThreshold: approval`) found a PR's risk class above
  `autoMergeUpTo`, so the Factory does not merge it and waits for a person to
  comment `/harness approve <id>`. The broker records a trusted
  `merge_approval_required` event on the PR when it asks; the message names the
  repository, PR number and title, the risk class and threshold and the exact
  approval command, and links the PR. Each approval request is announced once; a
  new head, base or assessment asks again and is announced again. Requests for a
  head the PR no longer has, or for a closed PR, are not announced. Like
  `run_started`, leaving it out keeps it off and the configuration hash unchanged.
- `risk_handover_required`: the risk class is above `autoMergeUpTo` and `merge.risk.aboveThreshold`
  is `block` (critical always is), so the Factory never merges the PR and a person merges it
  themselves ("bitte selbst mergen"). The Manager writes a trusted `merge_risk_handover` event on the
  PR once per head and base; a new head or base is announced again, the same head is not.
  Like `approval_required` it carries the risk details below. Leaving it out keeps it off and the
  configuration hash unchanged.
- Risk details (`approval_required` and `risk_handover_required`): the message adds what the
  `merge_risk` record of the same head and base says: the class, the source (KI-Bewertung,
  konfigurierte Bereiche or eingebaute kritische Pfade), a size line (lines and files, and whether
  size decided the class), the reason (at most 1000 characters) and up to 5 factors
  (`factor: path – explanation`, each at most 300 characters). This text comes from the model and the
  PR content, so it is untrusted: it is sent as plain text with escaping, `parse: none` and no link
  names, and capped so the message stays within Slack's limits. Without a risk record the message
  carries the class and threshold only. Recommended channel for both events: `#factory-todo`
  (set `channel` per event; the default channel stays for the other events).
- `grant_required`: in a repository whose `harness:ready` label is a person's grant
  (every repository the SF Manager registered with the Temporal runtime), a task waits
  for nothing but that grant: the Manager's status comment on the Issue says
  "Waiting only for the grant". The message names the repository, the Issue number
  and title, links the Issue and says that an authorized person applies
  `harness:ready`. It is the same finding the status comment states, taken from the
  same reconciliation, so the two never disagree. Each wait is announced once: before
  the first run, and again only when a further attempt after a run waits for a new
  grant. A blocked task, a task with unresolved dependencies or one the runtime
  refused for another reason (for example `EXECUTOR_WRAPPER_RELEASE_MISMATCH`) is not
  waiting for the grant and is not announced. `since` does not apply: when the event
  is turned on, the tasks waiting at that moment are announced once (within
  `maxPerRun`). Leaving it out keeps it off and the configuration hash unchanged.
- `handover_required`: the independent merge review handed a Factory pull request over
  to a person, because it asked for changes while `execution.rework` is off, or because
  it deferred the decision (`defer`, with or without rework), or because its branch has
  merge conflicts the Factory does not resolve itself (rework off or attempts used up;
  see "Stale branches and merge conflicts" in merging/stale-branches-and-merge-conflicts.md), or because red checks or
  open review threads cannot be reworked, a required check is missing, or a `Depends on:` predecessor cannot be fulfilled
  (closed without merge, or a cycle). The broker records a
  trusted `merge_handover` event on the PR. Only a missing required check and such a predecessor label the PR
  `sf:needs-human`. In the other cases no label is set (an existing one is removed) and the PR goes to the ops agent
  (merge step `ops`). The message
  names the repository, PR number and title and what is needed, and links the PR. Each
  review is announced once; a hand-over for a head the PR no longer has, or for a closed
  PR, is not announced. A deferral only because base files of the AI review could not be delivered (`review-incomplete:`) carries `cause: review-incomplete` in the event. Commits that people with write access push to fix the findings
  are adopted (see `execution.rework` in the configuration reference). Leaving it out
  keeps it off and the configuration hash unchanged.
  Requires Factory 0.10.2 in the repository, since older releases reject the key.
- `validation_failed`, `start_refused`, `attention_required`: runtime events that the
  broker derives after each reconciliation and posts itself (see
  [failure events](failure-events.md)). `validation_failed` reports a failed
  independent validation. `start_refused` is posted only for refusals that hold for the
  whole repository, once per repository, code and day. `attention_required` reports that
  no automatic step is left. Its rule also carries other notices that need a person,
  among them the [provider hold](operations/provider-hold-every-account-is-used-up.md)
  (start and end), tasks held back for 30 minutes and questions of ops runs. Events
  older than 6 hours are stored but not posted; `since` does not apply. Each message is
  sent at most once and a lost one is not repeated.
- `issue_created`: a follow-up actually created by the SF bot, correlated with a
  mandatory trusted creation intent on the parent Issue. No notifications for
  plans, dry runs, denied actions, manually created Issues, or historical Issues
  without SF provenance. The intent is written before creation, independently of
  optional decision audit, so ambiguous creation can be recovered on later runs.
- `pr_merged`: a native GitHub merge of a PR produced by the SF coding publisher,
  correlated with its execution branch and trusted persisted result URL. GitHub
  must identify the merging actor as **Bot**; human merges never match, even if
  the PR was written by AI. `actors` can narrow that bot set. This does not enable
  PR merging. The optional dedicated AI-reviewed merge workflow is configured separately.

Messages contain the event, title, GitHub link, and actor (run starts and approval requests also the repository, approval
requests also the risk class, threshold and approval command); no issue body or LLM
transcript. Untrusted titles use Slack plain-text blocks with mention parsing and
link previews disabled.

The updated wrapper invokes `notify` for default-branch pushes, so ordinary
merge pushes are observed without invoking the planner or changing task state.
It shares manager concurrency. Normal manager runs also reconcile notifications,
including closed managed Issues, and immediately check after creating follow-ups.
GitHub may suppress pushes made with `GITHUB_TOKEN`; scheduled reconciliation is
the fallback. Deploy the updated wrapper when upgrading, not only the Action pin.
The manual workflow mode `notify` runs just notification reconciliation.
Use mode `check-slack` to validate the bot connection through Slack's `auth.test`
without posting a test message. This checks authentication, not channel membership
or successful message delivery, and requires no additional scopes.

## Delivery and recovery

Under `execution.engine: temporal` the broker delivers after each reconciliation with its
own `SLACK_BOT_TOKEN`; without the token an enabled notification is reported as missing
connection. The runtime events (`validation_failed`, `start_refused`,
`attention_required`) are sent at most once, without the journal receipts described below.

On the Actions path, notification jobs need both `issues: write` and `pull-requests: write`: adopted
PRs keep their receipts directly on the PR. With only PR read permission, GitHub
can reject PR comments with HTTP 403 despite issue write permission. Install the
updated wrapper as well as the Action pin.

Before contacting Slack, SF persists a trusted `notification_attempt`. If that
write fails, no Slack request is made. Confirmed sends store a trusted
`notification_sent` journal receipt on the source Issue or adopted PR.
Repeated runs skip the same repository/event/object/channel delivery, even
when decision audit is disabled. Changing a channel deliberately creates a new
delivery destination; use `since` to prevent unwanted historical delivery.

Slack failures are reported without provider bodies or credentials. They do not
undo or repeat successful repository actions. A definite Slack rejection (`ok:false`
or HTTP 429) records `notification_rejected`, allowing a later retry. Requests have a 10-second timeout and
are paced at least 1.1 seconds apart, with at most `maxPerRun` attempts; remaining
events are processed on later runs. There is no immediate transport retry after
an ambiguous timeout or HTTP error. Advisory, dry-run, global disable, and the
notification kill switch never send or write notification receipts.

Ambiguous timeouts, malformed responses and failed success-receipt writes leave
the attempt unresolved. Later runs report it and **do not resend automatically**.
This favors avoiding duplicates over automatic recovery of potentially lost
notifications; it is not an exactly-once cross-service transaction. All notification
invocations must share the wrapper's concurrency group (local runs require exclusive
operator access). To reconcile, an operator inspects Slack and records a trusted
`notification_sent` with the actual channel/timestamp when delivery is confirmed;
only after proving non-delivery may an operator record `notification_rejected` to
allow retry. Never blindly clear an unresolved attempt. Error reports distinguish
journal-write failure, definite rejection, ambiguous delivery and receipt-write
failure, exposing only safe HTTP status codes rather than provider bodies/secrets.

Slack API references: https://docs.slack.dev/reference/methods/chat.postMessage/
and https://docs.slack.dev/apis/web-api/rate-limits/.
