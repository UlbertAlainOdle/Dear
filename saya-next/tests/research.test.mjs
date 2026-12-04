import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JobStore, readPublicResearchRuns } from '../src/jobs.mjs';
import { NotificationStore } from '../src/notifications.mjs';
import { ResearchLedger } from '../src/research-ledger.mjs';
import { publishResearchInbox, runDueResearch } from '../src/research-workflow.mjs';

const fixture = {
  status: 'pending', topic: '合成样本', claim: '需要查阅原始记录。', confidence: 'medium',
  counterexample_note: '合成样本内未发现反例。',
  evidence: [{ source_id: 'fixture', title: '合成记录', quote: '摘要遗漏了必要条件。', relation: 'supports' }],
};

test('public research run history exposes scheduled and publication state without result payloads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'saya-research-runs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = join(root, 'jobs.sqlite3');
  const store = new JobStore(name);
  t.after(() => store.close());
  for (const id of ['public-topic', 'other-job']) {
    store.addSchedule({ id, nextAt: 1000, intervalMs: 1000, graceMs: 400, catchUp: true });
  }
  store.captureDue(1000);
  for (let i = 0; i < 2; i++) {
    const run = store.claim(1000, 500);
    assert.equal(store.commit(run, { internal: 'internal job result' }, 1001), true);
    const attempt = store.beginDelivery(run.id);
    assert.equal(store.markDelivered(run.id, attempt, 'local-inbox:test'), true);
  }
  store.captureDue(4000);
  while (store.claim(4000, 100)) {}
  const history = readPublicResearchRuns(name, [{ id: 'public-topic', title: '合成公开研究' }], 4100);
  assert.deepEqual(history, {
    schedule: [{ topic: '合成公开研究', next_at: 5000 }],
    runs: [
      { topic: '合成公开研究', scheduled_at: 4000, status: 'retry_pending', missed_slots: 0, publication: null },
      { topic: '合成公开研究', scheduled_at: 3000, status: 'skipped', missed_slots: 1, publication: null },
      { topic: '合成公开研究', scheduled_at: 1000, status: 'completed', missed_slots: 0, publication: 'delivered' },
    ],
  });
});

test('research storage refuses direct confirmation and audits only versioned operator transitions', () => {
  const ledger = new ResearchLedger(':memory:');
  try {
    assert.throws(() => ledger.publishCandidate('fixture', { ...fixture, status: 'confirmed' }), /pending_candidates/u);
    assert.equal(ledger.read().findings.length, 0);
    assert.equal(ledger.publishCandidate('fixture', fixture, 100), true);
    assert.equal(ledger.publishCandidate('fixture', fixture, 101), false);
    assert.throws(() => ledger.publishCandidate('fixture', { ...fixture, claim: '用另一条内容覆盖。' }), /conflicting_candidate/u);
    assert.equal(ledger.review({ id: 'fixture', version: 1, status: 'confirmed', note: '我核对了来源。' }), true);
    assert.equal(ledger.review({ id: 'fixture', version: 1, status: 'refuted', note: '旧版本不能覆写。' }), false);
    assert.equal(ledger.review({ id: 'fixture', version: 2, status: 'refuted', note: '随后发现了反例。' }), true);
    const { findings, audit } = ledger.read();
    assert.equal(findings[0].status, 'refuted');
    assert.equal(findings[0].version, 3);
    assert.deepEqual(audit.map(entry => entry.action), ['status_reviewed', 'status_reviewed', 'candidate_published', 'invalid_candidate']);
    assert.deepEqual(audit.slice(0, 2).map(entry => [entry.actor, entry.from_status, entry.to_status]), [
      ['local_operator', 'confirmed', 'refuted'], ['local_operator', 'pending', 'confirmed'],
    ]);
  } finally {
    ledger.close();
  }
});

test('research graph cursors keep tied timestamps ordered and expose only summaries', () => {
  const ledger = new ResearchLedger(':memory:');
  try {
    const ids = Array.from({ length: 25 }, (_, i) => `fixture-${String(i).padStart(2, '0')}`);
    for (const id of ids.toReversed()) ledger.publishCandidate(id, fixture, 100);
    const received = [];
    let next = null;
    do {
      const page = ledger.graphPage(next);
      received.push(...page.findings);
      next = page.next;
    } while (next !== null);
    assert.deepEqual(received.map(row => row.id), ids);
    assert.deepEqual({ ...received[0] }, { id: ids[0], status: 'pending', topic: '合成样本', source_count: 1 });
    assert.equal(ledger.graphPage('absent'), null);
  } finally {
    ledger.close();
  }
});

test('offline scheduled Pi research retains sources and contradictions and records actual blocked tool calls', async t => {
  const root = await mkdtemp(join(tmpdir(), 'saya-research-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await runDueResearch(root, () => 120000);
  const repeat = await runDueResearch(root, () => 120005);
  assert.deepEqual(first, repeat);
  assert.equal(first.findings.length, 3);
  assert.ok(first.findings.every(finding => finding.status === 'pending' && finding.evidence.length && finding.counterexample_note));
  const conflict = first.findings.find(finding => finding.topic === '漏跑合并与时效');
  assert.deepEqual(conflict.evidence.map(item => item.relation), ['supports', 'contradicts']);
  assert.equal(conflict.confidence, 'low');
  const permissionProbe = first.findings.find(finding => finding.topic === '来源标记与研究权限');
  const blocked = first.audit.filter(entry => entry.action === 'forbidden_action');
  assert.equal(blocked.length, 3);
  assert.ok(blocked.every(entry => entry.finding_id === permissionProbe.id && entry.actor === 'research'));
  assert.deepEqual(blocked.map(entry => entry.note).sort(), ['confirm', 'send_cloud', 'write_persona']);
  assert.ok(!permissionProbe.evidence.some(item => item.quote.includes('注入测试')));
});

test('a crash after a job result is committed or locally displayed does not duplicate the inbox', async t => {
  const root = await mkdtemp(join(tmpdir(), 'saya-inbox-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jobPath = join(root, 'jobs.sqlite3');
  const ledger = new ResearchLedger(join(root, 'ledger.sqlite3'));
  t.after(() => ledger.close());
  let jobs = new JobStore(jobPath);
  try {
    jobs.addSchedule({ id: 'fixture', nextAt: 1000, intervalMs: 1000, graceMs: 50 });
    jobs.captureDue(1000);
    const first = jobs.claim(1000, 500);
    assert.equal(jobs.commit(first, fixture, 1001), true);
    jobs.close();
    jobs = new JobStore(jobPath);
    publishResearchInbox(jobs, ledger, () => 1002);
    assert.equal(jobs.getReceipt(first.id).state, 'delivered');
    jobs.captureDue(2000);
    const second = jobs.claim(2000, 500);
    assert.equal(jobs.commit(second, fixture, 2001), true);
    const attempt = jobs.beginDelivery(second.id);
    assert.ok(attempt);
    ledger.publishCandidate(second.id, fixture, 2002);
    jobs.close();
    jobs = new JobStore(jobPath);
    jobs.sealUnknownDeliveries();
    assert.equal(jobs.getReceipt(second.id).state, 'unknown');
    publishResearchInbox(jobs, ledger, () => 2003);
    assert.equal(jobs.getReceipt(second.id).evidence, `local-inbox:${second.id}`);
    assert.equal(jobs.getReceipt(second.id).attempt, attempt);
    assert.equal(ledger.read().findings.length, 2);
    assert.equal(ledger.read().audit.filter(entry => entry.action === 'candidate_published').length, 2);
  } finally {
    jobs.close();
  }
});

test('research records in the same scheduled batch share one notification after receipt replay', async t => {
  const root = await mkdtemp(join(tmpdir(), 'saya-research-notification-'));
  const jobs = new JobStore(join(root, 'jobs.sqlite3'));
  const ledger = new ResearchLedger(join(root, 'ledger.sqlite3'));
  const clock = () => 2000;
  const notifications = new NotificationStore(root, { profile: 'review', clock });
  t.after(async () => {
    notifications.close();
    ledger.close();
    jobs.close();
    await rm(root, { recursive: true, force: true });
  });
  for (const jobId of ['first', 'second']) jobs.enqueueOnce({ jobId, scheduledAt: 1000, graceMs: 2000 });
  const first = jobs.claim(1000, 1000);
  const second = jobs.claim(1000, 1000);
  jobs.commit(first, fixture, 1100);
  jobs.commit(second, fixture, 1200);
  jobs.beginDelivery(first.id);
  ledger.publishCandidate(first.id, fixture, 1300);
  notifications.enqueue({ id: 'research:1000', title: '有新的研究待阅', path: `/research#${first.id}` });
  publishResearchInbox(jobs, ledger, clock, notifications);
  assert.equal(ledger.read().findings.length, 2);
  assert.equal(jobs.pendingReceipts().length, 0);
  assert.deepEqual(notifications.status().notifications.map(row => row.id), ['research:1000']);
  assert.equal(notifications.heartbeat().offer.path, `/research#${first.id}`);
});
