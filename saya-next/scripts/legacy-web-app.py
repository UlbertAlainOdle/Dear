"""Start the original Saya HTTP application against the prepared review directory."""
from importlib import import_module
import ipaddress
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

import httpx
import uvicorn
from fastapi import Request
from fastapi.responses import JSONResponse
from legacy_voice import mount_voice


lab = Path(os.environ['SAYA_LAB_DIR']).resolve()
state = lab / 'state'
port = int(os.environ.get('SAYA_LEGACY_WEB_PORT', '8000'))
research_port = int(os.environ.get('SAYA_WORKSPACE_RESEARCH_PORT', '8807'))
benchmark_voice = os.environ.get('SAYA_LEGACY_VOICE_BENCHMARK') == '1'
chat_url = urlsplit(os.environ.get('API_URL', 'http://127.0.0.1:18081/v1'))
if (chat_url.scheme, chat_url.hostname, chat_url.path) != ('http', '127.0.0.1', '/v1') or chat_url.port not in {18081, 18082}:
    raise SystemExit('Unexpected local chat endpoint.')
if benchmark_voice and port == 8000:
    raise SystemExit('Benchmark voice requires an isolated review web port.')
if not 1 <= research_port <= 65535 or (port == 8000 and research_port != 8807):
    raise SystemExit('Unexpected workspace research port.')
if not (lab / '.saya-synthetic-lab').is_file() or not (lab / '.legacy-static-ready').is_file():
    raise SystemExit('The legacy web review requires a prepared synthetic lab.')
if Path(os.environ['PROJECT_ROOT']).resolve() != state or state.resolve() != state:
    raise SystemExit('Unexpected review state directory.')


def local_connections(event, args):
    if event == 'socket.getaddrinfo':
        if args[0] not in {'127.0.0.1', '::1', 'localhost', None}:
            raise PermissionError('The review backend only resolves loopback hosts.')
    elif event == 'socket.connect' and isinstance(args[1], tuple):
        ip = ipaddress.ip_address(args[1][0])
        if not ip.is_loopback or args[1][1] not in {chat_url.port, 18103, 18106 if benchmark_voice else 18104, research_port}:
            raise PermissionError('The review backend only connects to its local inference and voice endpoints.')


sys.addaudithook(local_connections)
os.chdir(lab / 'source')
original = import_module('server5-22B----')
original.api_system_prompt = Path(__file__).with_name('legacy-review-prompt.txt').read_text(encoding='utf-8').strip()
from legacy_backup import mount_backup
from legacy_workspace import mount_workspace
from workspace_attachments import mount_attachments
from workspace_followups import FollowUps, mount_followups
from workspace_recovery import mount_recovery

@original.app.get("/api/workspace/chat-readiness")
async def chat_readiness(request: Request):
    request.app.state.web_window.require(request.headers.get("X-Saya-Web-Window", ""))
    try:
        async with httpx.AsyncClient(timeout=2.0, trust_env=False) as client:
            ready = (await client.get(chat_url._replace(path="/health").geturl())).status_code == 200
    except httpx.HTTPError:
        ready = False
    return JSONResponse({"ready": ready}, status_code=200 if ready else 503,
                        headers={"Cache-Control": "no-store"})


web = Path(__file__).resolve().parents[1] / 'web'
mount_voice(original.app, web, benchmark=benchmark_voice)
mount_backup(original.app, web)
attachment_db = os.environ.get('SAYA_WORKSPACE_ATTACHMENT_DB')
if port == 8000:
    attachment_db = lab.parent.parent / 'qq-spark-live/lab/state/knowledge_base/qq/bridge.sqlite3'
attachments = mount_attachments(original, Path(attachment_db).resolve() if attachment_db else None, state)
mount_workspace(original, research_port, attachments)
stability_report = (lab.parent.parent / 'stability-20261122/latest.json'
                    if port == 8000 else state / 'workspace-recovery-fixture.json')
mount_recovery(original.app, stability_report)
followup_lab = (port != 8000 and os.environ.get('SAYA_WORKSPACE_FOLLOWUP_LAB') == '1'
                and (lab / '.workspace-followup-test').is_file())
mount_followups(original, FollowUps(state, isolated=followup_lab))
uvicorn.run(original.app, host='127.0.0.1', port=port, workers=1)
