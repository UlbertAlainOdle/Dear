(() => {
  'use strict';

  const form = document.getElementById('qq-policy-form');
  if (!form) return;
  const panel = document.getElementById('qq-policy-details');
  const version = document.getElementById('qq-policy-version');
  const result = document.getElementById('qq-policy-result');
  const preview = document.getElementById('qq-policy-preview');
  const review = document.getElementById('qq-policy-review');
  const differences = document.getElementById('qq-policy-differences');
  const save = document.getElementById('qq-policy-save');
  const reload = document.getElementById('qq-policy-reload');
  const status = document.getElementById('proactive-refresh');
  const fields = [...form.querySelectorAll('input[name]')];
  const fieldsets = [...form.querySelectorAll('fieldset')];
  const path = '/qq-login/settings-export/';
  const filename = 'saya-settings.json';
  let baseline;
  let proposed;
  let busy = false;

  function refreshControls() {
    for (const group of fieldsets) group.disabled = busy || !baseline;
    preview.disabled = busy || !baseline;
    save.disabled = busy || !proposed;
    reload.disabled = busy;
  }

  function clearPreview() {
    proposed = undefined;
    review.hidden = true;
    differences.replaceChildren();
    refreshControls();
  }

  function readField(field) {
    if (field.type === 'checkbox') return field.checked;
    if (field.type === 'number') return field.valueAsNumber;
    return field.value.trim();
  }

  function hasEdits() {
    return baseline && fields.some(field => readField(field) !== baseline.proactive.qq[field.name]);
  }
  window.SayaWorkspaceHasDraft = hasEdits;

  async function load() {
    busy = true;
    baseline = undefined;
    version.textContent = '';
    result.textContent = '正在读取 Saya 设定。';
    clearPreview();
    try {
      const response = await fetch(path + filename, { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const document = await response.json();
      if (document.schema_version !== 3 || !document.proactive?.qq ||
          fields.some(field => !Object.hasOwn(document.proactive.qq, field.name))) {
        result.textContent = '当前的设定文件未提供网页参数编辑。仍可下载查看。';
        return;
      }
      baseline = document;
      for (const field of fields) {
        const value = document.proactive.qq[field.name];
        if (field.type === 'checkbox') field.checked = value;
        else field.value = value;
      }
      version.textContent = '主动互动版本 ' + document.proactive.qq.revision;
      result.textContent = '';
    } catch {
      result.textContent = '暂时无法读取设定，请重试。';
    } finally {
      busy = false;
      refreshControls();
    }
  }

  panel.addEventListener('toggle', () => {
    if (panel.open && !baseline && !busy) void load();
  });
  function followLink() {
    if (location.hash === '#' + panel.id) panel.open = true;
  }
  window.addEventListener('hashchange', followLink);
  followLink();
  reload.addEventListener('click', () => {
    if (!hasEdits() || window.confirm('放弃这页的草稿，重新读取当前设定？')) void load();
  });
  form.addEventListener('input', () => {
    clearPreview();
    result.textContent = '';
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!baseline || busy) return;
    clearPreview();
    const revised = structuredClone(baseline);
    const describe = value => typeof value === 'boolean' ? (value ? '允许' : '关闭') : String(value);
    for (const field of fields) {
      const value = readField(field);
      const before = baseline.proactive.qq[field.name];
      if (before === value) continue;
      revised.proactive.qq[field.name] = value;
      const row = document.createElement('li');
      row.textContent = field.labels[0].textContent.trim() + '由 ' + describe(before) + ' 改为 ' + describe(value);
      differences.append(row);
    }
    if (!differences.children.length) {
      result.textContent = '当前没有参数改动。';
      return;
    }
    proposed = revised;
    review.hidden = false;
    result.textContent = '';
    refreshControls();
  });

  save.addEventListener('click', async () => {
    if (!proposed || busy) return;
    busy = true;
    refreshControls();
    try {
      const response = await fetch(path + 'upload/' + filename, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(proposed),
      });
      const outcome = await response.json();
      if (response.ok && ['applied', 'unchanged'].includes(outcome.status)) {
        await load();
        if (baseline) result.textContent = outcome.message || '已应用改动。';
        status.click();
        return;
      }
      clearPreview();
      result.textContent = outcome.status === 'stale'
        ? '设定已在另一处更新。草稿仍在，请先核对当前设定，再重新读取。'
        : outcome.message || outcome.detail || '暂时无法确认结果。可以下载当前设定核对。';
    } catch {
      clearPreview();
      result.textContent = '暂时无法确认结果。可以下载当前设定核对。';
    } finally {
      busy = false;
      refreshControls();
    }
  });
})();
