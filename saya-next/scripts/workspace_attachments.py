"""Versioned links from the Modern memory workspace to the owner's attachment library."""

from contextlib import closing
from pathlib import Path
import re
import sqlite3

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from legacy_workspace import MEMORY_ID, memory_detail, usable_memory

ATTACHMENT_ID = r"[a-f0-9]{32}"
VERSION = r"[a-f0-9]{64}"
OWNER = "910000000000000001"  # Same private attachment owner as the QQ login gateway.


class Link(BaseModel):
    memory_id: str = Field(pattern=f"^{MEMORY_ID.pattern}$")
    version: str = Field(pattern=f"^{VERSION}$")


class WorkspaceAttachments:
    def __init__(self, kb, source, state):
        self.kb = kb
        self.source = source
        self.ledger = state / "workspace-attachment-links.sqlite3"

    def records(self, identifier=None):
        # The QQ process owns the intake and revocation ledger. Only project live owner metadata.
        if self.source is None or not self.source.is_file():
            raise HTTPException(503, "私人附件库暂时不可用。")
        sql = ("SELECT id,type,extension,description,channel,received_at FROM private_attachments "
               "WHERE owner=? AND revoked=0")
        try:
            with closing(sqlite3.connect(self.source.as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
                db.row_factory = sqlite3.Row
                if identifier:
                    return [dict(row) for row in db.execute(sql + " AND id=?", (OWNER, identifier))]
                return [dict(row) for row in db.execute(sql + " ORDER BY received_at DESC,rowid DESC", (OWNER,))]
        except sqlite3.Error:
            raise HTTPException(503, "私人附件库暂时不可用。") from None

    def links(self):
        if not self.ledger.is_file():
            return []
        with closing(sqlite3.connect(self.ledger.as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
            return db.execute("SELECT attachment_id,memory_id,version FROM links ORDER BY memory_id").fetchall()

    def current(self, memory_id, version=None, *, detail=None):
        # Hold the same lock used by correction and forget while validating and projecting a link.
        with self.kb._memory_write_lock:
            if detail is None:
                try:
                    detail = memory_detail(self.kb, memory_id)
                except HTTPException as error:
                    if error.status_code in {404, 503}:
                        return None
                    raise
            if (version and detail.get("expected_version") != version) or not usable_memory(self.kb, memory_id, detail):
                return None
            title, content = detail["title"], detail["content"]
            return {"memory_id": memory_id, "memory_version": detail["expected_version"],
                    "title": title, "search": (title + " " + content).casefold()}

    def project(self, q="", identifier=None, pair=None):
        with self.kb._memory_write_lock:
            items = self.records(identifier)
            live = {item["id"]: item for item in items}
            for item in items:
                item["memory_links"] = []
            for attachment_id, memory_id, version in self.links():
                if attachment_id not in live:
                    continue
                memory = self.current(memory_id, version)
                if memory:
                    live[attachment_id]["memory_links"].append(memory)
            if identifier and (not items or (pair and not any(
                (link["memory_id"], link["memory_version"]) == pair for link in items[0]["memory_links"]
            ))):
                raise HTTPException(404, "附件或这项关联已不可用。")
            terms = q.casefold().split()
            result = [item for item in items if all(word in item["description"].casefold() for word in terms)
                      or any(all(word in link["search"] for word in terms) for link in item["memory_links"])]
            for item in result:
                for link in item["memory_links"]:
                    del link["search"]
            return result

    def for_memory(self, identifier, detail):
        """Return only live originals for this exact memory revision."""
        with self.kb._memory_write_lock:
            if not self.current(identifier, detail=detail):
                return []
            ids = {attachment_id for attachment_id, memory_id, version in self.links()
                   if memory_id == identifier and version == detail["expected_version"]}
            return [item for item in self.records() if item["id"] in ids] if ids else []

    def options(self, q):
        terms = q.casefold().split()
        candidates = {}
        with self.kb._memory_write_lock:
            for record in reversed(self.kb.memories):
                candidates[record["id"]] = f'{record.get("title", "")} {record.get("content", "")}'
            if self.kb.settings.get("memory_v4_read_enabled") or self.kb.settings.get("memory_v4_write_enabled"):
                store = self.kb._open_memory_v4_store_for_read()
                if store:
                    for record in store.list_memories(lifecycle="active"):
                        if record.id not in candidates:
                            candidates[record.id] = "记忆详情 " + record.canonical_text
            result = []
            for identifier, text in candidates.items():
                if all(word in text.casefold() for word in terms):
                    memory = self.current(identifier)
                    if memory:
                        del memory["search"]
                        result.append(memory)
                        if len(result) == 24:
                            break
            return result

    def change(self, identifier, values, *, unlink=False):
        with self.kb._memory_write_lock:
            if not self.records(identifier):
                raise HTTPException(404, "这份附件已不可用。")
            if not self.current(values.memory_id, values.version):
                raise HTTPException(409, "记忆已变化，请重新查找当前版本。")
            with closing(sqlite3.connect(self.ledger, timeout=2)) as db, db:
                db.execute("""CREATE TABLE IF NOT EXISTS links(
                    attachment_id TEXT NOT NULL,memory_id TEXT NOT NULL,version TEXT NOT NULL,
                    PRIMARY KEY(attachment_id,memory_id))""")
                if unlink:
                    removed = db.execute("DELETE FROM links WHERE attachment_id=? AND memory_id=? AND version=?",
                                         (identifier, values.memory_id, values.version)).rowcount
                    if not removed:
                        raise HTTPException(409, "关联已变化，请重新读取。")
                else:
                    links = db.execute("SELECT memory_id,version FROM links WHERE attachment_id=? AND memory_id!=?",
                                       (identifier, values.memory_id)).fetchall()
                    if sum(self.current(mid, version) is not None for mid, version in links) >= 8:
                        raise HTTPException(409, "这份附件已关联八条记忆。")
                    db.execute("INSERT OR REPLACE INTO links VALUES(?,?,?)", (identifier, values.memory_id, values.version))


def mount_attachments(original, source, state):
    library = WorkspaceAttachments(original.kb_system, source, state)

    def authorize(request):
        request.app.state.web_window.require(request.headers.get("X-Saya-Web-Window", ""))

    def reply(data):
        return JSONResponse(data, headers={"Cache-Control": "no-store"})

    @original.app.get("/api/kb/attachments")
    def listing(request: Request, q: str = "", id: str = "", memory_id: str = "", version: str = ""):
        authorize(request)
        if len(q) > 96 or (id and not re.fullmatch(ATTACHMENT_ID, id)) or ((memory_id or version) and not (
            id and MEMORY_ID.fullmatch(memory_id) and re.fullmatch(VERSION, version)
        )):
            raise HTTPException(400, "附件查找条件无效。")
        return reply({"items": library.project(q, id, (memory_id, version) if memory_id else None)})

    @original.app.get("/api/kb/attachments/memory-options")
    def options(request: Request, q: str = ""):
        authorize(request)
        if len(q) > 96:
            raise HTTPException(400, "搜索词过长。")
        return reply({"items": library.options(q)})

    @original.app.post("/api/kb/attachments/{identifier}/{operation}")
    def change(identifier: str, operation: str, data: Link, request: Request):
        authorize(request)
        if request.headers.get("Origin") != str(request.base_url).rstrip("/"):
            raise HTTPException(403, "请从当前记忆页提交。")
        if not re.fullmatch(ATTACHMENT_ID, identifier) or operation not in {"link", "unlink"}:
            raise HTTPException(404, "这项操作不可用。")
        library.change(identifier, data, unlink=operation == "unlink")
        return reply({"status": "applied"})

    return library
