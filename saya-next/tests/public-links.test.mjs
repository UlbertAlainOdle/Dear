import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { publicLinkFollowUp, publicLinkIntent, readPublicLink } from '../src/public-links.mjs';
import { replyFromPublicText } from '../src/public-reading.mjs';
import { collect, request, testLab } from './lab.mjs';

const video = 'https://www.bilibili.com/video/BV1uv411q7Mv/';
const post = 'https://x.com/publisher/status/1234';
const json = body => Response.json(body);
const article = '<blockquote class="twitter-tweet"><p>Transit &amp; service<br>will resume. <script>alert(1)</script> pic.twitter.com/AbCd</p>— Poster <a href="https://x.com/publisher/status/1234">Day</a></blockquote>';

test('a Bilibili link only sends the canonical video ID and summarizes the description', async () => {
  const input = publicLinkIntent(`帮我看看「${video}?share_token=secret」。后台笔记不发出去`);
  const { text, source } = await readPublicLink(input, { fetcher(url, options) {
    assert.equal(url.href, 'https://api.bilibili.com/x/web-interface/view?bvid=BV1uv411q7Mv');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, undefined);
    return json({ code: 0, data: { bvid: 'BV1uv411q7Mv', title: '站内测试片',
      owner: { name: '合成创作者' }, desc: '使用砂砾过滤浑水。介绍装置维护。', subtitle: { list: ['无效证据'] } } });
  } });
  assert.deepEqual(source, {
    status: 'excerpt', platform: 'bilibili', url: video, fields: ['title', 'author', 'description'],
  });
  assert.match(text, /使用砂砾过滤浑水.*介绍装置维护/u);
  assert.match(text, /字幕、评论、画面和音频未读取/u);
  assert.doesNotMatch(text, /无效证据|secret/u);
});

test('only valid Bilibili short-link redirects can become a metadata request', async () => {
  const short = publicLinkIntent('https://b23.tv/abcd');
  const seen = [];
  const answer = await readPublicLink(short, { fetcher(url) {
    seen.push(String(url));
    return seen.length === 1 ? new Response(null, { status: 302, headers: { Location: `${video}?track=abc` } })
      : json({ code: 0, data: { bvid: 'BV1uv411q7Mv', title: '合成标题', desc: '—' } });
  } });
  assert.deepEqual(seen, [
    'https://b23.tv/abcd', 'https://api.bilibili.com/x/web-interface/view?bvid=BV1uv411q7Mv',
  ]);
  assert.equal(answer.source.status, 'metadata_only');
  assert.deepEqual(answer.source.fields, ['title']);
  const calls = [];
  const blocked = await readPublicLink(short, { fetcher(url) {
    calls.push(String(url));
    return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1:8800/' } });
  } });
  assert.deepEqual(calls, ['https://b23.tv/abcd']);
  assert.equal(blocked.source.reason, 'short_link');
});

test('X reads the primary post through official oEmbed without delivering markup or replies', async () => {
  const { text, source } = await readPublicLink(publicLinkIntent('https://twitter.com/publisher/status/1234/photo/1?x=abc'), {
    fetcher() { assert.fail('wrong fetcher'); },
    xFetcher(url, options) {
      assert.equal(url.origin, 'https://publish.x.com');
      assert.equal(url.pathname, '/oembed');
      assert.equal(url.searchParams.get('url'), post);
      assert.equal(url.searchParams.get('omit_script'), '1');
      assert.equal(options.redirect, 'manual');
      return json({ url: post, author_name: 'Poster', html: article });
    },
  });
  assert.equal(source.url, post);
  assert.deepEqual(source.fields, ['author', 'post_text']);
  assert.match(text, /Transit & service will resume\./u);
  assert.match(text, /图片、视频、回复和完整串文未读取/u);
  assert.doesNotMatch(text, /script|alert|AbCd|<a|— Poster/u);
});

test('X answers the actual question from the bounded post body and keeps the source excerpt', async () => {
  const result = await readPublicLink(publicLinkIntent(post), { xFetcher: () => json({
    url: post, author_name: '测试作者',
    html: '<blockquote class="twitter-tweet"><p>Weekend service paused. Timetables will be revised. It resumes Tuesday at noon.</p></blockquote>',
  }) });
  const reply = await replyFromPublicText(result, {
    question: '用一句话回答什么时候恢复 ' + post + '?tracking=value',
    summarize(prompt) {
      const { mode, question, source } = JSON.parse(prompt);
      assert.equal(mode, 'source_quote');
      assert.equal(question, '用一句话回答什么时候恢复');
      assert.equal(source.kind, 'post_text');
      assert.match(source.text, /Tuesday at noon/u);
      assert.doesNotMatch(prompt, /tracking=value/u);
      return JSON.stringify({ source: '测试作者', text: 'Tuesday at noon.' });
    },
  });
  assert.match(reply.text, /^与问题相关的原文\nTuesday at noon\./u);
  assert.match(reply.text, /正文提要（原文摘录）/u);
  assert.equal(reply.source.model_answer, true);
  assert.equal(reply.source.url, post);
  const invalidQuote = await replyFromPublicText(result, {
    question: '什么时候恢复？', summarize: () => 'Wednesday at noon.',
  });
  assert.deepEqual(invalidQuote, result);
  const missing = await replyFromPublicText(result, {
    question: '是哪一条地铁线？', summarize: () => 'NO_EVIDENCE',
  });
  assert.match(missing.text, /^这次读到的公开内容没有给出所问的信息/u);
});

test('Bilibili description answers stay labeled, and failed generation preserves the read result', async () => {
  const result = await readPublicLink(publicLinkIntent(video), { fetcher: () => json({
    code: 0, data: { bvid: 'BV1uv411q7Mv', title: '合成教程', desc: '先关闭水阀。再拆除滤芯。' },
  }) });
  const question = '简介里第一步是什么？';
  const reply = await replyFromPublicText(result, { question, summarize(prompt) {
    const { source } = JSON.parse(prompt);
    assert.equal(source.kind, 'description');
    assert.equal(source.text, '先关闭水阀。再拆除滤芯。');
    return JSON.stringify({ source: 'description', answer: '简介说第一步是关闭水阀。' });
  } });
  assert.match(reply.text, /^基于公开简介的回复\n简介说第一步是关闭水阀。/u);
  assert.match(reply.text, /字幕、评论、画面和音频未读取/u);
  assert.equal(reply.source.model_answer, true);
  const fallback = await replyFromPublicText(result, { question, summarize() { throw new Error('provider failed'); } });
  assert.deepEqual(fallback, result);
  const unavailableDraft = await replyFromPublicText(result, {
    question, draft: true, summarize() { assert.fail('description alone must not trigger a comment draft'); },
  });
  assert.match(unavailableDraft.text, /缺少可以用于起草评论的字幕正文/u);
  assert.equal(unavailableDraft.source.model_answer, undefined);
});

test('unavailable, wrong-source and oversized responses do not produce a summary', async () => {
  const cases = [
    [video, new Response('', { status: 412 }), 'platform_http'],
    [video, json({ code: 62012 }), 'platform_code'],
    [video, new Response('a'.repeat(262145), { headers: { 'Content-Type': 'application/json' } }), 'unexpected_response'],
    [post, json({ url: 'https://x.com/publisher/status/4321', author_name: 'Other', html: article }), 'source_mismatch'],
    [post, new Response(null, { status: 302, headers: { Location: 'https://another.example/' } }), 'platform_http'],
  ];
  for (const [url, response, expected] of cases) {
    const { source, text } = await readPublicLink(publicLinkIntent(url), { fetcher() { return response; } });
    assert.equal(source.status, 'unavailable');
    assert.equal(source.reason, expected);
    assert.deepEqual(source.fields, []);
    assert.match(text, /没有读到可总结/u);
    assert.doesNotMatch(text, /正文提要|简介提要|Transit/u);
  }
});

test('credentials, off-domain URLs, multiple links and explicit no-read requests cannot cause a fetch', async () => {
  assert.equal(publicLinkIntent('https://x.com.evil.example/publisher/status/1234'), undefined);
  assert.equal(publicLinkIntent(`不要打开 ${video}`), undefined);
  for (const input of ['https://user:password@x.com/publisher/status/1234', `${post} ${video}`, 'https://x.com/publisher']) {
    const result = await readPublicLink(publicLinkIntent(input), { fetcher() { assert.fail('unexpected request'); } });
    assert.equal(result.source.status, 'invalid');
  }
  const arbitrary = await readPublicLink({ platform: 'bilibili', short: true, url: 'http://127.0.0.1:22' }, {
    fetcher() { assert.fail('unexpected request'); },
  });
  assert.equal(arbitrary.source.status, 'invalid');
});

test('a follow-up must name earlier external material and honor an offline request', () => {
  assert.deepEqual(publicLinkFollowUp('刚才那条 X 帖子是谁发的？'), { platform: 'x' });
  assert.deepEqual(publicLinkFollowUp('上一条视频的字幕讲了什么'), { platform: 'bilibili' });
  assert.equal(publicLinkFollowUp('说得再短一点'), undefined);
  assert.equal(publicLinkFollowUp('别再联网，刚才那条帖子说了什么'), undefined);
  assert.equal(publicLinkFollowUp('上一条视频是 ' + video), undefined);
});

test('normal chat persists public-read outcomes and does not issue a write receipt', async t => {
  const lab = await testLab('stub', 24, { SAYA_LAB_PUBLIC_LINKS: '1' });
  t.after(() => lab.close());
  const base = await lab.start();
  const { body: session } = await request(base, '/api/sessions', { project_id: 'tea' });
  const { body } = await request(base, '/api/turns', { session_id: session.id, commit_id: randomUUID(), content: 'https://x.com/publisher' });
  const events = await collect(base, body.turn_id);
  const { public_payload: completed } = events.at(-1);
  assert.equal(events.at(-1).type, 'turn.completed');
  assert.equal(completed.operation_receipt, undefined);
  assert.equal(completed.dialogue_control, true);
  assert.equal(completed.public_link.status, 'invalid');
  const { body: history } = await request(base, `/api/sessions/${session.id}/history`);
  assert.equal(history[0].public_link.reason, 'unsupported_link');
  const next = await request(base, '/api/turns', { session_id: session.id, commit_id: randomUUID(), content: '刚才那条 X 帖子谁发的？' });
  const followUp = await collect(base, next.body.turn_id);
  assert.equal(followUp.at(-1).public_payload.public_link, undefined);
  assert.match(followUp.find(event => event.type === 'assistant.message.delta').public_payload.delta, /请把要追问的那条链接贴一下/u);
});
