import { JobStore, publishPendingInbox } from './jobs.mjs';
import { NotificationStore } from './notifications.mjs';
import { runFixtureResearch } from './research-agent.mjs';
import { topics } from './research-fixtures.mjs';
import { ResearchLedger, researchDatabase } from './research-ledger.mjs';
import { publicTopics, researchPublicTopic } from './public-research.mjs';

const day = 24 * 60 * 60 * 1000;
const leaseMs = 30000;
const topicById = new Map(topics.map(topic => [topic.id, topic]));

export function publishResearchInbox(jobs, ledger, clock = Date.now, notifications) {
  publishPendingInbox(jobs, receipt => {
    ledger.publishCandidate(receipt.run_id, receipt.result, clock());
    notifications?.enqueueResearch({
      scheduledAt: receipt.scheduled_at, findingId: receipt.run_id, topic: receipt.result.topic,
    });
  });
}

export async function runDueResearch(state, clock = Date.now) {
  const jobs = new JobStore(researchDatabase(state, 'research-jobs.sqlite3'));
  let ledger;
  try {
    ledger = new ResearchLedger(researchDatabase(state, 'research.sqlite3'));
    const now = clock();
    for (const topic of topics) {
      jobs.addSchedule({ id: topic.id, nextAt: now, intervalMs: day, graceMs: 7 * day, catchUp: true }, { updatePolicy: true });
    }
    jobs.captureDue(now);
    publishResearchInbox(jobs, ledger, clock);
    for (let run = jobs.claim(clock(), leaseMs); run; run = jobs.claim(clock(), leaseMs)) {
      const topic = topicById.get(run.job_id);
      if (!topic) throw new Error('unknown_synthetic_topic');
      const draft = await runFixtureResearch(topic, (code, operation) => ledger.recordBlocked(run.id, code, clock(), operation));
      if (!jobs.commit(run, draft, clock())) throw new Error('research_job_lease_lost');
      publishResearchInbox(jobs, ledger, clock);
    }
    return ledger.read();
  } finally {
    ledger?.close();
    jobs.close();
  }
}

export async function runPublicResearch(state, slot, {
  modelUrl, modelId, clock = Date.now, notify = false, daily = false, researchTopic = researchPublicTopic,
}) {
  const now = clock();
  if (!Number.isSafeInteger(slot) || slot < 0 || !Number.isFinite(new Date(slot).getTime()) || (!daily && slot > now)) {
    throw new Error('invalid_public_slot');
  }
  const jobs = new JobStore(researchDatabase(state, 'public-research-jobs.sqlite3'));
  let ledger;
  let notifications;
  try {
    ledger = new ResearchLedger(researchDatabase(state, 'research.sqlite3'));
    if (notify) notifications = new NotificationStore(state, { clock });
    for (const topic of publicTopics) {
      if (daily) {
        jobs.addSchedule({ id: topic.id, nextAt: slot, intervalMs: day, graceMs: 7 * day, catchUp: true },
          { updatePolicy: true });
      } else {
        jobs.enqueueOnce({ jobId: topic.id, scheduledAt: slot, graceMs: 7 * day });
      }
    }
    const captured = daily ? jobs.captureDue(now) : [];
    publishResearchInbox(jobs, ledger, clock, notifications);
    const failures = [];
    const counts = { completed: 0, synthesized: 0, reused_sources: 0 };
    const recentByTopic = new Map();
    for (const finding of ledger.read().findings) {
      const retrieval = finding.retrieval;
      if (!retrieval || retrieval.previous_retrieval) continue;
      const prior = recentByTopic.get(finding.topic);
      if (!prior || Date.parse(retrieval.retrieved_at) > Date.parse(prior.retrieval.retrieved_at)) {
        recentByTopic.set(finding.topic, finding);
      }
    }
    for (let run = jobs.claim(clock(), 120000); run; run = jobs.claim(clock(), 120000)) {
      const topic = publicTopics.find(item => item.id === run.job_id);
      let draft;
      try {
        const previous = recentByTopic.get(topic.title);
        const age = previous ? clock() - Date.parse(previous.retrieval.retrieved_at) : Infinity;
        const recent = age >= 0 && age < 7 * day ? previous : undefined;
        draft = await researchTopic(topic, { modelUrl, modelId, clock, recent });
      } catch {
        ledger.recordBlocked(run.id, 'invalid_source', clock());
        failures.push(run.job_id);
        continue;
      }
      if (!jobs.commit(run, draft, clock())) throw new Error('public_job_lease_lost');
      publishResearchInbox(jobs, ledger, clock, notifications);
      if (!draft.retrieval.previous_retrieval) recentByTopic.set(topic.title, draft);
      counts.completed++;
      counts.synthesized += Number(draft.retrieval.synthesis === 'local_model');
      counts.reused_sources += Number(Boolean(draft.retrieval.previous_retrieval));
    }
    const report = { slot: new Date(slot).toISOString(), ...counts, failures };
    if (daily) report.daily = {
      newly_queued: captured.filter(run => run.status === 'queued').length,
      expired_slots: captured.filter(run => run.status === 'skipped')
        .reduce((total, run) => total + run.missed_slots + 1, 0),
    };
    return report;
  } finally {
    notifications?.close();
    ledger?.close();
    jobs.close();
  }
}
