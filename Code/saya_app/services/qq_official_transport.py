"""Routing for the separately authenticated, private official QQ pilot."""

import asyncio
import base64
from pathlib import Path
import re

import httpx

from .qq_presentation import clean_control_output, project_operation_hints
from .qq_settings_export import ExportRejected, FILENAME, MAX_BYTES, valid_export_payload
from .qq_spark_media import SparkOneBotClient


# Local bridge identifiers. They are never passed to either QQ network.
PILOT_USER = "910000000000000001"
PILOT_MESSAGE = re.compile(r"-87[0-9]{16}")
PILOT_FILE = re.compile(r"official_[0-9a-f]{32}")
PILOT_JOB = re.compile(r"[0-9a-f]{32}")
MAX_STICKER_BYTES = 4 * 1024 * 1024
PRIVATE_IMAGE_BYTES = 8 * 1024 * 1024


class SettingsAttachmentAmbiguous(OSError):
    pass


class OfficialPilotClient(SparkOneBotClient):
    def __init__(self, settings, port):
        super().__init__(settings)
        self.pilot = f"http://127.0.0.1:{port}/transport"

    async def _pilot_action(self, action, payload):
        # Media makes two provider requests. Text retains the normal timeout.
        kwargs = {"timeout": 30} if action in {"send-private-image"} or action=="send" and payload.get("kind") in {"voice","sticker"} else {}
        response = await self.http.post(f"{self.pilot}/{action}", json=payload, **kwargs)
        response.raise_for_status()
        return response.json()

    async def call_bounded(self, action, payload):
        official_message = action == "get_msg" and PILOT_MESSAGE.fullmatch(str(payload.get("message_id")))
        official_file = action in {"get_image", "get_file"} and any(
            PILOT_FILE.fullmatch(str(payload.get(key))) for key in ("file", "file_id")
        )
        if official_message or official_file:
            return await self._pilot_action(action, payload)
        return await super().call_bounded(action, payload)

    async def call(self, action, payload):
        if action == "get_msg" and PILOT_MESSAGE.fullmatch(str(payload.get("message_id"))):
            return await self._pilot_action(action, payload)
        if str(payload.get("user_id")) == PILOT_USER:
            raise RuntimeError("official_pilot_action_unavailable")
        return await super().call(action, payload)

    async def read_quote_excerpt(self, message):
        if not self.use_current_reply_context(message) or message.group_id or message.bot_id != self.settings.bot_id:
            return ""
        response = await self._pilot_action("get_quote_excerpt", {
            "message_id": message.reply_to, "incoming_id": message.message_id,
        })
        return response.get("text", "")

    async def send_part(self, message, text, *, reference=False, mention=True):
        if message.user_id != PILOT_USER:
            return await super().send_part(message, text, reference=reference, mention=mention)
        rendered = project_operation_hints(clean_control_output(text), message.text) or "（没有可显示的正文。）"
        return await self._send_pilot(message, "text", rendered)

    def supports_native_actions(self, message):
        return message.user_id != PILOT_USER

    def use_current_reply_context(self, message):
        return not self.supports_native_actions(message)

    def expression_kinds(self, message):
        if not self.supports_native_actions(message):
            return {"kaomoji"} if message.kind == "proactive" else {"kaomoji", "sticker", "voice"}
        return None

    async def send_inline(self, message, text, *, kind, key, offset, reference=False, mention=True):
        if self.supports_native_actions(message):
            return await super().send_inline(
                message, text, kind=kind, key=key, offset=offset, reference=reference, mention=mention,
            )
        from .qq_expressions import KAOMOJI
        if kind != "kaomoji" or key not in KAOMOJI or not isinstance(offset, int) or not 0 <= offset <= len(text):
            raise ValueError("invalid_inline_expression")
        if clean_control_output(text) != text:
            raise ValueError("unclean_inline_text")
        return await self._send_pilot(message, "text", text[:offset] + KAOMOJI[key] + text[offset:])

    def reply_limit(self, message, limit):
        # Leave one response slot for the independently sent voice message.
        return min(limit, 3) if message.user_id == PILOT_USER else limit

    async def send_voice(self, message, path):
        if message.user_id != PILOT_USER:
            return await super().send_voice(message, path)
        voice = self._voice_file(path).removeprefix("base64://")
        return await self._send_pilot(message, "voice", voice)

    async def send_settings_export(self, message, raw):
        if (message.user_id != PILOT_USER or message.user_id not in self.settings.owner_ids
                or message.kind != "message" or message.group_id or not valid_export_payload(raw)):
            raise ExportRejected("invalid_settings_export")
        try:
            return await self._send_pilot(message,"settings_export",base64.b64encode(raw).decode())
        except httpx.HTTPStatusError as error:
            if error.response.status_code in {400,403,404,409,422}:
                raise ExportRejected("official_settings_export_rejected") from None
            raise RuntimeError("official_settings_export_unconfirmed") from None
        except httpx.HTTPError:
            raise RuntimeError("official_settings_export_unconfirmed") from None

    async def read_settings_import(self, message):
        if (message.user_id != PILOT_USER or message.user_id not in self.settings.owner_ids
                or message.kind != "message" or message.group_id or not message.settings_attachment
                or not PILOT_MESSAGE.fullmatch(message.message_id)):
            raise PermissionError("settings_import_owner_required")
        try:
            data = await self._pilot_action("settings-import",{"message_id":message.message_id})
            encoded = data["base64"]
            if (data.get("file_name")!=FILENAME or not isinstance(encoded,str)
                    or len(encoded)>4*((MAX_BYTES+2)//3)):
                raise ValueError("settings_attachment_invalid")
            raw = base64.b64decode(encoded,validate=True)
            if not 0<len(raw)<=MAX_BYTES:
                raise ValueError("settings_attachment_invalid")
            return raw
        except httpx.HTTPStatusError as error:
            if error.response.status_code==422:
                raise SettingsAttachmentAmbiguous from None
            raise OSError("settings_attachment_unavailable") from None
        except (httpx.HTTPError, KeyError, TypeError, ValueError) as error:
            raise OSError("settings_attachment_unavailable") from error

    async def send_private_image_preview(self,message,raw,extension,*,fallback_original=True):
        return await self.send_private_image(message,raw,extension,presentation='preview',
                                             fallback_original=fallback_original)

    async def send_private_image(self,message,raw,extension,*,presentation='original',fallback_original=False):
        if (message.group_id or message.user_id!=PILOT_USER or message.user_id not in self.settings.owner_ids
                or message.kind!="message" or not PILOT_MESSAGE.fullmatch(message.message_id)
                or not 0<len(raw)<=PRIVATE_IMAGE_BYTES or extension not in {"png","jpg","gif","webp"}):
            raise OSError("private_image_scope")
        try:
            result = await self._pilot_action("send-private-image",{"message_id":message.message_id,
                "extension":extension,"content":base64.b64encode(raw).decode(),
                "presentation":presentation,"fallback_original":fallback_original})
            receipt = result.get("message_id")
            if not isinstance(receipt,str) or not PILOT_MESSAGE.fullmatch(receipt):
                raise OSError("private_image_missing_receipt")
            return receipt
        except (httpx.HTTPError,ValueError,AttributeError) as error:
            raise OSError("private_image_send_unconfirmed") from error

    async def send_expression(self, message, kind, key=None, path=None):
        if self.supports_native_actions(message):
            return await super().send_expression(message, kind, key, path)
        if kind != "sticker" or not isinstance(path, Path) or not path.is_absolute():
            raise ValueError("invalid_expression_segment")
        from .qq_favorites import QQFavorites
        def prepare():
            with path.open("rb") as source:
                raw = source.read(8 * 1024 * 1024 + 1)
            if len(raw) > 8 * 1024 * 1024:
                raise ValueError("favorite_too_large")
            return raw if path.suffix in {".png", ".jpg"} else QQFavorites._png(raw)
        raw = await asyncio.to_thread(prepare)
        if not raw or len(raw) > MAX_STICKER_BYTES:
            raise ValueError("official_sticker_too_large")
        return await self._send_pilot(message, "sticker", base64.b64encode(raw).decode())

    async def read_favorite(self, url):
        data = await self._pilot_action("favorite", {"url": url})
        raw = base64.b64decode(data["base64"], validate=True)
        if not raw or len(raw) > 8 * 1024 * 1024:
            raise ValueError("favorite_too_large")
        return raw

    async def _send_pilot(self, message, kind, content):
        if message.group_id:
            raise RuntimeError("official_pilot_reply_context_required")
        if message.kind == "proactive" and message.message_id == "0" and kind == "text":
            job = message.key.rsplit(":", 1)[-1]
            if not PILOT_JOB.fullmatch(job):
                raise RuntimeError("official_pilot_invalid_proactive_job")
            result = await self._pilot_action("send-proactive", {"job": job, "content": content})
        elif PILOT_MESSAGE.fullmatch(message.message_id):
            result = await self._pilot_action("send", {
                "message_id": message.message_id, "kind": kind, "content": content,
            })
        else:
            raise RuntimeError("official_pilot_reply_context_required")
        receipt = result.get("message_id")
        if not isinstance(receipt, str) or not PILOT_MESSAGE.fullmatch(receipt):
            raise RuntimeError("official_pilot_receipt_unavailable")
        return receipt
