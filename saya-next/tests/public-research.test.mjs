import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { JobStore } from '../src/jobs.mjs';
import { NotificationStore, unreadResearch } from '../src/notifications.mjs';
import { findPublicSources, publicTopics, researchPublicTopic } from '../src/public-research.mjs';
import { runPublicResearch } from '../src/research-workflow.mjs';

const day = 86400000;
const anchor = Date.UTC(2026, 10, 1, 15, 30);
const fixtureTopic = (topic, { clock }) => ({
  status: 'pending', topic: topic.title, confidence: 'low', claim: '本地研究夹具。',
  counterexample_note: '本夹具不包含可核实的反例。',
  evidence: [{ source_id: 'fixture', title: '合成摘要', relation: 'supports', quote: '合成证据。' }],
  retrieval: { provider: 'Crossref', retrieved_at: new Date(clock()).toISOString(), synthesis: 'source_only',
    searches: [{ query: topic.queries[0], count: 1 }] },
});

test('public search uses configured terms and admits deduplicated DOI references only', async () => {
  const topic = publicTopics[0];
  const abstract = '<jats:p>Conversational memory can help dialogue systems preserve a preference over time.</jats:p>';
  const calls = [];
  const fetcher = async (input, options) => {
    calls.push(input);
    assert.equal(options.redirect, 'error');
    return Response.json({ message: { items: [
      { DOI: '10.12345/A', title: ['<em>Dialogue memory</em>'], abstract },
      { DOI: '10.12345/a', title: ['Another revision of the same reference'], abstract },
      { DOI: 'https://example.invalid/no-doi', title: ['Dialogue'], abstract },
    ] } });
  };
  await assert.rejects(findPublicSources({ ...topic, queries: ['private text'] }, fetcher), /unconfigured/u);
  const result = await findPublicSources(topic, fetcher);
  assert.deepEqual(calls.map(url => [url.origin, url.searchParams.get('query.bibliographic')]),
    topic.queries.map(query => ['https://api.crossref.org', query]));
  assert.equal(result.documents.length, 1);
  assert.equal(result.documents[0].title, 'Dialogue memory');
  assert.equal(result.documents[0].url, 'https://doi.org/10.12345/a');
  assert.doesNotMatch(result.documents[0].abstract, /<jats/u);
});

test('public research keeps a possible counterexample only when its quote matches a retrieved abstract', async t => {
  const quote = 'The conversational history increased errors when preferences changed after deployment.';
  const abstracts = [
    'A conversational evaluation reports that recent preference history helped answer repeated questions.',
    'A dialogue benchmark documents an improvement with recent user preference history.',
    `A conversational benchmark compares changing preferences. ${quote}`,
  ];
  const topic = publicTopics[0];
  const note = '偏好后来变化时，对话历史可能增加错误。';
  let counterexample = { source_id: 'D3', quote };
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.origin === 'https://api.crossref.org') {
      const numbered = abstracts.map((abstract, index) => ({
        DOI: `10.12345/example-${index}`, title: [`Synthetic dialogue source ${index}`], abstract,
      }));
      const documents = url.searchParams.get('query.bibliographic') === topic.queries[0] ? numbered.slice(0, 2) : numbered.slice(2);
      return Response.json({ message: { items: documents } });
    }
    assert.equal(url.href, 'http://127.0.0.1:1234/v1/chat/completions');
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      claim: '在偏好保持不变时，近期对话记录有助于回答重复问题。', source_ids: ['D1', 'D2'],
      counterexample_note: note, counterexample,
    }) } }] });
  });
  const options = { modelUrl: 'http://127.0.0.1:1234/v1', modelId: 'fixture' };
  const draft = await researchPublicTopic(topic, options);
  assert.equal(draft.status, 'pending');
  assert.equal(draft.counterexample_note, note);
  assert.deepEqual(draft.evidence.map(item => item.relation), ['supports', 'supports', 'contradicts']);
  assert.equal(draft.evidence.at(-1).quote, quote);
  assert.equal(draft.evidence.at(-1).url, 'https://doi.org/10.12345/example-2');
  for (const suggestion of [null, { source_id: 'D3', quote: '             ' },
    { source_id: 'D3', quote: 'A sentence that was never retrieved.' }, { source_id: 'D9', quote },
    { source_id: 'D1', quote: abstracts[0] }]) {
    counterexample = suggestion;
    const rejected = await researchPublicTopic(topic, options);
    assert.equal(rejected.retrieval.synthesis, 'local_model');
    assert.equal(rejected.evidence.length, 2);
    assert.ok(rejected.evidence.every(item => item.relation === 'supports'));
    assert.match(rejected.counterexample_note, /未形成可核对的反例/u);
  }
});

test('one-shot research retries keep the original job result and receipt', () => {
  const store = new JobStore(':memory:');
  try {
    const request = { jobId: 'public-topic', scheduledAt: 100, graceMs: 500 };
    store.enqueueOnce(request);
    store.enqueueOnce(request);
    const run = store.claim(100, 25);
    assert.equal(run.scheduled_at, 100);
    assert.equal(store.commit(run, { status: 'pending' }, 101), true);
    store.enqueueOnce(request);
    assert.equal(store.claim(101, 25), null);
    assert.deepEqual(store.pendingReceipts().map(receipt => receipt.run_id), [run.id]);
  } finally {
    store.close();
  }
});

test('public daily catch-up preserves existing one-off results and one inbox notice per slot', async t => {
  const path = await mkdtemp(join(tmpdir(), 'saya-public-daily-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  let now = anchor + 2 * day;
  const options = { clock: () => now, researchTopic: fixtureTopic, notify: true };
  const count = publicTopics.length;
  assert.equal((await runPublicResearch(path, now, options)).completed, count);
  now = anchor + 8 * day;
  assert.equal((await runPublicResearch(path, now, options)).completed, count);
  const database = new DatabaseSync(join(path, 'public-research-jobs.sqlite3'), { readOnly: true });
  const inbox = new DatabaseSync(join(path, 'notifications.sqlite3'), { readOnly: true });
  t.after(() => { inbox.close(); database.close(); });
  const preserved = database.prepare("SELECT id, result FROM runs WHERE status='completed' ORDER BY id").all();

  now = anchor + 9 * day + 1000;
  const daily = { ...options, daily: true };
  const first = await runPublicResearch(path, anchor, daily);
  assert.equal(first.completed, 6 * count);
  assert.deepEqual(first.daily, { newly_queued: 6 * count, expired_slots: 2 * count });
  for (const row of preserved) assert.equal(database.prepare('SELECT result FROM runs WHERE id=?').get(row.id).result, row.result);
  assert.equal((await runPublicResearch(path, anchor, daily)).completed, 0);

  // A one-off invocation for a slot the daily plan already covered cannot change its cadence.
  assert.equal((await runPublicResearch(path, anchor + 9 * day, options)).completed, 0);
  now += day;
  const next = await runPublicResearch(path, anchor, daily);
  assert.deepEqual(next.daily, { newly_queued: count, expired_slots: 0 });
  assert.equal(next.completed, count);
  assert.equal(database.prepare("SELECT count(*) AS n FROM receipts WHERE state='delivered'").get().n, 9 * count);
  assert.equal(inbox.prepare('SELECT count(*) AS n FROM notifications').get().n, 9);
});

test('a future daily anchor waits, then a temporary source outage retries the original run', async t => {
  const path = await mkdtemp(join(tmpdir(), 'saya-public-retry-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  let now = anchor - 1000;
  let fail = true;
  const unavailable = publicTopics[0].id;
  const options = { daily: true, notify: true, clock: () => now, researchTopic(topic, context) {
    if (fail && topic.id === unavailable) throw new Error('temporary_fixture_outage');
    return fixtureTopic(topic, context);
  } };
  assert.equal((await runPublicResearch(path, anchor, options)).completed, 0);
  now = anchor;
  const first = await runPublicResearch(path, anchor, options);
  assert.deepEqual(first.failures, [unavailable]);
  assert.equal(first.completed, publicTopics.length - 1);
  const [partial] = unreadResearch(path);
  let notices = new NotificationStore(path);
  assert.equal(partial.revision, publicTopics.length - 1);
  assert.equal(notices.markResearchRead(partial.id, partial.revision), true);
  notices.close();
  assert.deepEqual(unreadResearch(path), []);
  const db = new DatabaseSync(join(path, 'public-research-jobs.sqlite3'), { readOnly: true });
  t.after(() => db.close());
  const original = db.prepare('SELECT id FROM runs WHERE job_id=? AND scheduled_at=?').get(unavailable, anchor).id;
  fail = false;
  assert.equal((await runPublicResearch(path, anchor, options)).completed, 0);
  now += 120001;
  const resumed = await runPublicResearch(path, anchor, options);
  assert.equal(resumed.completed, 1);
  assert.deepEqual(resumed.daily, { newly_queued: 0, expired_slots: 0 });
  assert.equal(db.prepare("SELECT state FROM receipts WHERE run_id=?").get(original).state, 'delivered');
  assert.equal(db.prepare('SELECT count(*) AS n FROM runs').get().n, publicTopics.length);
  const [full] = unreadResearch(path);
  assert.equal(full.id, partial.id);
  assert.equal(full.revision, publicTopics.length);
  assert.ok(full.findings.some(finding => finding.id === original));
  notices = new NotificationStore(path);
  try {
    assert.equal(notices.markResearchRead(full.id, partial.revision), 'changed');
    assert.equal(notices.markResearchRead(full.id, full.revision), true);
    assert.equal(notices.enqueueResearch({ scheduledAt: anchor, findingId: original, topic: publicTopics[0].title }), false);
    assert.deepEqual(unreadResearch(path), []);
  } finally {
    notices.close();
  }
});

test('catch-up reuses same-batch sources after a failed search without refreshing their age', async t => {
  const path = await mkdtemp(join(tmpdir(), 'saya-public-same-batch-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  let now = anchor + 2 * day;
  const firstRetrieved = new Date(now).toISOString();
  const calls = new Map();
  const options = { daily: true, notify: true, clock: () => now, researchTopic(topic, context) {
    const attempts = (calls.get(topic.id) ?? 0) + 1;
    calls.set(topic.id, attempts);
    const draft = fixtureTopic(topic, context);
    if (attempts === 1) {
      assert.equal(context.recent, undefined);
      return draft;
    }
    if (attempts === 4) {
      assert.equal(context.recent, undefined);
      return draft;
    }
    const expected = attempts < 4 ? firstRetrieved : new Date(now).toISOString();
    assert.equal(context.recent?.retrieval.retrieved_at, expected);
    assert.equal(context.recent.retrieval.previous_retrieval, undefined);
    return { ...draft, evidence: context.recent.evidence,
      retrieval: { ...draft.retrieval, previous_retrieval: context.recent.retrieval.retrieved_at } };
  } };
  const first = await runPublicResearch(path, anchor, options);
  assert.deepEqual(first.failures, []);
  assert.equal(first.completed, 3 * publicTopics.length);
  assert.equal(first.reused_sources, 2 * publicTopics.length);
  assert.equal((await runPublicResearch(path, anchor, options)).completed, 0);
  now = anchor + 9 * day;
  const later = await runPublicResearch(path, anchor, options);
  assert.equal(later.completed, 7 * publicTopics.length);
  assert.deepEqual(later.failures, []);
  assert.equal(later.reused_sources, 6 * publicTopics.length);
});
