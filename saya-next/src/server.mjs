import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Ajv from 'ajv';
import { guardModelReply, notificationChatReply } from './action-reporting.mjs';
import { ApprovalLedger } from './approval-ledger.mjs';
import { Bilibili, bilibiliReply } from './bilibili.mjs';
import { keepListeningSpecific, listeningSituation } from './companionship.mjs';
import { dialogueControl } from './dialogue-control.mjs';
import { readPublicResearchRuns } from './jobs.mjs';
import { proposeMemoryQuestion } from './memory-clarification.mjs';
import { MemoryMaintenance } from './memory-maintenance.mjs';
import { localEndpoint, runPiFaux, runPiLocal, runStub } from './model.mjs';
import { startMemoryBridge } from './memory.mjs';
import { isNotificationReceipt, NotificationStore, unreadResearch } from './notifications.mjs';
import { PersonaVersions, personaInstruction } from './persona-versions.mjs';
import { createPrivateWeb } from './private-web.mjs';
import { createPublicLinkReader, publicLinkFollowUp, publicLinkIntent } from './public-links.mjs';
import { replyFromPublicText } from './public-reading.mjs';
import { publicTopics } from './public-research.mjs';
import { readRecoveryReviews } from './recovery-review.mjs';
import { ResearchLedger, researchDatabase } from './research-ledger.mjs';
import { approvalDatabase, readResearchOperations, readSkill } from './research-operations.mjs';
import { isSkillName, SkillRegistry } from './skill-registry.mjs';
import { HttpError, TurnStore } from './store.mjs';
import { relayVoice } from './voice.mjs';

const contentFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/graph.js', ['graph.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/voice.js', ['voice.js', 'text/javascript; charset=utf-8']],
  ['/voice-capture.js', ['voice-capture.js', 'text/javascript; charset=utf-8']],
  ['/static/js/pcm_voice_player.js', ['../../Code/static/js/pcm_voice_player.js', 'text/javascript; charset=utf-8']],
  ['/static/js/pcm_voice_worklet.js', ['../../Code/static/js/pcm_voice_worklet.js', 'text/javascript; charset=utf-8']],
  ['/research', ['research.html', 'text/html; charset=utf-8']],
  ['/research.js', ['research.js', 'text/javascript; charset=utf-8']],
  ['/research-review.js', ['research-review.js', 'text/javascript; charset=utf-8']],
  ['/research-approval.js', ['research-approval.js', 'text/javascript; charset=utf-8']],
  ['/research-skill.js', ['research-skill.js', 'text/javascript; charset=utf-8']],
  ['/workspace-navigation.js', ['workspace-navigation.js', 'text/javascript; charset=utf-8']],
  ['/qq-workspace-settings.js', ['qq-workspace-settings.js', 'text/javascript; charset=utf-8']],
]);
const turnSchema = JSON.parse(readFileSync(new URL('../contracts/schemas/turn.json', import.meta.url)));
const validateTurn = new Ajv().compile(turnSchema);
const scopeIds = new Set(turnSchema.properties.project_id.enum);
const runners = new Map([['stub', runStub], ['pi-faux', runPiFaux], ['pi-local', runPiLocal]]);
const terminalTypes = new Set(['turn.completed', 'turn.failed', 'turn.interrupted']);
const lab = realpathSync(process.env.SAYA_LAB_DIR ?? '');
readFileSync(join(lab, '.saya-synthetic-lab'));
const adapter = process.env.SAYA_LAB_ADAPTER ?? 'pi-faux';
const isolatedWeb = adapter === 'stub' && Number(process.env.SAYA_LAB_PORT) !== 8807;
const approvalReviewEnabled = isolatedWeb && process.env.SAYA_LAB_APPROVAL_REVIEW === '1';
const skillChangesEnabled = approvalReviewEnabled && process.env.SAYA_LAB_SKILL_CHANGES === '1';
const approvalIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const skillVersionPattern = /^[a-f0-9]{64}$/u;
const skillOperations = { enable: '网页启用 Skill', disable: '网页停用 Skill', rollback: '网页回滚 Skill' };
const voiceEnabled = process.env.SAYA_LAB_VOICE === '1';
const graphEnabled = process.env.SAYA_LAB_GRAPH === '1';
const benchmarkVoice = process.env.SAYA_LAB_VOICE_BENCHMARK === '1';
const runner = runners.get(adapter);
if (!runner) throw new Error('The synthetic lab only allows stub, pi-faux and pi-local');
if (adapter === 'pi-local') localEndpoint(process.env.SAYA_LAB_MODEL_URL);
const readLink = process.env.SAYA_LAB_PUBLIC_LINKS === '1'
  ? createPublicLinkReader(process.env.SAYA_LAB_X_PROXY_URL) : null;
process.umask(0o077);
const bilibili = readLink && process.env.SAYA_LAB_BILIBILI === '1'
  ? new Bilibili(join(lab, 'bilibili.session')) : null;
const persistent = new TurnStore(join(lab, 'state', 'turns.sqlite3'));
const personas = process.env.SAYA_LAB_PERSONA === '1'
  ? new PersonaVersions(join(lab, 'state', 'persona.sqlite3'), { readOnly: true }) : null;
const temporary = new TurnStore(':memory:');
const restartedTurns = persistent.recover();
const memory = startMemoryBridge();
const live = new Map();
const streams = new Set();
let notifications;
let notificationTimer;
let notificationAuth;
let maintenance;
let maintenanceTimer;
let privateWeb;
let researchOwnerToken;

function researchOwner(req) {
  if (!researchOwnerToken) return false;
  const offered = Buffer.from(req.headers['x-saya-research-owner'] ?? '');
  return offered.length === researchOwnerToken.length && timingSafeEqual(offered, researchOwnerToken);
}

function scanMaintenance(trigger) {
  return maintenance.scan(trigger).catch(error => {
    console.error('Memory maintenance scan failed:', error.code ?? error.name);
    return { status: 'failed' };
  });
}

function fromStores(read) {
  try {
    return [persistent, read(persistent)];
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
    return [temporary, read(temporary)];
  }
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new HttpError(415, 'json_required');
  }
  if (Number(req.headers['content-length']) > 22000) throw new HttpError(413, 'request_too_large');
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 22000) throw new HttpError(413, 'request_too_large');
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'invalid_json');
  return value;
}

function publicTurn(turn) {
  return { turn_id: turn.id, session_id: turn.session_id, status: turn.status };
}

function memoryScope(session) {
  return { session_id: session.id, project_id: session.project_id, temporary: session.temporary };
}

async function historyForModel(store, session, withheld) {
  const disputed = new Set(withheld);
  const history = store.history(session.id, { forModel: true }).filter(turn =>
    turn.status === 'completed' && turn.source_refs.every(ref => !disputed.has(ref.memory_id))).slice(-8);
  const references = history.flatMap(turn => turn.source_refs);
  if (!references.length) return history;
  const key = ref => `${ref.memory_id}:${ref.version}`;
  const valid = new Set((await memory.call('validate_references', {
    ...memoryScope(session), source_refs: references,
  })).map(key));
  return history.filter(turn => turn.source_refs.every(ref => valid.has(key(ref))));
}

async function run(store, turn, session, job) {
  const signal = job.controller.signal;
  let answer = '';
  try {
    const scope = memoryScope(session);
    const control = await dialogueControl({
      store, turn, session, scope, memory, adapter, signal, commitStarted() { job.commitInProgress = true; },
    });
    signal.throwIfAborted();
    if (control) {
      store.completeControl(turn.id, session.id, control.text, control);
      if (maintenance && ['confirmed', 'replacement_saved'].includes(control.maintenanceEvent?.action)) {
        await maintenance.settle();
        await scanMaintenance('confirmation');
      }
      return;
    }
    let link = readLink && publicLinkIntent(turn.content);
    if (readLink && !link) {
      const followUp = publicLinkFollowUp(turn.content);
      if (followUp) {
        const previous = store.latestPublicLink(session.id);
        if (!previous?.url || (followUp.platform && followUp.platform !== previous.platform)) {
          store.completeControl(turn.id, session.id, '请把要追问的那条链接贴一下，我好确认是哪份资料。');
          return;
        }
        link = publicLinkIntent(previous.url);
      }
    }
    if (link) {
      const options = {
        signal,
        question: turn.content,
        draft: link.platform === 'bilibili' && /(?:起草|草拟|拟一条|写.{0,6}|生成.{0,6})评论|评论草稿/u.test(turn.content),
        summarize: adapter === 'pi-local' ? async (content, summarySignal) => {
          let answer = '';
          const result = await runPiLocal({ content, signal: summarySignal, memories: [], publicReading: true,
            preferences: { maxTokens: 250 }, emit(delta) { answer += delta; } });
          if (result?.stop_reason === 'length' || guardModelReply(answer, turn.content) !== answer ||
              /(?:已(?:经)?|刚刚)(?:(?:帮|替|为)你)?(?:点赞|转发|发布评论)/u.test(answer)) return undefined;
          return answer;
        } : undefined,
      };
      const result = bilibili && link.platform === 'bilibili'
        ? await bilibiliReply(await bilibili.subtitles(link, signal), readLink, options)
        : await readLink(link, signal);
      const { text, source } = await replyFromPublicText(result, options);
      signal.throwIfAborted();
      store.completeControl(turn.id, session.id, text, { publicLink: source });
      return;
    }
    if (maintenance && !session.temporary && /^(?:查看记忆维护|查看记忆审计)[。？?]?$/u.test(turn.content.trim())) {
      const { counts, scans, unanswered_reviews: review } = maintenance.view(session.project_id);
      const { expired = 0, duplicate = 0, conflict = 0 } = counts;
      const status = scans[0]?.status === 'complete' ? '' : '最近一次扫描未完整结束。';
      const uncertainty = review ? `另有 ${review} 组待澄清的时间或含义。` : '';
      store.completeControl(turn.id, session.id, `${status}这个范围有 ${expired} 条过期记忆、${duplicate} 组重复和 ${conflict} 组冲突待审。${uncertainty}`);
      return;
    }
    const { hits, clarification, withheld } = session.temporary ? { hits: [] }
      : await memory.call('recall', {
        ...scope, query: turn.content, maintenance_findings: maintenance?.questions(session.project_id),
      });
    signal.throwIfAborted();
    if (clarification) {
      const question = proposeMemoryQuestion(store, session, turn, clarification);
      if (question) {
        store.completeControl(turn.id, session.id, question.text, question);
        return;
      }
    }
    const notificationReply = notificationChatReply(turn.content.trim());
    if (notificationReply) {
      store.completeControl(turn.id, session.id, notificationReply);
      return;
    }
    if (hits.length) {
      // The offline provider echoes the first item. Advertise only that item's reference.
      const { text, ...reference } = hits[0];
      store.appendWhileRunning(turn.id, 'memory.sources', { source_refs: [reference] });
    }
    const history = await historyForModel(store, session, withheld);
    signal.throwIfAborted();
    const activePersona = personas?.active();
    let draft = '';
    const publish = delta => {
      answer += delta;
      store.appendWhileRunning(turn.id, 'assistant.message.delta', { delta });
    };
    const completion = await runner({
      content: turn.content,
      memories: hits,
      history,
      personaInstruction: activePersona && personaInstruction(activePersona.assets),
      preferences: store.modelPreferences(session.id),
      signal,
      emit(delta) {
        signal.throwIfAborted();
        if (adapter === 'pi-local') draft += delta;
        else publish(delta);
      },
    });
    signal.throwIfAborted();
    if (draft) {
      const reply = completion?.stop_reason === 'length' ? draft : keepListeningSpecific(draft, listeningSituation(turn.content));
      publish(guardModelReply(reply, turn.content));
    }
    if (completion?.stop_reason === 'length') {
      store.finish(turn.id, 'interrupted', 'turn.interrupted', { reason: 'model_output_limit' }, answer || null);
      return;
    }
    if (!answer.trim()) throw new HttpError(503, 'empty_generation');
    store.finish(turn.id, 'completed', 'turn.completed', activePersona ? { persona_version: activePersona.id } : {}, answer);
  } catch (error) {
    const reason = signal.aborted ? 'cancelled' : error instanceof HttpError ? error.code : 'generation_failed';
    store.finish(turn.id, signal.aborted ? 'cancelled' : 'failed', 'turn.failed', { reason }, answer || null);
  } finally {
    live.delete(turn.id);
  }
}

function streamEvents(req, res, store, turn, url) {
  let after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after_sequence') ?? '-1');
  if (!Number.isSafeInteger(after) || after < -1) throw new HttpError(400, 'invalid_cursor');
  if (streams.size >= 32) throw new HttpError(503, 'streams_busy');
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  streams.add(res);
  let timer;
  let lastWrite = Date.now();
  res.on('close', () => {
    clearInterval(timer);
    streams.delete(res);
  });
  function pump() {
    for (const event of store.events(turn.id, after)) {
      after = event.sequence;
      lastWrite = Date.now();
      const ready = res.write(`id: ${after}\ndata: ${JSON.stringify(event)}\n\n`);
      if (terminalTypes.has(event.type)) {
        res.end();
        return;
      }
      if (!ready) {
        clearInterval(timer);
        res.once('drain', startPumping);
        return;
      }
    }
    if (store.getTurn(turn.id).status !== 'running' && store.events(turn.id, after).length === 0) res.end();
    else if (Date.now() - lastWrite >= 15000) {
      lastWrite = Date.now();
      res.write(': heartbeat\n\n');
    }
  }
  function startPumping() {
    timer = setInterval(pump, 75);
    pump();
  }
  startPumping();
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    const host = req.headers.host ?? '';
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/u.test(host)) throw new HttpError(403, 'loopback_host_required');
    const base = `http://${host}`;
    if (req.headers.origin && req.headers.origin !== base) throw new HttpError(403, 'same_origin_required');
    const url = new URL(req.url, base);
    const path = url.pathname;
    const get = req.method === 'GET';
    const post = req.method === 'POST';
    const voiceAction = /^\/api\/voice\/(status|profile|asr|stream)$/u.exec(path)?.[1];
    if (voiceEnabled && voiceAction && (['status', 'profile'].includes(voiceAction) ? get : post)) {
      await relayVoice(req, res, voiceAction, { benchmark: benchmarkVoice });
      return;
    }
    if (bilibili && get && ['/bilibili-login', '/bilibili-login.js'].includes(path)) {
      const page = path === '/bilibili-login';
      if (page) res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      res.writeHead(200, { 'Content-Type': page ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' });
      res.end(readFileSync(new URL(page ? '../web/bilibili-login.html' : '../web/bilibili-login.js', import.meta.url)));
      return;
    }
    if (bilibili && get && path === '/api/bilibili/status') {
      json(res, 200, await bilibili.status());
      return;
    }
    if (bilibili && post && ['/api/bilibili/login/start', '/api/bilibili/login/poll'].includes(path)) {
      if (Object.keys(await body(req)).length) throw new HttpError(400, 'invalid_bilibili_login_request');
      try {
        const result = path.endsWith('/start') ? await bilibili.startLogin() : await bilibili.pollLogin();
        json(res, 200, result);
      } catch {
        json(res, 502, { status: 'unavailable' });
      }
      return;
    }
    if (get && contentFiles.has(path) && (path !== '/graph.js' || graphEnabled)) {
      const [file, type] = contentFiles.get(path);
      res.writeHead(200, { 'Content-Type': type });
      res.end(readFileSync(new URL(`../web/${file}`, import.meta.url)));
      return;
    }
    if (get && path === '/api/health') {
      const personaVersion = personas?.active()?.id;
      json(res, 200, { status: 'ok', synthetic: true, adapter, restartedTurns,
        ...(bilibili && { bilibili: true }), ...(voiceEnabled && { voice: true }), ...(graphEnabled && { graph: true }),
        ...(personaVersion && { persona_version: personaVersion }) });
      return;
    }
    const notificationAction = post && /^\/api\/notifications\/(heartbeat|shown|ack)$/u.exec(path)?.[1];
    if (notifications && notificationAction) {
      const auth = Buffer.from(req.headers.authorization ?? '');
      if (auth.length !== notificationAuth.length || !timingSafeEqual(auth, notificationAuth)) {
        throw new HttpError(401, 'notification_client_required');
      }
      const data = await body(req);
      if (notificationAction === 'heartbeat') {
        if (Object.keys(data).length) throw new HttpError(400, 'invalid_heartbeat');
        json(res, 200, notifications.heartbeat());
      } else {
        if (Object.keys(data).length !== 2 || !isNotificationReceipt(data)) {
          throw new HttpError(400, 'invalid_notification_receipt');
        }
        const stage = notifications.receipt(notificationAction, data);
        if (!stage) throw new HttpError(404, 'notification_offer_not_found');
        json(res, 200, { id: data.id, stage });
      }
      return;
    }
    if (get && path === '/api/research/inbox') {
      json(res, 200, { unread: unreadResearch(join(lab, 'state')) });
      return;
    }
    if (get && path === '/api/research/access') {
      json(res, 200, { review: researchOwner(req) });
      return;
    }
    if (get && path === '/api/research/operations') {
      if (!researchOwner(req)) throw new HttpError(403, 'research_owner_required');
      json(res, 200, { ...readResearchOperations(join(lab, 'state')), can_review: approvalReviewEnabled });
      return;
    }
    if ((get || post) && path === '/api/research/operations/skill') {
      if (!researchOwner(req) || (post && req.headers.origin !== base)) throw new HttpError(403, 'research_owner_required');
      if (post && !skillChangesEnabled) throw new HttpError(403, 'skill_read_only');
      const input = get ? { name: url.searchParams.get('name') } : await body(req);
      if (!isSkillName(input.name) || (post && url.search)) throw new HttpError(400, 'invalid_skill_request');
      const scope = get ? url.searchParams.get('scope') : 'workspace';
      const state = join(lab, 'state');
      const file = approvalDatabase(state, scope);
      if (!file || !existsSync(file)) throw new HttpError(404, 'skill_not_found');
      if (get) {
        const canChange = skillChangesEnabled && scope === 'workspace';
        const skill = readSkill(file, input.name, canChange);
        if (!skill) throw new HttpError(404, 'skill_not_found');
        json(res, 200, { skill, can_change: canChange });
        return;
      }
      const apply = Object.hasOwn(input, 'approval_id');
      if (apply ? Object.keys(input).length !== 2 || typeof input.approval_id !== 'string' || !approvalIdPattern.test(input.approval_id)
        : Object.keys(input).length !== 4 || typeof input.operation !== 'string' || !Object.hasOwn(skillOperations, input.operation) ||
          ![input.version, input.revision].every(value => typeof value === 'string' && skillVersionPattern.test(value))) {
        throw new HttpError(400, 'invalid_skill_request');
      }
      const research = researchDatabase(state, 'research.sqlite3');
      const db = new DatabaseSync(file);
      try {
        const approvals = new ApprovalLedger(db);
        const registry = new SkillRegistry(db, approvals);
        if (apply) {
          const { approval } = approvals.inspect(input.approval_id);
          if (approval?.kind !== 'skill_draft' || approval.workspace !== input.name) throw new HttpError(404, 'approval_not_found');
          const applied = registry.apply(input.approval_id, research);
          json(res, applied ? 200 : 409, { result: applied ? 'applied' : 'approval_unavailable' });
        } else {
          const result = registry.requestChange(input, research, skillOperations[input.operation], Date.now() + 10 * 60_000);
          const status = { requested: 201, not_found: 404, version_not_found: 404, version_changed: 409,
            invalid_transition: 409, source_changed: 409 }[result.result];
          json(res, status, result.approval ? { result: result.result, approval_id: result.approval.id } : result);
        }
      } catch (error) {
        if (['The active skill changed during approval', 'The source finding must be confirmed',
          'The approved skill or its source has changed'].includes(error.message)) {
          json(res, 409, { result: 'source_or_version_changed' });
          return;
        }
        throw error;
      } finally {
        db.close();
      }
      return;
    }
    if ((get || post) && path === '/api/research/operations/approval') {
      if (!researchOwner(req) || (post && req.headers.origin !== base)) {
        throw new HttpError(403, 'research_owner_required');
      }
      if (post && !approvalReviewEnabled) throw new HttpError(403, 'approval_read_only');
      const scope = get ? url.searchParams.get('scope') : 'workspace';
      const input = post ? await body(req) : { id: url.searchParams.get('id') };
      if (typeof input.id !== 'string' || !approvalIdPattern.test(input.id) ||
          (post && (url.search || Object.keys(input).length !== 3 ||
            !['id', 'version', 'decision'].every(key => Object.hasOwn(input, key))))) {
        throw new HttpError(400, 'invalid_approval_request');
      }
      const file = approvalDatabase(join(lab, 'state'), scope);
      if (!file || !existsSync(file)) throw new HttpError(404, 'approval_not_found');
      const ledger = new ApprovalLedger(file, { readOnly: get });
      try {
        const result = get ? ledger.preview(input.id) : ledger.reviewFromWeb(input);
        const status = { preview: 200, recorded: 200, replayed: 200, not_found: 404,
          version_changed: 409, already_decided: 409, expired: 410 }[result.result];
        const canReview = get && approvalReviewEnabled && scope === 'workspace' && result.approval?.state === 'pending';
        json(res, status, canReview ? { ...result, can_review: true } : result);
      } catch (error) {
        if (error instanceof TypeError && error.message === 'invalid_approval_review') {
          throw new HttpError(400, 'invalid_approval_review');
        }
        throw error;
      } finally {
        ledger.close();
      }
      return;
    }
    if (post && path === '/api/research/review') {
      if (!researchOwner(req) || req.headers.origin !== base) throw new HttpError(403, 'research_owner_required');
      const data = await body(req);
      if (Object.keys(data).length !== 4 || !['id', 'version', 'status', 'note'].every(key => Object.hasOwn(data, key))) {
        throw new HttpError(400, 'invalid_review');
      }
      const path = researchDatabase(join(lab, 'state'), 'research.sqlite3');
      if (!existsSync(path)) throw new HttpError(404, 'research_reference_not_found');
      const ledger = new ResearchLedger(path);
      try {
        const result = ledger.reviewFromWeb(data);
        json(res, { applied: 200, not_found: 404, version_changed: 409, same_status: 409 }[result.result], result);
      } catch (error) {
        if (error instanceof TypeError && error.message === 'invalid_review') throw new HttpError(400, 'invalid_review');
        throw error;
      } finally {
        ledger.close();
      }
      return;
    }
    if (get && path === '/api/research/runs') {
      const file = researchDatabase(join(lab, 'state'), 'public-research-jobs.sqlite3');
      json(res, 200, existsSync(file) ? readPublicResearchRuns(file, publicTopics) : { schedule: [], runs: [] });
      return;
    }
    if (get && path === '/api/research/recovery-reviews') {
      json(res, 200, { reviews: readRecoveryReviews(join(lab, 'state')) });
      return;
    }
    if (post && path === '/api/research/inbox/read') {
      if (req.headers.origin !== base) throw new HttpError(403, 'same_origin_required');
      const { id, revision } = await body(req);
      if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) {
        throw new HttpError(400, 'invalid_research_notice_revision');
      }
      const state = join(lab, 'state');
      if (!existsSync(researchDatabase(state, 'notifications.sqlite3'))) throw new HttpError(404, 'research_notice_not_found');
      const inbox = new NotificationStore(state);
      try {
        const marked = inbox.markResearchRead(id, revision);
        if (marked === 'changed') throw new HttpError(409, 'research_notice_changed');
        if (!marked) throw new HttpError(404, 'research_notice_not_found');
        json(res, 200, { id, read: true });
      } finally {
        inbox.close();
      }
      return;
    }
    const graphPage = graphEnabled && path === '/api/research/graph';
    const workbenchPage = path === '/api/research/page';
    const researchFinding = path === '/api/research/finding';
    if (get && (path === '/api/research' || graphPage || workbenchPage || researchFinding)) {
      const key = researchFinding ? url.searchParams.get('id') :
        graphPage || workbenchPage ? url.searchParams.get('after') : null;
      const topic = graphPage || workbenchPage ? url.searchParams.get('topic')?.trim() ?? '' : '';
      if ((researchFinding && key === null) || (key !== null && (!key.trim() || key.length > 256))) {
        throw new HttpError(400, 'invalid_research_reference');
      }
      if (topic.length > 100) throw new HttpError(400, 'invalid_research_topic');
      const research = researchDatabase(join(lab, 'state'), 'research.sqlite3');
      if (!existsSync(research)) {
        if (researchFinding || key !== null) throw new HttpError(404, 'research_reference_not_found');
        json(res, 200, { findings: [], ...(!graphPage && { audit: [] }), ...((graphPage || workbenchPage) && { next: null }) });
        return;
      }
      const ledger = new ResearchLedger(research, { readOnly: true });
      try {
        let result;
        if (graphPage) result = ledger.graphPage(key, topic);
        else if (workbenchPage) result = ledger.workbenchPage(key, topic);
        else if (researchFinding) result = ledger.finding(key, url.searchParams.get('audit') === '1');
        else result = ledger.read();
        if (!result) throw new HttpError(404, 'research_reference_not_found');
        json(res, 200, result);
      } finally {
        ledger.close();
      }
      return;
    }
    if (get && path === '/api/sessions') {
      json(res, 200, persistent.listSessions());
      return;
    }
    if (post && path === '/api/sessions') {
      const { project_id = null, temporary: isTemporary = false } = await body(req);
      if (!scopeIds.has(project_id) || typeof isTemporary !== 'boolean') throw new HttpError(400, 'invalid_scope');
      const store = isTemporary ? temporary : persistent;
      json(res, 201, store.createSession({ project_id, temporary: isTemporary }));
      return;
    }
    if (post && path === '/api/turns') {
      const input = await body(req);
      if (!validateTurn(input)) throw new HttpError(400, 'invalid_turn');
      const [store, session] = fromStores(db => db.session(input.session_id));
      const { turn, duplicate } = store.submit(input, session);
      if (!duplicate) {
        const job = { controller: new AbortController(), store, commitInProgress: false };
        live.set(turn.id, job);
        job.task = run(store, turn, session, job);
      }
      json(res, duplicate ? 200 : 202, { ...publicTurn(turn), duplicate });
      return;
    }
    const turnPath = /^\/api\/turns\/([0-9a-f-]{36})(?:\/(events|cancel))?$/u.exec(path);
    if (turnPath) {
      const [, id, action] = turnPath;
      const [store, turn] = fromStores(db => db.getTurn(id));
      if (get && !action) {
        json(res, 200, { ...publicTurn(turn), assistant: turn.assistant });
        return;
      }
      if (get && action === 'events') {
        streamEvents(req, res, store, turn, url);
        return;
      }
      if (post && action === 'cancel') {
        await body(req);
        const job = live.get(id);
        if (job && !job.commitInProgress) {
          store.finish(id, 'cancelled', 'turn.failed', { reason: 'cancelled' }, store.partialAnswer(id));
          job.controller.abort();
        }
        json(res, 200, publicTurn(store.getTurn(id)));
        return;
      }
    }
    const sessionPath = /^\/api\/sessions\/([0-9a-f-]{36})\/(history|graph|source|revision-preview|revision-confirm|memory-maintenance)$/u.exec(path);
    if (sessionPath) {
      const [, id, action] = sessionPath;
      const [store, session] = fromStores(db => db.session(id));
      if (get && action === 'history') {
        json(res, 200, store.history(id));
        return;
      }
      const args = memoryScope(session);
      if (get && action === 'graph' && graphEnabled) {
        const refs = session.temporary ? [] : store.graphReferences(id);
        const valid = refs.length ? await memory.call('validate_references', {
          ...args, source_refs: refs.map(({ memory_id, version }) => ({ memory_id, version })),
        }) : [];
        const current = new Set(valid.map(ref => ref.memory_id));
        json(res, 200, refs.map(ref => ({ ...ref, current: current.has(ref.memory_id) })));
        return;
      }
      if (action === 'memory-maintenance' && maintenance && !session.temporary && (get || post)) {
        if (post) {
          const data = await body(req);
          if (Object.keys(data).length) throw new HttpError(400, 'invalid_maintenance_scan');
          const result = await scanMaintenance('manual');
          if (result.status === 'failed') throw new HttpError(503, 'memory_maintenance_unavailable');
        }
        json(res, 200, maintenance.view(session.project_id));
        return;
      }
      if (get && action === 'source') {
        args.memory_id = url.searchParams.get('memory_id');
        args.version = url.searchParams.get('version');
        if (!args.memory_id || !args.version) throw new HttpError(400, 'source_reference_required');
        const source = await memory.call('source', args);
        if (!source.message && source.source_session_id && source.source_message_id) {
          source.message = store.userMessage(source.source_session_id, source.source_message_id, session.project_id);
        }
        if (source.revision_source) {
          const { evidence, resolution } = source.revision_source;
          source.revision_message = store.userMessage(evidence.session_id, evidence.message_id, session.project_id);
          if (resolution) {
            source.revision_resolution = store.userMessage(resolution.session_id, resolution.message_id, session.project_id);
          }
        }
        delete source.revision_source;
        json(res, 200, source);
        return;
      }
      if (post && action === 'revision-preview') {
        const { memory_id, version, content } = await body(req);
        if (![memory_id, version, content].every(value => typeof value === 'string' && value.length) || content.length > 12000) {
          throw new HttpError(400, 'invalid_revision');
        }
        const result = await memory.call('preview', { ...args, memory_id, version, content });
        json(res, result.status === 'preview' || result.status === 'noop' ? 200 : 409, result);
        return;
      }
      if (post && action === 'revision-confirm') {
        const { confirmation_token } = await body(req);
        const result = await memory.call('confirm', { ...args, confirmation_token });
        json(res, ['applied', 'done'].includes(result.status) ? 200 : 409, result);
        return;
      }
    }
    throw new HttpError(404, 'not_found');
  } catch (error) {
    if (res.headersSent) return res.destroy();
    if (error instanceof HttpError) json(res, error.status, { error: error.code });
    else {
      console.error('Synthetic lab request failed:', error.name);
      json(res, 500, { error: 'internal_error' });
    }
  }
});

async function shutdown() {
  clearInterval(notificationTimer);
  clearInterval(maintenanceTimer);
  for (const [id, job] of live) {
    if (job.commitInProgress) continue;
    job.store.finish(id, 'interrupted', 'turn.interrupted', { reason: 'service_stop' }, job.store.partialAnswer(id));
    job.controller.abort();
  }
  const completing = Promise.allSettled([...live.values()].map(job => job.task));
  server.close();
  server.closeAllConnections();
  privateWeb?.close();
  privateWeb?.closeAllConnections();
  privateWeb?.closeWebSockets();
  await completing;
  await maintenance?.settle();
  notifications?.close();
  memory.close();
  persistent.close();
  temporary.close();
  personas?.close();
}

try {
  await memory.call('health');
  if (process.env.SAYA_LAB_MEMORY_MAINTENANCE === '1') {
    const interval = Number(process.env.SAYA_LAB_MEMORY_SCAN_MS ?? 6 * 60 * 60 * 1000);
    if (!Number.isSafeInteger(interval) || interval < 100 || interval > 2_147_483_647) {
      throw new Error('Invalid memory maintenance scan interval');
    }
    maintenance = new MemoryMaintenance(persistent, memory);
    const fixtureMode = process.env.SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES;
    if (['1', 'comparison', 'context', 'semantic'].includes(fixtureMode)) {
      await memory.call('maintenance_fixtures', {
        comparison: fixtureMode === 'comparison', context: fixtureMode === 'context', semantic: fixtureMode === 'semantic',
      });
    }
    await scanMaintenance('startup');
    maintenanceTimer = setInterval(() => { void scanMaintenance('timer'); }, interval);
  }
  const port = Number(process.env.SAYA_LAB_PORT ?? '8787');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid lab port');
  const privatePort = Number(process.env.SAYA_LAB_PRIVATE_WEB_PORT ?? 0);
  if (benchmarkVoice && (port === 8807 || privatePort)) throw new Error('Benchmark voice requires an isolated loopback web server');
  if (privatePort) {
    if (!Number.isSafeInteger(privatePort) || privatePort < 1 || privatePort > 65535 || privatePort === port) {
      throw new Error('Invalid private gateway port');
    }
    researchOwnerToken = Buffer.from(randomBytes(32).toString('hex'));
    privateWeb = createPrivateWeb({ host: process.env.SAYA_LAB_PRIVATE_WEB_HOST,
      owner: process.env.SAYA_LAB_PRIVATE_WEB_OWNER, upstreamPort: port, legacyPort: 8000,
      researchOwnerToken: researchOwnerToken.toString() });
    privateWeb.on('error', error => {
      console.error(error.code ?? error.name);
      void shutdown();
      process.exitCode = 1;
    });
  }
  const tokenFile = process.env.SAYA_LAB_NOTIFY_TOKEN_FILE;
  if (tokenFile) {
    const stat = lstatSync(tokenFile);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
      throw new Error('Notification token file must be an owner-only regular file');
    }
    const token = readFileSync(tokenFile, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/u.test(token)) throw new Error('Invalid notification token');
    notificationAuth = Buffer.from(`Bearer ${token}`);
    notifications = new NotificationStore(join(lab, 'state'), { profile: process.env.SAYA_LAB_NOTIFY_PROFILE });
    notifications.tick();
    notificationTimer = setInterval(() => {
      try {
        notifications.tick();
      } catch (error) {
        console.error('Notification routing failed:', error.code ?? error.name);
      }
    }, 2000);
  }
  server.listen(port, '127.0.0.1', () => {
    privateWeb?.listen(privatePort, '127.0.0.1');
    console.log(`SAYA_READY http://127.0.0.1:${server.address().port}`);
  });
  server.on('error', error => {
    console.error(error.code ?? error.name);
    void shutdown();
    process.exitCode = 1;
  });
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
} catch (error) {
  clearInterval(notificationTimer);
  clearInterval(maintenanceTimer);
  await maintenance?.settle();
  notifications?.close();
  memory.close();
  persistent.close();
  temporary.close();
  personas?.close();
  console.error(error.message);
  process.exitCode = 1;
}
