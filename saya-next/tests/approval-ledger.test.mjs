import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ApprovalLedger, approvalFingerprint } from '../src/approval-ledger.mjs';

const preview = {
  kind: 'code_change', workspace: 'isolated-demo', base: 'a'.repeat(40),
  diff: '+合成验收行', reason: '演练审批与结果回执', expires_at: 500,
};

test('approval binds preview, workspace and base, and can be claimed once', t => {
  const ledger = new ApprovalLedger(':memory:');
  t.after(() => ledger.close());
  const request = ledger.request(preview, 100);
  const { id, digest } = request;
  assert.equal(ledger.claim(id, preview, 110), false);
  assert.equal(ledger.finish(id, 'applied', 111), false);
  assert.equal(ledger.review({ id, digest, decision: 'approved' }, 120), true);
  for (const changed of [{ diff: '+改了预览' }, { workspace: 'different-task' }, { base: 'b'.repeat(40) }]) {
    assert.equal(ledger.claim(id, { ...preview, ...changed }, 130), false);
  }
  assert.equal(ledger.claim(id, preview, 140), true);
  assert.equal(ledger.claim(id, preview, 141), false);
  assert.equal(ledger.finish(id, 'applied', 150), true);
  assert.equal(ledger.finish(id, 'failed', 151), false);
  const { approval, events } = ledger.inspect(id);
  assert.equal(approval.state, 'applied');
  assert.equal(events[0].actor, 'requester');
  assert.equal(events.find(e => e.event === 'approved').actor, 'local_operator');
  assert.equal(events.at(-1).event, 'applied');
  assert.equal(events.filter(e => e.note === 'preview_changed').length, 3);
});

test('rejection and expiration cannot authorize a change', t => {
  const ledger = new ApprovalLedger(':memory:');
  t.after(() => ledger.close());
  const submit = () => ledger.request(preview, 100);
  const denied = submit();
  assert.equal(ledger.review({ ...denied, decision: 'denied' }, 120), true);
  assert.equal(ledger.claim(denied.id, preview, 150), false);
  const expiredPending = submit();
  assert.equal(ledger.review({ ...expiredPending, decision: 'approved' }, 500), false);
  assert.equal(ledger.inspect(expiredPending.id).approval.state, 'expired');
  const expiredApproved = submit();
  assert.equal(ledger.review({ ...expiredApproved, decision: 'approved' }, 130), true);
  assert.equal(ledger.claim(expiredApproved.id, preview, 510), false);
  assert.equal(ledger.inspect(expiredApproved.id).events.filter(e => e.event === 'expired').length, 1);
});

test('a bulk review binds every digest and records the local reviewer', t => {
  const ledger = new ApprovalLedger(':memory:');
  t.after(() => ledger.close());
  const first = ledger.request(preview, 100);
  const second = ledger.request({ ...preview, diff: '+另一行' }, 100);
  const expired = ledger.request({ ...preview, expires_at: 150 }, 100);
  const approve = { id: first.id, digest: first.digest, decision: 'approved' };
  const deny = { id: second.id, digest: second.digest, decision: 'denied' };
  const expiry = { id: expired.id, digest: expired.digest, decision: 'approved' };
  const actor = 'local-uid:1000';
  assert.deepEqual(ledger.reviewBatch([approve, { ...deny, digest: first.digest }, expiry], actor, 150), {
    reviewed: [], unresolved: [second.id, expired.id],
  });
  assert.deepEqual(ledger.pending(150).map(row => row.id), [first.id, second.id]);
  assert.throws(() => ledger.reviewBatch([approve, approve], actor, 151), /Invalid approval batch/);
  assert.deepEqual(ledger.reviewBatch([approve, deny], actor, 160), {
    reviewed: [first.id, second.id], unresolved: [],
  });
  assert.equal(ledger.inspect(first.id).events.at(-1).actor, actor);
  assert.equal(ledger.inspect(second.id).approval.state, 'denied');
  assert.equal(ledger.inspect(expired.id).approval.state, 'expired');
  assert.deepEqual(ledger.pending(160), []);
});

test('web review checks the stored bytes and replays one exact version-bound receipt', t => {
  const db = new DatabaseSync(':memory:');
  const ledger = new ApprovalLedger(db);
  t.after(() => ledger.close());
  const { id } = ledger.request(preview, 100);
  const old = ledger.preview(id, 110);
  assert.equal(old.approval.diff, preview.diff);
  const updated = { ...preview, diff: '+重做后的合成差异\n' };
  db.prepare('UPDATE approvals SET diff=? WHERE id=?').run(updated.diff, id);
  assert.equal(ledger.preview(id, 120).result, 'version_changed');
  assert.equal(ledger.reviewFromWeb({ id, version: old.approval.version, decision: 'approved' }, 130).result, 'version_changed');
  assert.equal(ledger.inspect(id).events.length, 1);
  db.prepare('UPDATE approvals SET digest=? WHERE id=?').run(approvalFingerprint(updated), id);
  const reloaded = ledger.preview(id, 140);
  assert.notEqual(reloaded.approval.version, old.approval.version);
  assert.equal(ledger.reviewFromWeb({ id, version: old.approval.version, decision: 'approved' }, 145).result, 'version_changed');
  const approval = { id, version: reloaded.approval.version, decision: 'approved' };
  const first = ledger.reviewFromWeb(approval, 150);
  assert.equal(first.result, 'recorded');
  assert.deepEqual(ledger.reviewFromWeb(approval, 160), { result: 'replayed', receipt: first.receipt });
  assert.deepEqual(ledger.reviewFromWeb(approval, 550), { result: 'replayed', receipt: first.receipt });
  assert.equal(ledger.reviewFromWeb({ ...approval, decision: 'denied' }, 170).result, 'already_decided');
  assert.deepEqual(ledger.preview(id, 170).events.at(-1), first.receipt);
  assert.equal(ledger.inspect(id).events.length, 2);
});

test('read-only expiry display and stale deadlines cannot authorize web review', t => {
  const db = new DatabaseSync(':memory:');
  const ledger = new ApprovalLedger(db);
  t.after(() => ledger.close());
  const { id } = ledger.request(preview, 100);
  const first = ledger.preview(id, 400);
  db.prepare('UPDATE approvals SET expires_at=? WHERE id=?').run(550, id);
  assert.equal(ledger.reviewFromWeb({ id, version: first.approval.version, decision: 'approved' }, 450).result, 'version_changed');
  const late = ledger.preview(id, 550);
  assert.equal(late.approval.state, 'expired');
  assert.equal(ledger.inspect(id).approval.state, 'pending');
  const tryReview = { id, version: late.approval.version, decision: 'denied' };
  assert.equal(ledger.reviewFromWeb(tryReview, 551).result, 'expired');
  assert.equal(ledger.reviewFromWeb(tryReview, 552).result, 'expired');
  assert.deepEqual(ledger.preview(id, 553).events.map(event => event.event), ['requested', 'expired']);
});
