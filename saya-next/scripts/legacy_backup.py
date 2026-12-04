"""Export the isolated original Saya state in its native backup format."""
from contextlib import closing
from pathlib import Path
import shutil
import sqlite3
from tempfile import mkdtemp
from threading import Lock
from typing import Literal

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.background import BackgroundTask

from saya_app.routers.backups import backup_manager
from saya_app.services.backup_manager import BackupManager


class Selection(BaseModel):
    model_config = ConfigDict(extra='forbid')
    scopes: list[Literal['memories', 'conversations', 'checkins', 'projects', 'preferences']] = Field(
        min_length=1, max_length=5)


class DeviceBackup(BackupManager):
    def _scope_paths(self, scope):
        entries = []
        for source, archive_name in super()._scope_paths(scope):
            if source.resolve(strict=True) != source:
                raise ValueError('Unexpected backup source')
            if source.name in {'memory4.sqlite3-wal', 'memory4.sqlite3-shm'}:
                continue
            if source.name == 'memory4.sqlite3':
                snapshot = self.backup_dir / source.name
                with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as original, \
                        closing(sqlite3.connect(snapshot)) as copy:
                    original.backup(copy)
                    if copy.execute('PRAGMA quick_check').fetchone() != ('ok',):
                        raise ValueError('SQLite snapshot failed validation')
                source = snapshot
            entries.append((source, archive_name))
        return entries


def mount_backup(app, web):
    active = Lock()

    @app.get('/legacy-backup.js')
    def script():
        return FileResponse(web / 'legacy-backup.js', media_type='text/javascript', headers={'Cache-Control': 'no-store'})

    @app.post('/api/device-backup')
    def export(request: Request, selection: Selection):
        app.state.web_window.require(request.headers.get('X-Saya-Web-Window', ''))
        if app.state.web_window.status()['finishing_request'] or not active.acquire(blocking=False):
            raise HTTPException(409, '请等当前回复或备份结束后再试。')
        directory = None
        try:
            directory = Path(mkdtemp(prefix='saya-device-backup-'))
            backup = DeviceBackup(backup_manager.knowledge_dir, backup_manager.chat_dir, directory)
            result = backup.create_backup(selection.scopes, reason='device_export')
            name = result['backup_id'] + '.zip'
            return FileResponse(directory / name, filename=name, media_type='application/zip',
                                headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'},
                                background=BackgroundTask(shutil.rmtree, directory))
        except (ValueError, OSError, sqlite3.Error) as error:
            if directory:
                shutil.rmtree(directory, ignore_errors=True)
            raise HTTPException(500, '无法创建备份。请重试。') from error
        finally:
            active.release()
