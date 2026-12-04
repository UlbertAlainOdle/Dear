import { researchReview } from '/research-review.js?v=1';

const statusText = { pending: '待验证', confirmed: '已确认', refuted: '已推翻', parked: '搁置' };
const confidenceText = { low: '低', medium: '中', high: '高' };
const actions = {
  candidate_published: '提交候选',
  status_reviewed: '操作者审阅',
  forbidden_action: '拦截研究越权动作',
  invalid_source: '拒绝未经核实的来源',
  invalid_candidate: '拒绝无效候选',
};
const deniedOperations = { confirm: '确认研究结论', write_persona: '改写人格', send_cloud: '发往云端', unknown: '未知动作' };
const reviewers = { local_operator: '本机操作者', tailscale_owner: 'Tailscale 主人' };
const find = id => document.getElementById(id);
let canReview = false;

function text(tag, value, className) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}

function showFinding(finding, searchable, reviewMessage = '') {
  const article = document.createElement('article');
  article.className = 'finding';
  article.id = finding.id;
  const title = text('h3', finding.topic);
  article.append(title, text('p', finding.claim), text('p',
    `${statusText[finding.status]} · 证据把握${confidenceText[finding.confidence]}`, 'finding-status'));
  const evidence = document.createElement('details');
  evidence.append(text('summary', '来源与反例'));
  if (finding.retrieval) {
    const { provider, retrieved_at, synthesis, searches, previous_retrieval } = finding.retrieval;
    let method = synthesis === 'local_model' ? '本地模型根据摘要提出候选' : '仅检索到摘要，待整理';
    if (previous_retrieval) method = `本次无新摘要，沿用 ${new Date(previous_retrieval).toLocaleString('zh-CN')} 的资料`;
    evidence.append(text('p', `${provider} · ${new Date(retrieved_at).toLocaleString('zh-CN')} · ${method}`));
    for (const entry of searches) {
      evidence.append(text('p', `${entry.query} · ${entry.unavailable ? '检索失败' : `新增 ${entry.count} 条`}`, 'finding-id'));
    }
  }
  for (const source of finding.evidence) {
    const relation = source.relation === 'contradicts' ? (finding.retrieval ? '潜在反例 · 摘要待核' : '反例') :
      (finding.retrieval ? '摘要待核' : '支持');
    const heading = text('p', `${relation} · `);
    const sourceUrl = source.url && URL.canParse(source.url) ? new URL(source.url) : null;
    if (sourceUrl?.protocol === 'https:') {
      const link = text('a', source.title);
      link.href = sourceUrl.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      heading.append(link);
    } else {
      heading.append(source.title);
    }
    evidence.append(heading, text('blockquote', source.quote));
  }
  evidence.append(text('p', finding.counterexample_note));
  const meta = text('p', `版本 ${finding.version} · ${finding.id}`, 'finding-id');
  if (searchable) {
    const audit = text('a', '查看本条审计');
    audit.href = `/research?${new URLSearchParams({ finding: finding.id, audit: '1' })}#${encodeURIComponent(finding.id)}`;
    meta.append(' · ', audit);
  }
  const discuss = text('button', '在聊天里讨论', 'secondary');
  discuss.type = 'button';
  const feedback = text('p', '', 'finding-id');
  feedback.setAttribute('role', 'status');
  feedback.hidden = true;
  discuss.onclick = () => {
    const error = window.SayaResearchReturn
      ? window.SayaResearchReturn({ id: finding.id, version: finding.version, topic: finding.topic })
      : '暂时无法返回聊天。可以从聊天页重新打开研究。';
    feedback.textContent = error || '引用已放进原聊天的输入区。';
    feedback.hidden = false;
  };
  article.append(evidence, meta, discuss, feedback);
  if (canReview) article.append(researchReview(finding, statusText, (record, notice) => {
    const updated = showFinding(record, searchable, notice);
    updated.querySelector('details').open = evidence.open;
    article.replaceWith(updated);
    showAudit(record.audit, record.topic);
    updated.querySelector('.finding-review summary')?.focus({ preventScroll: true });
  }, reviewMessage));
  return article;
}

const operationsAnchor = () => ['#operations', '#research-runs', '#recovery-reviews'].includes(location.hash);
const query = new URLSearchParams(location.search);
let anchor = location.hash.slice(1);
try { anchor = decodeURIComponent(anchor); } catch { /* retain legacy anchors */ }
let view = { topic: '', cursors: [null], focus: query.get('finding') || (operationsAnchor() ? '' : anchor),
  recordAudit: query.get('audit') === '1' };
let next = null;
const button = find('refresh-research');
const status = find('research-status');
const filter = find('research-filter');
const search = find('research-search');
const previous = find('research-previous');
const following = find('research-next');
const runPanel = find('operations');
let readingRuns = false;
let readingSupervision = false;
const approvalStates = { pending: '待审批', approved: '已批准 · 待领取', denied: '已拒绝', claimed: '已领取',
  applied: '已应用', failed: '执行失败', expired: '已过期' };
const approvalKinds = { code_change: '代码改动', skill_draft: 'Skill', configuration: '配置' };
const localTime = time => new Date(time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });

async function refreshRuns() {
  if (readingRuns) return;
  readingRuns = true;
  const status = find('research-runs-status');
  const list = find('research-run-list');
  status.textContent = '正在读取计划与运行记录。';
  list.replaceChildren();
  try {
    const response = await fetch('/api/research/runs', { cache: 'no-store' });
    if (!response.ok) throw new Error('research_runs_unavailable');
    const { schedule, runs } = await response.json();
    const states = { queued: '排队中', running: '运行中', retry_pending: '等待续跑', skipped: '已过期', completed: '已完成' };
    const publication = { delivered: '站内台账已登记', ready: '等待登记', sending: '正在登记', unknown: '登记结果待核对' };
    const next = schedule[0]?.next_at;
    status.textContent = next ? `最早待调度 ${localTime(next)}（北京时间）。`
      : runs.length ? '以下时间均为北京时间。' : '这里还没有每日公开研究的运行记录。';
    list.replaceChildren(...runs.map(run => {
      const missed = run.missed_slots ? ` · 另有 ${run.missed_slots} 个旧时段合并过期` : '';
      const receipt = publication[run.publication];
      return text('li', `${localTime(run.scheduled_at)} · ${run.topic} · ${states[run.status] ?? run.status}`
        + (receipt ? ' · ' + receipt : '') + missed);
    }));
  } catch {
    status.textContent = '暂时无法读取每日运行记录。可以点「刷新」重试。';
  } finally {
    readingRuns = false;
  }
}

function supervisionSection(label, scope, ledger, approvalPreview, skillDetail) {
  const section = document.createElement('section');
  section.append(text('h4', label));
  if (!ledger) {
    section.append(text('p', '暂无已登记的审批或 Skill。'));
    return section;
  }
  let pending = ledger.pending;
  const count = text('p', `${pending} 项待审批`);
  section.append(count);
  if (ledger.approvals.length) {
    const rows = document.createElement('ul');
    rows.append(...ledger.approvals.map(approval => {
      const item = document.createElement('li');
      const details = document.createElement('details');
      const summary = text('summary', '');
      const stamp = text('p', '');
      const expiry = text('p', '');
      const digest = text('p', '', 'finding-id');
      let displayed = approval.display_state;
      function update(info) {
        if (info.state !== displayed) {
          if (displayed === 'pending') pending--;
          if (info.state === 'pending') pending++;
          count.textContent = `${pending} 项待审批`;
          displayed = info.state;
        }
        const kind = info.kind ?? approval.kind;
        summary.textContent = `${approvalKinds[kind] ?? kind} · ${info.workspace ?? approval.workspace} · ${approvalStates[displayed] ?? displayed}`;
        if (info.last_at) stamp.textContent = `最近记录 ${localTime(info.last_at)}（北京时间）`;
        stamp.hidden = !stamp.textContent;
        if (info.expires_at) expiry.textContent = `有效期至 ${localTime(info.expires_at)}（北京时间）`;
        if (info.digest) digest.textContent = `差异摘要 ${info.digest}`;
      }
      update({ ...approval, state: approval.display_state });
      details.append(summary, stamp, expiry, text('p', `审批编号 ${approval.id}`, 'finding-id'), digest);
      if (approvalPreview) details.append(approvalPreview(approval.id, scope, update));
      item.append(details);
      return item;
    }));
    section.append(rows);
  }
  section.append(text('h5', '已登记的 Skills'));
  if (ledger.skills.length) {
    const rows = document.createElement('ul');
    rows.className = 'skill-list';
    rows.append(...ledger.skills.map(skill => {
      const row = document.createElement('li');
      if (skillDetail) row.append(skillDetail(skill, scope, approvalPreview));
      else row.textContent = `${skill.name} · ${skill.enabled ? '已启用' : '已停用'}`;
      return row;
    }));
    section.append(rows);
  } else section.append(text('p', '暂无已登记的 Skill。'));
  return section;
}

async function refreshSupervision() {
  if (!canReview || readingSupervision) return;
  readingSupervision = true;
  const status = find('research-operations-status');
  status.textContent = '正在读取审批状态。';
  try {
    const [response, preview, skills] = await Promise.all([
      fetch('/api/research/operations', { cache: 'no-store' }),
      import('/research-approval.js?v=1').catch(() => null),
      import('/research-skill.js?v=1').catch(() => null),
    ]);
    if (!response.ok) throw new Error();
    const data = await response.json();
    const sections = [supervisionSection('当前工作区', 'workspace', data.workspace, preview?.approvalPreview, skills?.skillDetail)];
    if (data.rehearsal) {
      sections.push(supervisionSection('受控开发演练记录', 'rehearsal', data.rehearsal, preview?.approvalPreview, skills?.skillDetail));
    }
    find('research-operations-list').replaceChildren(...sections);
    status.textContent = data.can_review ? '请先查看固定差异，再决定是否批准。'
      : '此处只读。需要处理审批时，请到 Spark 本机操作端。';
  } catch {
    status.textContent = '暂时无法读取审批，请刷新后重试。';
  } finally {
    readingSupervision = false;
  }
}

async function refreshRecoveryReviews() {
  const status = find('recovery-reviews-status');
  const list = find('recovery-reviews-list');
  status.textContent = '正在读取恢复复核。';
  try {
    const response = await fetch('/api/research/recovery-reviews', { cache: 'no-store' });
    if (!response.ok) throw new Error('recovery_review_unavailable');
    const { reviews } = await response.json();
    list.replaceChildren(...reviews.map(review => {
      const label = `${localTime(review.scheduled_at)} · ${review.passed ? '通过' : '待检查'}`;
      const files = review.restored_files === null ? '' : ` · 核对 ${review.restored_files} 个恢复文件`;
      return text('li', `${label}${files} · 演练结束于 ${localTime(review.finished_at)}`);
    }));
    status.textContent = reviews.length ? '' : '暂无恢复复核记录。';
  } catch {
    status.textContent = '暂时无法读取恢复复核，请刷新重试。';
  }
}

function refreshOperations() {
  if (!runPanel.open) return;
  void refreshRuns();
  void refreshSupervision();
  if (!find('recovery-reviews-panel').hidden) void refreshRecoveryReviews();
}

runPanel.addEventListener('toggle', refreshOperations);

function openOperations() {
  if (!operationsAnchor()) return false;
  runPanel.open = true;
  if (location.hash === '#recovery-reviews') {
    find('recovery-reviews-panel').hidden = false;
    void refreshRecoveryReviews();
    find('recovery-reviews').scrollIntoView();
  } else runPanel.scrollIntoView();
  return true;
}

function showAudit(audit, title) {
  const scope = find('audit-scope');
  scope.hidden = !title;
  scope.textContent = title ? `当前记录 · ${title}` : '';
  if (title) scope.parentElement.open = true;
  find('audit-log').replaceChildren(...audit.map(event => {
    const stamp = new Date(event.at).toLocaleString('zh-CN');
    const transition = event.to_status ? ` · ${statusText[event.from_status]} → ${statusText[event.to_status]}` : '';
    const actor = reviewers[event.actor] ? ' · ' + reviewers[event.actor] : '';
    const description = event.action === 'forbidden_action' ? deniedOperations[event.note] : event.note;
    const note = description ? ` · ${description}` : '';
    return text('li', `${stamp} · ${actions[event.action]}${actor}${transition}${note} · ${event.finding_id}`);
  }));
}

async function refreshInbox() {
  const response = await fetch('/api/research/inbox');
  if (!response.ok) throw new Error('inbox_read_failed');
  const { unread } = await response.json();
  find('inbox-status').textContent = '';
  find('research-inbox').hidden = !unread.length;
  find('research-inbox-title').textContent = unread.some(notice => notice.id.startsWith('recovery:'))
    ? '站内待阅' : '研究待阅';
  find('research-notices').replaceChildren(...unread.map(notice => {
    const item = document.createElement('li');
    const findings = (notice.findings ?? []).map(finding => ({
      title: finding.topic, path: '/research#' + encodeURIComponent(finding.id),
    }));
    if (!findings.length || notice.path.startsWith('/research#') && !findings.some(finding => finding.path === notice.path)) {
      findings.unshift(notice);
    }
    const links = findings.map(finding => {
      const link = text('a', finding.title);
      link.href = finding.path;
      return link;
    });
    const read = text('button', '标为已读', 'secondary');
    read.type = 'button';
    read.onclick = async () => {
      read.disabled = true;
      try {
        const response = await fetch('/api/research/inbox/read', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: notice.id, revision: notice.revision }),
        });
        if (response.status === 409) {
          await refreshInbox();
          find('inbox-status').textContent = '有新的研究结果。请核对后再标为已读。';
          return;
        }
        if (!response.ok) throw new Error('read_failed');
        item.remove();
        find('research-inbox').hidden = !find('research-notices').childElementCount;
      } catch {
        read.textContent = '标为已读失败，重试';
        read.disabled = false;
      }
    };
    item.append(text('time', new Date(Number(notice.id.split(':')[1])).toLocaleDateString('zh-CN', {
      timeZone: 'Asia/Shanghai',
    })), ' · ');
    for (const [index, link] of links.entries()) item.append(index ? ' · ' : '', link);
    item.append(' ', read);
    return item;
  }));
}

async function refresh(target = view) {
  if (button.disabled) return;
  button.disabled = true;
  void refreshInbox().catch(() => {});
  search.disabled = previous.disabled = following.disabled = true;
  try {
    const params = new URLSearchParams();
    const after = target.cursors.at(-1);
    if (after) params.set('after', after);
    if (target.topic) params.set('topic', target.topic);
    let response = await fetch(`/api/research/page?${params}`);
    const searchable = response.status !== 404 || params.size > 0;
    if (!searchable) response = await fetch('/api/research');
    if (!response.ok) throw new Error('read_failed');
    const data = await response.json();
    const { findings } = data;
    let audit = data.audit;
    let scopeTitle;
    let linkedUnavailable = false;
    const linkedIndex = findings.findIndex(finding => finding.id === target.focus);
    if (target.focus && (linkedIndex === -1 || target.recordAudit)) {
      const detail = new URLSearchParams({ id: target.focus });
      if (target.recordAudit) detail.set('audit', '1');
      const linked = await fetch(`/api/research/finding?${detail}`);
      if (linked.ok) {
        const record = await linked.json();
        if (linkedIndex === -1) findings.unshift(record);
        else findings[linkedIndex] = record;
        if (target.recordAudit && Array.isArray(record.audit)) {
          audit = record.audit;
          scopeTitle = record.topic;
        }
      } else if (linked.status === 404) linkedUnavailable = true;
      else throw new Error('detail_read_failed');
    }
    find('findings').replaceChildren(...findings.map(finding => showFinding(finding, searchable)));
    showAudit(audit, scopeTitle);
    if (scopeTitle) find('audit-scope').scrollIntoView();
    else if (target.focus) {
      const finding = find(target.focus);
      const evidence = finding?.querySelector('details');
      if (evidence) {
        evidence.open = true;
        finding.scrollIntoView();
      }
    }
    view = target;
    next = data.next ?? null;
    filter.hidden = !searchable;
    find('research-pages').hidden = !searchable || (!next && view.cursors.length === 1);
    if (!target.focus && !operationsAnchor() && (location.search || location.hash)) history.replaceState(null, '', '/research');
    status.textContent = linkedUnavailable ? '这条研究记录暂不可用。' :
      findings.length ? (searchable ? `第 ${view.cursors.length} 页 · ${findings.length} 条记录` : `共读取 ${findings.length} 条记录`) :
        target.topic ? '没有匹配的研究记录。' : '台账为空，可以在 Spark 终端运行合成研究。';
  } catch {
    status.textContent = '台账读取失败，请刷新重试。';
  } finally {
    button.disabled = false;
    search.disabled = false;
    previous.disabled = view.cursors.length === 1;
    following.disabled = !next;
  }
}

const browse = (topic, cursors) => refresh({ topic, cursors });
button.onclick = () => {
  void refresh();
  refreshOperations();
};
window.addEventListener('hashchange', () => {
  if (!location.hash || openOperations()) return;
  let focus = location.hash.slice(1);
  try { focus = decodeURIComponent(focus); } catch { /* retain legacy anchors */ }
  void refresh({ ...view, focus, recordAudit: false });
});
filter.onsubmit = event => {
  event.preventDefault();
  void browse(find('research-topic').value.trim(), [null]);
};
previous.onclick = () => browse(view.topic, view.cursors.slice(0, -1));
following.onclick = () => browse(view.topic, [...view.cursors, next]);
async function start() {
  try {
    const response = await fetch('/api/research/access', { cache: 'no-store' });
    if (response.ok) canReview = (await response.json()).review === true;
  } catch {
    // The workbench can continue to display existing results when authorization is unavailable.
  }
  const hint = find('research-review-access');
  hint.textContent = canReview ? '' : '可在 Spark 本机操作端审阅。';
  hint.hidden = canReview;
  find('research-supervision').hidden = !canReview;
  openOperations();
  await refresh();
  if (operationsAnchor()) (location.hash === '#recovery-reviews' ? find('recovery-reviews') : runPanel).scrollIntoView();
}
void start();
