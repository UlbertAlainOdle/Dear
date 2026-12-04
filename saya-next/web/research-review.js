const decisions = { confirmed: '确认', refuted: '推翻', parked: '搁置' };
const drafts = new Map();

function node(tag, label) {
  const element = document.createElement(tag);
  if (label) element.textContent = label;
  return element;
}

function action(label, type = 'button') {
  const element = node('button', label);
  element.type = type;
  element.className = 'secondary';
  return element;
}

export function researchReview(finding, statusText, replace, message = '') {
  const review = node('details');
  review.className = 'finding-review';
  const draft = drafts.get(finding.id);
  review.open = Boolean(draft || message);
  const form = node('form');
  const statusLabel = node('label', '审阅结果');
  const decision = node('select');
  decision.required = true;
  decision.add(new Option('请选择', ''));
  for (const [status, label] of Object.entries(decisions)) {
    if (status !== finding.status) decision.add(new Option(label, status));
  }
  if (draft?.status && draft.status !== finding.status) decision.value = draft.status;
  statusLabel.append(decision);

  const noteLabel = node('label', '审阅依据');
  const note = node('textarea');
  note.rows = 3;
  note.maxLength = 600;
  note.required = true;
  note.value = draft?.note ?? '';
  noteLabel.append(note);

  const preview = action('预览变更', 'submit');
  const confirm = action('确认提交审阅');
  const reload = action('读取最新版本');
  reload.hidden = true;
  const change = node('div');
  change.className = 'review-preview';
  change.hidden = true;
  const difference = node('p');
  const reason = node('p');
  change.append(difference, reason, confirm);
  const feedback = node('p', message);
  feedback.className = 'review-feedback';
  feedback.setAttribute('role', 'status');
  form.append(statusLabel, noteLabel, preview, change, reload, feedback);
  review.append(node('summary', '审阅这条研究'), form);
  let proposed;
  let busy = false;
  let needsReload = false;

  function updateControls() {
    decision.disabled = note.disabled = busy;
    preview.disabled = busy || needsReload;
    confirm.disabled = busy || !proposed || needsReload;
    reload.disabled = busy;
  }

  function clearPreview() {
    proposed = undefined;
    change.hidden = true;
    updateControls();
  }

  form.addEventListener('input', () => {
    drafts.set(finding.id, { status: decision.value, note: note.value });
    clearPreview();
    if (!needsReload) feedback.textContent = '';
  });

  form.onsubmit = event => {
    event.preventDefault();
    if (busy || needsReload) return;
    const justification = note.value.trim();
    if (!justification) {
      feedback.textContent = '请填写审阅依据。';
      note.focus();
      return;
    }
    proposed = { id: finding.id, version: finding.version, status: decision.value, note: justification };
    difference.textContent = `版本 ${finding.version} · ${statusText[finding.status]} → ${statusText[proposed.status]}`;
    reason.textContent = justification;
    change.hidden = false;
    confirm.focus();
    updateControls();
  };

  confirm.onclick = async () => {
    if (!proposed || busy || needsReload) return;
    busy = true;
    updateControls();
    try {
      const response = await fetch('/api/research/review', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(proposed),
      });
      const result = await response.json();
      if (response.ok && result.result === 'applied') {
        drafts.delete(finding.id);
        replace({ ...result.finding, audit: result.audit }, '审阅已记录。');
        return;
      }
      needsReload = true;
      if (response.status === 409) {
        feedback.textContent = '这条研究已变化。草稿已保留，请读取最新版本后重新预览。';
      } else if (response.status === 403) {
        feedback.textContent = '请使用获准的 Tailscale 账号审阅。';
      } else {
        feedback.textContent = '暂时无法确认提交结果。请读取最新版本核对。';
      }
      clearPreview();
      reload.hidden = false;
    } catch {
      needsReload = true;
      clearPreview();
      reload.hidden = false;
      feedback.textContent = '暂时无法确认提交结果。请读取最新版本核对。';
    } finally {
      busy = false;
      updateControls();
    }
  };

  reload.onclick = async () => {
    if (busy) return;
    busy = true;
    updateControls();
    try {
      const response = await fetch('/api/research/finding?' + new URLSearchParams({ id: finding.id, audit: '1' }), { cache: 'no-store' });
      if (!response.ok) throw new Error();
      replace(await response.json(), '已读取最新版本。请核对后重新预览。');
    } catch {
      feedback.textContent = '暂时无法读取最新版本，草稿仍在。';
    } finally {
      busy = false;
      updateControls();
    }
  };
  return review;
}
