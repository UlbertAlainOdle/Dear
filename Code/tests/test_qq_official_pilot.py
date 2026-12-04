import asyncio
import base64
from datetime import datetime, timezone
from dataclasses import replace
import hashlib
import hmac
from io import BytesIO
import json
import re
import stat
from types import SimpleNamespace
import time

import httpx
import pytest
from PIL import Image
from fastapi import HTTPException
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from scripts import run_qq_official
from scripts.run_qq_official import SETUP, Pilot, build_app, message_alias
from saya_app.services import qq_delivery
from saya_app.services.qq_bridge import QQBridge, QQStore, normalize_event
from saya_app.services.qq_documents import document_refs
from saya_app.services.qq_official_transport import OfficialPilotClient, PILOT_USER
from saya_app.services.qq_forward import QQForward
from saya_app.services.qq_expressions import QQExpressions
from saya_app.services.qq_favorites import QQFavorites
from saya_app.services.qq_media import MediaPolicy, QQMedia
from saya_app.services.qq_spark_media import SparkQQVoice
from saya_app.services.qq_settings_export import FILENAME, valid_export_payload
from test_qq_delivery import config, event
from test_qq_voice import FakeTTS


def wire_message(**updates):
    return {
        "id": "official-test-in",
        "content": "看看这些资料",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "author": {"user_openid": "official_owner"},
    } | updates


def make_pilot(root):
    return Pilot(root, "owner@example.test", "https://tail.example.test", ("10000", "local-token", b"signature"))


def test_inline_face_uses_label_without_trusting_encoded_fields():
    def tag(label):
        encoded = base64.b64encode(json.dumps({"text":label}).encode()).decode()
        return f'<faceType=4,faceId="",ext="{encoded}">'
    assert run_qq_official.face_content(tag("[安静]"),False)=="〔QQ 表情·安静〕"
    assert run_qq_official.face_content(tag("[安静]")+"你好",True)=="你好"
    assert run_qq_official.face_content(tag("https://example.test/path"),False)=="〔QQ 表情〕"


async def close(pilot):
    await pilot.client.aclose()
    await pilot.local.aclose()
    pilot.db.close()


def test_owner_enrollment_and_restart(tmp_path):
    async def run():
        pilot = make_pilot(tmp_path)
        owner = {"tailscale-user-login": pilot.owner, "origin": pilot.origin}
        form = {"app_id": "123456", "secret": "synthetic-app-secret"}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=build_app(pilot)),
                                     base_url="http://test") as client:
            assert (await client.get(SETUP + "/")).status_code == 403
            page = await client.get(SETUP + "/", headers=owner)
            assert page.status_code == 200 and page.headers["referrer-policy"] == "same-origin"
            assert (await client.post(SETUP + "/setup", data=form)).status_code == 403
            assert (await client.post(SETUP + "/setup", data=form, headers=owner | {"origin": "https://other.test"})).status_code == 403
            assert (await client.post(SETUP + "/setup", data=form, headers=owner | {"origin": "null"})).status_code == 403
            assert (await client.post(SETUP + "/setup", data=form, headers=owner)).status_code == 303
            assert stat.S_IMODE(pilot.credentials.stat().st_mode) == 0o600
            assert (await client.post(SETUP + "/pair", headers=owner)).status_code == 303
            code = "配对 " + pilot.binding[0]
            await pilot.receive(wire_message(content=code + "extra"))
            assert not pilot.config.get("openid")
            await pilot.receive(wire_message(content=code))
            assert pilot.config["openid"] == "official_owner"
            assert "synthetic-app-secret" not in (await client.get(SETUP + "/", headers=owner)).text
        await close(pilot)
        restarted = make_pilot(tmp_path)
        assert restarted.config["openid"] == "official_owner"
        assert restarted.binding is None
        await close(restarted)

    asyncio.run(run())


def test_provider_messages_media_receipts_and_token_refresh(tmp_path):
    async def run():
        pilot = make_pilot(tmp_path)
        pilot.config = {"app_id": "123456", "secret": "synthetic-secret", "openid": "official_owner"}
        (tmp_path / "backend-enabled").touch()
        token_count = 0
        outbound = []
        incoming = []

        def provider(request):
            nonlocal token_count
            if request.url.path == "/app/getAppAccessToken":
                token_count += 1
                return httpx.Response(200, json={"access_token": f"token-{token_count}", "expires_in": 7200})
            if request.url.host in {"multimedia.nt.qq.com.cn", "grouptalk.c2c.qq.com"}:
                return httpx.Response(200, content=b"private-media")
            assert request.url.path.startswith("/v2/users/official_owner/")
            if request.headers["authorization"] == "QQBot token-1":
                return httpx.Response(401)
            data = json.loads(request.content)
            if request.url.path.endswith("/files"):
                expected = {1: "sticker-handle", 3: "voice-handle"}
                assert not data["srv_send_msg"]
                return httpx.Response(200, json={"file_info": expected[data["file_type"]]})
            outbound.append(data)
            return httpx.Response(200, json={"id": "receipt-" + str(len(outbound))})

        def backend(request):
            assert request.url.path == "/api/qq/events"
            assert request.headers["x-signature"] == "sha1=" + hmac.new(
                b"signature", request.content, hashlib.sha1).hexdigest()
            incoming.append(json.loads(request.content))
            return httpx.Response(200, json={"status": "queued"})

        await pilot.client.aclose()
        await pilot.local.aclose()
        pilot.client = httpx.AsyncClient(transport=httpx.MockTransport(provider))
        pilot.local = httpx.AsyncClient(transport=httpx.MockTransport(backend))
        attachments = [
            {"filename": "test.png", "content_type": "image/png", "url": "//multimedia.nt.qq.com.cn/pic"},
            {"filename": "test.txt", "content_type": "file", "url": "https://grouptalk.c2c.qq.com/asn.com/qqdownloadftnv5?fixture=txt"},
            {"filename": "test.docx", "content_type": "file", "url": "//multimedia.nt.qq.com.cn/docx"},
            {"filename": "test.pdf", "content_type": "file", "url": "//multimedia.nt.qq.com.cn/pdf"},
            {"filename": "unsafe.pdf", "content_type": "file", "url": "https://grouptalk.c2c.qq.com.invalid/forbidden"},
        ]
        await pilot.receive(wire_message(author={"user_openid": "intruder"}, attachments=attachments))
        assert not incoming
        await pilot.receive(wire_message(attachments=attachments))
        result, = incoming
        alias = result["message_id"]
        assert alias == message_alias("in:official-test-in")
        settings = config().model_copy(update={"owner_ids": {PILOT_USER}})
        message, reason = normalize_event(result, settings)
        assert reason == "accepted" and message.user_id == PILOT_USER
        response = await pilot.dispatch("get_msg", {"message_id": alias})
        refs = document_refs(response["message"])
        assert [item["kind"] for item in refs] == ["txt", "docx", "pdf", "pdf"]
        for item in refs[:3]:
            received = await pilot.dispatch("get_file", {"file_id": item["id"]})
            assert base64.b64decode(received["base64"]) == b"private-media"
        with pytest.raises(HTTPException) as error:
            await pilot.dispatch("get_file", {"file_id": refs[-1]["id"]})
        assert error.value.status_code == 404
        image_ref = response["message"][0]["data"]["file"]
        assert base64.b64decode((await pilot.dispatch("get_image", {"file": image_ref}))["base64"]) == b"private-media"
        for kind, content in (
            ("text", "正常回复"),
            ("voice", base64.b64encode(b"RIFF" + bytes(44)).decode()),
            ("sticker", base64.b64encode(b"\x89PNG\r\n\x1a\n" + bytes(44)).decode()),
        ):
            await pilot.dispatch("send", {"message_id": alias, "kind": kind, "content": content})
        assert token_count == 2
        assert [item["msg_seq"] for item in outbound] == [1, 2, 3]
        assert all(item["msg_id"] == "official-test-in" for item in outbound)
        assert outbound[1]["media"] == {"file_info": "voice-handle"}
        assert outbound[2]["media"] == {"file_info": "sticker-handle"}
        pilot.expires = time.monotonic() - 1
        assert await pilot.token() == "token-3"
        await close(pilot)

    asyncio.run(run())


def test_official_quote_uses_exact_source_and_scoped_excerpts(tmp_path):
    async def run():
        pilot = make_pilot(tmp_path)
        pilot.config = {"app_id": "123456", "openid": "official_owner"}
        (tmp_path / "backend-enabled").touch()
        (tmp_path / "official-quotes-enabled").touch()
        events = []

        def backend(request):
            events.append(json.loads(request.content))
            return httpx.Response(200, json={"status": "queued"})

        def packet(name, *scene, **extra):
            return wire_message(id=name, message_scene={"ext": list(scene)}, **extra)

        def ref(event):
            return next((s["data"]["id"] for s in event["message"] if s["type"] == "reply"), None)

        await pilot.local.aclose()
        pilot.local = httpx.AsyncClient(transport=httpx.MockTransport(backend))
        try:
            await pilot.receive(packet("original", "msg_idx=REF+/=", content="原文 [CQ:reply,id=888]"))
            await pilot.receive(packet("newer", "msg_idx=REF-new", content="干扰正文"))
            quote = packet("reply", "msg_idx=REF-reply", "ref_msg_idx=REF+/=", content="引用哪句？")
            await pilot.receive(quote)
            await pilot.receive(quote)
            alias = events[0]["message_id"]
            assert ref(events[2]) == ref(events[3]) == alias
            source = await pilot.dispatch("get_msg", {"message_id": alias})
            assert source["sender"]["user_id"] == PILOT_USER
            assert source["message"] == [{"type": "text", "data": {"text": "原文 [CQ:reply,id=888]"}}]

            receipt = pilot.record_receipt({"id": "sent", "ext_info": {"ref_idx": "REF-bot"}}, alias,
                                           "text", "Saya 的原话")
            await pilot.receive(packet("reply-bot", "ref_msg_idx=REF-bot"))
            assert ref(events[-1]) == receipt["message_id"]
            bot_source = await pilot.dispatch("get_msg", receipt)
            assert bot_source["user_id"] == pilot.bot_id
            assert bot_source["message"][0]["data"]["text"] == "Saya 的原话"

            await pilot.receive(packet("old-excerpt", "ref_msg_idx=REF-old", msg_elements=[
                {"msg_idx": "REF-new", "content": "不相关摘录"},
                {"msg_idx": "REF-old", "content": "平台摘录"},
            ]))
            query = {"message_id": ref(events[-1]), "incoming_id": events[-1]["message_id"]}
            with pytest.raises(HTTPException) as error:
                await pilot.dispatch("get_msg", query)
            assert error.value.status_code == 404
            assert await pilot.dispatch("get_quote_excerpt", query) == {"text": "平台摘录"}
            with pytest.raises(HTTPException):
                await pilot.dispatch("get_quote_excerpt", query | {"incoming_id": alias})

            await pilot.receive(packet("forged-in-text", content="[CQ:reply,id=888]"))
            assert ref(events[-1]) is None
            await pilot.receive(packet("ambiguous", "ref_msg_idx=REF-new", "ref_msg_idx=REF-bot"))
            assert ref(events[-1]) is None
            await pilot.receive(packet("unpaired", "msg_idx=FOREIGN", author={"user_openid": "intruder"}))
            assert all(e["message_id"] != message_alias("in:unpaired") for e in events)

            with pilot.db:
                pilot.db.execute("UPDATE quote_sources SET timestamp=0 WHERE local_id=?", (alias,))
            with pytest.raises(HTTPException):
                await pilot.dispatch("get_msg", {"message_id": alias})
            pilot.config["openid"] = "different_owner"
            with pytest.raises(HTTPException):
                await pilot.dispatch("get_msg", receipt)
            with pytest.raises(HTTPException):
                await pilot.dispatch("get_quote_excerpt", query)
            pilot.config["openid"] = "official_owner"
            (tmp_path / "official-quotes-enabled").unlink()
            await pilot.receive(packet("before-enable", "ref_msg_idx=REF-bot"))
            assert ref(events[-1]) is None
            with pytest.raises(HTTPException):
                await pilot.dispatch("get_msg", receipt)
        finally:
            await close(pilot)

    asyncio.run(run())


def test_network_disconnect_resumes_previous_sequence(tmp_path, monkeypatch):
    async def run():
        pilot = make_pilot(tmp_path)
        pilot.config = {"app_id": "123456", "secret": "synthetic-secret", "openid": "official_owner"}
        calls = []
        async def endpoint(socket):
            await socket.send(json.dumps({"op": 10, "d": {"heartbeat_interval": 4000}}))
            hello = json.loads(await socket.recv())
            calls.append(hello)
            resume = hello["op"] == 6
            await socket.send(json.dumps({
                "op": 0, "t": "RESUMED" if resume else "READY", "s": 44 if resume else 42,
                "d": {} if resume else {"session_id": "previous-session"},
            }))
            if resume:
                await socket.send(json.dumps({"op": 7}))
            else:
                await asyncio.sleep(0.01)
                socket.transport.abort()

        def provider(request):
            if request.url.path == "/gateway":
                return httpx.Response(200, json={"url": "wss://gateway.qq.com/"})
            return httpx.Response(200, json={"access_token": "test-token", "expires_in": 7200})

        await pilot.client.aclose()
        pilot.client = httpx.AsyncClient(transport=httpx.MockTransport(provider))
        async with serve(endpoint, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            monkeypatch.setattr(run_qq_official, "connect", lambda _url, **kwargs: connect(
                f"ws://127.0.0.1:{port}/", **kwargs))
            with pytest.raises(ConnectionClosed):
                await pilot.gateway()
            pilot.gateway_state = "正在重连"
            await pilot.gateway()
        assert calls[0]["op"] == 2
        assert calls[1] == {"op": 6, "d": {"token": "QQBot test-token", "session_id": "previous-session", "seq": 42}}
        assert pilot.sequence == 44
        await close(pilot)

    asyncio.run(run())


def test_parallel_routing_never_sends_local_alias_to_napcat():
    async def run():
        calls = []

        contents = []
        def wire(request):
            calls.append(request.url.path)
            if request.url.path.startswith("/transport/send"):
                contents.append(json.loads(request.content))
                return httpx.Response(200, json={"message_id": message_alias("out:fake")})
            return httpx.Response(200, json={"status": "ok", "retcode": 0, "data": {"message_id": 456}})

        settings = config()
        msg, _ = normalize_event(event("测试"), settings)
        client = OfficialPilotClient(settings, 16303)
        await client.http.aclose()
        client.http = httpx.AsyncClient(transport=httpx.MockTransport(wire))
        assert await client.send_part(msg, "原通道") == "456"
        msg.user_id, msg.message_id = PILOT_USER, message_alias("in:fake")
        assert await client.send_part(msg, "官方通道") == message_alias("out:fake")
        assert not client.supports_native_actions(msg)
        await client.send_inline(msg, "你好。再聊。", kind="kaomoji", key="smile", offset=3)
        assert contents[-1]["content"] == "你好。(^_^)再聊。"
        msg.key, msg.kind, msg.message_id = "pilot:proactive:" + "a"*32, "proactive", "0"
        await client.send_part(msg, "主动短话")
        assert contents[-1] == {"job": "a"*32, "content": "主动短话"}
        with pytest.raises(RuntimeError, match="official_pilot_action_unavailable"):
            await client.send_poke(msg)
        assert calls == ["/send_private_msg", "/transport/send", "/transport/send", "/transport/send-proactive"]
        await client.close()

    asyncio.run(run())


def test_proactive_is_single_attempt_and_has_no_passive_reply_id(tmp_path):
    async def run():
        pilot = make_pilot(tmp_path)
        pilot.config = {"app_id": "123456", "secret": "synthetic-secret", "openid": "official_owner"}
        pilot.gateway_state = "已连接"
        posts = []

        def provider(request):
            if request.url.path == "/app/getAppAccessToken":
                return httpx.Response(200, json={"access_token": "token", "expires_in": 7200})
            assert request.url.path == "/v2/users/official_owner/messages"
            body = json.loads(request.content)
            posts.append(body)
            if len(posts) == 2:
                raise httpx.ReadTimeout("uncertain outcome", request=request)
            return httpx.Response(200, json={"id": "official-proactive"})

        await pilot.client.aclose()
        pilot.client = httpx.AsyncClient(transport=httpx.MockTransport(provider))
        outgoing = {"job": "a"*32, "content": "主动短话"}
        result = await pilot.dispatch("send-proactive", outgoing)
        assert await pilot.dispatch("send-proactive", outgoing) == result
        assert posts == [{"msg_type": 0, "content": "主动短话"}]
        with pytest.raises(httpx.ReadTimeout):
            await pilot.dispatch("send-proactive", outgoing | {"job": "b"*32})
        with pytest.raises(HTTPException) as error:
            await pilot.dispatch("send-proactive", outgoing | {"job": "b"*32})
        assert error.value.status_code == 409 and len(posts) == 2
        await close(pilot)

    asyncio.run(run())


def test_official_continuation_keeps_original_scope_but_uses_fresh_reply_id(tmp_path):
    async def run():
        settings = config()
        source, _ = normalize_event(event("问题"), settings)
        source = replace(source, user_id=PILOT_USER, message_id=message_alias("in:original"))
        fresh = replace(source, message_id=message_alias("in:continuation"))
        scope = source.scope + ":isolated"
        store = QQStore(tmp_path / "bridge.sqlite3")
        qq_delivery.initialize(store)
        result = qq_delivery.create(store, source, scope, "这是剩余内容。", 100, strategy="natural")
        client = OfficialPilotClient(settings, 16303)
        await client.http.aclose()
        calls = []

        def wire(request):
            assert request.url.path == "/transport/send"
            calls.append(json.loads(request.content))
            return httpx.Response(200, json={"message_id": message_alias("out:done")})

        client.http = httpx.AsyncClient(transport=httpx.MockTransport(wire))
        forward = QQForward(SimpleNamespace(client=client, store=store))
        assert not await forward.try_send(source, scope, result)
        assert not calls
        assert await qq_delivery.send_batch(store, client, fresh, scope, result, 3, True) is None
        assert calls[0]["message_id"] == fresh.message_id
        await client.close()

    asyncio.run(run())


def test_official_text_fits_reply_window_and_long_tail_has_resume_hint(tmp_path):
    async def run():
        settings = config(allowed_users={PILOT_USER}, owner_ids={PILOT_USER}, bubble_strategy="natural",
                          bubble_chars=100, reply_max_messages=3)
        incoming = event("问题", int(message_alias("in:initial")), user_id=int(PILOT_USER))
        source, _ = normalize_event(incoming, settings)
        store = QQStore(tmp_path / "bridge.sqlite3")
        client = OfficialPilotClient(settings, 16303)
        await client.http.aclose()
        calls = []

        def wire(request):
            calls.append(json.loads(request.content))
            return httpx.Response(200, json={"message_id": message_alias(f"out:{len(calls)}")})

        client.http = httpx.AsyncClient(transport=httpx.MockTransport(wire))
        paragraphs = [f"第{i}段包含各自独立的完整句子。" for i in range(1, 8)]
        generations = []

        async def respond(*args):
            generations.append(True)
            return "\n\n".join(paragraphs)

        bridge = QQBridge(settings, store, respond, client)
        await bridge.start()
        try:
            bridge.submit(incoming)
            await bridge.queue.join()
            with store.connect() as db:
                result, scope = db.execute("SELECT id,scope FROM qq_deliveries WHERE kind='final'").fetchone()
            assert len(calls) == 3
            assert [p for call in calls for p in call["content"].split("\n\n")] == paragraphs
            assert all(p["state"] == "sent" and p["receipt"] for p in qq_delivery.lookup(store, scope, result)[1])

            calls.clear()
            source = replace(source, key=source.key + ":long", message_id=message_alias("in:long"))
            fresh = message_alias("in:continue")
            long_text = ("这是需要继续展开说明的句子。" * 700) + "这是真正的最后一句。"
            result = qq_delivery.create(store, source, scope, long_text, 100,
                                        strategy="natural", fit_transport_batch=True)
            await qq_delivery.send_batch(store, client, source, scope, result, 3, True)
            assert len(calls) == 3
            assert calls[-1]["content"].endswith("回复「继续」接着看。）")
            bridge.submit(event("继续", int(fresh), user_id=int(PILOT_USER)))
            await bridge.queue.join()
            assert len(calls) == 4
            assert calls[-1]["message_id"] == fresh
            assert calls[-1]["content"].endswith("这是真正的最后一句。")
            assert all(p["state"] == "sent" and p["receipt"] for p in qq_delivery.lookup(store, scope, result)[1])
            assert len(generations) == 1
        finally:
            await bridge.stop()

    asyncio.run(run())


def test_official_followup_can_only_see_confirmed_content_and_continue_updates_original_turn(tmp_path):
    async def run():
        settings = config(allowed_users={PILOT_USER}, owner_ids={PILOT_USER}, bubble_strategy="natural",
                          bubble_chars=100, reply_max_messages=3)
        store = QQStore(tmp_path / "bridge.sqlite3")
        client = OfficialPilotClient(settings, 16303)
        await client.http.aclose()
        calls = []
        prompts = []
        tail = "最后一句只有这一份。"
        scope = f"10000:private:{PILOT_USER}:isolated"

        def wire(request):
            calls.append(json.loads(request.content))
            return httpx.Response(200, json={"message_id": message_alias(f"out:{len(calls)}")})

        async def respond(message,history,session):
            prompts.append((message.text,list(history),session))
            if len(prompts)==1:
                return "第一段的蓝色书签。" + "这一小句会重复很多次。" * 900 + tail
            return "这次我接住了你的追问。"

        client.http = httpx.AsyncClient(transport=httpx.MockTransport(wire))
        bridge = QQBridge(settings,store,respond,client)
        await bridge.start()
        try:
            async def ask(text,label):
                alias = message_alias(label)
                bridge.submit(event(text,int(alias),user_id=int(PILOT_USER)))
                await bridge.queue.join()
                return [call["content"] for call in calls if call["message_id"]==alias]

            assert len(await ask("先讲一段长的","initial"))==3
            assert "蓝色书签" in store.conversation(scope)[0][1]
            assert tail not in store.conversation(scope)[0][1]
            assert await ask("那刚才约定了什么？","followup")==["这次我接住了你的追问。"]
            assert tail not in "\n".join(prompts[-1][1])
            assert prompts[-1][2]==prompts[0][2]
            assert "".join(await ask("继续","resume")).count(tail)==1
            received = len(calls)
            await ask("继续","resume")
            assert len(calls)==received and len(prompts)==2
            await ask("你最后一句说的什么？","check")
            assert prompts[-1][1][1].endswith(tail)
            assert prompts[-1][1][2]=="Doctor: 那刚才约定了什么？"
            assert "\n".join(prompts[-1][1]).count(tail)==1
        finally:
            await bridge.stop()

    asyncio.run(run())


@pytest.mark.parametrize("outcome", ["sent","rejected","uncertain"])
def test_official_natural_capabilities_and_settings_export(tmp_path,outcome):
    async def run():
        settings = config(allowed_users={PILOT_USER}, owner_ids={PILOT_USER}, task_control_enabled=True,
                          access_token="do-not-export")
        store = QQStore(tmp_path / "bridge.sqlite3")
        official = make_pilot(tmp_path)
        official.config = {"openid":"official_owner"}
        calls = []

        async def provider(method,path,body):
            calls.append((path,body))
            if path.endswith("/files"):
                assert body["file_type"]==4 and body["file_name"]==FILENAME and not body["srv_send_msg"]
                raw = base64.b64decode(body["file_data"])
                assert valid_export_payload(raw) and b"do-not-export" not in raw
                if outcome=="rejected":
                    response = httpx.Response(400,request=httpx.Request("POST","https://bot.invalid"))
                    response.raise_for_status()
                return {"file_info":"private-fixture"}
            if body["msg_type"]==7 and outcome=="uncertain":
                return {}
            return {"id":f"receipt:{len(calls)}"}

        official.api = provider
        client = OfficialPilotClient(settings,16303)
        await client.http.aclose()

        async def wire_request(request):
            try:
                response = await official.dispatch("send",json.loads(request.content))
                return httpx.Response(200,json=response)
            except HTTPException as error:
                return httpx.Response(error.status_code)

        client.http = httpx.AsyncClient(transport=httpx.MockTransport(wire_request))

        async def respond(message,*unused):
            assert message.text=="那请发句语音听听"
            from saya_app.services.qq_voice import voice_requested_for_turn
            assert voice_requested_for_turn(message)
            return "这句话会走既有语音表达路径。"

        bridge = QQBridge(settings,store,respond,client)
        await bridge.start()
        try:
            async def ask(text,number):
                alias = message_alias(f"settings-in:{number}")
                with official.db:
                    official.db.execute("insert or ignore into messages values(?,?,?,'[]',0)",
                                        (alias,f"original:{number}",int(time.time())))
                bridge.submit(event(text,int(alias),user_id=int(PILOT_USER)))
                await bridge.queue.join()

            original = bridge.controls()["revision"]
            await ask("这会儿能发语音吗？",1)
            await ask("你能查看时间吗？",2)
            await ask("我现在几点？",3)
            await ask("那请发句语音听听",4)
            assert len(calls)==4 and all(body["msg_type"]==0 for _,body in calls)
            assert "发不了" in calls[0][1]["content"] or "用不了" in calls[0][1]["content"]
            assert "能查看" in calls[1][1]["content"]
            assert re.search(r"北京时间 \d\d:\d\d",calls[2][1]["content"])
            assert "语音表达路径" in calls[3][1]["content"]
            await ask("设定文件请发我一份吧",5)
            assert len([body for path,body in calls if path.endswith("/files")])==1
            assert (FILENAME if outcome=="sent" else "下载 Saya 设定") in calls[-1][1]["content"]
            count = len(calls)
            await ask("设定文件请发我一份吧",5)
            assert len(calls)==count and bridge.controls()["revision"]==original
            if outcome=="sent":
                assert calls[-2][1]["msg_type"]==7 and calls[-2][1]["msg_seq"]==1
                assert calls[-1][1]["msg_seq"]==2
                assert official.db.execute("select count(*) from receipts where kind='settings_export'").fetchone()[0]==1
        finally:
            await bridge.stop()
            await close(official)

    asyncio.run(run())


@pytest.mark.parametrize("effect", ["voice", "sticker", "revoked", "unknown_media", "private_image", "private_image_revoked"])
def test_official_ordinary_text_is_confirmed_before_optional_media_selection(tmp_path, effect):
    async def run():
        paragraphs = [
            "第一件事已经做好，请稍微等我一下，我们马上就出发。",
            "第二件事是看路上的天气，我们可以到门口再决定方向。",
            "最后记得带上伞，我会在约好的地方等你。",
        ]
        body = "\n\n".join(paragraphs)

        async def respond(*args):
            return body

        settings = config(allowed_users={PILOT_USER}, owner_ids={PILOT_USER}, bubble_strategy="natural",
                          reply_max_messages=5, task_control_enabled=True)
        store = QQStore(tmp_path / "bridge.sqlite3")
        client = OfficialPilotClient(settings, 16303)
        await client.http.aclose()
        bridge = QQBridge(settings, store, respond, client)
        sent = []

        def wire(request):
            payload = json.loads(request.content)
            if request.url.path == "/transport/send-private-image":
                assert base64.b64decode(payload["content"], validate=True) == image.getvalue()
                assert payload["extension"] == "gif" and payload["message_id"] == message_alias("in:ordered")
                payload["kind"] = "private_image"
            else:
                assert request.url.path == "/transport/send"
            sent.append(payload)
            if effect == "revoked" and len(sent) == 1:
                bridge.expressions.configure(PILOT_USER, 1, "off", confirmed=True)
            if effect == "unknown_media" and payload["kind"] != "text":
                raise httpx.ReadTimeout("unknown", request=request)
            return httpx.Response(200, json={"message_id": message_alias(f"out:{len(sent)}")})

        client.http = httpx.AsyncClient(transport=httpx.MockTransport(wire))
        await bridge.start()
        try:
            bridge.media = QQMedia(bridge, tmp_path)
            bridge.media.configure(PILOT_USER, 0, MediaPolicy(voice_reply_enabled=True).model_dump(), confirmed=True)
            bridge.dialogue_experience.configure(PILOT_USER, 0, {"enabled": True, "short_voice": True})
            tts = FakeTTS()
            bridge.voice = SparkQQVoice(bridge, tmp_path, tts)
            bridge.favorites = QQFavorites(bridge)
            png = BytesIO()
            Image.new("RGB", (8, 8), "teal").save(png, format="PNG")
            imported = await bridge.favorites.import_image(0, png.getvalue(), "问候图")
            asset_id = imported["items"][0]["id"]
            bridge.favorites.select(1, [{"id": asset_id, "selected": True, "meaning": "出发时用。"}])
            bridge.expressions = QQExpressions(bridge, tmp_path)
            bridge.expressions.configure(PILOT_USER, 0, "auto", confirmed=True)
            selections = []
            if effect.startswith("private_image"):
                from saya_app.services.private_attachments import AttachmentSource
                image = BytesIO()
                Image.new("RGB", (128, 128), "red").save(image, format="GIF")
                private_id = bridge.private_attachments.save_image(
                    PILOT_USER, AttachmentSource("qq", "source", 0, int(time.time())),
                    image.getvalue(), "出发前约好的红心。")
                photo = BytesIO()
                Image.new("RGB", (640, 360), "blue").save(photo, format="PNG")
                bridge.private_attachments.save_image(
                    PILOT_USER, AttachmentSource("qq", "ordinary-photo", 0, int(time.time())),
                    photo.getvalue(), "相同话题下的普通照片。")

            async def select(*args, private_images=()):
                selections.append(True)
                assert [packet["content"] for packet in sent] == paragraphs
                with store.connect() as db:
                    parts = db.execute("SELECT state,receipt FROM qq_delivery_parts").fetchall()
                assert len(parts) == 3 and all(state == "sent" and receipt for state, receipt in parts)
                if effect == "sticker":
                    return {"kind": "sticker", "id": asset_id}
                if effect.startswith("private_image"):
                    assert [item["id"] for item in private_images] == [private_id]
                    if effect.endswith("_revoked"):
                        bridge.private_attachments.revoke(PILOT_USER, private_id)
                    return {"kind": "private_image", "id": private_id, "voice": True}
                return {"kind": "kaomoji", "id": "smile", "anchor": "第一件事",
                        "placement": "before", "voice": True, "speech_anchor": paragraphs[0]}

            bridge.expressions._select = select
            inbound = event("出发前陪我聊聊吧", int(message_alias("in:ordered")), user_id=int(PILOT_USER))
            bridge.submit(inbound)
            await asyncio.wait_for(bridge.queue.join(), 10)
            expected_kind = "private_image" if effect.startswith("private_image") else "sticker" if effect == "sticker" else "voice"
            skipped = effect in {"revoked", "private_image_revoked"}
            assert [packet["kind"] for packet in sent] == ["text"] * 3 + (
                [] if skipped else [expected_kind])
            assert len(selections) == (0 if effect == "revoked" else 1)
            assert [call[0] for call in tts.calls] == (
                [paragraphs[0]] if effect in {"voice", "unknown_media"} else [])
            with store.connect() as db:
                assert db.execute("SELECT state FROM inbox").fetchone()[0] == "sent"
                expression = db.execute("SELECT state,receipt FROM qq_expression_deliveries").fetchone()
            if effect == "revoked":
                assert expression is None
            elif effect == "private_image_revoked":
                assert tuple(expression) == ("cancelled", "")
            elif effect == "unknown_media":
                assert tuple(expression) == ("unknown", "")
            else:
                assert tuple(expression) == ("sent", message_alias("out:4"))
            bridge.submit(inbound)
            await bridge.queue.join()
            assert len(sent) == (3 if skipped else 4)
        finally:
            await bridge.stop()

    asyncio.run(run())


@pytest.mark.parametrize('mode', ['preview', 'upload_rejected', 'send_unconfirmed'])
def test_private_gif_preview_only_falls_back_before_message_submit(tmp_path, mode):
    async def run():
        pilot = make_pilot(tmp_path)
        pilot.config = {'openid': 'official_owner'}
        incoming = message_alias('gif-preview-input')
        with pilot.db:
            pilot.db.execute("INSERT INTO messages VALUES(?,?,?,'[]',0)", (incoming, 'gif-source', int(time.time())))
        transfers = []
        payloads = []

        async def provider(method, path, body):
            if path.endswith('/files'):
                transfers.append(body['file_type'])
                assert body['srv_send_msg'] is False
                if mode == 'upload_rejected' and body['file_type'] == 1:
                    request = httpx.Request('POST', 'https://test.invalid/files')
                    httpx.Response(415, request=request).raise_for_status()
                return {'file_info': 'gif-info'}
            payloads.append(body)
            return {} if mode == 'send_unconfirmed' else {'id': 'gif-receipt'}

        pilot.api = provider
        request = {'message_id': incoming, 'presentation': 'preview', 'extension': 'gif',
                   'fallback_original': True, 'content': base64.b64encode(b'GIF89a-transport-fixture').decode()}
        try:
            if mode == 'send_unconfirmed':
                with pytest.raises(HTTPException, match='official_receipt_missing'):
                    await pilot.dispatch('send-private-image', request)
            else:
                await pilot.dispatch('send-private-image', request)
                assert pilot.db.execute('SELECT kind FROM receipts').fetchone()[0] == (
                    'private_image' if mode == 'upload_rejected' else 'private_image_preview')
            assert len(payloads) == 1
            assert transfers == ([1, 4] if mode == 'upload_rejected' else [1])
            assert ('content' in payloads[0]) == (mode == 'upload_rejected')
        finally:
            await close(pilot)

    asyncio.run(run())
