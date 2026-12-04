"""Spark-side pilot for QQ Open Platform C2C. Listens on loopback only."""

import argparse
import asyncio
import base64
import binascii
from contextlib import asynccontextmanager
from datetime import datetime
import hashlib
import hmac
from html import escape
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import sys
from tempfile import NamedTemporaryFile
import time
from urllib.parse import urlsplit

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from saya_app.services.qq_official_transport import MAX_STICKER_BYTES, PRIVATE_IMAGE_BYTES, PILOT_FILE, PILOT_JOB, PILOT_MESSAGE, PILOT_USER
from saya_app.services.qq_quotes import MAX_QUOTE_CHARS
from saya_app.services.qq_settings_export import FILENAME as SETTINGS_EXPORT_FILENAME, MAX_BYTES as SETTINGS_EXPORT_MAX_BYTES, valid_export_payload


API = "https://api.bot.qq.com"
SETUP = "/qq-login/official"
CDN = frozenset({
    "multimedia.nt.qq.com", "multimedia.nt.qq.com.cn", "c2cpicdw.qpic.cn",
    "gchat.qpic.cn", "qbotpic.qpic.cn", "qbotimg.qq.com",
})
DOCUMENT_CDN = "grouptalk.c2c.qq.com"
FACE_TAG = re.compile(r'<faceType=(?P<type>[0-9]{1,3})(?:,faceId="[0-9]{0,12}",ext="(?P<ext>[A-Za-z0-9_+/=-]{0,1536})")?>')
PICTURE_NAME = re.compile(r"[^\\/:\x00-\x1f\x7f]{1,155}\.(?:gif|png|jpe?g|webp)", re.I)
FAVORITE_CDN = "p.qpic.cn"
OPEN_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
TTL = 3600
MAX_AUDIO_B64 = 4 * ((2 * 1024 * 1024 + 2) // 3)
MAX_STICKER_B64 = 4 * ((MAX_STICKER_BYTES + 2) // 3)
PRIVATE_IMAGE_B64 = 4 * ((PRIVATE_IMAGE_BYTES + 2) // 3)
PRIVATE_IMAGE_SIGNATURES = {
    "png": (b"\x89PNG\r\n\x1a\n",), "jpg": (b"\xff\xd8\xff",),
    "gif": (b"GIF87a", b"GIF89a"), "webp": (b"RIFF",),
}
HEADING = """<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>QQ 官方机器人测试</title><main><h1>QQ 官方机器人测试</h1>"""
PAGE_HEADERS = {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    # A same-origin browser form must carry its Origin through the CSRF checks.
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
}


def private_write(path, value):
    temporary = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            json.dump(value, output)
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


def message_alias(value):
    digest = hashlib.sha256(value.encode()).hexdigest()
    return "-87" + f"{int(digest, 16) % 10**16:016d}"


def quote_index(value):
    return value if isinstance(value, str) and re.fullmatch(r"[!-~]{1,512}", value) else ""


def scene_index(packet, key):
    scene = packet.get("message_scene")
    ext = scene.get("ext") if isinstance(scene, dict) else None
    if not isinstance(ext, list) or len(ext) > 32:
        return ""
    prefix = key + "="
    values = {quote_index(item[len(prefix):]) for item in ext if isinstance(item, str) and item.startswith(prefix)}
    return next(iter(values)) if len(values) == 1 else ""


def attachment_url(value, media_type):
    if not isinstance(value, str) or len(value) > 4096:
        return None
    if value.startswith("//"):
        value = "https:" + value
    try:
        url = urlsplit(value)
    except ValueError:
        return None
    allowed_host = (url.hostname == FAVORITE_CDN if media_type == "favorite"
                    else url.hostname in CDN or (media_type == "file" and url.hostname == DOCUMENT_CDN))
    if (url.scheme == "https" and allowed_host and not url.username and not url.password
            and url.netloc.lower() == url.hostname and not url.fragment):
        return value
    return None


def face_content(text, has_image):
    def render(match):
        if has_image:
            return ''
        label = ''
        try:
            encoded = match['ext'] or ''
            raw = base64.b64decode(encoded+'='*(-len(encoded)%4),altchars=b'-_',validate=True)
            value = json.loads(raw).get('text','')
            if isinstance(value,str):
                value = value.strip().strip('[]')
                if re.fullmatch(r'[\w \-！？～…]{1,32}',value):
                    label = value
        except (ValueError,TypeError,AttributeError,RecursionError):
            pass
        return '〔QQ 表情'+('·'+label if label else '')+'〕'
    return FACE_TAG.sub(render,text)


async def request_body(request, limit):
    data = bytearray()
    async for part in request.stream():
        data.extend(part)
        if len(data) > limit:
            raise HTTPException(413)
    return data


class Pilot:
    def __init__(self, root, owner, origin, settings):
        self.root, self.owner, self.origin = root, owner, origin
        self.bot_id, self.bearer, self.signing_key = settings
        self.credentials = root / "application.json"
        self.config = json.loads(self.credentials.read_text()) if self.credentials.exists() else {}
        self.binding = None
        self.client = httpx.AsyncClient(timeout=12, trust_env=False, follow_redirects=False)
        self.local = httpx.AsyncClient(timeout=4, trust_env=False, follow_redirects=False)
        self.access, self.expires = "", 0
        self.auth_lock = asyncio.Lock()
        self.gateway_state, self.session, self.sequence = "等待凭据", "", None
        self.auth_at, self.ready_at, self.admitted_at, self.receipt_at = 0, 0, 0, 0
        self.last_error, self.ws, self.offline_until = "", None, 0
        self.db = sqlite3.connect(root / "pilot.sqlite3")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS messages (
                local_id TEXT PRIMARY KEY, remote_id TEXT NOT NULL, timestamp INTEGER NOT NULL,
                attachments TEXT NOT NULL, sent_count INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS media (
                reference TEXT PRIMARY KEY, kind TEXT NOT NULL, url TEXT NOT NULL,
                filename TEXT NOT NULL, timestamp INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS receipts (
                local_id TEXT PRIMARY KEY, remote_id TEXT NOT NULL, incoming TEXT NOT NULL,
                kind TEXT NOT NULL, timestamp INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS proactive_attempts (
                job TEXT PRIMARY KEY, timestamp INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS quote_sources (
                binding TEXT NOT NULL, ref TEXT NOT NULL, local_id TEXT NOT NULL,
                author TEXT NOT NULL, text TEXT NOT NULL, timestamp INTEGER NOT NULL,
                PRIMARY KEY (binding, ref, local_id), UNIQUE (binding, local_id)
            );
            CREATE INDEX IF NOT EXISTS quote_sources_local ON quote_sources(local_id);
            CREATE TABLE IF NOT EXISTS quote_excerpts (
                binding TEXT NOT NULL, incoming TEXT NOT NULL, local_id TEXT NOT NULL,
                text TEXT NOT NULL, timestamp INTEGER NOT NULL,
                PRIMARY KEY (binding, incoming, local_id)
            );
        """)

    @property
    def active(self):
        return (self.root / "backend-enabled").is_file()

    @property
    def quotes_active(self):
        # The official service reads this checkout directly, while the bridge
        # loads a separate deployment tree. Switch on once both are ready.
        return (self.root / "official-quotes-enabled").is_file()

    def quote_binding(self):
        return hashlib.sha256(json.dumps([self.bot_id, self.config.get("app_id"), self.config.get("openid")]).encode()).hexdigest()

    def remember_quote_source(self, raw_ref, alias, author, text, timestamp):
        if raw_ref:
            ref = hashlib.sha256(raw_ref.encode()).hexdigest()
            self.db.execute("INSERT OR IGNORE INTO quote_sources VALUES (?,?,?,?,?,?)",
                            (self.quote_binding(), ref, alias, author, text[:MAX_QUOTE_CHARS + 1], timestamp))

    def find_quote(self, packet, incoming, own_index, timestamp):
        original = scene_index(packet, "ref_msg_idx")
        if not original:
            return ""
        ref = hashlib.sha256(original.encode()).hexdigest()
        binding = self.quote_binding()
        rows = self.db.execute("SELECT local_id FROM quote_sources WHERE binding=? AND ref=? LIMIT 2",
                               (binding, ref)).fetchall()
        if original != own_index and len(rows) == 1 and rows[0][0] != incoming:
            # An expired but still indexed message must not be revived as an excerpt.
            return rows[0][0]
        missing = message_alias(f"quote:{binding}:{incoming}:{ref}")
        elements = packet.get("msg_elements")
        if not rows and original != own_index and isinstance(elements, list) and len(elements) <= 8:
            matching = [el for el in elements if isinstance(el, dict) and el.get("msg_idx") == original]
            if len(matching) == 1 and isinstance(matching[0].get("content"), str):
                excerpt = face_content(matching[0]["content"][:MAX_QUOTE_CHARS], False).strip()
                if excerpt:
                    self.db.execute("INSERT OR IGNORE INTO quote_excerpts VALUES (?,?,?,?,?)",
                                    (binding, incoming, missing, excerpt, timestamp))
        return missing

    async def token(self, rejected=None):
        async with self.auth_lock:
            now = time.monotonic()
            if now < self.offline_until:
                raise OSError("official_pilot_offline_drill")
            if self.access and now < self.expires and self.access != rejected:
                return self.access
            reply = await self.client.post(API + "/app/getAppAccessToken", json={
                "appId": self.config["app_id"], "clientSecret": self.config["secret"],
            })
            reply.raise_for_status()
            data = reply.json()
            access = data["access_token"]
            if not isinstance(access, str) or not access:
                raise ValueError("official_token")
            lifetime = int(data["expires_in"])
            if lifetime <= 0:
                raise ValueError("official_token_expiry")
            self.access, self.expires = access, now + lifetime - min(90, lifetime / 4)
            self.auth_at = int(time.time())
            return self.access

    async def api(self, method, path, body=None):
        async def send(token):
            headers = {"Authorization": f"QQBot {token}", "X-Union-Appid": self.config["app_id"]}
            return await self.client.request(method, API + path, headers=headers, json=body)
        token = await self.token()
        response = await send(token)
        # Authentication rejection definitely did not submit the message.
        if response.status_code == 401:
            response = await send(await self.token(rejected=token))
        response.raise_for_status()
        return response.json()

    async def refresh_tokens(self):
        prune_at = 0
        while True:
            await asyncio.sleep(15)
            if time.monotonic() >= prune_at:
                with self.db:
                    for table in ("media", "messages", "receipts", "quote_excerpts"):
                        self.db.execute(f"DELETE FROM {table} WHERE timestamp < ?", (int(time.time()) - TTL,))
                    self.db.execute("DELETE FROM quote_sources WHERE timestamp < ?", (int(time.time()) - TTL,))
                    self.db.execute("DELETE FROM proactive_attempts WHERE timestamp < ?", (int(time.time()) - 86400,))
                prune_at = time.monotonic() + 60
            if self.config:
                try:
                    await self.token()
                except (httpx.HTTPError, OSError, ValueError, KeyError):
                    pass

    async def watch(self):
        delay = 1
        while True:
            if not self.config:
                await asyncio.sleep(1)
                continue
            if time.monotonic() < self.offline_until:
                self.gateway_state = "隔离断网测试"
                await asyncio.sleep(1)
                continue
            try:
                self.gateway_state = "连接中"
                await self.gateway()
            except httpx.HTTPStatusError as error:
                self.last_error = "HTTP " + str(error.response.status_code)
            except (httpx.HTTPError, WebSocketException, OSError, TimeoutError, ValueError, KeyError) as error:
                self.last_error = type(error).__name__
            finally:
                self.ws = None
            if self.gateway_state == "已连接":
                delay = 1
            self.gateway_state = "正在重连"
            await asyncio.sleep(delay)
            delay = min(delay * 2, 45)

    async def gateway(self):
        url = (await self.api("GET", "/gateway"))["url"]
        target = urlsplit(url)
        if (target.scheme != "wss" or not target.hostname or target.username or target.password
                or target.port not in (None, 443) or not target.hostname.endswith(".qq.com")):
            raise ValueError("official_gateway_origin")
        async with connect(url, proxy=None, open_timeout=10, max_size=1024 * 1024) as ws:
            self.ws = ws
            hello = json.loads(await asyncio.wait_for(ws.recv(), 10))
            if hello["op"] != 10:
                raise ValueError("official_gateway_handshake")
            interval = min(120, max(1, float(hello["d"]["heartbeat_interval"]) / 1000))
            token = "QQBot " + await self.token()
            if self.session and self.sequence is not None:
                data = {"token": token, "session_id": self.session, "seq": self.sequence}
                await ws.send(json.dumps({"op": 6, "d": data}))
            else:
                await ws.send(json.dumps({"op": 2, "d": {
                    "token": token, "intents": 1 << 25, "shard": [0, 1],
                    "properties": {"$os": "linux", "$browser": "Saya", "$device": "Saya"},
                }}))
            acknowledged = asyncio.Event()
            acknowledged.set()

            async def heartbeat():
                while True:
                    await asyncio.sleep(interval)
                    if not acknowledged.is_set():
                        await ws.close(code=4000)
                        return
                    acknowledged.clear()
                    await ws.send(json.dumps({"op": 1, "d": self.sequence}))

            pulse = asyncio.create_task(heartbeat())
            try:
                while True:
                    timeout = interval * 2 + 5 if self.gateway_state == "已连接" else 15
                    packet = json.loads(await asyncio.wait_for(ws.recv(), timeout))
                    op = packet["op"]
                    if op == 9:
                        self.session, self.sequence = "", None
                        return
                    if op == 7:
                        return
                    if op == 11:
                        acknowledged.set()
                    elif op == 1:
                        await ws.send(json.dumps({"op": 1, "d": self.sequence}))
                    elif op == 0:
                        kind = packet.get("t")
                        if kind in {"READY", "RESUMED"}:
                            if kind == "READY":
                                self.session = packet["d"]["session_id"]
                            self.gateway_state, self.ready_at = "已连接", int(time.time())
                            self.last_error = ""
                        elif kind == "C2C_MESSAGE_CREATE":
                            await self.receive(packet["d"])
                        if isinstance(packet.get("s"), int):
                            self.sequence = packet["s"]
            finally:
                pulse.cancel()
                await asyncio.gather(pulse, return_exceptions=True)

    def collect_media(self, attachments, alias, timestamp):
        segments = []
        for index, item in enumerate(attachments[:8] if isinstance(attachments, list) else []):
            if not isinstance(item, dict):
                continue
            name = item.get("filename", "")
            kind = str(item.get("content_type", "")).lower()
            if name == SETTINGS_EXPORT_FILENAME:
                media_type = "file"
            elif kind.startswith("image/") or (isinstance(name,str) and PICTURE_NAME.fullmatch(name)):
                media_type = "image"
            elif (isinstance(name, str) and re.fullmatch(r"[^\\/:\x00-\x1f\x7f]{1,155}\.(txt|docx|pdf)", name, re.I)):
                media_type = "file"
            else:
                continue
            ref = "official_" + hashlib.sha256(f"{alias}:{index}".encode()).hexdigest()[:32]
            url = attachment_url(item.get("url"), media_type)
            if not url and media_type=="image" and isinstance(name,str) and PICTURE_NAME.fullmatch(name):
                url = attachment_url(item.get("url"), "file")
            fields = {"file": ref} if media_type == "image" else {"file": name, "file_id": ref}
            if isinstance(item.get("size"), int):
                fields["file_size"] = item["size"]
            segments.append({"type": media_type, "data": fields})
            if url:
                self.db.execute("INSERT OR IGNORE INTO media VALUES (?,?,?,?,?)",
                                (ref, media_type, url, ref if media_type == "image" else name, timestamp))
        return segments

    async def receive(self, data):
        if not isinstance(data, dict) or not isinstance(data.get("author"), dict):
            return
        user = data["author"].get("user_openid")
        text = data.get("content")
        text = text if isinstance(text, str) else ""
        if not isinstance(user, str) or not OPEN_ID.fullmatch(user):
            return
        if not self.config.get("openid"):
            if self.binding and time.monotonic() < self.binding[1] and hmac.compare_digest(
                    text.strip().encode(), ("配对 " + self.binding[0]).encode()):
                updated = self.config | {"openid": user}
                private_write(self.credentials, updated)
                self.config, self.binding = updated, None
            return
        if not self.active or user != self.config["openid"]:
            return
        remote_id = data.get("id")
        if not isinstance(remote_id, str) or not 1 <= len(remote_id) <= 300:
            return
        try:
            sent = datetime.fromisoformat(data["timestamp"])
            if sent.tzinfo is None:
                return
            timestamp = int(sent.timestamp())
        except (KeyError, TypeError, ValueError):
            return
        now = time.time()
        if not now - 300 <= timestamp <= now + 60:
            return
        alias = message_alias("in:" + remote_id)
        with self.db:
            existing = self.db.execute("SELECT remote_id FROM messages WHERE local_id=?", (alias,)).fetchone()
            if existing and existing[0] != remote_id:
                return
            media = self.collect_media(data.get("attachments"), alias, timestamp)
            text = face_content(text, any(item['type'] == 'image' for item in media))
            self.db.execute("INSERT OR IGNORE INTO messages (local_id,remote_id,timestamp,attachments) VALUES (?,?,?,?)",
                            (alias, remote_id, timestamp, json.dumps(media)))
            target = ""
            if self.quotes_active:
                own_index = scene_index(data, "msg_idx")
                target = self.find_quote(data, alias, own_index, timestamp)
                self.remember_quote_source(own_index, alias, PILOT_USER, text, timestamp)
        segments = ([{"type": "text", "data": {"text": text}}] if text.strip() else []) + media
        if target:
            segments.insert(0, {"type": "reply", "data": {"id": target}})
        event = self.message(alias, timestamp, segments)
        event["post_type"] = "message"
        body = json.dumps(event).encode()
        signature = "sha1=" + hmac.new(self.signing_key, body, hashlib.sha1).hexdigest()
        reply = await self.local.post("http://127.0.0.1:16302/api/qq/events", content=body, headers={
            "X-Signature": signature, "Content-Type": "application/json",
        })
        reply.raise_for_status()
        if reply.json().get("status") in {"accepted", "queued", "duplicate"}:
            self.admitted_at = int(time.time())

    def message(self, alias, timestamp, segments, *, author=PILOT_USER):
        return {
            "self_id": self.bot_id, "user_id": author, "message_id": alias,
            "time": timestamp, "message_type": "private", "sub_type": "friend",
            "sender": {"user_id": author, "nickname": "Doctor" if author == PILOT_USER else "Saya"}, "message": segments,
        }

    async def media(self, kind, ref):
        row = self.db.execute("SELECT url,filename FROM media WHERE reference=? AND kind=? AND timestamp>=?",
                              (ref, kind, int(time.time()) - TTL)).fetchone()
        if not row:
            raise HTTPException(404)
        url, filename = row
        limit = SETTINGS_EXPORT_MAX_BYTES if filename == SETTINGS_EXPORT_FILENAME else (10 if kind == "image" else 5) * 1024 * 1024
        data = await self.download(url, limit, headers={"Authorization": "QQBot " + await self.token()})
        return data | {"file_name": filename}

    async def download(self, url, limit, headers=None):
        raw = bytearray()
        async with self.client.stream("GET", url, headers=headers) as response:
            response.raise_for_status()
            async for piece in response.aiter_bytes(65536):
                raw.extend(piece)
                if len(raw) > limit:
                    raise HTTPException(413)
        return {"base64": base64.b64encode(raw).decode(), "file_size": len(raw)}

    async def send(self, body, row, *, private_image=False):
        remote_id, timestamp, _ = row
        if time.time() - timestamp > 300 or not self.config.get("openid"):
            raise HTTPException(409, "official_reply_expired")
        kind, value = body.get("kind"), body.get("content")
        if not isinstance(value, str):
            raise HTTPException(400)
        path = "/v2/users/" + self.config["openid"]
        if private_image:
            if len(value)>PRIVATE_IMAGE_B64:
                raise HTTPException(413)
            extension = body.get("extension")
            presentation = body.get("presentation","original")
            fallback_original = body.get("fallback_original",False)
            if presentation not in ("original","preview") or type(fallback_original) is not bool:
                raise HTTPException(400)
            signatures = PRIVATE_IMAGE_SIGNATURES.get(extension,()) if isinstance(extension,str) else ()
            try:
                raw = base64.b64decode(value,validate=True)
            except binascii.Error:
                raise HTTPException(400) from None
            if (not signatures or not 0<len(raw)<=PRIVATE_IMAGE_BYTES or not raw.startswith(signatures)
                    or extension=="webp" and raw[8:12]!=b"WEBP"):
                raise HTTPException(400)
            async def upload(as_preview):
                info = {"file_type":1 if as_preview else 4,"file_data":value,"srv_send_msg":False}
                if not as_preview:
                    info["file_name"] = "saya-image."+extension
                return await self.api("POST",path+"/files",info)
            as_preview = presentation=="preview"
            try:
                media = await upload(as_preview)
            except httpx.HTTPStatusError as error:
                # A definite upload refusal precedes any outgoing message.
                # Never retry a send whose receipt may have gone missing.
                if not as_preview or not fallback_original or error.response.status_code not in {400,413,415,422}:
                    raise
                as_preview = False
                media = await upload(as_preview)
            if not isinstance(media,dict) or not media.get("file_info"):
                raise HTTPException(502,"private_image_upload_unconfirmed")
            kind = "private_image_preview" if as_preview else "private_image"
            payload = {"msg_type":7,"media":{"file_info":media["file_info"]}}
            if not as_preview:
                payload["content"] = " "
        elif kind == "settings_export":
            if len(value) > 4 * ((SETTINGS_EXPORT_MAX_BYTES + 2) // 3):
                raise HTTPException(400)
            try:
                raw = base64.b64decode(value, validate=True)
            except binascii.Error:
                raise HTTPException(400) from None
            if not valid_export_payload(raw):
                raise HTTPException(400)
            try:
                media = await self.api("POST", path + "/files", {
                    "file_type": 4, "file_name": SETTINGS_EXPORT_FILENAME,
                    "file_data": value, "srv_send_msg": False,
                })
            except httpx.HTTPStatusError as error:
                if 400 <= error.response.status_code < 500:
                    raise HTTPException(422,"official_settings_upload_rejected") from None
                raise
            if not isinstance(media,dict) or not isinstance(media.get("file_info"),str) or not media["file_info"]:
                raise HTTPException(422,"official_settings_upload_unconfirmed")
            payload = {"msg_type": 7, "media": {"file_info": media["file_info"]}, "content": " "}
        elif kind in {"voice", "sticker"}:
            limit, file_type, signatures = (
                (MAX_AUDIO_B64, 3, (b"RIFF",)) if kind == "voice"
                else (MAX_STICKER_B64, 1, (b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff"))
            )
            if not 0 < len(value) <= limit:
                raise HTTPException(400)
            try:
                if not base64.b64decode(value, validate=True).startswith(signatures):
                    raise HTTPException(400)
            except binascii.Error:
                raise HTTPException(400) from None
            media = await self.api("POST", path + "/files", {
                "file_type": file_type, "file_data": value, "srv_send_msg": False,
            })
            payload = {"msg_type": 7, "media": {"file_info": media["file_info"]}}
            if kind == "voice":
                payload["content"] = " "
        elif kind == "text" and 0 < len(value) <= 4000:
            payload = {"msg_type": 0, "content": value}
        else:
            raise HTTPException(400)
        with self.db:
            seq = self.db.execute("UPDATE messages SET sent_count=sent_count+1 WHERE local_id=? RETURNING sent_count",
                                  (body["message_id"],)).fetchone()[0]
        result = await self.api("POST", path + "/messages", payload | {"msg_id": remote_id, "msg_seq": seq})
        return self.record_receipt(result, body["message_id"], kind, value if kind == "text" else "")

    async def send_proactive(self, body):
        job, value = body.get("job"), body.get("content")
        if not isinstance(job, str) or not PILOT_JOB.fullmatch(job) or not isinstance(value, str) or not 0 < len(value) <= 200:
            raise HTTPException(400)
        owner = self.config.get("openid")
        if not owner or self.gateway_state != "已连接":
            raise HTTPException(503, "official_proactive_unavailable")
        with self.db:
            first = self.db.execute("INSERT OR IGNORE INTO proactive_attempts VALUES (?,?)",
                                    (job, int(time.time()))).rowcount
            if not first:
                prior = self.db.execute("SELECT local_id FROM receipts WHERE incoming=? AND kind='proactive'", (job,)).fetchone()
                if prior:
                    return {"message_id": prior[0]}
                raise HTTPException(409, "official_proactive_unconfirmed")
        result = await self.api("POST", "/v2/users/" + owner + "/messages", {"msg_type": 0, "content": value})
        return self.record_receipt(result, job, "proactive", value)

    def record_receipt(self, result, incoming, kind, text=""):
        receipt = result.get("id")
        if not isinstance(receipt, str) or not receipt:
            raise HTTPException(502, "official_receipt_missing")
        self.receipt_at = int(time.time())
        alias = message_alias("out:" + receipt)
        with self.db:
            created = self.db.execute("INSERT OR IGNORE INTO receipts VALUES (?,?,?,?,?)",
                                      (alias, receipt, incoming, kind, self.receipt_at)).rowcount
            ext = result.get("ext_info")
            if created and self.quotes_active and isinstance(ext, dict):
                self.remember_quote_source(quote_index(ext.get("ref_idx")), alias, self.bot_id, text, self.receipt_at)
        return {"message_id": alias}

    async def dispatch(self, action, body):
        if action == "favorite":
            url = attachment_url(body.get("url"), "favorite")
            if not url:
                raise HTTPException(400, "invalid_favorite_cdn")
            return await self.download(url, 8 * 1024 * 1024)
        if action == "send-proactive":
            return await self.send_proactive(body)
        if action in {"get_image", "get_file"}:
            kind, key = ("image", "file") if action == "get_image" else ("file", "file_id")
            ref = body.get(key)
            if isinstance(ref, str) and PILOT_FILE.fullmatch(ref):
                return await self.media(kind, ref)
            raise HTTPException(404)
        alias = body.get("message_id")
        if not isinstance(alias, str) or not PILOT_MESSAGE.fullmatch(alias):
            raise HTTPException(404)
        cutoff = int(time.time()) - TTL
        if action == "get_quote_excerpt":
            incoming = body.get("incoming_id")
            if not self.quotes_active or not isinstance(incoming, str) or not PILOT_MESSAGE.fullmatch(incoming):
                raise HTTPException(404)
            excerpt = self.db.execute("SELECT text FROM quote_excerpts WHERE binding=? AND incoming=? AND local_id=? AND timestamp>=?",
                                      (self.quote_binding(), incoming, alias, cutoff)).fetchone()
            if not excerpt:
                raise HTTPException(404)
            return {"text": excerpt[0]}
        source = self.db.execute("SELECT binding,author,text,timestamp FROM quote_sources WHERE local_id=?",
                                 (alias,)).fetchall() if action == "get_msg" and self.quotes_active else []
        if source and (len(source) != 1 or source[0][0] != self.quote_binding() or source[0][3] < cutoff):
            raise HTTPException(404)
        if source and source[0][1] == self.bot_id:
            _, author, text, timestamp = source[0]
            return self.message(alias, timestamp, [{"type": "text", "data": {"text": text}}] if text else [], author=author)
        row = self.db.execute("SELECT remote_id,timestamp,attachments FROM messages WHERE local_id=? AND timestamp>=?",
                              (alias, cutoff)).fetchone()
        if not row:
            raise HTTPException(404)
        if action == "get_msg":
            segments = json.loads(row[2])
            if source and source[0][2]:
                segments.append({"type": "text", "data": {"text": source[0][2]}})
            return self.message(alias, row[1], segments)
        if action == "settings-import":
            attachments = json.loads(row[2])
            matching = [segment["data"] for segment in attachments
                        if segment.get("type") == "file" and segment["data"].get("file") == SETTINGS_EXPORT_FILENAME]
            if len(attachments) != 1 or len(matching) != 1:
                raise HTTPException(422, "settings_attachment_ambiguous")
            ref = matching[0].get("file_id")
            if not isinstance(ref,str) or not PILOT_FILE.fullmatch(ref):
                raise HTTPException(404)
            return await self.media("file",ref)
        if action == "send":
            return await self.send(body, row)
        if action == "send-private-image":
            return await self.send(body,row,private_image=True)
        raise HTTPException(404)


def build_app(pilot):
    @asynccontextmanager
    async def lifespan(_app):
        tasks = [asyncio.create_task(pilot.watch()), asyncio.create_task(pilot.refresh_tokens())]
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await pilot.client.aclose()
            await pilot.local.aclose()
            pilot.db.close()

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    def owner_required(request):
        if (request.headers.get("tailscale-user-login") != pilot.owner
                or request.headers.get("sec-fetch-site") == "cross-site"
                or (request.method == "POST" and request.headers.get("origin") != pilot.origin)):
            raise HTTPException(403)

    @app.get(SETUP + "/")
    async def page(request: Request):
        owner_required(request)
        if not pilot.config:
            html = f"""<p>填写新建的测试机器人的应用凭据。它们只写入 Spark 私有目录。</p>
<form method="post" action="{SETUP}/setup">
<label>AppID <input name="app_id" required inputmode="numeric" maxlength="32"></label>
<label>AppSecret <input name="secret" type="password" required maxlength="128" autocomplete="off"></label>
<button>接入测试机器人</button></form>"""
        elif pilot.config.get("openid"):
            stage = "可以发送测试消息" if pilot.active else "等待 Saya 通道启用"
            html = "<p>白名单已绑定 Doctor。" + stage + "。</p>"
        else:
            html = f"""<p>用你自己的 QQ 向新 Bot 的单聊发配对消息。请使用新添加的官方 Bot 窗口。</p>
<form method="post" action="{SETUP}/pair"><button>生成配对消息</button></form>"""
            if pilot.binding and time.monotonic() < pilot.binding[1]:
                html += "<p><code>配对 " + escape(pilot.binding[0]) + "</code></p>"
        html += "<p>连接状态　" + escape(pilot.gateway_state) + "</p>"
        if pilot.last_error:
            html += "<p>最近连接错误　" + escape(pilot.last_error) + "</p>"
        return HTMLResponse(HEADING + html + "</main></html>", headers=PAGE_HEADERS)

    @app.post(SETUP + "/setup")
    async def setup(request: Request):
        from urllib.parse import parse_qs
        owner_required(request)
        try:
            form = parse_qs((await request_body(request, 2048)).decode("ascii"), max_num_fields=2)
            app_id, secret = (form.get(field, [""])[0] for field in ("app_id", "secret"))
        except (UnicodeError, ValueError):
            raise HTTPException(400) from None
        if not re.fullmatch(r"[0-9]{5,32}", app_id) or not re.fullmatch(r"[!-~]{12,128}", secret):
            raise HTTPException(400, "invalid_application_credentials")
        if pilot.config:
            raise HTTPException(409, "application_already_configured")
        config = {"app_id": app_id, "secret": secret}
        private_write(pilot.credentials, config)
        pilot.config = config
        return RedirectResponse(SETUP + "/", 303, headers=PAGE_HEADERS)

    @app.post(SETUP + "/pair")
    async def pair(request: Request):
        owner_required(request)
        if not pilot.config or pilot.config.get("openid"):
            raise HTTPException(409)
        pilot.binding = secrets.token_urlsafe(18), time.monotonic() + 900
        return RedirectResponse(SETUP + "/", 303, headers=PAGE_HEADERS)

    @app.post("/transport/{action}")
    async def transport(action: str, request: Request):
        if (request.headers.get("tailscale-user-login") or not hmac.compare_digest(
                request.headers.get("authorization", "").encode(), ("Bearer " + pilot.bearer).encode())):
            raise HTTPException(403)
        try:
            if action == "health":
                return {"active": pilot.active, "paired": bool(pilot.config.get("openid")),
                        "quotes_active": pilot.quotes_active,
                        "connected": pilot.gateway_state == "已连接", "auth_at": pilot.auth_at,
                        "ready_at": pilot.ready_at, "admitted_at": pilot.admitted_at, "receipt_at": pilot.receipt_at,
                        "error": pilot.last_error}
            if action == "drill-reconnect" and pilot.active and pilot.ws:
                pilot.offline_until = time.monotonic() + 10
                pilot.ws.transport.abort()
                return {"offline_seconds": 10}
            if action == "drill-renew" and pilot.active:
                async with pilot.auth_lock:
                    pilot.expires = 0
                await pilot.token()
                return {"auth_at": pilot.auth_at}
            if not pilot.active:
                raise HTTPException(503)
            limit = {"send": MAX_STICKER_B64 + 8192,"send-private-image":PRIVATE_IMAGE_B64+8192}
            body = json.loads(await request_body(request,limit.get(action,8192)))
            if not isinstance(body, dict):
                raise HTTPException(400)
            return await pilot.dispatch(action, body)
        except httpx.HTTPStatusError as error:
            if action == "send-proactive":
                detail = {"provider_status": error.response.status_code}
                try:
                    failure = error.response.json()
                    code = str(failure.get("code") or failure.get("err_code")) if isinstance(failure, dict) else ""
                    if re.fullmatch(r"[0-9]{1,10}", code):
                        detail["provider_code"] = int(code)
                except ValueError:
                    pass
                raise HTTPException(502, detail) from None
            raise HTTPException(502, "official_transport_unavailable") from None
        except (httpx.HTTPError, OSError, KeyError, ValueError, TypeError):
            raise HTTPException(502, "official_transport_unavailable") from None

    return app


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("runtime", type=Path)
    parser.add_argument("spark_qq", type=Path)
    parser.add_argument("--port", type=int, default=16303)
    args = parser.parse_args()
    args.runtime.mkdir(mode=0o700, exist_ok=True)
    if args.runtime.stat().st_mode & 0o077:
        raise SystemExit("QQ official runtime must have private permissions")
    gateway = json.loads((args.spark_qq / "gateway.json").read_text())
    identity = json.loads((args.spark_qq / "identity.json").read_text())
    settings = (str(identity["bot_id"]), (args.spark_qq / "onebot-access").read_text().strip(),
                (args.spark_qq / "webhook").read_text().strip().encode())
    uvicorn.run(build_app(Pilot(args.runtime, gateway["owner"], gateway["origin"], settings)),
                host="127.0.0.1", port=args.port, access_log=False)


if __name__ == "__main__":
    main()
