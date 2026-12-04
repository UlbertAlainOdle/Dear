import assert from 'node:assert/strict';
import { execFile as run } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { collect, request, testLab } from '../tests/lab.mjs';
import { ApprovalLedger } from '../src/approval-ledger.mjs';
import { JobStore } from '../src/jobs.mjs';
import { MemoryMaintenance } from '../src/memory-maintenance.mjs';
import { NotificationStore, unreadResearch } from '../src/notifications.mjs';
import { PersonaVersions } from '../src/persona-versions.mjs';
import { ResearchLedger } from '../src/research-ledger.mjs';
import { publishResearchInbox } from '../src/research-workflow.mjs';
import { SkillRegistry } from '../src/skill-registry.mjs';
import { TurnStore } from '../src/store.mjs';

const execFile = promisify(run);
const scripts = fileURLToPath(new URL('.', import.meta.url));
const research = `${scripts}research-lab.sh`;
const restic = process.env.SAYA_LAB_RESTIC ?? fileURLToPath(new URL('../../.saya-tools/restic', import.meta.url));
const labOptions = { SAYA_LAB_MEMORY_MAINTENANCE: '1', SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'context', SAYA_LAB_GRAPH: '1' };
const ajv = new Ajv();
const schema = async name => ajv.compile(JSON.parse(await readFile(new URL(`../contracts/schemas/${name}.json`, import.meta.url))));
const [validateEvent, validateSource] = await Promise.all([schema('event'), schema('memory')]);
const original = await testLab('stub', 24, labOptions);
const restored = await testLab('stub', 24, labOptions);
const question = '还记得测试茶杯叫什么吗？';
const ask = async (base, session, commit) => {
  const { body, status } = await request(base, '/api/turns', { session_id: session.id, commit_id: commit, content: question });
  assert.equal(status, 202);
  const stream = await collect(base, body.turn_id);
  return { turn: body.turn_id, stream,
    source: stream.find(event => event.type === 'memory.sources').public_payload.source_refs[0] };
};

try {
  const base = await original.start();
  const { body: session } = await request(base, '/api/sessions', { project_id: 'tea' });
  const old = await ask(base, session, 'backup-before');
  const { body: preview } = await request(base, `/api/sessions/${session.id}/revision-preview`, {
    memory_id: old.source.memory_id, version: old.source.version, content: '测试茶杯叫云杉杯。',
  });
  const confirmation = { confirmation_token: preview.confirmation_token };
  assert.equal((await request(base, `/api/sessions/${session.id}/revision-confirm`, confirmation)).body.status, 'applied');
  const revised = await ask(base, session, 'backup-after');
  const { body: preferencesSession } = await request(base, '/api/sessions', { project_id: null });
  const talk = async (origin, id, content, chat = preferencesSession) => {
    const { body, status } = await request(origin, '/api/turns', {
      session_id: chat.id, commit_id: id, content,
    });
    assert.equal(status, 202);
    return (await collect(origin, body.turn_id)).map(event => event.public_payload.delta ?? '').join('');
  };
  await talk(base, 'backup-settings-preview', '把温度调到0.3');
  assert.match(await talk(base, 'backup-settings-confirm', '确认设置'), /采样温度 0.3/u);
  const { body: lamp } = await request(base, '/api/sessions', { project_id: 'lamp' });
  const maintenancePath = `/api/sessions/${lamp.id}/memory-maintenance`;
  assert.match(await talk(base, 'backup-anchor-question', '周末提醒的默认方式是什么？', lamp), /从哪天起算/u);
  assert.match(await talk(base, 'backup-anchor-answer', '从2026年12月1日开始', lamp), /记入审计/u);
  const turns = new TurnStore(join(original.root, 'lab', 'state', 'turns.sqlite3'));
  try {
    new MemoryMaintenance(turns).recordEvaluation('synthetic-backup', [
      { case: 'backup-missed-relative-start', expected: ['review'], actual: [] },
    ]);
  } finally {
    turns.close();
  }
  const { body: maintenanceBefore } = await request(base, maintenancePath);
  assert.equal(maintenanceBefore.unanswered_reviews, 0);
  assert.equal(maintenanceBefore.evaluation_disagreements.length, 1);
  assert.ok(maintenanceBefore.audit.some(entry => entry.action === 'clarified_start_date'));
  const researchEnv = { ...process.env, SAYA_LAB_DIR: join(original.root, 'lab'), SAYA_LAB_NODE: process.execPath };
  await execFile(research, ['run'], { env: researchEnv });
  const { body: initialLedger } = await request(base, '/api/research');
  assert.equal(initialLedger.findings.length, 3);
  const firstFinding = initialLedger.findings[0];
  await execFile(research, ['review', firstFinding.id, String(firstFinding.version), 'confirmed', '合成存档复验。'], { env: researchEnv });
  const { body: reviewed } = await request(base, '/api/research');
  assert.equal(reviewed.findings.find(item => item.id === firstFinding.id).status, 'confirmed');
  const graphPath = `/api/research/graph?${new URLSearchParams({ topic: firstFinding.topic })}`;
  const findingPath = `/api/research/finding?${new URLSearchParams({ id: firstFinding.id, audit: '1' })}`;
  const { body: graphBefore, status: graphStatus } = await request(base, graphPath);
  assert.equal(graphStatus, 200);
  assert.equal(graphBefore.findings.find(row => row.id === firstFinding.id).status, 'confirmed');
  const { body: findingBefore, status: findingStatus } = await request(base, findingPath);
  assert.equal(findingStatus, 200);
  assert.ok(findingBefore.evidence.length > 0);
  assert.ok(findingBefore.audit.some(row => row.action === 'status_reviewed' && row.finding_id === firstFinding.id));
  const publicJobFile = 'public-research-jobs.sqlite3';
  const originalState = join(original.root, 'lab', 'state');
  const publicJobs = new JobStore(join(originalState, publicJobFile));
  const partialSlot = 25;
  const partialDraft = {
    status: 'pending', topic: '合成研究送达恢复', claim: '恢复后应回读已经写入的候选。', confidence: 'low',
    counterexample_note: '这是独立恢复夹具。',
    evidence: [{ source_id: 'restore-fixture', title: '合成来源', quote: '合成摘要。', relation: 'supports' }],
  };
  let publicRunId;
  let recurringRunId;
  let partialRunId;
  let deliveryAttempt;
  let futureRunId;
  try {
    publicJobs.enqueueOnce({ jobId: 'synthetic-public-backup', scheduledAt: 10, graceMs: 100 });
    const run = publicJobs.claim(10, 50);
    publicRunId = run.id;
    assert.equal(publicJobs.commit(run, { synthetic: true }, 11), true);
    const attempt = publicJobs.beginDelivery(publicRunId);
    assert.equal(publicJobs.markDelivered(publicRunId, attempt, 'local-inbox:verified-fixture'), true);
    publicJobs.addSchedule({ id: 'synthetic-public-backup', nextAt: 10, intervalMs: 10, graceMs: 100, catchUp: true },
      { updatePolicy: true });
    assert.deepEqual(publicJobs.captureDue(10), []);
    const [recurring] = publicJobs.captureDue(20);
    recurringRunId = recurring.id;
    const claimed = publicJobs.claim(20, 50);
    assert.equal(claimed.id, recurringRunId);
    assert.equal(publicJobs.commit(claimed, { synthetic: true }, 21), true);
    assert.equal(publicJobs.markDelivered(recurringRunId, publicJobs.beginDelivery(recurringRunId), 'local-inbox:daily-fixture'), true);
    publicJobs.enqueueOnce({ jobId: 'partial-delivery', scheduledAt: partialSlot, graceMs: 100 });
    const partial = publicJobs.claim(partialSlot, 25);
    partialRunId = partial.id;
    assert.equal(publicJobs.commit(partial, partialDraft, partialSlot + 1), true);
    deliveryAttempt = publicJobs.beginDelivery(partialRunId);
    assert.ok(deliveryAttempt);
    publicJobs.enqueueOnce({ jobId: 'future-restore', scheduledAt: 60, graceMs: 100 });
    futureRunId = publicJobs.db.prepare('SELECT id FROM runs WHERE job_id=?').get('future-restore').id;
    assert.equal(publicJobs.claim(50, 10), null);
  } finally {
    publicJobs.close();
  }
  const originalLedger = new ResearchLedger(join(originalState, 'research.sqlite3'));
  try {
    assert.equal(originalLedger.publishCandidate(partialRunId, partialDraft, partialSlot + 2), true);
  } finally {
    originalLedger.close();
  }
  const reviewedWithPartial = (await request(base, '/api/research')).body;
  const partialFinding = reviewedWithPartial.findings.find(row => row.topic === partialDraft.topic);
  const notifications = new NotificationStore(originalState, { profile: 'review' });
  const previouslyRead = initialLedger.findings.slice(0, 2).map(({ id, topic }) => ({ id, topic }));
  let mockReceipt;
  try {
    for (const { id, topic } of previouslyRead) {
      notifications.enqueueResearch({ scheduledAt: 10, findingId: id, topic });
    }
    const [groupedNotice] = unreadResearch(originalState);
    assert.deepEqual(groupedNotice.findings, previouslyRead);
    assert.equal(notifications.markResearchRead('research:10', groupedNotice.revision), true);
    notifications.tick();
    [mockReceipt] = notifications.status().notifications;
    assert.equal(mockReceipt.stage, 'qq_mock');
  } finally {
    notifications.close();
  }
  const personas = new PersonaVersions(join(original.root, 'lab', 'state', 'persona.sqlite3'));
  let personaHistory;
  try {
    const loadPersona = async name => JSON.parse(await readFile(new URL('../evals/persona-version-' + name + '.json', import.meta.url), 'utf8'));
    const a = personas.save(await loadPersona('a'), '合成基线');
    personas.activate(a.id, '启用基线');
    const b = personas.save(await loadPersona('b'), '合成改版');
    personas.activate(b.id, '启用改版');
    personas.activate(a.id, '回滚基线');
    personaHistory = personas.history();
  } finally {
    personas.close();
  }
  const supervisionFile = 'supervision.sqlite3';
  const approvalDb = new DatabaseSync(join(originalState, supervisionFile));
  const approvals = new ApprovalLedger(approvalDb);
  const skills = new SkillRegistry(approvalDb, approvals);
  const researchPath = join(originalState, 'research.sqlite3');
  const expiry = Date.now() + 60_000;
  const markApproved = proposal => assert.equal(approvals.review({ ...proposal, decision: 'approved' }), true);
  const fixture = { kind: 'code_change', workspace: 'restore-test', base: 'a'.repeat(40),
    diff: '+恢复后须重新审批', reason: '合成恢复验收', expires_at: expiry };
  let skill;
  let outstanding;
  try {
    skill = skills.propose({ name: 'restore-test', finding: firstFinding.id, tools: ['read_confirmed_finding'] },
      researchPath, '合成恢复验收', expiry);
    markApproved(skill);
    assert.equal(skills.apply(skill.id, researchPath), true);
    const pending = approvals.request(fixture);
    const approved = approvals.request(fixture);
    const claimed = approvals.request(fixture);
    markApproved(approved);
    markApproved(claimed);
    assert.equal(approvals.claim(claimed.id, fixture), true);
    outstanding = [[pending, 'expired'], [approved, 'expired'], [claimed, 'failed']];
  } finally {
    approvals.close();
  }
  const snapshot = join(original.root, 'snapshot');
  const snapshotArgs = [join(original.root, 'lab'), snapshot];
  await assert.rejects(execFile(`${scripts}snapshot-lab.sh`, snapshotArgs), error => error.code === 1);
  await original.stop();
  const started = performance.now();
  const { stdout: snapshotLog } = await execFile(`${scripts}snapshot-lab.sh`, snapshotArgs);
  const passwordPath = join(original.root, 'restic-password');
  await writeFile(passwordPath, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  const env = { ...process.env, RESTIC_REPOSITORY: join(original.root, 'restic-repository'),
    RESTIC_PASSWORD_FILE: passwordPath, RESTIC_CACHE_DIR: join(original.root, 'cache') };
  const resticRun = (...args) => execFile(restic, args, { env });
  await resticRun('init');
  await resticRun('backup', snapshot);
  await resticRun('check', '--read-data');
  const unpacked = join(restored.root, 'recovered');
  const recoveryStart = performance.now();
  await resticRun('restore', 'latest', '--target', unpacked);
  const restoredPayload = join(unpacked, snapshot.replace(/^\//u, ''));
  const manifest = JSON.parse(await readFile(join(restoredPayload, 'manifest.json'), 'utf8'));
  await execFile('python3', [`${scripts}restore-lab-state.py`, restoredPayload, join(restored.root, 'lab')]);
  const recoveredBase = await restored.start();
  const recoveredState = join(restored.root, 'lab', 'state');
  const recoveredDb = new DatabaseSync(join(recoveredState, supervisionFile));
  const recoveredApprovals = new ApprovalLedger(recoveredDb);
  try {
    const recoveredSkills = new SkillRegistry(recoveredDb, recoveredApprovals);
    assert.equal(recoveredSkills.run('restore-test', join(recoveredState, 'research.sqlite3')).id, firstFinding.id);
    assert.equal(recoveredApprovals.inspect(skill.id).approval.state, 'applied');
    for (const [proposal, state] of outstanding) {
      const { approval, events } = recoveredApprovals.inspect(proposal.id);
      assert.equal(approval.state, state);
      assert.equal(events.at(-1).note, 'snapshot_restored');
      assert.equal(recoveredApprovals.claim(proposal.id, fixture), false);
    }
  } finally {
    recoveredApprovals.close();
  }
  const recoveredPersonas = new PersonaVersions(join(restored.root, 'lab', 'state', 'persona.sqlite3'), { readOnly: true });
  try {
    assert.deepEqual(recoveredPersonas.history(), personaHistory);
    assert.match(recoveredPersonas.active().assets.saya_style_settings.instruction, /青禾/u);
  } finally {
    recoveredPersonas.close();
  }
  assert.match(await talk(recoveredBase, 'restored-settings-read', '当前模型设置'), /采样温度 0.3/u);
  const { body: maintenanceAfter } = await request(recoveredBase, maintenancePath);
  assert.equal(maintenanceAfter.unanswered_reviews, 0);
  assert.deepEqual(maintenanceAfter.audit, maintenanceBefore.audit);
  assert.deepEqual(maintenanceAfter.evaluation_disagreements, maintenanceBefore.evaluation_disagreements);
  const recoveredJobs = new JobStore(join(restored.root, 'lab', 'state', publicJobFile));
  try {
    assert.equal(recoveredJobs.getReceipt(publicRunId).state, 'delivered');
    assert.equal(recoveredJobs.getReceipt(recurringRunId).state, 'delivered');
    assert.equal(recoveredJobs.getReceipt(partialRunId).state, 'sending');
    assert.equal(recoveredJobs.getReceipt(partialRunId).attempt, deliveryAttempt);
    assert.equal(recoveredJobs.sealUnknownDeliveries(), 1);
    assert.equal(recoveredJobs.getReceipt(partialRunId).state, 'unknown');
    assert.equal(recoveredJobs.claim(50, 10), null);
    assert.equal(recoveredJobs.getRun(futureRunId).status, 'queued');
    assert.equal(recoveredJobs.claim(60, 10).id, futureRunId);
    assert.deepEqual(recoveredJobs.captureDue(20), []);
    const [next] = recoveredJobs.captureDue(30);
    assert.equal(next.scheduled_at, 30);
    assert.deepEqual(recoveredJobs.captureDue(30), []);
    const recoveredLedger = new ResearchLedger(join(recoveredState, 'research.sqlite3'));
    const recoveredNotifications = new NotificationStore(recoveredState, { profile: 'review' });
    try {
      recoveredNotifications.tick();
      assert.deepEqual(recoveredNotifications.status().notifications, [mockReceipt]);
      publishResearchInbox(recoveredJobs, recoveredLedger, Date.now, recoveredNotifications);
      publishResearchInbox(recoveredJobs, recoveredLedger, Date.now, recoveredNotifications);
      assert.deepEqual({ ...recoveredJobs.getReceipt(partialRunId) }, {
        run_id: partialRunId, state: 'delivered', attempt: deliveryAttempt, evidence: `local-inbox:${partialRunId}`,
      });
      const rows = recoveredNotifications.status().notifications;
      assert.deepEqual(rows.find(row => row.id === mockReceipt.id), mockReceipt);
      assert.equal(rows.length, 2);
      assert.equal(rows.filter(row => row.id === `research:${partialSlot}`).length, 1);
      assert.deepEqual(unreadResearch(recoveredState).map(({ id, revision, findings }) => ({ id, revision, findings })), [
        { id: `research:${partialSlot}`, revision: 1, findings: [{ id: partialFinding.id, topic: partialFinding.topic }] },
      ]);
      for (const { id, topic } of previouslyRead) {
        recoveredNotifications.enqueueResearch({ scheduledAt: 10, findingId: id, topic });
      }
      assert.deepEqual(unreadResearch(recoveredState).map(row => row.id), [`research:${partialSlot}`]);
      recoveredNotifications.enqueueResearch({ scheduledAt: 10, findingId: partialFinding.id, topic: partialFinding.topic });
      const reopened = unreadResearch(recoveredState).find(row => row.id === 'research:10');
      assert.equal(reopened.revision, 3);
      assert.deepEqual(reopened.findings, [...previouslyRead, { id: partialFinding.id, topic: partialFinding.topic }]);
      assert.equal(recoveredNotifications.markResearchRead(reopened.id, 2), 'changed');
    } finally {
      recoveredNotifications.close();
      recoveredLedger.close();
    }
  } finally {
    recoveredJobs.close();
  }
  const history = (await request(recoveredBase, `/api/sessions/${session.id}/history`)).body;
  assert.equal(history.length, 2);
  assert.equal(history[0].id, old.turn);
  assert.equal(history[1].id, revised.turn);
  assert.match(history[1].assistant, /云杉杯/u);
  const duplicate = await request(recoveredBase, '/api/turns', {
    session_id: session.id, commit_id: 'backup-after', content: question,
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.turn_id, revised.turn);
  const stream = await collect(recoveredBase, revised.turn);
  assert.ok(stream.every(validateEvent));
  assert.ok(validateSource(revised.source));
  assert.deepEqual(stream, revised.stream);
  const cursor = stream.find(event => event.type === 'assistant.message.delta').sequence;
  assert.deepEqual(await collect(recoveredBase, revised.turn, cursor), stream.slice(cursor + 1));
  const ref = new URLSearchParams({ memory_id: revised.source.memory_id, version: revised.source.version });
  const source = (await request(recoveredBase, `/api/sessions/${session.id}/source?${ref}`)).body;
  assert.match(source.message.content, /蓝叶杯/u);
  assert.match(source.text, /云杉杯/u);
  assert.equal((await request(recoveredBase, `/api/sessions/${session.id}/revision-confirm`, confirmation)).body.status, 'done');
  const again = await ask(recoveredBase, session, 'after-restore');
  assert.equal(again.source.memory_id, revised.source.memory_id);
  assert.equal(again.source.version, revised.source.version);
  assert.deepEqual((await request(recoveredBase, '/api/research')).body, reviewedWithPartial);
  assert.deepEqual(await request(recoveredBase, graphPath), { status: 200, body: graphBefore });
  assert.deepEqual(await request(recoveredBase, findingPath), { status: 200, body: findingBefore });
  await execFile(research, ['run'], {
    env: { ...researchEnv, SAYA_LAB_DIR: join(restored.root, 'lab') },
  });
  assert.deepEqual((await request(recoveredBase, '/api/research')).body, reviewedWithPartial);
  console.log(snapshotLog.trim());
  console.log(JSON.stringify({ restored_files: manifest.files.length, recovery_ms: Math.round(performance.now() - recoveryStart),
    whole_ms: Math.round(performance.now() - started), business_restore: 'passed',
    restored_turn_event_count: stream.length, restored_cursor_replay: true, restored_idempotent_submit: true,
    restored_research_findings: reviewedWithPartial.findings.length, restored_research_graph_and_source_lookup: true,
    restored_research_record_audit: true,
    restored_daily_job_cursor_and_receipts: true,
    restored_notification_receipts: 1, restored_partial_delivery_once: true, restored_future_job_at_its_slot: true, restored_inbox_read_state: true,
    restored_grouped_inbox: true,
    restored_comparison_audits: maintenanceAfter.evaluation_disagreements.length,
    restored_clarification_decisions: 1, restored_persona_revisions: personaHistory.revisions.length,
    restored_persona_activations: personaHistory.activations.length, restored_active_skills: 1,
    invalidated_restored_approvals: outstanding.length, separate_host: false }));
} finally {
  await restored.close();
  await original.close();
}
