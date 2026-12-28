import type { Octokit } from '@octokit/rest';
import type { DeployEvent, DeployState } from './deploy-events.js';

/**
 * A production deploy that never reached the server is started again on a new runner (software-factory#1040): the SSH
 * connection of the upload timed out, so nothing was changed on the target. Every other failure is only reported.
 * Nothing is counted or stored here: GitHub's `run_attempt` bounds the restarts and tells a handled attempt apart.
 */

/** From this attempt on a run is no longer restarted. */
export const deployRerunMaxAttempt = 4;

export interface DeployRun { repositoryId: number; workflowId: number; attempt: number; status: string; createdAt: string }
export interface DeployJob { runId: number; attempt: number; conclusion: string | null }
export interface DeployRunPort {
  repository: string;
  run(runId: number): Promise<DeployRun>;
  job(jobId: number): Promise<DeployJob>;
  jobLog(jobId: number): Promise<string>;
  /** True when a run of the same workflow created after this one is running, waiting or has run (skipped ones did not). */
  newerRun(runId: number, run: DeployRun): Promise<boolean>;
  rerunFailedJobs(runId: number): Promise<void>;
}

const escape = String.fromCharCode(27);
const connectTimeout = /^ssh: connect to host \S+ port \S+: Connection timed out$/;
/** True when the job log shows the upload ending because the SSH connection could not be established in time. */
export function uploadConnectTimedOut(log: string): boolean {
  const lines = log.replace(new RegExp(`${escape}\\[[0-9;]*m`, 'g'), '').split('\n')
    .map(line => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z /, '').trim());
  // The deploy prints ssh's own line and ends right after it with the upload error.
  return lines.some((line, i) => connectTimeout.test(line) && lines.slice(i + 1, i + 4).some(next => next.includes('Deployment upload failed (exit 255)')));
}

const jobLink = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d{1,15})\/job\/(\d{1,15})$/;
const runLink = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/(\d{1,15})(?:\/job\/\d{1,15})?$/;
/** A success of the environment after this failure, or a later failure of another run: that deploy is newer.
 * A later failure whose link names no run counts as another run. */
const supersededBy = (state: DeployState | null, e: DeployEvent, runId: number) => !!state && (
  state.succeededAt !== null && Date.parse(state.succeededAt) >= Date.parse(e.at) ||
  state.failures.some(f => Date.parse(f.at) > Date.parse(e.at) && Number(runLink.exec(f.url ?? '')?.[1]) !== runId));

export interface DeployRerunOptions {
  port(repositoryId: number): DeployRunPort | undefined;
  state(repositoryId: number, environment: string): Promise<DeployState | null>;
  log?: (line: string) => void;
}

/** Handles one failed deploy event. Never throws: a failure is logged without its text and the event stays reported. */
export function deployRerunner(options: DeployRerunOptions): (e: DeployEvent) => Promise<void> {
  return async e => {
    const log = options.log ?? console.log;
    const link = jobLink.exec(e.url ?? ''), port = options.port(e.repositoryId);
    if (!e.failed || !link || !port || link[1]!.toLowerCase() !== port.repository.toLowerCase()) return;
    const runId = Number(link[2]), jobId = Number(link[3]);
    try {
      const run = await port.run(runId);
      if (run.repositoryId !== e.repositoryId || run.status !== 'completed' || run.attempt >= deployRerunMaxAttempt) return;
      const job = await port.job(jobId);
      // A job of an earlier attempt was already handled: its run has been restarted since.
      if (job.runId !== runId || job.attempt !== run.attempt || job.conclusion !== 'failure') return;
      if (!uploadConnectTimedOut(await port.jobLog(jobId))) return;
      if (supersededBy(await options.state(e.repositoryId, e.environment), e, runId) || await port.newerRun(runId, run)) return;
      await port.rerunFailedJobs(runId);
      log(JSON.stringify({ event: 'factory-deploy-rerun', repositoryId: e.repositoryId, runId, attempt: run.attempt }));
    } catch {
      log(JSON.stringify({ event: 'factory-deploy-rerun-failed', repositoryId: e.repositoryId, runId }));
    }
  };
}

/** The GitHub side, with the repository's own client (`actions: write`). */
export function githubDeployRunPort(repository: string, api: Octokit): DeployRunPort {
  const [owner, repo] = repository.split('/') as [string, string];
  return {
    repository,
    run: async runId => {
      const { data } = await api.actions.getWorkflowRun({ owner, repo, run_id: runId });
      return { repositoryId: data.repository.id, workflowId: data.workflow_id, attempt: data.run_attempt ?? deployRerunMaxAttempt, status: data.status ?? '', createdAt: data.created_at };
    },
    job: async jobId => {
      const { data } = await api.actions.getJobForWorkflowRun({ owner, repo, job_id: jobId });
      return { runId: data.run_id, attempt: data.run_attempt ?? 0, conclusion: data.conclusion };
    },
    jobLog: async jobId => String((await api.actions.downloadJobLogsForWorkflowRun({ owner, repo, job_id: jobId })).data),
    newerRun: async (runId, run) => {
      const runs = await api.paginate(api.actions.listWorkflowRuns, { owner, repo, workflow_id: run.workflowId, created: `>=${run.createdAt}`, per_page: 100 });
      // Run ids grow with the time of creation.
      return runs.some(r => r.id > runId && r.conclusion !== 'skipped');
    },
    rerunFailedJobs: async runId => { await api.actions.reRunWorkflowFailedJobs({ owner, repo, run_id: runId }); },
  };
}
