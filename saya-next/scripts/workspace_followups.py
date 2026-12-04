"""Explicit owner-web follow-ups, stored apart from QQ and long-term memory."""

from contextlib import closing
from pathlib import Path
import re
import sqlite3
import time

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from typing import Literal

from saya_app.services.qq_event_intent import named_match
from saya_app.services.proactive import fingerprint

SCHEMA = """
CREATE TABLE followups (
    id TEXT PRIMARY KEY, title TEXT NOT NULL CHECK(length(title)>0), qualifier TEXT NOT NULL CHECK(length(qualifier)>0),
    progress TEXT NOT NULL, deadline REAL NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','paused','completed')),
    revision INTEGER NOT NULL, updated REAL NOT NULL, source_quote TEXT NOT NULL, source_session TEXT,
    UNIQUE(title, qualifier)
);
CREATE TABLE followup_changes (
    id TEXT NOT NULL REFERENCES followups(id), revision INTEGER NOT NULL, action TEXT NOT NULL, progress TEXT NOT NULL,
    at REAL NOT NULL, PRIMARY KEY(id, revision)
);
"""


class FollowUpChange(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    revision: int = Field(ge=1)
    action: Literal["progress", "pause", "complete"]
    progress: str = Field(default="", max_length=500)


class FollowUps:
    def __init__(self, state, *, isolated=False, clock=time.time):
        self.path = Path(state) / "workspace-followups.sqlite3"
        self.isolated = isolated
        self.clock = clock
        self.clarifications = {}

    def connect(self, write=False):
        if not self.path.exists() or self.path.is_symlink():
            raise FileNotFoundError(self.path)
        db = sqlite3.connect(self.path.as_uri() + ("?mode=rw" if write else "?mode=ro"), uri=True, timeout=3)
        db.row_factory = sqlite3.Row
        return db

    def effective(self, row, now):
        if row["status"] == "completed":
            return "completed"
        return "expired" if row["deadline"] <= now else row["status"]

    def rows(self):
        try:
            with closing(self.connect()) as db:
                return [dict(row) for row in db.execute("SELECT * FROM followups ORDER BY updated DESC, id")]
        except FileNotFoundError:
            return []

    def list(self):
        now = self.clock()
        values = [{key: row[key] for key in ("id", "title", "qualifier")}
                  | {"state": self.effective(row, now)} for row in self.rows()]
        return sorted(values, key=lambda row: row["state"] not in {"active", "paused"})

    def detail(self, identifier):
        try:
            with closing(self.connect()) as db:
                db.execute("BEGIN")
                row = db.execute("SELECT * FROM followups WHERE id=?", (identifier,)).fetchone()
                if row:
                    audit = db.execute("SELECT revision, action, progress, at FROM followup_changes WHERE id=? ORDER BY revision DESC",
                                       (identifier,)).fetchall()
                    return dict(row) | {"state": self.effective(row, self.clock()), "history": [dict(item) for item in audit]}
        except FileNotFoundError:
            pass
        raise HTTPException(404, "这件事不存在。")

    def change(self, identifier, change):
        if not self.isolated:
            raise HTTPException(403, "正式事件入口为只读。")
        progress = change.progress.strip()
        if (change.action == "progress") != bool(progress):
            raise HTTPException(400, "请填写本次进展。")
        try:
            with closing(self.connect(write=True)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT * FROM followups WHERE id=?", (identifier,)).fetchone()
                if not row:
                    raise HTTPException(404, "这件事不存在。")
                now = self.clock()
                state = self.effective(row, now)
                if row["revision"] != change.revision:
                    raise HTTPException(409, "这件事已有更新。请重新读取，再确认你的操作。")
                if state == "completed" or (state == "expired" and change.action != "complete") or (change.action == "pause" and state == "paused"):
                    raise HTTPException(409, "当前状态不能进行这项操作。")
                revision = row["revision"] + 1
                status = {"pause": "paused", "complete": "completed"}.get(change.action, row["status"])
                db.execute("UPDATE followups SET status=?, revision=?, progress=?, updated=? WHERE id=?",
                           (status, revision, progress or row["progress"], now, identifier))
                db.execute("INSERT INTO followup_changes VALUES (?, ?, ?, ?, ?)",
                           (identifier, revision, change.action, progress, now))
        except FileNotFoundError:
            raise HTTPException(404, "这件事不存在。") from None

    def chat_reply(self, session, question):
        if not self.isolated:
            return ""
        text = question.strip().rstrip("？?。 ")
        now = self.clock()
        previous = self.clarifications.pop(session, None)
        if previous and now < previous[0]:
            qualifier = re.sub(r"(?:的那[个件]|的|那[个件])$", "", text.rstrip("呢吧"))
            matches = [row for row in self.rows() if row["id"] in previous[1] and row["qualifier"] == qualifier]
            if len(matches) == 1:
                return self.describe(matches[0], now)
        query = re.fullmatch(r"(?:请问|我想问[一下]*|之前(?:那个)?|那个|现在)?\s*(.{1,100}?)(?:的)?"
                             r"(?:进展(?:怎么样|如何|到哪(?:一步)?了|呢)?|到哪一步了|怎么样了|跟进得怎么样了|的状态|还在跟进吗)", text)
        if not query:
            return ""
        target = query[1]
        rows = self.rows()
        qualified = [row for row in rows if target in {f"{row['qualifier']}的{row['title']}", f"{row['qualifier']}{row['title']}"}]
        matches = qualified or [row for row in rows if named_match({"title": row["title"]}, target)]
        if len(matches) == 1:
            return self.describe(matches[0], now)
        if len(matches) > 1:
            self.clarifications = {key: value for key, value in self.clarifications.items() if value[0] > now}
            self.clarifications[session] = (now + 120, {row["id"] for row in matches})
            choices = "、".join(dict.fromkeys(row["qualifier"] + "那件" for row in matches))
            return f"你问的是{choices}中的哪一件？"
        return ""

    def describe(self, row, now):
        prefix = {"active": "我这边记到的是", "paused": "这件事先暂缓了，最后记到的是",
                  "completed": "这件事已经标为完成，最后记到的是", "expired": "截止时间已经过了，最后记到的是"}
        return prefix[self.effective(row, now)] + "，" + row["progress"].rstrip("。！!？? ") + "。"

    def candidates(self):
        now = self.clock()
        return [{"kind": "personal_event", "topic": f"{row['qualifier']}的{row['title']}",
                 "detail": {"progress": row["progress"]}, "key": fingerprint([row["id"], row["revision"], row["deadline"]])}
                for row in self.rows() if self.effective(row, now) == "active"]

    def filter_history(self, rows):
        titles = tuple(row["title"] for row in self.rows())
        result, skip_reply = [], False
        for row in rows:
            if row.get("role") == "user":
                skip_reply = any(title in str(row.get("content", "")) for title in titles)
                if skip_reply:
                    continue
            elif row.get("role") in {"ai", "assistant"} and (skip_reply or row.get("workspace_followup_reply")):
                skip_reply = False
                continue
            if not any(title in str(row.get("content", "")) for title in titles):
                result.append(row)
        return result

    def allows_draft(self, body):
        now = self.clock()
        matches = [row for row in self.rows() if row["title"] in body]
        for title in {row["title"] for row in matches}:
            group = [row for row in matches if row["title"] == title]
            named = [row for row in group if any(label in body for label in
                     (f"{row['qualifier']}的{title}", f"{row['qualifier']}{title}"))]
            if any(self.effective(row, now) != "active" for row in (named or group)):
                return False
        return True


def mount_followups(original, events):
    app = original.app
    app.state.workspace_followups = events

    def authorize(request):
        request.app.state.web_window.require(request.headers.get("X-Saya-Web-Window", ""))

    def reply(data):
        return JSONResponse(data, headers={"Cache-Control": "no-store"})

    @app.get("/api/kb/followups")
    def listing(request: Request):
        authorize(request)
        return reply({"events": events.list(), "can_change": events.isolated})

    @app.get("/api/kb/followups/{identifier}")
    def detail(identifier: str, request: Request):
        authorize(request)
        data = events.detail(identifier)
        source = data.get("source_session") or ""
        path = original.memory_manager._safe_session_path(source) if re.fullmatch(r"session_(?!qq_)[\w-]+\.jsonl", source) else None
        if not path or not Path(path).is_file():
            data["source_session"] = None
        return reply(data | {"can_change": events.isolated})

    @app.post("/api/kb/followups/{identifier}")
    def update(identifier: str, data: FollowUpChange, request: Request):
        authorize(request)
        if request.headers.get("Origin") != str(request.base_url).rstrip("/"):
            raise HTTPException(403, "请从当前记忆页提交。")
        events.change(identifier, data)
        return detail(identifier, request)
