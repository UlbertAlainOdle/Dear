"""Keep the archived review frontend on its own origin over a forwarded port."""
from pathlib import Path
import re
from stat import S_IMODE
import sys
from tempfile import NamedTemporaryFile

lab = Path(sys.argv[1]).resolve(strict=True)
static = lab / 'state' / 'static'
chat_labels = {'saya-legacy-local': 'Qwen3-1.7B', 'qwen3.6-35b-a3b-nvfp4': 'Qwen3.6-35B-A3B NVFP4'}
chat_model = sys.argv[2] if len(sys.argv) > 2 else None
chat_label = chat_labels[chat_model] if chat_model else None
local_chat = chat_model == 'qwen3.6-35b-a3b-nvfp4'
if (not (lab / '.saya-synthetic-lab').is_file()
        or not (lab / '.legacy-static-ready').is_file()
        or static.resolve(strict=True) != static):
    raise SystemExit('Expected the prepared synthetic legacy review assets')

redirect = """    // --- API FIX FOR SEPARATE FRONTEND HOSTING ---
    // Redirects API calls to port 8000 if frontend is running on a different port (e.g. VSCode Live Server)
    const originalFetch = window.fetch;
    window.fetch = function(url, options) {
        if (typeof url === 'string' && url.startsWith('/')) {
            const API_BASE = window.location.port === '8000' ? '' : 'http://127.0.0.1:8000';
            url = API_BASE + url;
        }
        return originalFetch(url, options);
    };"""
same_origin = '    // Review API requests use the same origin as the original web window.'
buffered = '                    // Keep the public activity visible, then reveal the complete answer.'
visible = "                    textSpan.textContent = (aiDiv.dataset.agentName || 'Saya') + ': ' + fullResponseText;"

local_mmd_loader = '''        const modelLoadingManager = new THREE.LoadingManager();
        modelLoadingManager.setURLModifier(url => localMmd?.resolve(url) ?? url);
        loader = new THREE.MMDLoader(modelLoadingManager);'''
local_mmd_start = '''        // Preserve the original model settings and use local files after permission is granted.
        initMmdSettingsPanel();
        localMmd = window.SayaLocalMmd?.(MMD_MODELS, available => {
            const selector = document.getElementById('mmd-model-select');
            for (const option of selector.options) option.disabled = !available.includes(option.value);
            if (!available.includes(currentModelId)) {
                selectCurrentModel(available[0]);
                selector.value = currentModelId;
                applyModelDefaultLight();
            }
            motionEntries = [];
            motionFiles = [];
            reloadModel();
        });
        void (async () => {
            if (!await localMmd?.restore()) loadModel(true);
        })();'''
original_motion_request = '''            const response = await fetch('/get_vmd_files');
            if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
            const data = await response.json();'''
local_motion_request_v1 = '''            let data;
            if (localMmd?.active) {
                data = { motions: localMmd.motions() };
            } else {
                const response = await fetch('/get_vmd_files');
                if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
                data = await response.json();
            }'''
local_motion_request = '''            let data = {};
            try {
                const response = await fetch('/get_vmd_files');
                if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
                data = await response.json();
            } catch (error) {
                if (!localMmd?.active) throw error;
            }'''
motion_entries = '''            const entries = Array.isArray(data.motions)
                ? data.motions
                : (Array.isArray(data.vmd_files) ? data.vmd_files.map(url => ({ url })) : []);'''
original_render_start = '''                if (isFirstLoad) {
                    fetchMotionFiles({ resetIndex: true });
                    animate();
                } else if (coldStart) {'''
render_start = '''                if (!mmdRenderStarted) {
                    mmdRenderStarted = true;
                    animate();
                }
                if (isFirstLoad) {
                    fetchMotionFiles({ resetIndex: true });
                } else if (coldStart) {'''
mmd_render = '''        sampleMmdShoeDiagnostics(Date.now());
        controls.update();
        renderer.render(scene, camera);'''
speech_mmd_render = '''        sampleMmdShoeDiagnostics(Date.now());
        controls.update();
        const restoreMouth = window.SayaMmdSpeech?.apply(currentMesh);
        try {
            renderer.render(scene, camera);
        } finally {
            restoreMouth?.();
        }'''
model_select = '                    <select id="mmd-model-select" class="mmd-settings-select"></select>'
local_mmd_controls = model_select + '''
                    <div class="mmd-light-block">
                        <button type="button" id="mmd-local-folder" class="mmd-more-toggle">选择此设备的 MMD 文件夹</button>
                        <button type="button" id="mmd-local-fallback" class="mmd-more-toggle">兼容目录选择</button>
                        <input type="file" id="mmd-local-input" webkitdirectory multiple hidden>
                        <p id="mmd-local-status" role="status">可选择包含角色、贴图和 motion 的 MMD 文件夹。</p>
                    </div>'''
legacy_boot = ('"/static/js/app.js?v=20261101-proactive73-review-voice"></script>\n'
               '    <script type="application/x-saya-boot" data-web-boot-src="/voice-legacy.js" data-review-extension></script>\n'
               '    <script type="application/x-saya-boot" data-web-boot-src="/legacy-backup.js"></script>')
local_mmd_boot_v1 = ('"/static/js/local-mmd.js?v=1"></script>\n'
                     '    <script type="application/x-saya-boot" data-web-boot-src='
                     + legacy_boot.replace('review-voice', 'review-local-mmd-v1'))
local_mmd_boot_v2 = local_mmd_boot_v1.replace('local-mmd.js?v=1', 'local-mmd.js?v=2').replace('local-mmd-v1', 'local-mmd-v2')
local_mmd_boot_v3 = local_mmd_boot_v2.replace('local-mmd-v2', 'local-mmd-v3')
review_boot_v1 = local_mmd_boot_v3.replace(
    'review-local-mmd-v3', 'review-memory-v1',
) + '\n    <script type="application/x-saya-boot" data-web-boot-src="/static/js/legacy-memory.js?v=1"></script>'
review_boot_v2 = review_boot_v1.replace('review-memory-v1', 'review-memory-v2').replace('legacy-memory.js?v=1', 'legacy-memory.js?v=2')
review_boot_services = review_boot_v2.replace('review-memory-v2', 'review-local-services-v1')
review_boot_navigation = review_boot_services.replace('review-local-services-v1', 'review-local-services-v2')
review_boot_records = review_boot_navigation.replace('review-local-services-v2', 'review-record-links-v1').replace(
    'legacy-memory.js?v=2', 'legacy-memory.js?v=3',
) + '\n    <script type="application/x-saya-boot" data-web-boot-src="/static/js/memory-detail.js?v=1"></script>'
review_boot = review_boot_records.replace('review-record-links-v1', 'review-record-links-v2').replace(
    'legacy-memory.js?v=3', 'legacy-memory.js?v=4',
)
followup_boot = review_boot.replace('review-record-links-v2', 'review-followups-v1') + (
    '\n    <script type="application/x-saya-boot" data-web-boot-src="/static/js/workspace-followups.js?v=1"></script>')
attachment_boot = followup_boot.replace('review-followups-v1', 'review-attachments-v1') + (
    '\n    <script type="application/x-saya-boot" data-web-boot-src="/static/js/workspace-attachments.js?v=1"></script>')

linked_attachment_boot = attachment_boot.replace('review-attachments-v1', 'review-attachments-v2').replace(
    'memory-detail.js?v=1', 'memory-detail.js?v=2').replace('workspace-attachments.js?v=1', 'workspace-attachments.js?v=2')

attachment_navigation_boot = linked_attachment_boot.replace('workspace-attachments.js?v=2', 'workspace-attachments.js?v=3')

workspace_reference_boot = attachment_navigation_boot.replace('review-attachments-v2', 'review-workspace-references-v1').replace(
    'memory-detail.js?v=2', 'memory-detail.js?v=3')

memory_policy_boot = workspace_reference_boot.replace('review-workspace-references-v1', 'review-memory-use-v1').replace(
    'memory-detail.js?v=3', 'memory-detail.js?v=4')

model_readiness_boot = memory_policy_boot.replace('review-memory-use-v1', 'review-model-readiness-v1')

window_script = 'src="/static/js/web_window.js?v=20261028-runtime-final"'
review_window_script_v1 = 'src="/static/js/legacy-window.js?v=1"'
review_window_script_v2 = 'src="/static/js/legacy-window.js?v=2"'
review_window_script = 'src="/static/js/legacy-window.js?v=3"'
profile_script = 'data-web-boot-src="/static/js/local_api_profile.js?v=20261028-search-providers"'
review_profile_script = 'data-web-boot-src="/static/js/local_api_profile.js?v=20261126-local-service"'
window_gate_status = '</p><button id="saya-window-retry"'
review_window_gate_status = '''</p>
    <progress id="saya-window-progress" max="1" value="0" aria-label="聊天页面加载进度" hidden></progress>
    <p id="saya-window-step" aria-hidden="true" hidden></p>
    <button id="saya-window-retry"'''

profile_start = '''        void refresh().catch(error=>message(error.message,true));
        window.addEventListener('focus',()=>{void refresh().catch(error=>message(error.message,true));});
        window.setInterval?.(()=>{if(!busy&&document.visibilityState!=='hidden'&&document.getElementById('search-provider-status'))void refresh().catch(error=>message(error.message,true));},5000);'''
review_profile_start = '''        const localChat = window.SayaWebWindow?.localChat;
        const settingsVisible = () => document.getElementById('settings-workspace-modal')?.style.display === 'flex'
            && cards().some(card => !card.closest('.settings-pane')?.hidden);
        if (!localChat) refreshSettings();
        window.addEventListener('focus', () => {
            if (!localChat || settingsVisible()) refreshSettings();
        });
        window.setInterval?.(() => {
            if (!busy && document.visibilityState !== 'hidden' && document.getElementById('search-provider-status')
                && (!localChat || settingsVisible())) refreshSettings();
        }, 5000);'''
profile_interface = '    window.SayaLocalProfile = {'
review_profile_interface = '''    function refreshSettings() {
        void refresh().catch(error => message(error.message, true));
    }
    window.SayaLocalProfile = {
        refreshSettings,'''
settings_activation = '''            paneEl.scrollTop = 0;
        }
    }

    function openSettingsWorkspace'''
review_settings_activation = settings_activation.replace(
    '\n    }\n', "\n        if (window.SayaWebWindow?.localChat && ['llm', 'other'].includes(pane)) {\n"
    '            window.SayaLocalProfile?.refreshSettings();\n        }\n    }\n',
)
chat_profile_read = '''    async function sendMessage(options = {}) {
        try { await window.SayaLocalProfile?.ready(); }
        catch (_) { showToast('本机API配置暂不可读，未切换到浏览器旧缓存。请检查后端后重试。',{type:'error'});return; }'''
review_chat_profile_read = '''    async function sendMessage(options = {}) {
        const localChat = window.SayaWebWindow?.localChat && parseCombinedMode().searchMode === 'off';
        if (!localChat) {
            try { await window.SayaLocalProfile?.ready(); }
            catch (_) { showToast('本机API配置暂不可读，未切换到浏览器旧缓存。请检查后端后重试。',{type:'error'});return; }
        }'''
chat_profile_use = '''        const model = document.getElementById('model-select').value;
        const effectiveApiSettings = getSavedApiSettings();'''
review_chat_profile_use = chat_profile_use.replace('= getSavedApiSettings();', '= localChat ? {} : getSavedApiSettings();')
chat_profile_save = '''        const inputLimits = getInputLimits();
        saveCurrentApiSettings();

        lastInteractionTime'''
review_chat_profile_save = chat_profile_save.replace('        saveCurrentApiSettings();', '        if (!localChat) saveCurrentApiSettings();')

memory_viewer = '    async function openMemoryViewer() {'
memory_viewer_for_source = "    async function openMemoryViewer({ sourceId = '' } = {}) {"
memory_viewer_load = '        await Promise.all([loadMemoryLayerOverview(), loadMemoryList(), loadMemoryV4Panel()]);'
memory_viewer_load_source = memory_viewer_load.replace('loadMemoryList()', 'loadMemoryList(sourceId)')
memory_list = '    async function loadMemoryList() {'
memory_list_for_source = "    async function loadMemoryList(sourceId = '') {"
memory_list_fetch = "            const res = await fetch('/api/kb/search', {"
memory_list_source_fetch = '''            const res = sourceId
                ? await fetch('/api/kb/memories?include_archived=true')
                : await fetch('/api/kb/search', {'''
memory_list_render = '            renderMemoryList(data.memories || []);'
memory_list_source_render_v1 = '''            if (list !== document.getElementById('memory-list')) return;
            const records = data.memories || [];
            const source = sourceId ? records.find(record => record.id === sourceId) : null;
            renderMemoryList(sourceId ? (source ? [source] : []) : records);
            if (sourceId) window.SayaMemoryReview?.revealSource(list, source);'''
memory_list_source_render = memory_list_source_render_v1.replace(
    '            renderMemoryList(', '            list.dataset.sourceId = sourceId;\n            renderMemoryList(',
)
memory_revision_refresh = '''            showToast('同一条记忆已更新，原创建来源保留。');
            await loadMemoryList();'''
memory_revision_source_refresh = '''            showToast('同一条记忆已更新，原创建来源保留。');
            const sourceId = document.getElementById('memory-list')?.dataset.sourceId;
            await Promise.all([loadMemoryList(sourceId === id ? id : ''), loadMemoryV4Panel()]);'''
memory_graph_initial_selection = '''        memoryGraphState.centerMemoryId = options.centerMemoryId || '';
        memoryGraphState.selectedNodeId = '';'''
memory_graph_focus_selection = memory_graph_initial_selection.replace(
    "selectedNodeId = '';",
    "selectedNodeId = memoryGraphState.centerMemoryId ? `memory:${memoryGraphState.centerMemoryId}` : '';",
)
memory_graph_focus_status = """                focus.textContent = memoryGraphState.centerMemoryId ? 'Focused neighborhood · choose Overview to return to the full selection.' : '';"""
memory_graph_source_status = '''                const focused = (data.nodes || []).some(node => node.ref_id === memoryGraphState.centerMemoryId && node.type === 'memory');
                focus.textContent = !memoryGraphState.centerMemoryId ? '' : focused
                    ? 'Focused neighborhood · choose Overview to return to the full selection.'
                    : '当前图谱中没有这条记忆的节点。';'''
memory_graph_mount = '        setMemoryGraphViewMode(memoryGraphState.viewMode, {render: false});'
memory_graph_research_mount = '        window.SayaMemoryReview?.attachResearchGraph(body);\n' + memory_graph_mount
memory_graph_record_actions = '        const relationSelect = document.getElementById(\'memory-graph-link-relation-select\');'
memory_graph_record_link = '''        const detailLink = window.SayaMemoryReview?.detailLink(node.ref_id);
        if (detailLink) panel.querySelector('.memory-graph-detail-actions')?.prepend(detailLink);
''' + memory_graph_record_actions
memory_audit_card = '''            body.appendChild(card);
            memoryCards.push(card);'''
memory_audit_actions = '            window.SayaMemoryReview?.addRecallActions(card, item, audit);\n' + memory_audit_card
memory_audit_title = "            title.textContent = item.title || 'Untitled';"
memory_audit_v4_title = "            title.textContent = item.title || (audit.version === 'v4' ? 'V4 记忆' : 'Untitled');"
legacy_memory_row = "                div.dataset.memoryId = String(mem.id || '');"
legacy_memory_link_row = legacy_memory_row + '''
                const detailLink = window.SayaMemoryReview?.detailLink(mem.id);
                if (detailLink) div.querySelector('.memory-title-row').append(detailLink);'''
v4_memory_row = '''                <div class="memory-v4-card-actions">
                    <button type="button" onclick="correctMemoryV4('${id}')">Correct</button>'''
v4_memory_link_row = v4_memory_row.replace('                    <button', '''                    ${window.SayaMemoryReview?.detailURL(memory.id) ? `<a class="saya-workspace-link"
                        href="${window.SayaMemoryReview.detailURL(memory.id)}" data-saya-memory-detail>查看详情</a>` : ''}
                    <button''', 1)
research_scope = '''    window.SayaChatResearchScope = () => ({
        session: JSON.stringify([currentSessionId || '', currentProjectId || '', currentRoleMode, temporaryChatEnabled]),
        available: currentRoleMode !== 'listener' && window.SayaWebWindow?.localChat
            && !isWaitingForResponse && !agentModeEnabled && parseCombinedMode().searchMode === 'off',
    });

'''
research_reference_selection = '''        const turnIsTemporary = temporaryChatEnabled;
        const input = document.getElementById('user-input');
        const directUserText = options && Object.prototype.hasOwnProperty.call(options, 'userText');
        let userText = directUserText ? String(options.userText || '').trim() : input.value.trim();'''
research_reference_read = research_reference_selection + '''
        const researchReference = directUserText ? null : window.SayaWorkspace?.researchDraft();
        const unsentQuestion = researchReference ? input.value : '';
        const researchAttachment = researchReference ? pendingAttachment : null;'''
model_readiness_check = '''        if (window.SayaWebWindow?.localChat && currentRoleMode !== 'listener') {
            try {
                const response = await fetch('/api/workspace/chat-readiness', { cache: 'no-store' });
                if (!response.ok) throw new Error('model_not_ready');
            } catch {
                showToast('Spark 模型尚未就绪，请稍后重试。输入内容已保留。', {type:'info', duration:6000});
                return;
            }
            if (isWaitingForResponse) return;
        }
''' + research_reference_read
research_reference_modes = '''        const outgoingAttachments = cloneAttachmentMetadata(options?.attachments);'''
research_reference_mode_check = '''        if (researchReference && (!window.SayaChatResearchScope().available || mentionSelection.ids.length)) {
            window.SayaWorkspace.researchNotice('研究引用适用于本机普通聊天。可关闭搜索或 Agent 模式、移除 @，也可移除引用后继续。');
            return;
        }
''' + research_reference_modes
composer_attachment_clear = '''            clearAttachment();
        }

        if (!userText) return;'''
composer_attachment_after_accept = composer_attachment_clear.replace('            clearAttachment();', '            if (!researchReference) clearAttachment();')
research_context_payload = '''            const requestContext = {};
            if (pendingCheckinContext) {'''
research_context_with_reference = research_context_payload.replace(
    '            if (pendingCheckinContext)', '''            if (researchReference) requestContext.saya_research_reference = {
                id: researchReference.id, version: researchReference.version,
            };
            if (pendingCheckinContext)''',
)
workspace_scope = research_scope.replace(
    '        available:', '''        projectId: currentProjectId || '',
        sessionId: currentSessionId || '',
        memoryAvailable: !temporaryChatEnabled && !currentRoleMode,
        available:''',
)
workspace_reference_mode_check = research_reference_mode_check.replace(
    '|| mentionSelection.ids.length)', "|| mentionSelection.ids.length || (researchReference.kind === 'memory' && !window.SayaChatResearchScope().memoryAvailable))",
).replace('研究引用适用于本机普通聊天。可关闭搜索或 Agent 模式、移除 @，也可移除引用后继续。', '引用适用于对应的本机聊天。可以切回 Saya 普通聊天，或移除引用后继续。')
workspace_context_with_reference = research_context_with_reference.replace(
    'requestContext.saya_research_reference',
    "requestContext[researchReference.kind === 'memory' ? 'saya_memory_reference' : 'saya_research_reference']",
)
chat_response_gate = '''            if (!response.ok) {
                const failure = await response.json().catch(() => ({}));
                throw new Error(typeof failure.detail === 'string' ? failure.detail : '聊天请求失败');
            }

            let textSpan = aiDiv.querySelector('.message-body');'''
chat_response_with_reference = chat_response_gate.replace(
    '                throw new Error', '''                if (researchReference) {
                    if (!input.value) input.value = unsentQuestion;
                    outgoingUserRow.remove();
                    aiDiv.remove();
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    isWaitingForResponse = false;
                    setChatStopVisible(false);
                    window.SayaWorkspace.researchNotice(typeof failure.detail === 'string'
                        ? failure.detail : '引用未提交。可重试或移除引用。');
                    return;
                }
                throw new Error''',
).replace("            let textSpan =", '''            if (researchReference) {
                if (researchAttachment && pendingAttachment === researchAttachment) clearAttachment();
                window.SayaWorkspace.researchSent(researchReference, outgoingUserRow);
            }
            let textSpan =''')
runtime_session_assigned = '''                        currentSessionId = eventData.session_id;
                        voiceContext.sessionId = eventData.session_id;'''
runtime_session_with_scope = '''                        const previousResearchScope = window.SayaChatResearchScope().session;
                        currentSessionId = eventData.session_id;
                        window.SayaWorkspace?.adoptResearchScope(previousResearchScope);
                        voiceContext.sessionId = eventData.session_id;'''

three_cdn = 'https://unpkg.com/three@0.106.2/'
boot_sources = {
    three_cdn + 'build/three.min.js': 'libs/three-r106/three.min.js',
    **{three_cdn + 'examples/js/' + path: 'libs/three-r106/' + path.split('/')[-1]
       for path in (
           'loaders/TGALoader.js', 'loaders/RGBELoader.js', 'loaders/EXRLoader.js',
           'controls/OrbitControls.js', 'libs/mmdparser.min.js', 'loaders/MMDLoader.js',
           'animation/CCDIKSolver.js', 'animation/MMDPhysics.js', 'animation/MMDAnimationHelper.js',
       )},
    'https://cdn.jsdelivr.net/gh/kripken/ammo.js@HEAD/builds/ammo.js': 'libs/three-r106/ammo.js',
    'https://cdn.jsdelivr.net/npm/marked/marked.min.js': 'libs/three-r106/marked-18.0.11.js',
}

original_head = '    <link rel="stylesheet" href="/static/css/qq_settings.css?v=20261028-search-providers">\n</head>'
review_head_v1 = original_head.replace('</head>', '    <link rel="stylesheet" href="/static/css/saya-primary.css?v=1">\n</head>')
review_head_v2 = review_head_v1.replace('saya-primary.css?v=1', 'saya-primary.css?v=2')
review_head_v3 = review_head_v2.replace('saya-primary.css?v=2', 'saya-primary.css?v=3')
review_head_v4 = review_head_v3.replace('saya-primary.css?v=3', 'saya-primary.css?v=4')
review_head_navigation = review_head_v4.replace('saya-primary.css?v=4', 'saya-primary.css?v=5').replace(
    '</head>', '    <script defer src="/static/js/workspace-navigation.js?v=1"></script>\n</head>')
review_head_navigation_v2 = review_head_navigation.replace('workspace-navigation.js?v=1', 'workspace-navigation.js?v=2')
review_head_navigation_v3 = review_head_navigation_v2.replace('workspace-navigation.js?v=2', 'workspace-navigation.js?v=3')
review_head_records = review_head_navigation_v3.replace('workspace-navigation.js?v=3', 'workspace-navigation.js?v=4').replace(
    'saya-primary.css?v=5', 'saya-primary.css?v=6')
review_head = review_head_records.replace('workspace-navigation.js?v=4', 'workspace-navigation.js?v=5')
followup_head = review_head.replace('workspace-navigation.js?v=5', 'workspace-navigation.js?v=6').replace(
    'saya-primary.css?v=6', 'saya-primary.css?v=7')
attachment_head = followup_head.replace('workspace-navigation.js?v=6', 'workspace-navigation.js?v=7').replace(
    'saya-primary.css?v=7', 'saya-primary.css?v=8')
linked_attachment_head = attachment_head.replace('workspace-navigation.js?v=7', 'workspace-navigation.js?v=8')
attachment_navigation_head = linked_attachment_head.replace('workspace-navigation.js?v=8', 'workspace-navigation.js?v=9')
workspace_reference_head = attachment_navigation_head.replace('workspace-navigation.js?v=9', 'workspace-navigation.js?v=10').replace(
    'saya-primary.css?v=8', 'saya-primary.css?v=9')

workspace_recovery_head = workspace_reference_head.replace('workspace-navigation.js?v=10', 'workspace-navigation.js?v=11')

sidebar_cards = '        <!-- Hidden behind the floating 3D model; drag the model away to reveal it. -->'
saya_navigation = '''        <nav class="saya-workspace-nav" aria-label="Saya 页面" data-saya-workspace>
            <button type="button" data-saya-view="chat" aria-current="page">聊天</button>
            <button type="button" data-saya-view="memory" aria-controls="memory-modal">记忆</button>
            <a href="/research" target="_blank" data-saya-view="research">研究</a>
            <button type="button" data-saya-view="settings" aria-controls="settings-workspace-modal">设置</button>
        </nav>
        <p class="saya-workspace-status" data-saya-workspace-status role="status"></p>
'''
workspace_navigation = saya_navigation.replace('        <p class="saya-workspace-status"', '''        <details class="saya-research-preview" data-saya-research-preview>
            <summary>研究待阅</summary>
            <p role="status"></p>
            <ul></ul>
        </details>
        <p class="saya-workspace-status"''')
backup_pane = '                <section class="settings-pane" data-pane="backup" hidden>'
backup_with_recovery = backup_pane + '''
                    <details class="settings-card" data-saya-recovery>
                        <summary>连接与恢复状态</summary>
                        <p role="status"></p>
                        <ul></ul>
                        <p><a class="saya-workspace-link" href="/qq-login/official/" data-saya-aux="qq-official">官方 QQ 机器人</a>
                            · <a class="saya-workspace-link" href="/qq-login/" data-saya-aux="qq-login">NapCat 登录与连接</a></p>
                    </details>'''
return_button = '            <button class="saya-workspace-return" type="button" data-saya-close-view>返回聊天</button>\n'
memory_modal_body = '        <div class="modal-body" id="modal-body">'
memory_modal_detail = '        <section class="modal-body saya-memory-detail" id="saya-memory-detail" hidden></section>\n'
memory_modal_followups = '        <section class="modal-body saya-memory-detail" id="saya-followups" hidden></section>\n'
memory_modal_attachments = '        <section class="modal-body saya-memory-detail" id="saya-attachments" hidden></section>\n'
qq_workspace_link = ('<a class="saya-workspace-link" href="/qq-login/#qq-policy-details" '
                     'target="_blank" data-saya-aux="qq-policy">QQ 主动互动设置</a>')
attachment_link = ('<a class="saya-workspace-link" href="/qq-login/#private-attachments" '
                   'target="_blank" data-saya-aux="private-attachments">私人附件</a>')
memory_actions = '                <div class="page-intro-actions">\n                    <span class="st-badge"><strong id="memory-hero-active">'
memory_actions_with_attachments = memory_actions.replace('\n', '\n                    ' + attachment_link + '\n', 1)
memory_actions_with_followups = memory_actions_with_attachments.replace(
    '\n', '\n                    <button type="button" class="saya-workspace-link" data-saya-followups>正在跟进</button>\n', 1)
memory_actions_with_gallery = memory_actions_with_followups.replace(attachment_link,
    '<button type="button" class="saya-workspace-link" data-saya-attachments>私人附件</button>')
send_button = '                <button class="btn-send" id="send-btn"'
voice_button = '''                <button type="button" id="saya-voice-record" aria-label="录音" title="录音" hidden>
                    <span class="icn icn-mic" aria-hidden="true"></span>
                    <span class="saya-record-stop" aria-hidden="true"></span>
                </button>
'''
composer_footer = '            <div id="agent-reply-hint"'
voice_status = '            <p id="saya-voice-status" role="status"></p>\n'
research_draft = '''            <div id="saya-research-draft" hidden>
                <span id="saya-research-label"></span>
                <button type="button" class="workspace-secondary-action">移除引用</button>
            </div>
            <p id="saya-research-status" role="status"></p>
'''
voice_form = '                    <div id="voice-settings-form">'
spark_voice_settings = '''                    <section class="saya-spark-voice-settings" id="saya-voice-settings" hidden>
                        <div class="form-section-title">Spark 对话语音</div>
                        <div class="saya-spark-voice-actions">
                            <button type="button" id="saya-voice-sample" class="workspace-secondary-action" aria-describedby="saya-voice-profile">试听当前对话音色</button>
                            <label><input id="saya-voice-mute" type="checkbox">静音</label>
                        </div>
                        <p id="saya-voice-profile" class="form-help"></p>
                        <p id="saya-voice-preview-status" class="form-help" role="status"></p>
                    </section>
'''
tools_first_row = '                <button class="nav-list-row" onclick="openAboutYouModal()">'
tools_daily_row = '                <button class="nav-list-row" onclick="openDailyBriefModal()">'
memory_tool = '''                <button type="button" class="nav-list-row" onclick="closeToolsModal(); openMemoryViewer()">
                    <span class="nav-row-ic"><span class="icn icn-share-net" aria-hidden="true"></span></span>
                    <span class="nav-row-copy"><span class="nav-row-title">记忆与图谱</span><span class="nav-row-sub">查看来源、版本和记忆之间的关系</span></span>
                    <span class="icn icn-chevron-right icn-sm nav-row-chevron" aria-hidden="true"></span>
                </button>
'''
research_tools = '''                <a class="nav-list-row saya-tool-link" href="/research" target="_blank" rel="noopener">
                    <span class="nav-row-ic"><span class="icn icn-book-open" aria-hidden="true"></span></span>
                    <span class="nav-row-copy"><span class="nav-row-title">研究工作台</span><span class="nav-row-sub">公开资料、来源和审阅记录</span></span>
                    <span class="icn icn-chevron-right icn-sm nav-row-chevron" aria-hidden="true"></span>
                </a>
                <a class="nav-list-row saya-tool-link" href="/" target="_blank" rel="noopener">
                    <span class="nav-row-ic"><span class="icn icn-globe" aria-hidden="true"></span></span>
                    <span class="nav-row-copy"><span class="nav-row-title">B 站与 X 链接读取</span><span class="nav-row-sub">在轻量页粘贴链接，查看内容、字幕和来源</span></span>
                    <span class="icn icn-chevron-right icn-sm nav-row-chevron" aria-hidden="true"></span>
                </a>

'''
switch_model = '    model_name = (req.model or "").strip()\n    if model_name == "api":'
pin_switch_model = '''    model_name = (req.model or "").strip()
    if os.environ.get("SAYA_PIN_LOCAL_CHAT") == "1" and model_name != "api":
        raise HTTPException(status_code=400, detail="Only the configured Spark chat model is available")
    if model_name == "api":'''
shared_credentials = '''            if (shared_snapshot["inherited"] or req.use_shared_credentials or local_model) and req.model == "api":'''
pin_chat_model = '''            if os.environ.get("SAYA_PIN_LOCAL_CHAT") == "1":
                req = req.model_copy(update={
                    "model": "api", "api_url": os.environ["API_URL"], "api_key": os.environ["API_KEY"],
                    "api_model_name": os.environ["API_MODEL"], "thinking_effort": "none",
                    "strong_logic_model_name": "", "use_strong_logic_model": False, "multimodal_model_name": "",
                    "memory_fast_model_name": "", "memory_strong_model_name": "", "autonomous_memory_model_name": "",
                })
                shared_snapshot["credentials_source"] = "server"
            elif (shared_snapshot["inherited"] or req.use_shared_credentials or local_model) and req.model == "api":'''
build_chat_payload = '''                        api_model_name = api_response_model or DEFAULT_API_MODEL

                        payload = {'''
web_chat_entry = '''    _require_web_chat_session(req)
    if req.agent_ids:
        return await multi_agent_response(req, memory_manager, _chat_stream_single, normalize_chat_attachments)
    return await _chat_stream_single(req)


async def _chat_stream_single(req: ChatWithMotion, agent_turn=None, channel_turn=None):'''
reference_chat_entry = '''    _require_web_chat_session(req)
    research_context = ""
    if "saya_research_reference" in req.context:
        resolver = getattr(http_request.app.state, "workspace_research_reference", None) if http_request is not None else None
        if (resolver is None or os.environ.get("SAYA_PIN_LOCAL_CHAT") != "1" or req.agent_ids
                or req.agent_mode or normalize_web_mode(req.web_search_mode) != "off"):
            raise HTTPException(400, "研究引用适用于 Spark 本机普通聊天。可以移除引用继续。")
        research_context = await resolver(req.context["saya_research_reference"])
        http_request.app.state.web_window.require(http_request.headers.get("X-Saya-Web-Window", ""))
    if req.agent_ids:
        return await multi_agent_response(req, memory_manager, _chat_stream_single, normalize_chat_attachments)
    return await _chat_stream_single(req, research_context=research_context)


async def _chat_stream_single(req: ChatWithMotion, agent_turn=None, channel_turn=None, *, research_context=""):'''
memory_reference_entry = reference_chat_entry.replace(
    '    research_context = ""', '''    research_context = ""
    reference_epoch = None
    if "saya_memory_reference" in req.context:
        resolver = getattr(http_request.app.state, "workspace_memory_reference", None) if http_request is not None else None
        if (resolver is None or os.environ.get("SAYA_PIN_LOCAL_CHAT") != "1" or req.agent_ids
                or req.agent_mode or req.temporary_chat or req.context.get("role_mode") == "assistant"
                or "saya_research_reference" in req.context or normalize_web_mode(req.web_search_mode) != "off"):
            raise HTTPException(400, "记忆引用适用于 Spark 本机的 Saya 聊天。可移除引用继续。")
        project_id = req.context.get("project_id") or None
        if project_id is not None and (not isinstance(project_id, str) or not project_manager.get_project(project_id)):
            raise HTTPException(400, "引用的聊天项目不可用。")
        research_context, reference_epoch = resolver(req.context["saya_memory_reference"],
            session_id=req.session_id, project_id=project_id)
        req = req.model_copy(update={"memory_write_enabled": False})''',
).replace('research_context=research_context)', 'research_context=research_context, reference_epoch=reference_epoch)'
).replace('*, research_context=""):', '*, research_context="", reference_epoch=None):')
effective_shared_chat = '''            if shared_values:
                req = ChatWithMotion.model_validate(req.model_dump() | shared_values)
            from saya_app.services.conversation import conversation_service'''
reference_shared_chat = effective_shared_chat.replace(
    '            from saya_app.services.conversation', '''            if reference_epoch is not None:
                if req.agent_mode or normalize_web_mode(req.web_search_mode) != "off":
                    raise HTTPException(400, "当前共享设置开启了 Agent 或搜索。可以移除记忆引用继续。")
                req = req.model_copy(update={"memory_write_enabled": False})
            from saya_app.services.conversation''',
)
reference_lock = "            session_lock_acquired = True\n            # Reload after waiting"
checked_reference_lock = '''            session_lock_acquired = True
            if reference_epoch is not None and kb_system.memory_use.snapshot() != reference_epoch:
                user_message_saved = True
                yield 'event: assistant_status\\ndata: {"phase":"failed","message":"记忆引用已变化，请重新选择。"}\\n\\n'
                return
            # Reload after waiting'''
api_current_prompt = '                        current_user_content = prepend_api_message_text(current_user_content, turn_clock)'
api_prompt_with_reference = '''                        if research_context:
                            current_user_content = prepend_api_message_text(current_user_content, research_context)
''' + api_current_prompt

personal_answer_anchor = '''            if channel_turn is None and role_mode!='assistant' and not temporary_chat and req.memory_write_enabled:
                from saya_app.services.memory_v4.write_pipeline import WriteIntentGate'''
personal_answer = '''            followups = getattr(app.state, 'workspace_followups', None)
            if (followups and followups.isolated and channel_turn is None and not temporary_chat
                    and role_mode != 'assistant' and not custom_persona and not agent_requested
                    and not req.attachments and not research_context and normalize_web_mode(req.web_search_mode) == 'off'):
                event_answer = followups.chat_reply(runtime.session_id, display_user_input)
                if event_answer:
                    if persist_dialogue:
                        memory_manager.save_message('ai', event_answer, session_id=runtime.session_id,
                            metadata={**message_metadata, 'workspace_followup_reply': True})
                        ai_message_saved = True
                    yield 'event: answer_complete\\ndata: ' + json.dumps({'text': event_answer, 'role_mode': role_mode}, ensure_ascii=False) + '\\n\\n'
                    return
''' + personal_answer_anchor
coordinator_anchor = "    coordinator.session_allowed=lambda session:session not in assistant_role_manager.state.get('session_ids',[])"
followup_coordinator = "    coordinator.workspace_followups=getattr(app.state,'workspace_followups',None)\n" + coordinator_anchor

proactive_history = "            rows=self.kb.memory_use.project_entries(rows)\n            history=["
followup_history = '''            rows=self.kb.memory_use.project_entries(rows)
            event_source=getattr(self,'workspace_followups',None)
            visible=event_source.filter_history(rows) if event_source and event_source.isolated else rows
            history=['''
history_rows = " for x in rows if x.get('role') in {'user','ai','assistant'}]"
candidate_source = '        candidates.extend(self.sources(policy,private_sources))'
followup_source = "        candidates.extend(self.sources(policy,private_sources,channel=channel))"
source_method = '    def sources(self,policy,private_sources):'
followup_source_method = '    def sources(self,policy,private_sources,*,channel=None):'
sources_end = '        return candidates\n\n    def valid(self,job):'
followup_sources_end = '''        event_source=getattr(self,'workspace_followups',None)
        if channel=='web' and private_sources and policy.source_context and event_source and event_source.isolated:
            candidates.extend(event_source.candidates())
        return candidates

    def followup_allows_delivery(self,job,guard,policy):
        event_source=getattr(self,'workspace_followups',None)
        return (job['channel']!='web' or not event_source or not event_source.isolated or
            (event_source.allows_draft(job['body']) and fingerprint(self.sources(policy,True,channel='web'))==guard['sources']))

    def valid(self,job):'''
sources_guard = "        if fingerprint(self.sources(policy,job['channel']=='web' or guard['shared']))!=guard['sources']:return False"
followup_sources_guard = '''        if fingerprint(self.sources(policy,job['channel']=='web' or guard['shared'],channel=job['channel']))!=guard['sources']:return False
        event_source=getattr(self,'workspace_followups',None)
        if job['channel']=='web' and event_source and event_source.isolated and not event_source.allows_draft(job['body']):return False'''
draft_ready = "            if not self.store.ready(job['id'],chosen,body):self.last_reason='topic_already_sent';return None"
followup_draft_ready = '''            if not self.followup_allows_delivery(dict(job)|{'body':body},guard,policy):
                raise ValueError('context_changed')
''' + draft_ready
commit_replay = "            return {'id':identifier,'message':job['body']}\n        if not self.valid(job)"
followup_commit_replay = "            if not self.followup_allows_delivery(job,g,self.web_policy()):raise ValueError('page_or_source_changed')\n" + commit_replay
commit_save = "                self.manager.save_message('ai',job['body'],session_id=session,metadata={'proactive':{'id':identifier},'chat_runtime':{'request_id':'proactive-'+identifier}})"
followup_commit_save = "                if not self.followup_allows_delivery(job,json.loads(job['guard']),self.web_policy()):raise ValueError('source_changed')\n" + commit_save
qwen_chat_payload = '''                        api_model_name = api_response_model or DEFAULT_API_MODEL

                        if os.environ.get("SAYA_PIN_LOCAL_CHAT") == "1":
                            # Qwen accepts a single system message before the conversation.
                            system_context = "\\n\\n".join(
                                message["content"] for message in messages if message["role"] == "system"
                            )
                            messages = [{"role": "system", "content": system_context}] + [
                                message for message in messages if message["role"] != "system"
                            ]

                        payload = {'''

def apply(contents, before, after, name):
    if contents.count(after.encode()) == 1:
        return contents
    replacements = [old.encode() for old in before if old.encode() in contents]
    # An upgrade anchor can include its baseline anchor. Only discard the
    # shorter match when every occurrence belongs to that same upgrade.
    replacements = [old for old in replacements if not any(
        old != newer and old in newer and contents.count(old) == contents.count(newer) == 1
        for newer in replacements
    )]
    if len(replacements) != 1 or contents.count(replacements[0]) != 1:
        raise SystemExit(f'Unexpected source for review compatibility fix: {name} ({after.splitlines()[0][:100]})')
    return contents.replace(replacements[0], after.encode(), 1)


changes = []
web = Path(__file__).resolve().parents[1] / 'web'
review_assets = {
    'js/local-mmd.js': 'local-mmd.js',
    'js/mmd-presentation.js': 'mmd-presentation.js',
    'js/legacy-memory.js': 'legacy-memory.js',
    'js/memory-detail.js': 'memory-detail.js',
    'js/workspace-followups.js': 'workspace-followups.js',
    'js/workspace-attachments.js': 'workspace-attachments.js',
    'js/legacy-window.js': 'legacy-window.js',
    'js/workspace-navigation.js': 'workspace-navigation.js',
    'js/research-graph.js': 'graph.js',
    'css/saya-primary.css': 'saya-primary.css',
    'libs/three-r106/EXRLoader.js': 'vendor/EXRLoader.js',
    'libs/three-r106/RGBELoader.js': 'vendor/RGBELoader.js',
    'libs/three-r106/marked-18.0.11.js': 'vendor/marked-18.0.11.js',
    'libs/three-r106/LICENSE.three.txt': 'vendor/LICENSE.three.txt',
    'libs/three-r106/LICENSE.marked.txt': 'vendor/LICENSE.marked.txt',
}
for destination, source in review_assets.items():
    asset = static / destination
    if asset.is_symlink() or asset.parent.resolve(strict=True) != asset.parent:
        raise SystemExit(f'Unexpected review extension path: {destination}')
    contents = (web / source).read_bytes()
    if not asset.exists() or asset.read_bytes() != contents:
        changes.append((asset, contents))
for destination in boot_sources.values():
    if destination not in review_assets and not (static / destination).is_file():
        raise SystemExit(f'Missing archived boot dependency: {destination}')
for path, transforms in (
    (lab / 'source' / 'server5-22B----.py', (
        ((switch_model,), pin_switch_model),
        ((shared_credentials,), pin_chat_model),
        ((build_chat_payload,), qwen_chat_payload),
        ((reference_chat_entry, web_chat_entry), memory_reference_entry),
        ((reference_lock,), checked_reference_lock),
        ((effective_shared_chat,), reference_shared_chat),
        ((api_current_prompt,), api_prompt_with_reference),
        ((personal_answer_anchor,), personal_answer),
        ((coordinator_anchor,), followup_coordinator),
    )),
    (lab / 'source' / 'saya_app' / 'services' / 'proactive_runtime.py', (
        ((proactive_history,), followup_history),
        ((history_rows,), history_rows.replace(' in rows ', ' in visible ')),
        ((candidate_source,), followup_source),
        ((source_method,), followup_source_method),
        ((sources_end,), followup_sources_end),
        ((sources_guard,), followup_sources_guard),
        ((draft_ready,), followup_draft_ready),
        ((commit_replay,), followup_commit_replay),
        ((commit_save,), followup_commit_save),
    )),
    (static / 'js/local_api_profile.js', (
        ((profile_interface,), review_profile_interface),
        ((profile_start,), review_profile_start),
    )),
    (static / 'js/app.js', (((redirect,), same_origin), ((buffered,), visible),
                          ((settings_activation,), review_settings_activation),
                          ((chat_profile_read,), review_chat_profile_read),
                          ((chat_profile_use,), review_chat_profile_use),
                          ((chat_profile_save,), review_chat_profile_save),
                          ((research_reference_read, research_reference_selection), model_readiness_check),
                          ((research_reference_mode_check, research_reference_modes), workspace_reference_mode_check),
                          ((composer_attachment_clear,), composer_attachment_after_accept),
                          ((research_context_with_reference, research_context_payload), workspace_context_with_reference),
                          ((chat_response_gate,), chat_response_with_reference),
                          ((runtime_session_assigned,), runtime_session_with_scope),
                          ((research_scope + review_chat_profile_read, review_chat_profile_read), workspace_scope + review_chat_profile_read),
                          (("        const useAssistantStrongLogic = currentRoleMode === 'assistant' && isAssistantStrongLogicEnabled();",),
                           "        const useAssistantStrongLogic = !localChat && currentRoleMode === 'assistant' && isAssistantStrongLogicEnabled();"),
                          (("        const webSearchApiKey = getSavedApiSettings()[selectedSearchProvider+'_search_api_key'] || '';",),
                           "        const webSearchApiKey = effectiveApiSettings[selectedSearchProvider+'_search_api_key'] || '';"),
                          (('                    use_shared_credentials: getSavedApiSettings().use_shared_credentials === true,',),
                           '                    use_shared_credentials: effectiveApiSettings.use_shared_credentials === true,'),
                          (('    ];\n    let currentModelId = MMD_MODELS[0].id;',
                            '    ];\n    let localMmd;\n    let currentModelId = MMD_MODELS[0].id;'),
                           '    ];\n    let localMmd;\n    let mmdRenderStarted = false;\n'
                           '    let currentModelId = MMD_MODELS[0].id;'),
                          (('        loader = new THREE.MMDLoader();',), local_mmd_loader),
                          (('        loadModel(true);\n\n        // [ADDED] Wire up the hidden 3D settings panel\n'
                            '        initMmdSettingsPanel();',), local_mmd_start),
                          ((local_motion_request_v1, original_motion_request), local_motion_request),
                          ((motion_entries,), motion_entries.replace('const entries', 'const listedMotions') + '''
            const entries = localMmd?.active
                ? localMmd.motions(listedMotions, data.manifest_enabled)
                : listedMotions;'''),
                          ((original_render_start,), render_start),
                          ((mmd_render,), speech_mmd_render),
                          (('        const loadGeneration = ++modelLoadGeneration;',),
                           '        const loadGeneration = ++modelLoadGeneration;\n'
                           '        localMmd?.modelStatus("正在加载角色…");'),
                          ((memory_viewer,), memory_viewer_for_source),
                          ((memory_actions, memory_actions_with_attachments, memory_actions_with_followups), memory_actions_with_gallery),
                          ((memory_viewer_load,), memory_viewer_load_source),
                          ((memory_list,), memory_list_for_source),
                          ((memory_list_fetch,), memory_list_source_fetch),
                          ((memory_list_render, memory_list_source_render_v1), memory_list_source_render),
                          ((memory_revision_refresh,), memory_revision_source_refresh),
                          ((memory_graph_initial_selection,), memory_graph_focus_selection),
                          ((memory_graph_focus_status,), memory_graph_source_status),
                          ((memory_graph_mount,), memory_graph_research_mount),
                          ((memory_graph_record_actions,), memory_graph_record_link),
                          ((memory_audit_title,), memory_audit_v4_title),
                          ((memory_audit_card,), memory_audit_actions),
                          ((legacy_memory_row,), legacy_memory_link_row),
                          ((v4_memory_row,), v4_memory_link_row),
                          (('                function revealModel() {\n                    mesh.visible = true;',),
                           '                function revealModel() {\n'
                           '                    if (loadGeneration !== modelLoadGeneration) return;\n'
                           '                    mesh.visible = true;\n'
                           '                    localMmd?.modelStatus("角色已加载。");'),
                          (("                console.error('MMD Model load error:', err);",),
                           '                if (loadGeneration !== modelLoadGeneration) return;\n'
                           "                console.error('MMD Model load error:', err);\n"
                           '                localMmd?.modelStatus("角色加载失败，请核对 PMX 和贴图文件。");'))),
    (static / 'Chat4o5-Modern.html', ((
        ('"/static/js/app.js?v=20261101-proactive73"></script>',
         '"/static/js/app.js?v=20261101-proactive73-review-same-origin"></script>',
         '"/static/js/app.js?v=20261101-proactive73-review-text"></script>',
         '"/static/js/app.js?v=20261101-proactive73-review-voice"></script>\n'
         '    <script type="application/x-saya-boot" data-web-boot-src="/voice-legacy.js"></script>', legacy_boot, local_mmd_boot_v1, local_mmd_boot_v2, local_mmd_boot_v3, review_boot_v1, review_boot_v2, review_boot_services, review_boot_navigation, review_boot_records, review_boot, followup_boot, attachment_boot, linked_attachment_boot, attachment_navigation_boot, workspace_reference_boot, memory_policy_boot),
        model_readiness_boot,
    ), (
        (window_script, review_window_script_v1, review_window_script_v2), review_window_script,
    ), (
        (profile_script,), review_profile_script,
    ), (
        (window_gate_status,), review_window_gate_status,
    ), (
        (model_select,), local_mmd_controls,
    ), (
        (original_head, review_head_v1, review_head_v2, review_head_v3, review_head_v4, review_head_navigation,
         review_head_navigation_v2, review_head_navigation_v3, review_head_records, review_head, followup_head, attachment_head, linked_attachment_head, attachment_navigation_head, workspace_reference_head),
        workspace_recovery_head,
    ), (
        (saya_navigation + sidebar_cards, sidebar_cards), workspace_navigation + sidebar_cards,
    ), (
        ('            <span id="settings-workspace-title">Settings</span>',),
        return_button + '            <span id="settings-workspace-title">Settings</span>',
    ), (
        ('            <span id="modal-title">Memories</span>',),
        return_button + '            <span id="modal-title">Memories</span>',
    ), (
        ('        </div>\n' + memory_modal_detail + memory_modal_followups + memory_modal_body,
         '        </div>\n' + memory_modal_detail + memory_modal_body, '        </div>\n' + memory_modal_body),
        '        </div>\n' + memory_modal_detail + memory_modal_followups + memory_modal_attachments + memory_modal_body,
    ), (
        ('投递后保存到当前会话。<a href="/static/qq-proactive.html">QQ主动互动独立设置</a>',),
        '投递后保存到当前会话。' + qq_workspace_link,
    ), (
        ('                    <p class="form-help" id="qq-settings-capabilities"></p>',),
        '                    <p class="form-help" id="qq-settings-capabilities"></p>\n'
        '                    <p>' + qq_workspace_link + '</p>',
    ), (
        (send_button,), voice_button + send_button,
    ), (
        (composer_footer,), voice_status + composer_footer,
    ), (
        (voice_status + composer_footer,), research_draft + voice_status + composer_footer,
    ), (
        (voice_form,), spark_voice_settings + voice_form,
    ), (
        (tools_first_row,), research_tools + tools_first_row,
    ), (
        (tools_daily_row,), memory_tool + tools_daily_row,
    ), *(
        ((f'data-web-boot-src="{url}"',), f'data-web-boot-src="/static/{destination}"')
        for url, destination in boot_sources.items()
    ), (
        (backup_pane,), backup_with_recovery,
    ), (
        ('</span>Create backup</button>',),
        '</span>Create backup on Spark</button>\n'
        '                        <button type="button" class="workspace-primary-action" '
        'id="saya-device-backup">备份到此设备</button>',
    ))),
):
    if not path.is_file() or path.resolve(strict=True) != path:
        raise SystemExit(f'Unexpected review asset: {path.name}')
    contents = path.read_bytes()
    updated = contents
    for before, after in transforms:
        updated = apply(updated, before, after, path.name)
    if chat_label and path.name == 'Chat4o5-Modern.html':
        waiting = '<html lang="en" data-saya-window="waiting">'
        pinned = '<html lang="en" data-saya-window="waiting" data-saya-local-chat="1">'
        updated = apply(updated, (waiting if local_chat else pinned,), pinned if local_chat else waiting, path.name)
        selector = (f'<select id="model-select" title="Chat model" disabled>\n'
                    f'                        <option value="api" selected>{chat_label}</option>\n'
                    '                    </select>').encode()
        updated, count = re.subn(rb'<select\s+id="model-select"[^>]*>.*?</select>', selector, updated, flags=re.S)
        if count != 1:
            raise SystemExit('Expected exactly one chat model selector')
    if updated != contents:
        changes.append((path, updated))

for path, updated in changes:
    with NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        temporary = Path(temp.name)
        try:
            temp.write(updated)
            temp.flush()
            temporary.chmod(S_IMODE(path.stat().st_mode) if path.exists() else 0o644)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
