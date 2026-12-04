(() => {
  'use strict';

  const modal = document.getElementById('memory-modal');
  const panel = document.getElementById('saya-memory-detail');
  const memoryList = document.getElementById('modal-body');
  if (!panel || !modal || !memoryList) return;
  const states = { active: '生效中', archived: '已归档', superseded: '已有后续版本', disputed: '有待核对', candidate: '待确认' };
  const sourceLabels = {
    user_message: '用户原话', conversation: '会话', user_control: '用户修改', explicit_save: '手动保存',
    legacy_import: '旧版导入', explicit_correct: '更正', revision_confirm: '更正', text: '文本记录',
  };
  const ops = { create: '创建', dual_write: '同步', update: '更新', correct: '更正', forget: '撤回',
    pin: '标为重要', policy: '使用策略', restore: '恢复' };
  let current;

  function node(tag, label, className = '') {
    const element = document.createElement(tag);
    element.className = className;
    if (label) element.textContent = label;
    return element;
  }

  function action(label, callback) {
    const element = node('button', label, 'workspace-secondary-action');
    element.type = 'button';
    element.onclick = callback;
    return element;
  }

  async function api(path, data, signal) {
    const response = await fetch('/api/kb/' + path, data === undefined ? { signal, cache: 'no-store' } : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(typeof body.detail === 'string' ? body.detail : '这次操作未确认，请重新读取。');
    }
    return body;
  }

  function splitPanel(view) {
    const controls = node('div', '', 'saya-detail-actions');
    if (view.attachment || view.attachmentReturn) controls.append(action('返回私人附件', () => history.back()));
    controls.append(action('返回记忆列表', () => window.SayaWorkspace.backToMemoryList()));
    return controls;
  }

  function detachNavigation(view) {
    const attachmentReturn = Boolean(view.attachment || view.attachmentReturn);
    if (view.attachment) history.replaceState({ ...history.state, attachment: undefined, attachmentReturn }, '');
    return attachmentReturn;
  }

  function verifiedSourceLink(session) {
    return action('打开来源会话', () => window.openMemoryGraphSourceSession(session));
  }

  function renderSources(detail) {
    const section = node('section');
    section.append(node('h3', '来源'));
    const origin = detail.origin;
    if (origin?.channel === 'web') {
      section.append(node('p', ['原始来源 · 网页', origin.observed_at].filter(Boolean).join(' · ')));
      if (origin.session_id) section.append(verifiedSourceLink(origin.session_id));
    }
    for (const source of detail.sources) {
      const card = node('div', '', 'saya-detail-source');
      card.append(node('p', [sourceLabels[source.type] || source.type || '来源记录', source.observed_at]
        .filter(Boolean).join(' · ')));
      if (source.quote) card.append(node('blockquote', source.quote));
      if (source.session_id && source.session_id !== origin?.session_id) card.append(verifiedSourceLink(source.session_id));
      section.append(card);
    }
    if (origin?.channel !== 'web' && !detail.sources.length) section.append(node('p', '这条记忆没有可核实的原始来源。'));
    return section;
  }

  function renderVersions(detail) {
    const review = node('details');
    review.append(node('summary', '修改历史'));
    for (const version of detail.versions) {
      const record = node('section', '', 'saya-detail-source');
      record.append(node('p', ['版本 ' + version.revision, ops[version.operation] || version.operation, version.at]
        .filter(Boolean).join(' · ')));
      if (version.content) record.append(node('blockquote', version.content));
      review.append(record);
    }
    if (!detail.versions.length) review.append(node('p', '当前没有可展示的修改历史。'));
    return review;
  }

  function render(view, detail) {
    const headline = node('h2', detail.state === 'withdrawn' ? '记忆已撤回' : detail.title);
    headline.tabIndex = -1;
    const controls = splitPanel(view);
    panel.replaceChildren(controls, headline);
    if (detail.state === 'withdrawn') {
      panel.append(node('p', '这条记忆已退出召回。'));
      headline.focus({ preventScroll: true });
      return;
    }
    const status = node('p');
    status.setAttribute('role', 'status');
    const editor = node('div');
    const stateLabel = detail.use_policy?.blocked ? '已停用' : (states[detail.state] || detail.state);
    const readout = node('p', [stateLabel, detail.revision && '版本 ' + detail.revision]
      .filter(Boolean).join(' · '), 'saya-detail-state');
    panel.append(readout, node('p', detail.content, 'saya-detail-content'), status, editor, renderSources(detail));
    if (detail.attachments?.length || detail.attachments_unavailable) {
      const attachments = node('section');
      attachments.append(node('h3', '关联附件'));
      for (const item of detail.attachments || []) {
        const label = item.description || item.extension.toUpperCase() + ' 附件';
        attachments.append(action(label, () => window.SayaWorkspace.openAttachments(item.id,
          { memory_id: view.id, version: detail.expected_version })));
      }
      if (detail.attachments_unavailable) attachments.append(node('p', '私人附件暂时无法读取。'));
      panel.append(attachments);
    }
    panel.append(renderVersions(detail));
    if (detail.reference_scope && window.SayaWorkspace.canDiscussMemory(detail.reference_scope)) {
      controls.append(action('在聊天里讨论', () => {
        const problem = window.SayaWorkspace.acceptMemory(view.id, detail);
        if (problem) status.textContent = problem;
      }));
    }
    controls.append(action('复制详情链接', async () => {
      try {
        await navigator.clipboard.writeText(location.href);
        status.textContent = '已复制详情链接。';
      } catch {
        status.textContent = '可以从浏览器地址栏复制当前详情链接。';
      }
    }));
    function reset(nextText = '') {
      editor.replaceChildren();
      status.textContent = nextText;
    }

    async function wait(task, controls) {
      if (view.busy) return;
      view.busy = true;
      controls.forEach(button => { button.disabled = true; });
      try {
        await task();
      } catch (error) {
        if (current === view) status.textContent = error.message;
      } finally {
        view.busy = false;
        controls.forEach(button => { button.disabled = false; });
      }
    }

    function confirmAction(label, task, extra = []) {
      const cancel = action('取消', () => edit(view.draft));
      const submit = action(label, () => wait(task, [submit, cancel, ...extra]));
      return [submit, cancel];
    }

    function edit(draft) {
      if (view.busy || !detail.can_correct) return;
      reset();
      const form = node('form');
      const label = node('label', '更正后的正文');
      const input = node('textarea');
      input.rows = 4;
      input.required = true;
      input.value = draft ?? detail.content;
      label.append(input);
      const submit = node('button', '预览更正', 'workspace-secondary-action');
      submit.type = 'submit';
      input.addEventListener('input', () => { view.draft = input.value; });
      form.append(label, submit, action('取消', () => {
        view.draft = undefined;
        reset();
      }));
      editor.append(form);
      input.focus();
      form.onsubmit = event => {
        event.preventDefault();
        const content = input.value.trim();
        if (!content || content === detail.content) {
          status.textContent = '请输入有变化的正文。';
          return;
        }
        view.draft = input.value;
        void wait(async () => {
          const legacy = detail.kind === 'legacy';
          const preview = legacy ? await api('revisions/preview', {
            id: view.id, operation: 'correct', content, expected_version: detail.expected_version,
            project_id: detail.project_id,
          }) : { status: 'preview', old: detail.content, new: content };
          if (current !== view) return;
          if (preview.status !== 'preview') throw new Error('没有需要提交的更正，请核对原文。');
          const [confirm, cancel] = confirmAction('确认更正', async () => {
            const result = legacy ? await api('revisions/confirm', { confirmation_token: preview.confirmation_token })
              : await api('v4/controls', { operation: 'correct', memory_id: view.id, expected_version: detail.expected_version,
                updates: { canonical_text: content }, actor: 'memory_ui' });
            if (result.status !== (legacy ? 'applied' : 'success')) {
              throw new Error('更正结果未确认。草稿仍在，可重新读取后核对。');
            }
            if (current === view) show(view.id, { attachmentReturn: detachNavigation(view), note: '已更正同一条记忆。原有来源保留。' });
          });
          editor.replaceChildren(node('h3', '核对更正'), node('p', '原文'), node('blockquote', preview.old),
            node('p', '更正后'), node('blockquote', preview.new), confirm, cancel);
          confirm.focus();
        }, [submit]);
      };
    }

    function changeUsePolicy() {
      if (view.busy) return;
      reset();
      const blocked = !detail.use_policy.blocked;
      const confirm = action(blocked ? '确认停用' : '确认恢复使用', () => wait(async () => {
        const result = await api('detail/use-policy', {
          id: view.id, version: detail.use_policy.version, blocked,
        });
        if (result.status !== 'success' || result.blocked !== blocked) {
          throw new Error('使用状态还未确认，请重新读取核对。');
        }
        if (current === view) {
          show(view.id, { draft: view.draft, attachmentReturn: detachNavigation(view),
            note: blocked ? '已停用，旧版关联已失效。' : '已恢复使用。需要时可重新关联原附件。' });
        }
      }, [confirm, cancel]));
      const cancel = action('取消', () => {
        if (view.draft !== undefined && detail.can_correct) edit(view.draft);
        else reset();
      });
      const title = blocked ? '以后别再提这条记忆？' : '恢复使用这条记忆？';
      const explanation = blocked
        ? '这条记忆将退出聊天召回、附件关联搜索和主动跟进。原记录和历史仍可查看。停用前的对话将退出自动上下文，以免旧回复带回此内容。'
        : '这条记忆可重新用于聊天。旧对话仍可在历史中查看，原附件可手动重新关联。';
      editor.replaceChildren(node('h3', title), node('p', explanation), confirm, cancel);
      cancel.focus();
    }

    function revoke() {
      if (view.busy) return;
      reset();
      const legacy = detail.kind === 'legacy';
      const start = controls.querySelector('[data-saya-revoke]');
      void wait(async () => {
        const versioned = { id: view.id, expected_version: detail.expected_version };
        const preview = legacy ? await api('delete', versioned) : null;
        if (current !== view) return;
        if (legacy && !preview.confirmation_token) throw new Error('撤回预览不可用，请重新读取。');
        const cancel = action('取消', () => reset());
        const confirm = action('确认撤回', () => wait(async () => {
          const result = legacy ? await api('delete', { ...versioned, confirmation_token: preview.confirmation_token })
            : await api('v4/controls', { operation: 'forget', memory_id: view.id,
              expected_version: detail.expected_version, actor: 'memory_ui' });
          if (result.status !== 'success') throw new Error('撤回结果未确认，请重新读取。');
          if (current === view) show(view.id, { attachmentReturn: detachNavigation(view), withdrawn: true });
        }, [confirm, cancel]));
        editor.replaceChildren(node('h3', '撤回这条记忆？'),
          node('p', legacy ? '撤回会移除这条记录及相应引用，并退出召回。关联条目数 ' + (preview.delete_count || 1) + '。'
            : '撤回后这条记忆将退出召回与图谱。'), confirm, cancel);
        cancel.focus();
      }, [start]);
    }

    controls.append(action('重新读取', () => {
      if (!view.busy) show(view.id, { draft: view.draft, attachment: view.attachment, attachmentReturn: view.attachmentReturn });
    }));
    if (detail.use_policy?.can_change) {
      controls.append(action(detail.use_policy.blocked ? '恢复使用' : '以后别再提', changeUsePolicy));
    }
    if (detail.can_correct) controls.append(action('更正记忆', () => edit(view.draft)));
    if (detail.can_revoke) {
      const withdraw = action('撤回记忆', revoke);
      withdraw.dataset.sayaRevoke = '';
      controls.append(withdraw);
    }
    if (view.draft !== undefined && detail.can_correct) edit(view.draft);
    else headline.focus({ preventScroll: true });
    if (view.note) status.textContent = view.note;
  }

  async function show(id, { draft, note, withdrawn, attachment, attachmentReturn } = {}) {
    current?.controller.abort();
    const view = { id, draft, note, attachment, attachmentReturn, controller: new AbortController() };
    current = view;
    modal.style.display = 'flex';
    modal.dataset.sayaMemoryDetail = '';
    memoryList.hidden = true;
    panel.hidden = false;
    panel.scrollTop = 0;
    if (withdrawn) {
      render(view, { state: 'withdrawn' });
      return;
    }
    const loading = node('p', '正在读取记忆详情。');
    loading.setAttribute('role', 'status');
    panel.replaceChildren(splitPanel(view), loading);
    try {
      const params = { id };
      if (attachment) Object.assign(params, { attachment_id: attachment.id, version: attachment.version });
      const detail = await api('detail?' + new URLSearchParams(params), undefined, view.controller.signal);
      if (current === view) render(view, detail);
    } catch (error) {
      if (current !== view) return;
      loading.textContent = error.message || '记忆详情暂时无法读取。';
      panel.append(action('重试', () => show(id, { draft, attachment, attachmentReturn })));
    }
  }

  function hide() {
    current?.controller.abort();
    current = undefined;
    panel.hidden = true;
    panel.replaceChildren();
    delete modal.dataset.sayaMemoryDetail;
    memoryList.hidden = false;
    return Boolean(memoryList.querySelector('#memory-list'));
  }
  window.SayaMemoryDetail = { show, hide };
})();
