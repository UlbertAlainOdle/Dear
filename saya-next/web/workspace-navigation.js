(() => {
  'use strict';

  const chatPath = '/static/Chat4o5-Modern.html';
  const navigation = document.querySelector('[data-saya-workspace]');
  const back = document.querySelector('[data-saya-chat-link]');

  function originalChat() {
    try {
      const origin = window.opener;
      return origin?.location.pathname === chatPath && origin.SayaWebWindow?.active() ? origin : null;
    } catch {
      return null;
    }
  }

  if (back) {
    window.SayaResearchReturn = reference => {
      const origin = originalChat();
      if (!origin?.SayaWorkspace) return '请从原聊天的「研究」入口打开，再选择要讨论的条目。';
      const problem = origin.SayaWorkspace.acceptResearch(reference, window);
      if (problem) return problem;
      origin.focus();
      return '';
    };
    back.addEventListener('click', async event => {
      if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const status = document.querySelector('[data-saya-chat-link-status]');
      const origin = originalChat();
      if (origin) {
        const hasDraft = window.SayaWorkspaceHasDraft?.();
        origin.SayaWorkspace?.returnToChat();
        origin.focus();
        if (!hasDraft) window.close();
        if (status) status.textContent = hasDraft ? '草稿留在这页。可以切回原聊天标签页。'
          : '聊天仍在原标签页。请切回原来的 Saya 标签页。';
        return;
      }
      try {
        const response = await fetch('/api/web-window/status', { cache: 'no-store' });
        if (response.ok && (await response.json()).occupied) {
          if (status) status.textContent = '已有聊天窗口在使用，请回到那个标签页或浏览器。';
          return;
        }
        if (response.status === 404 && back.dataset.prototypeFallback === '/') {
          location.assign('/');
          return;
        }
      } catch {
        // The original chat page handles backend reconnects and authorization.
      }
      if (window.SayaWorkspaceHasDraft?.() && !window.confirm('放弃本页草稿并返回聊天？')) return;
      location.assign(back.href);
    });
  }
  if (!navigation) return;

  const input = document.getElementById('user-input');
  const notice = document.querySelector('[data-saya-workspace-status]');
  const researchChip = document.getElementById('saya-research-draft');
  const researchLabel = document.getElementById('saya-research-label');
  const researchStatus = document.getElementById('saya-research-status');
  const auxiliaryTabs = new Map();
  let researchWindow;
  let pendingResearch;
  let listScroll = 0;
  let detailOpener;
  const views = {
    memory: { modal: 'memory-modal', open: () => window.openMemoryViewer(), close: () => window.closeModal() },
    settings: { modal: 'settings-workspace-modal', open: () => window.openCompanionSettingsModal(),
      close: () => window.closeSettingsWorkspace() },
  };
  let view;
  let opener;

  function markActive(target) {
    for (const control of navigation.querySelectorAll('[data-saya-view]')) {
      if (control.dataset.sayaView === target) control.setAttribute('aria-current', 'page');
      else control.removeAttribute('aria-current');
    }
  }

  function closeView() {
    if (!view) return;
    const active = view;
    view = undefined;
    if (active === 'memory') {
      window.SayaMemoryDetail?.hide();
      window.SayaFollowUps?.hide();
      window.SayaPrivateAttachments?.hide();
    }
    views[active].close();
    markActive('chat');
    opener?.focus({ preventScroll: true });
    opener = undefined;
  }

  function leaveView() {
    if (!view) return;
    const tracked = history.state?.sayaWorkspace === view;
    const hash = location.hash;
    closeView();
    if (tracked) history.back();
    else if (hash === '#settings' || hash === '#memory' || hash.startsWith('#memory/')) {
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  function returnToChat() {
    if (view) leaveView();
    else {
      if (document.getElementById('memory-modal')?.style.display === 'flex') window.closeModal?.();
      if (document.getElementById('settings-workspace-modal')?.style.display === 'flex') window.closeSettingsWorkspace?.();
    }
    input?.focus({ preventScroll: true });
  }
  function openView(target, button, recordHistory, id, attachment) {
    const modal = document.getElementById(views[target].modal);
    const wasGallery = view === 'memory' && target === 'memory' && modal.hasAttribute('data-saya-attachments-open');
    if (target === 'memory') {
      window.SayaFollowUps?.hide();
      window.SayaPrivateAttachments?.hide();
    }
    const wasDetail = modal.hasAttribute('data-saya-memory-detail');
    if (view !== target) {
      closeView();
      opener = button;
    }
    view = target;
    if (id) {
      window.stopMemoryGraphAnimation?.();
      void window.SayaMemoryDetail?.show(id, { attachment, attachmentReturn: history.state?.attachmentReturn });
    } else if (wasGallery) {
      modal.querySelector('[data-saya-attachments]')?.focus({ preventScroll: true });
    } else if (target !== 'memory' || !wasDetail || !window.SayaMemoryDetail.hide()) {
      views[target].open();
    } else {
      document.getElementById('modal-body').scrollTop = listScroll;
      detailOpener?.focus({ preventScroll: true });
    }
    if (recordHistory) history.pushState({ sayaWorkspace: target }, '', '#' + target);
    markActive(target);
    if (!id && !wasDetail && !wasGallery) modal.querySelector('[data-saya-close-view]')?.focus({ preventScroll: true });
  }

  function backToMemoryList() {
    if (history.state?.fromMemoryList) history.back();
    else {
      history.replaceState(null, '', '#memory');
      showLinkedView();
    }
  }

  function openAttachments(id, pair) {
    const locationHash = '#memory/attachments' + (id ? '/' + encodeURIComponent(id) : '');
    const state = { fromMemoryList: !id && location.hash === '#memory', fromMemoryDetail: Boolean(pair), pair };
    if (!id && location.hash.startsWith('#memory/attachments/')) history.replaceState(state, '', locationHash);
    else history.pushState(state, '', locationHash);
    showLinkedView();
  }

  function openLinkedMemory(id, source, version) {
    history.pushState({ attachment: { id: source, version } }, '', '#memory/' + encodeURIComponent(id));
    showLinkedView();
  }

  function backFromAttachment() {
    if (history.state?.fromMemoryDetail || history.state?.fromMemoryList) {
      history.back();
    } else {
      backToMemoryList();
    }
  }

  function memoryId(hash) {
    try {
      return decodeURIComponent(hash.slice('#memory/'.length)) || '!';
    } catch {
      return '!';
    }
  }

  function activeResearch() {
    return pendingResearch?.session === window.SayaChatResearchScope?.().session ? pendingResearch : undefined;
  }

  function referenceLabel(reference) {
    return (reference.kind === 'memory' ? '记忆引用 · ' : '研究引用 · ') + reference.topic;
  }

  function canDiscussMemory(referenceScope) {
    const scope = window.SayaChatResearchScope?.();
    if (!scope?.memoryAvailable) return false;
    if (referenceScope[0] === 'global') return true;
    if (referenceScope[0] === 'project') return Boolean(scope.projectId && referenceScope[1] === scope.projectId);
    return referenceScope[0] === 'session' && Boolean(scope.sessionId && referenceScope[1] === scope.sessionId);
  }

  function acceptMemory(id, detail) {
    const scope = window.SayaChatResearchScope?.();
    if (!scope?.available || !canDiscussMemory(detail.reference_scope)) {
      return '等当前回复结束，或切回这条记忆对应的 Saya 聊天后再添加引用。';
    }
    if (refuseRecording()) return '请先结束原聊天的录音。';
    pendingResearch = { kind: 'memory', id, version: detail.expected_version, topic: detail.title.slice(0, 100),
      session: scope.session };
    renderResearch();
    researchNotice('引用已放在输入框下方，可以移除。');
    returnToChat();
    return '';
  }

  function renderResearch() {
    const reference = activeResearch();
    if (!researchChip) return;
    researchChip.hidden = !reference;
    researchLabel.textContent = reference ? referenceLabel(reference) : '';
    if (!reference) researchNotice();
  }

  function researchNotice(text = '') {
    if (researchStatus) researchStatus.textContent = text;
  }

  function refuseRecording() {
    const record = document.getElementById('saya-voice-record');
    if (!record || record.hidden || (record.dataset.recording !== 'true' && !record.disabled)) return false;
    notice.textContent = '请先结束录音，再打开这个页面。';
    record.focus({ preventScroll: true });
    return true;
  }

  function acceptResearch(reference, source) {
    const scope = window.SayaChatResearchScope?.();
    if (source !== researchWindow?.tab || researchWindow.session !== scope?.session) {
      return '原聊天的会话已经切换。回到要讨论的会话，再从那里打开研究。';
    }
    if (!scope?.available) return '等当前回复结束，或切回普通聊天，再添加研究引用。';
    if (refuseRecording()) return '请先结束原聊天的录音。';
    if (!reference || typeof reference.id !== 'string' || reference.id.length < 1 || reference.id.length > 256 ||
        !Number.isSafeInteger(reference.version) || reference.version < 1 || typeof reference.topic !== 'string') {
      return '这条研究引用不可用，请刷新后重试。';
    }
    pendingResearch = { id: reference.id, version: reference.version, topic: reference.topic.slice(0, 100), session: scope.session };
    renderResearch();
    researchNotice('引用已放在输入框下方，可以移除。');
    returnToChat();
    return '';
  }

  function researchSent(reference, row) {
    if (pendingResearch === reference) pendingResearch = undefined;
    renderResearch();
    researchNotice();
    const link = document.createElement('a');
    link.className = 'saya-workspace-link saya-sent-research';
    if (reference.kind === 'memory') {
      link.href = '#memory/' + encodeURIComponent(reference.id);
      link.dataset.sayaMemoryDetail = '';
    } else {
      link.href = '/research#' + encodeURIComponent(reference.id);
      link.target = '_blank';
      link.rel = 'noopener';
      link.dataset.sayaAux = 'research';
    }
    link.textContent = referenceLabel(reference);
    row.querySelector('.message-bubble')?.append(link);
  }

  function adoptResearchScope(previous) {
    const session = window.SayaChatResearchScope().session;
    if (researchWindow?.session === previous) researchWindow.session = session;
    if (pendingResearch?.session === previous) pendingResearch.session = session;
    renderResearch();
  }

  window.SayaWorkspace = {
    returnToChat, backToMemoryList, openAttachments, openLinkedMemory, backFromAttachment, acceptResearch, acceptMemory, canDiscussMemory, researchSent, researchNotice, adoptResearchScope,
    researchDraft: activeResearch, renderResearch,
  };
  researchChip?.querySelector('button').addEventListener('click', () => {
    if (activeResearch()) pendingResearch = undefined;
    renderResearch();
    researchNotice();
    input.focus({ preventScroll: true });
  });
  window.addEventListener('focus', renderResearch);
  input?.addEventListener('focus', renderResearch);
  new MutationObserver(renderResearch).observe(document.getElementById('chat-content'), { childList: true });

  const preview = document.querySelector('[data-saya-research-preview]');
  let previewRequest;
  preview?.addEventListener('toggle', async () => {
    previewRequest?.abort();
    if (!preview.open) return;
    const controller = new AbortController();
    previewRequest = controller;
    const status = preview.querySelector('[role="status"]');
    const list = preview.querySelector('ul');
    list.replaceChildren();
    status.textContent = '正在读取待阅。';
    try {
      const unread = await window.SayaWebWindow.researchInbox(controller.signal);
      if (controller.signal.aborted) return;
      for (const batch of unread.slice(0, 3)) {
        const findings = batch.findings?.length ? batch.findings.slice(0, 3) : [batch];
        const item = document.createElement('li');
        for (const finding of findings) {
          const link = document.createElement('a');
          link.className = 'saya-workspace-link';
          link.dataset.sayaAux = 'research';
          link.href = finding.topic ? '/research#' + encodeURIComponent(finding.id) : '/research';
          link.textContent = finding.topic || batch.title;
          item.append(link);
        }
        list.append(item);
      }
      status.textContent = unread.length ? '待阅批次 ' + unread.length : '目前没有研究待阅。';
    } catch {
      if (!controller.signal.aborted) status.textContent = '暂时无法读取待阅，收起后可重新打开。';
    }
  });

  const recovery = document.querySelector('[data-saya-recovery]');
  let recoveryRequest;
  recovery?.addEventListener('toggle', async () => {
    recoveryRequest?.abort();
    if (!recovery.open) return;
    const controller = new AbortController();
    recoveryRequest = controller;
    const status = recovery.querySelector('[role="status"]');
    const list = recovery.querySelector('ul');
    list.replaceChildren();
    status.textContent = '正在读取 Spark 观测。';
    try {
      const reply = await fetch('/api/workspace/recovery', { cache: 'no-store', signal: controller.signal });
      if (!reply.ok) throw new Error('recovery_summary_unavailable');
      const report = await reply.json();
      if (controller.signal.aborted) return;
      const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
      const labels = { tailscale_chat_page: 'Tailscale 聊天页', qwen_35b: '聊天模型',
        transcription: '录音转写', qwen_voice: '朗读服务' };
      const restoreStates = { passed: '通过', failed: '失败', awaiting_result: '待回执', pending: '待运行' };
      const rows = ['计划采样 ' + report.planned + ' · 缺口 ' + report.missing
        + ' · 错误 ' + report.errors + ' · 异常 ' + report.unhealthy];
      for (const [key, label] of Object.entries(labels)) {
        const probe = report.probes[key];
        if (probe) rows.push(label + '检查成功 ' + probe.successful + '/' + probe.checked);
      }
      for (const restore of report.restore_schedule) {
        rows.push('Spark 定时恢复 · ' + date.format(new Date(restore.due_at)) + ' · ' + restoreStates[restore.status]);
      }
      list.replaceChildren(...rows.map(message => {
        const row = document.createElement('li');
        row.textContent = message;
        return row;
      }));
      status.textContent = (report.stale ? '观测尚未更新 · ' : '观测截至 ') + date.format(new Date(report.observed_at));
    } catch {
      if (!controller.signal.aborted) status.textContent = '暂时无法读取观测，收起后可重新打开。';
    }
  });

  document.addEventListener('click', event => {
    const control = event.target.closest('[data-saya-view], [data-saya-aux], [data-saya-memory-detail][href], .saya-tool-link[href="/research"]');
    if (!control) return;
    const target = control.dataset.sayaView;
    const auxiliary = control.dataset.sayaAux || (control.getAttribute('href') === '/research' ? 'research' : '');
    const detail = control.matches('[data-saya-memory-detail][href]');
    if ((auxiliary || detail) && (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return;
    event.preventDefault();
    if (target === 'chat') {
      if (view) leaveView();
      else input?.focus({ preventScroll: true });
      return;
    }
    if (refuseRecording()) return;
    notice.textContent = '';
    if (detail) {
      const fromMemoryList = view === 'memory' && location.hash === '#memory';
      if (fromMemoryList) {
        listScroll = document.getElementById('modal-body').scrollTop;
        detailOpener = control;
      }
      history.pushState({ fromMemoryList }, '', control.hash);
      openView('memory', control, false, memoryId(control.hash));
      return;
    }
    if (auxiliary) {
      if (control.matches('.saya-tool-link[href="/research"]')) window.closeToolsModal?.();
      const destination = new URL(control.getAttribute('href'), location.href);
      const rememberResearch = tab => {
        if (auxiliary === 'research') researchWindow = { tab, session: window.SayaChatResearchScope?.().session };
      };
      const existing = auxiliaryTabs.get(auxiliary);
      try {
        if (existing && !existing.closed && existing.location.origin === location.origin &&
            existing.location.pathname === destination.pathname &&
            (!destination.hash || existing.location.hash === destination.hash)) {
          rememberResearch(existing);
          existing.focus();
          return;
        }
      } catch {
        // A tab that has navigated elsewhere can be opened at the requested page again.
      }
      const tab = window.open(destination.href, 'saya-' + auxiliary);
      if (tab) {
        auxiliaryTabs.set(auxiliary, tab);
        rememberResearch(tab);
      }
      else {
        const message = '浏览器拦截了新标签页。可以长按或右键链接打开。';
        if (target === 'research') notice.textContent = message;
        else window.showToast?.(message, { type: 'error' });
      }
      return;
    }
    openView(target, control, true);
  });

  for (const details of Object.values(views)) {
    const modal = document.getElementById(details.modal);
    modal.querySelector('[data-saya-close-view]')?.addEventListener('click', () => {
      if (view && views[view] === details) leaveView();
      else details.close();
    });
    new MutationObserver(() => {
      if (view && views[view] === details && modal.style.display === 'none') leaveView();
    }).observe(modal, { attributes: true, attributeFilter: ['style'] });
  }

  function showLinkedView() {
    const target = location.hash.slice(1);
    const memoryButton = navigation.querySelector('[data-saya-view="memory"]');
    const gallery = /^memory\/attachments(?:\/([a-f0-9]{32}))?$/.exec(target);
    if (gallery) {
      openView('memory', memoryButton, false);
      window.SayaPrivateAttachments?.show({ id: gallery[1], pair: history.state?.pair });
      return;
    }
    if (target.startsWith('memory/')) {
      openView('memory', memoryButton, false, memoryId(location.hash), history.state?.attachment);
      return;
    }
    if (Object.hasOwn(views, target)) openView(target,
      navigation.querySelector('[data-saya-view="' + target + '"]'), false);
    else closeView();
  }

  window.addEventListener('popstate', showLinkedView);
  if (Object.hasOwn(views, location.hash.slice(1)) || location.hash.startsWith('#memory/')) {
    const gate = document.documentElement;
    const boot = new MutationObserver(() => {
      if (gate.dataset.sayaWindow !== 'active') return;
      boot.disconnect();
      showLinkedView();
    });
    if (gate.dataset.sayaWindow === 'active') showLinkedView();
    else boot.observe(gate, { attributes: true, attributeFilter: ['data-saya-window'] });
  }
})();
