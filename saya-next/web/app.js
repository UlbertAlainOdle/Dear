import { setupVoice } from './voice.js';

const byId = id => document.getElementById(id);
const status = byId('status');
const messages = byId('messages');
const source = byId('source');
const graph = byId('graph');
const graphButton = byId('view-graph');
const messageInput = byId('message');
const send = byId('send');
const cancel = byId('cancel');
const terminal = new Set(['turn.completed', 'turn.failed', 'turn.interrupted']);
const labels = { tea: '茶杯实验', other: '另一项目', lamp: '台灯实验', none: '无项目' };
let selected;
let active;
let connection;
let pending;
let graphRequest;
let graphTopic = '';
let sourceRequest;

async function api(path, payload) {
  const response = await fetch(path, payload === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok) {
    const meanings = { memory_version_changed: '记忆已修订，请重新提问以查看新来源。', turn_in_progress: '当前回复仍在生成。' };
    throw new Error(meanings[result.error] ?? result.error ?? result.status ?? `HTTP ${response.status}`);
  }
  return result;
}

function text(tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}

function button(value, onClick) {
  const element = text('button', value, 'secondary');
  element.type = 'button';
  element.addEventListener('click', onClick);
  return element;
}

function sessionName(session) {
  return session.temporary ? '临时会话' : `${labels[session.project_id ?? 'none']} · ${session.id.slice(0, 6)}`;
}

function updateButtons() {
  send.disabled = !selected || Boolean(active);
  cancel.disabled = !active;
}

function closeStream() {
  connection?.close();
  connection = undefined;
  active = undefined;
  updateButtons();
}

async function listSessions() {
  const sessions = await api('/api/sessions');
  byId('sessions').replaceChildren(...sessions.map(session => {
    const link = button(sessionName(session), () => openSession(session).catch(showError));
    if (session.id === selected?.id) link.setAttribute('aria-current', 'true');
    return link;
  }));
  return sessions;
}

function addSourceControls(turn, refs, session) {
  for (const ref of refs) {
    const control = button('查看记忆来源', () => openSource(ref, session).catch(showError));
    control.classList.add('source-button');
    turn.append(control);
  }
}

function addPublicLink(turn, source) {
  if (!source?.url || !source.fields?.length) return;
  const url = new URL(source.url);
  if (url.protocol !== 'https:' || !['www.bilibili.com', 'x.com'].includes(url.hostname)) return;
  const link = text('a', '打开公开来源', 'source-button');
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  turn.append(link);
}

function setTurnStatus(element, state) {
  const descriptions = {
    completed: '', cancelled: '已停止', failed: '生成失败', interrupted: '回复中断',
    model_output_limit: '回复达到输出上限，已保留现有内容',
  };
  element.textContent = descriptions[state] ?? '';
}

function renderTurn(user, answer = '', state) {
  const turn = text('article', '', 'turn');
  turn.append(text('p', user, 'user'));
  const assistant = text('p', answer, 'assistant');
  const indicator = text('p', '', 'message-status');
  setTurnStatus(indicator, state);
  turn.append(assistant, indicator);
  messages.append(turn);
  return { turn, assistant, indicator };
}

function follow(turnId, render, session) {
  closeStream();
  active = turnId;
  updateButtons();
  status.textContent = '正在回复';
  const stream = new EventSource(`/api/turns/${turnId}/events`);
  connection = stream;
  let last = -1;
  stream.onmessage = ({ data }) => {
    if (connection !== stream) return;
    const event = JSON.parse(data);
    if (event.sequence <= last) return;
    last = event.sequence;
    status.textContent = '正在回复';
    if (event.type === 'assistant.message.delta') render.assistant.textContent += event.public_payload.delta;
    if (event.type === 'memory.sources') addSourceControls(render.turn, event.public_payload.source_refs, session);
    if (terminal.has(event.type)) {
      if (event.type === 'turn.completed') addPublicLink(render.turn, event.public_payload.public_link);
      const state = event.type.split('.')[1];
      const reason = event.public_payload.reason;
      const label = reason === 'cancelled' || reason === 'model_output_limit' ? reason : state;
      setTurnStatus(render.indicator, label);
      status.textContent = '';
      closeStream();
      if (!graph.hidden) openGraph(session).catch(showError);
    }
  };
  stream.onerror = () => { if (connection === stream) status.textContent = '连接中断，正在重连'; };
}

async function openSession(session) {
  closeStream();
  selected = session;
  pending = undefined;
  sourceRequest = undefined;
  source.hidden = true;
  closeGraph();
  graphButton.disabled = session.temporary;
  status.textContent = '';
  messages.replaceChildren();
  byId('conversation-title').textContent = sessionName(session);
  if (!session.temporary) localStorage.setItem('saya-lab-session', session.id);
  const history = await api(`/api/sessions/${session.id}/history`);
  if (selected !== session) return;
  for (const entry of history) {
    const render = renderTurn(entry.content, entry.assistant ?? '', entry.status);
    if (entry.status === 'running') follow(entry.id, render, session);
    else {
      addSourceControls(render.turn, entry.source_refs, session);
      addPublicLink(render.turn, entry.public_link);
    }
  }
  updateButtons();
  await listSessions();
}

async function openSource(ref, session) {
  const request = Symbol();
  sourceRequest = request;
  source.hidden = true;
  const query = new URLSearchParams({ memory_id: ref.memory_id, version: ref.version });
  const result = await api(`/api/sessions/${session.id}/source?${query}`);
  if (session !== selected || sourceRequest !== request) return;
  const label = text('label', '纠正记忆');
  const input = document.createElement('textarea');
  input.setAttribute('aria-label', '纠正记忆');
  input.required = true;
  input.maxLength = 1200;
  input.value = result.text;
  label.append(input);
  const form = document.createElement('form');
  form.append(label);
  const preview = text('button', '预览修改', 'secondary');
  const diff = document.createElement('div');
  form.append(preview, diff);
  source.replaceChildren(text('h3', '记忆来源'), text('blockquote', result.message?.content ?? '原消息不可用'),
    text('p', `当前记忆：${result.text}`), form, button('关闭来源', () => { source.hidden = true; }));
  if (result.revision_message) {
    form.before(text('p', '最近一次修订依据'), text('blockquote', result.revision_message.content));
  }
  if (result.revision_resolution) {
    form.before(text('p', '对话中的澄清答复'), text('blockquote', result.revision_resolution.content));
  }
  source.hidden = false;
  form.onsubmit = async event => {
    event.preventDefault();
    preview.disabled = true;
    try {
      const proposal = await api(`/api/sessions/${session.id}/revision-preview`, {
        memory_id: ref.memory_id, version: ref.version, content: input.value,
      });
      if (proposal.status === 'noop') {
        diff.replaceChildren(text('p', '内容没有变化。'));
        return;
      }
      const proposedText = input.value;
      const confirm = button('确认纠错', async () => {
        if (input.value !== proposedText) { diff.replaceChildren(text('p', '内容已变，请重新预览。')); return; }
        confirm.disabled = true;
        try {
          await api(`/api/sessions/${session.id}/revision-confirm`, { confirmation_token: proposal.confirmation_token });
          diff.replaceChildren(text('p', '记忆已更新。可以再次提问验证召回。'));
          if (selected === session && !graph.hidden) await openGraph(session);
        } catch (error) { diff.replaceChildren(text('p', error.message)); }
      });
      diff.replaceChildren(text('p', `原文：${proposal.old}`), text('p', `新版本：${proposal.new}`), confirm);
    } catch (error) { diff.replaceChildren(text('p', error.message)); }
    finally { preview.disabled = false; }
  };
}

function showError(error) { status.textContent = error.message; }

function closeGraph() {
  graphRequest = undefined;
  graphTopic = '';
  graph.hidden = true;
  graph.replaceChildren();
  graphButton.setAttribute('aria-expanded', 'false');
}

async function openGraph(session) {
  const request = Symbol();
  graphRequest = request;
  graph.hidden = false;
  graphButton.setAttribute('aria-expanded', 'true');
  graph.replaceChildren(text('p', '正在读取图谱…'));
  const topic = graphTopic;
  const loadResearch = ({ after, topic }) => {
    const query = new URLSearchParams();
    if (after) query.set('after', after);
    if (topic) query.set('topic', topic);
    return api(`/api/research/graph?${query}`);
  };
  try {
    const [{ showGraph }, references, researchPage] = await Promise.all([
      import('./graph.js'), api(`/api/sessions/${session.id}/graph`), loadResearch({ topic }),
    ]);
    if (graphRequest !== request) return;
    showGraph(graph, references, {
      first: researchPage, topic, load: loadResearch,
      onTopic: value => { if (graphRequest === request) graphTopic = value; },
    }, ref => {
      openSource(ref, session).then(() => {
        if (selected === session) source.querySelector('textarea')?.focus();
      }).catch(showError);
    });
  } catch (error) {
    if (graphRequest === request) {
      graph.replaceChildren(text('p', '图谱读取失败。关闭后可重新打开。'));
      showError(error);
    }
  }
}

graphButton.onclick = () => { if (graph.hidden) void openGraph(selected); else closeGraph(); };

byId('new-session').onsubmit = async event => {
  event.preventDefault();
  try {
    await openSession(await api('/api/sessions', {
      project_id: byId('project').value || null, temporary: byId('temporary').checked,
    }));
  } catch (error) { showError(error); }
};

byId('compose').onsubmit = async event => {
  event.preventDefault();
  if (!selected || active || send.disabled || !messageInput.value.trim()) return;
  const session = selected;
  const content = messageInput.value;
  if (pending?.content !== content || pending?.session_id !== session.id) {
    pending = { commit_id: crypto.randomUUID(), session_id: session.id, content };
  }
  send.disabled = true;
  try {
    const result = await api('/api/turns', pending);
    if (session !== selected) return;
    pending = undefined;
    messageInput.value = '';
    follow(result.turn_id, renderTurn(content), session);
  } catch (error) { showError(error); updateButtons(); }
};

cancel.onclick = async () => {
  try { if (active) await api(`/api/turns/${active}/cancel`, {}); }
  catch (error) { showError(error); }
};

try {
  const health = await api('/api/health');
  graphButton.hidden = !health.graph;
  const modes = { 'pi-faux': 'Pi 离线桩', 'pi-local': 'Pi 本地模型', stub: '契约桩' };
  byId('lab-status').textContent = `隔离实验 · ${modes[health.adapter]}`;
  byId('bilibili-login').hidden = !health.bilibili;
  byId('original-chat').hidden = !health.bilibili || location.protocol !== 'https:';
  if (health.voice) {
    byId('voice-controls').hidden = false;
    byId('voice-preview').hidden = false;
    setupVoice({ input: messageInput, mute: byId('voice-mute'), record: byId('voice-record'), speak: byId('voice-speak'),
      preview: { button: byId('voice-sample'), feedback: byId('voice-preview-status'), profile: byId('voice-profile') },
      status: byId('voice-status'), lastReply: () => {
        const replies = messages.querySelectorAll('.assistant');
        return !active && replies[replies.length - 1]?.textContent;
      } });
  }
  const sessions = await listSessions();
  const previous = sessions.find(session => session.id === localStorage.getItem('saya-lab-session'));
  await openSession(previous ?? sessions[0] ?? await api('/api/sessions', { project_id: 'tea' }));
} catch (error) { showError(error); }
