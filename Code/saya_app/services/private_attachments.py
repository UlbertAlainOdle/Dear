"""Owner-scoped storage for original attachments and their provenance."""

import asyncio
from dataclasses import dataclass
import hashlib
from io import BytesIO
import re
import sqlite3
import time
from threading import Lock
from uuid import uuid4
from warnings import catch_warnings, simplefilter

import httpx
from PIL import Image


IMAGE_FORMATS = {'PNG': ('image/png','png'), 'JPEG': ('image/jpeg','jpg'),
                 'GIF': ('image/gif','gif'), 'WEBP': ('image/webp','webp')}
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_OWNER_BYTES = 128 * 1024 * 1024
MAX_OWNER_ITEMS = 256
IMAGE_CATEGORY_REVISION = 2
_DECODE_LOCK = Lock()
_SAVE = re.compile(r'(?:请|麻烦)?(?:帮我|替我)?(?:把)?(?:这|这一)(?:张|个)(?:图|图片|动图|GIF)?'
                   r'(?:帮我|替我)?(?:先)?(?:保存|存|留|收藏)(?:起来|下来|着|一下)?(?:吧|好吗)?[。！!？?]*',re.I)
_EXPLICIT_SAVE = re.compile(r'(?:请|麻烦)?(?:帮我|替我)?(?:收藏|保存|存一下|留着)(?:这张(?:图|图片|动图)?)?[吧。！!？?]*')
_RECALL = re.compile(r'(?:请|麻烦)?(?:帮我)?(?:把)?(?:找(?:一下|出|找)?|发(?:一下)?给我|发我|给我看看|拿出)?'
                     r'(?:我)?(?:之前|上次|刚才|最近)(?:发给你|发|留下|存|收藏)?的?那?(?:一)?张'
                     r'(?:图|图片|动图|表情(?:包)?|GIF)(?:找出来|发(?:给)?我(?:看看)?|给我看看)?[吧。！!？?]*',re.I)
_RECALL_RECENT = re.compile(r'(?:请)?(?:把)?(?:你)?(?:刚才|最近|上次)(?:留下|存下|收藏|保存)的'
                            r'(?:那|一|那一)?(?:张|个)(?:图|图片|动图|表情(?:包)?|GIF)'
                            r'(?:发(?:给)?我(?:看看)?|找出来|给我看看)[吧。！!？?]*',re.I)
_RECALL_QUERY = re.compile(r'(?:请|麻烦)?(?:帮我)?(?:找(?:一下|出|找)?|发给我|发我|给我看看)'
    r'(?:你)?(?:保存|收藏|留下|存下)的(?:那张|那个)?[「“]?([^」”\r\n]{1,64}?)[」”]?'
    r'(?:的)?(?:那张|那个)?(?:图片|动图|GIF|表情(?:包)?|图)[吧。！!？?]*',re.I)


def explicit_save(text):
    parts = re.split(r'[｜。；]',text.strip(),maxsplit=1)
    command = parts[0].strip()
    if not (_SAVE.fullmatch(command) or _EXPLICIT_SAVE.fullmatch(command)):
        return None
    return parts[1].strip()[:240] if len(parts)>1 else ''


def wants_saved_image(text):
    return attachment_query(text) is not None


def attachment_query(text):
    text=text.strip()
    if _RECALL.fullmatch(text) or _RECALL_RECENT.fullmatch(text):
        return ''
    match = _RECALL_QUERY.fullmatch(text)
    return (match[1].strip() or None) if match else None


async def share_saved_qq_image(bridge,message,*,query=None,presentation='original',collection='any'):
    from .qq_attachment_replies import AttachmentReply, safe_title
    from .qq_responses import ConsoleNotice
    from .qq_tasks import effect_current
    if message.group_id or message.user_id not in bridge.settings.owner_ids:
        return ConsoleNotice('我只会在主人私聊里找私人附件。')
    library = bridge.private_attachments
    category = None if collection=='any' else collection
    if query is None:
        query = attachment_query(message.text)
    management = None
    management_required = False
    def resolve(reference,with_memory):
        direct=library.search(message.user_id,reference,management=with_memory,category=category)
        exact=[item for item in direct if item['description'].casefold()==reference.casefold()]
        if exact or category=='memory':
            return exact or direct
        return library.stickers_for_usage(message.user_id,reference) or direct
    if query:
        management = bridge.memory_management if message.shared and bridge.settings.recall_mode!='off' else None
        matches = resolve(query,management)
        if not matches:
            return ConsoleNotice('我没找到符合这个描述的图片。你可以换个关键词，或者在私人附件里找。')
        if len(matches)>1:
            return ConsoleNotice('我找到了好几张符合的图片。能再说一个特征吗？也可以在私人附件里挑。')
        chosen = matches[0]
        management_required = management is not None and not resolve(query,None)
        record = library.get(message.user_id,chosen['id'])
    else:
        record = library.latest(message.user_id,category=category)
    if not record:
        return ConsoleNotice('我的表情收藏里还没有可发的图。' if category=='sticker'
                             else '我这里还没有留下的图片。')
    send = getattr(bridge.client,'send_private_image',None)
    if not send:
        return ConsoleNotice('我找到上一张了，你可以从 Tailscale 的私人附件打开原文件。')
    preview = getattr(bridge.client,'send_private_image_preview',None) if presentation=='preview' else None
    outgoing=record['raw']
    if preview and record['category']=='sticker':
        from .qq_sticker_preview import sticker_preview
        outgoing=await sticker_preview(bridge,record)
    with effect_current('send') as effect:
        allowed = not management_required or (bridge.settings.shared_memory and bridge.settings.recall_mode!='off')
        if allowed and query:
            allowed = [item['id'] for item in resolve(query,management)] == [record['id']]
        current = library.get(message.user_id,record['id'])
        if not allowed or not current or (category and current['category']!=category):
            effect.failed()
            return ConsoleNotice('这张图刚刚变得不可用，我先不发了。')
        try:
            if preview and outgoing!=current['raw']:
                await preview(message,outgoing,current['extension'],fallback_original=False)
            else:
                await (preview or send)(message,outgoing,current['extension'])
        except OSError:
            return ConsoleNotice('附件是否送达还没确认。你可以从 Tailscale 的私人附件打开原文件。')
        effect.committed()
    title = safe_title(record['description'])
    fact = f'找到「{title}」了，发给你。' if title else '这张是我收藏的，给你看看。'
    return AttachmentReply(fact,image=record['raw'],label=title)


async def read_qq_image(bridge,message,source_id):
    """Fetch a single trusted image from this owner's direct QQ message."""
    from .qq_image_memory import recent_owner_image
    from .qq_media import _image_tokens
    from .qq_quotes import _author_id

    media=bridge.media
    state=media.state()
    values=state['values']
    snapshot={'scope':message.scope,'revision':state['media_revision'],'quoted':False,
              'capabilities':['images'],'expires':time.time()+bridge.settings.max_event_age}
    current=source_id==message.message_id
    media.check(message,snapshot)
    if current:
        media._bind(message,snapshot)
    async with asyncio.timeout(values['timeout_seconds']):
        call=bridge.client.call_bounded
        source=await call('get_msg',{'message_id':source_id})
        if (str(source.get('message_id'))!=source_id or str(source.get('self_id'))!=message.bot_id
                or _author_id(source)!=message.user_id or source.get('message_type')!='private'):
            raise ValueError('attachment_source')
        tokens=_image_tokens(source.get('message'))
        if len(tokens)!=1 or (current and tuple(message.media_types)!=('image',)):
            raise ValueError('attachment_ambiguous')
        data=await call('get_image',{'file':tokens[0]})
        if data.get('file_name')!=tokens[0]:
            raise ValueError('attachment_source')
        raw=await asyncio.to_thread(media._read_bytes,data,min(MAX_IMAGE_BYTES,values['max_image_bytes']))
        image_type=await asyncio.to_thread(identify_image,raw)
    media.check(message,snapshot)
    if not current and recent_owner_image(bridge,message)!=source_id:
        raise ValueError('attachment_source_changed')
    return raw,image_type,AttachmentSource('qq',source_id,0,int(source.get('time') or message.sent_at))


async def save_current_qq_image(bridge,message,description,*,usage=''):
    from .qq_attachment_replies import AttachmentReply, safe_title
    from .qq_responses import ConsoleNotice
    from .qq_tasks import checkpoint_current, effect_current

    if message.group_id or message.reply_to or message.forward_present or message.user_id not in bridge.settings.owner_ids:
        return ConsoleNotice('我只能在主人私聊里帮你留下直接发来的图片。')
    if not bridge.media or not bridge.media.allowed(message):
        return ConsoleNotice('这里的附件接收还关着，这次没能把图留下。')
    state=bridge.media.state()['values']
    if not state['intake_enabled'] or not state['images_enabled']:
        return ConsoleNotice('这里的附件接收还关着，这次没能把图留下。')
    source_id=message.message_id if message.media_types else getattr(message,'recent_owner_image',None)
    if not source_id:
        return ConsoleNotice('我没能确认你指的是哪张图。可以再发一次，或者告诉我收藏里的名字。')
    try:
        raw,image_type,source=await read_qq_image(bridge,message,source_id)
        library=bridge.private_attachments
        with effect_current('memory') as effect:
            identifier=library._save(message.user_id,source,raw,description,image_type,
                                     usage=usage,reuse_digest=bool(usage or (not description and not message.media_types)))
            effect.committed()
    except OverflowError:
        return ConsoleNotice('这张表情的用途已经有五个了，我先留着你之前写的。')
    except (KeyError,OSError,RuntimeError,ValueError,sqlite3.Error,httpx.HTTPError) as error:
        checkpoint_current()
        if str(error)=='attachment_ambiguous':
            return ConsoleNotice('我没能从那条消息确定唯一一张图。可以单独发你想留下的那张。')
        if str(error)=='attachment_match_ambiguous':
            return ConsoleNotice('同一张原图对应好几条收藏。你可以点名告诉我想改哪一条。')
        if usage:
            return ConsoleNotice('我还没能确定这张表情的原件，这次用途没有存下来。可以把想用的那张再发一次。')
        return ConsoleNotice('那张图这次没能存下来。你可以重新发图，再告诉我想把它留着。')
    item=library.get(message.user_id,identifier)
    if not item:
        return ConsoleNotice('这张图现在不在收藏里。')
    title=safe_title(item['description'])
    if usage:
        subject=f'「{title}」' if title else '这张表情'
        return ConsoleNotice(f'好，我给{subject}记上了「{usage}」。')
    fact=f'我把原图留好了，就叫「{title}」。' if title else '这张原图我留好了。'
    followup=''
    if item['category']=='sticker':
        from .qq_sticker_usage import usage_after_save
        followup=await usage_after_save(bridge,message,identifier,raw)
    return AttachmentReply(fact,image=raw,label=title,followup=followup)


@dataclass(frozen=True)
class AttachmentSource:
    channel: str
    message_id: str
    position: int
    received_at: int


def _valid_usage_label(label):
    return (isinstance(label,str) and label.strip()==label
            and re.fullmatch(r'[\u3400-\u9fffA-Za-z0-9 ·-]{1,18}',label))


def identify_image(raw):
    if not 0<len(raw)<=MAX_IMAGE_BYTES:
        raise ValueError('attachment_size')
    try:
        with _DECODE_LOCK, catch_warnings():
            simplefilter('error',Image.DecompressionBombWarning)
            with Image.open(BytesIO(raw)) as image:
                if image.format not in IMAGE_FORMATS or image.width*image.height>16_000_000:
                    raise ValueError('attachment_format')
                kind = IMAGE_FORMATS[image.format]
                image.seek(0)
                image.load()
                return kind
    except (OSError, Image.DecompressionBombError, Image.DecompressionBombWarning) as error:
        raise ValueError('attachment_format') from error


def image_category(raw):
    """Classify from original dimensions; GIF is a format, not a category."""
    try:
        with Image.open(BytesIO(raw)) as image:
            short, long = sorted(image.size)
            if image.format in IMAGE_FORMATS and 24 <= short and long <= 512:
                return 'sticker'
    except (OSError, ValueError, Image.DecompressionBombError):
        pass
    return 'memory'


class PrivateAttachments:
    def __init__(self,store):
        self.store = store
        with self.store.connect() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS private_attachment_blobs (
                    owner TEXT NOT NULL, digest TEXT NOT NULL, bytes INTEGER NOT NULL, raw BLOB NOT NULL,
                    PRIMARY KEY(owner,digest));
                CREATE TABLE IF NOT EXISTS private_attachments (
                    owner TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, type TEXT NOT NULL,
                    extension TEXT NOT NULL, description TEXT NOT NULL, channel TEXT NOT NULL,
                    message_id TEXT NOT NULL, position INTEGER NOT NULL, received_at INTEGER NOT NULL,
                    revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(owner,id),
                    UNIQUE(owner,channel,message_id,position));
                CREATE INDEX IF NOT EXISTS private_attachment_owner_date
                    ON private_attachments(owner,revoked,received_at);
                CREATE INDEX IF NOT EXISTS private_attachment_owner_digest
                    ON private_attachments(owner,digest,revoked);
                CREATE TABLE IF NOT EXISTS private_attachment_memory_links (
                    owner TEXT NOT NULL, attachment_id TEXT NOT NULL, memory_id TEXT NOT NULL,
                    memory_version TEXT NOT NULL, PRIMARY KEY(owner,attachment_id,memory_id));
                CREATE TABLE IF NOT EXISTS private_attachment_decisions (
                    owner TEXT NOT NULL, message_id TEXT NOT NULL, at INTEGER NOT NULL,
                    outcome TEXT NOT NULL, image_type TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY(owner,message_id));
                CREATE TABLE IF NOT EXISTS private_sticker_usage (
                    owner TEXT NOT NULL, attachment_id TEXT NOT NULL, label TEXT NOT NULL COLLATE NOCASE,
                    source TEXT NOT NULL, PRIMARY KEY(owner,attachment_id,label));
            ''')
            db.execute('BEGIN IMMEDIATE')
            columns = {row['name'] for row in db.execute('PRAGMA table_info(private_attachments)')}
            if 'category' not in columns:
                db.execute('ALTER TABLE private_attachments ADD COLUMN category TEXT')
            if 'category_revision' not in columns:
                db.execute('ALTER TABLE private_attachments ADD COLUMN category_revision INTEGER NOT NULL DEFAULT 0')
            pending = db.execute("""SELECT owner,id,digest FROM private_attachments
                WHERE revoked=0 AND (category IS NULL OR category_revision<?)""",(IMAGE_CATEGORY_REVISION,)).fetchall()
            for row in pending:
                owner, identifier, digest = row
                blob = db.execute('SELECT raw FROM private_attachment_blobs WHERE owner=? AND digest=?',
                                  (owner,digest)).fetchone()
                linked = db.execute('SELECT 1 FROM private_attachment_memory_links WHERE owner=? AND attachment_id=?',
                                    (owner,identifier)).fetchone()
                category = image_category(blob['raw']) if blob and not linked else 'memory'
                db.execute('UPDATE private_attachments SET category=?,category_revision=? WHERE owner=? AND id=?',
                           (category,IMAGE_CATEGORY_REVISION,owner,identifier))

    def save_image(self,owner,source,raw,description='',*,automatic=False):
        return self._save(owner,source,raw,description,identify_image(raw),automatic=automatic)

    def _save(self,owner,source,raw,description,image_type,*,automatic=False,usage='',reuse_digest=False):
        if (not owner or source.channel not in {'qq','web'} or not 0<len(source.message_id)<=300
                or type(source.position) is not int or not 0<=source.position<8
                or type(source.received_at) is not int or source.received_at<=0):
            raise ValueError('attachment_source')
        if usage and not _valid_usage_label(usage):
            raise ValueError('sticker_usage_label')
        kind,ext = image_type
        digest = hashlib.sha256(raw).hexdigest()
        source_key = (owner, source.channel, source.message_id, source.position)
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            exists = db.execute('''SELECT id,revoked,digest FROM private_attachments
                WHERE owner=? AND channel=? AND message_id=? AND position=?''',source_key).fetchone()
            if exists and (exists['revoked'] or exists['digest']!=digest):
                raise ValueError('attachment_source_changed')
            if not exists and reuse_digest:
                matches=db.execute("""SELECT id FROM private_attachments
                    WHERE owner=? AND digest=? AND revoked=0 LIMIT 2""",(owner,digest)).fetchall()
                if len(matches)>1:
                    raise ValueError('attachment_match_ambiguous')
                if matches:
                    exists=matches[0]
            if exists:
                identifier=exists['id']
                if usage:
                    db.execute("UPDATE private_attachments SET category='sticker' WHERE owner=? AND id=?",
                               (owner,identifier))
                    if not self._add_sticker_usage(db,owner,identifier,[usage],'owner'):
                        raise OverflowError('sticker_usage_limit')
                return identifier
            if automatic and db.execute('SELECT 1 FROM private_attachments WHERE owner=? AND digest=?',
                                        (owner,digest)).fetchone():
                return None
            if db.execute('SELECT count(*) FROM private_attachments WHERE owner=? AND revoked=0',(owner,)).fetchone()[0]>=MAX_OWNER_ITEMS:
                raise ValueError('attachment_quota')
            if not db.execute('SELECT 1 FROM private_attachment_blobs WHERE owner=? AND digest=?',(owner,digest)).fetchone():
                used = db.execute('SELECT coalesce(sum(bytes),0) FROM private_attachment_blobs WHERE owner=?',(owner,)).fetchone()[0]
                if used+len(raw)>MAX_OWNER_BYTES:
                    raise ValueError('attachment_quota')
                db.execute('INSERT INTO private_attachment_blobs VALUES(?,?,?,?)',
                           (owner,digest,len(raw),sqlite3.Binary(raw)))
            identifier = uuid4().hex
            db.execute('''INSERT INTO private_attachments(owner,id,digest,type,extension,description,channel,message_id,
                position,received_at,category,category_revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)''',
                (owner,identifier,digest,kind,ext,description.strip()[:240],source.channel,source.message_id,
                 source.position,source.received_at,'sticker' if usage else image_category(raw),IMAGE_CATEGORY_REVISION))
            if usage:
                self._add_sticker_usage(db,owner,identifier,[usage],'owner')
        return identifier

    def get(self,owner,identifier):
        """Shared read path for future QQ replies and an authenticated web download."""
        with self.store.connect() as db:
            row = db.execute('''SELECT a.id,a.type,a.extension,a.description,a.channel,a.message_id,
                a.position,a.received_at,a.category,b.raw FROM private_attachments a JOIN private_attachment_blobs b
                ON a.owner=b.owner AND a.digest=b.digest WHERE a.owner=? AND a.id=? AND a.revoked=0''',
                (owner,identifier)).fetchone()
        return dict(row) if row else None

    def list(self,owner,*,category=None):
        with self.store.connect() as db:
            rows = db.execute('''SELECT id,type,extension,description,channel,received_at,message_id,category
                FROM private_attachments WHERE owner=? AND revoked=0 AND (? IS NULL OR category=?)
                ORDER BY received_at DESC,rowid DESC LIMIT 64''',(owner,category,category)).fetchall()
            items=[dict(row) for row in rows]
            if category=='sticker':
                tags={}
                for row in db.execute('SELECT attachment_id,label,source FROM private_sticker_usage WHERE owner=? ORDER BY rowid',(owner,)):
                    tags.setdefault(row['attachment_id'],{}).setdefault(row['source'],[]).append(row['label'])
                for item in items:
                    item['usage_tags']=tags.get(item['id'],{})
            return items

    def inventory(self,owner):
        with self.store.connect() as db:
            counts={row['category']:row['count'] for row in db.execute("""SELECT category,count(*) AS count
                FROM private_attachments WHERE owner=? AND revoked=0 GROUP BY category""",(owner,))}
        return {'total':sum(counts.values()),'pictures':counts.get('memory',0),'stickers':counts.get('sticker',0)}

    def usage_names(self,owner):
        with self.store.connect() as db:
            return [row['label'] for row in db.execute("""SELECT DISTINCT t.label FROM private_sticker_usage t
                JOIN private_attachments a ON a.owner=t.owner AND a.id=t.attachment_id
                WHERE t.owner=? AND a.category='sticker' AND a.revoked=0 ORDER BY t.label""",(owner,))]

    def stickers_for_usage(self,owner,label):
        with self.store.connect() as db:
            rows=db.execute("""SELECT a.id,t.source FROM private_sticker_usage t
                JOIN private_attachments a ON a.owner=t.owner AND a.id=t.attachment_id
                WHERE t.owner=? AND t.label=? AND a.category='sticker' AND a.revoked=0
                ORDER BY CASE t.source WHEN 'owner' THEN 0 ELSE 1 END, a.received_at DESC""",
                (owner,label)).fetchall()
        return [dict(row) for row in rows if row['source']==rows[0]['source']]

    def sticker_at(self,owner,message_id):
        with self.store.connect() as db:
            rows=db.execute("""SELECT id, category, revoked FROM private_attachments
                WHERE owner=? AND channel='qq' AND message_id=?""",(owner,message_id)).fetchall()
            if len(rows)==1 and not rows[0]['revoked'] and rows[0]['category']=='sticker':
                return rows[0]['id']
        return None

    def sticker_needs_usage(self,owner,identifier):
        with self.store.connect() as db:
            return db.execute("""SELECT 1 FROM private_attachments AS a
                WHERE a.owner=? AND a.id=? AND a.category='sticker' AND a.revoked=0
                AND NOT EXISTS (SELECT 1 FROM private_sticker_usage AS t
                    WHERE t.owner=a.owner AND t.attachment_id=a.id)""",(owner,identifier)).fetchone() is not None

    def add_sticker_usage(self,owner,identifier,labels,*,source):
        if source not in ('owner','suggested'):
            raise ValueError('sticker_usage_source')
        if not all(_valid_usage_label(label) for label in labels):
            raise ValueError('sticker_usage_label')
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if not db.execute("""SELECT 1 FROM private_attachments
                WHERE owner=? AND id=? AND category='sticker' AND revoked=0""",(owner,identifier)).fetchone():
                raise LookupError('sticker_unavailable')
            return self._add_sticker_usage(db,owner,identifier,labels,source)

    @staticmethod
    def _add_sticker_usage(db,owner,identifier,labels,source):
        key=(owner,identifier)
        counts={row['source']:row['n'] for row in db.execute(
            'SELECT source,count(*) AS n FROM private_sticker_usage WHERE owner=? AND attachment_id=? GROUP BY source',key)}
        added=[]
        for label in dict.fromkeys(labels):
            existing=db.execute('SELECT source FROM private_sticker_usage WHERE owner=? AND attachment_id=? AND label=?',
                                (*key,label)).fetchone()
            if existing and (existing[0]=='owner' or source=='suggested'):
                added.append(label)
                continue
            owned,suggested=counts.get('owner',0),counts.get('suggested',0)
            if source=='owner' and owned>=5 or source=='suggested' and (suggested>=2 or owned+suggested>=5):
                continue
            if existing:
                counts['suggested']=suggested-1
            elif source=='owner' and owned+suggested>=5:
                db.execute("""DELETE FROM private_sticker_usage WHERE rowid IN
                    (SELECT rowid FROM private_sticker_usage WHERE owner=? AND attachment_id=? AND source='suggested'
                     ORDER BY rowid DESC LIMIT 1)""",key)
                counts['suggested']=suggested-1
            db.execute("""INSERT INTO private_sticker_usage VALUES(?,?,?,?)
                ON CONFLICT(owner,attachment_id,label) DO UPDATE SET source=excluded.source""",(*key,label,source))
            counts[source]=counts.get(source,0)+1
            added.append(label)
        return added

    def active(self,owner,identifier):
        with self.store.connect() as db:
            return db.execute('SELECT 1 FROM private_attachments WHERE owner=? AND id=? AND revoked=0',
                              (owner,identifier)).fetchone() is not None

    def record_decision(self,owner,message_id,at,outcome,image_type=''):
        with self.store.connect() as db:
            db.execute('INSERT OR IGNORE INTO private_attachment_decisions VALUES(?,?,?,?,?)',
                       (owner,message_id,at,outcome,image_type))
            db.execute('''DELETE FROM private_attachment_decisions WHERE rowid IN (
                SELECT rowid FROM private_attachment_decisions WHERE owner=? ORDER BY at DESC,rowid DESC
                LIMIT -1 OFFSET 256)''',(owner,))

    def links(self,owner,identifier):
        with self.store.connect() as db:
            rows=db.execute('''SELECT l.memory_id,l.memory_version FROM private_attachment_memory_links l
                JOIN private_attachments a ON a.owner=l.owner AND a.id=l.attachment_id
                WHERE l.owner=? AND l.attachment_id=? AND a.revoked=0 ORDER BY l.memory_id''',
                (owner,identifier)).fetchall()
        return [dict(row) for row in rows]

    def search(self,owner,query,*,management=None,category=None):
        query=query.strip().casefold()
        terms=[word for word in query.split() if word]
        with self.store.connect() as db:
            rows=db.execute('''SELECT id,type,extension,description,channel,received_at,message_id,category
                FROM private_attachments WHERE owner=? AND revoked=0 AND (? IS NULL OR category=?)
                ORDER BY received_at DESC,rowid DESC LIMIT ?''',(owner,category,category,MAX_OWNER_ITEMS)).fetchall()
        by_attachment={}
        if management and terms:
            with self.store.connect() as db:
                for row in db.execute('SELECT attachment_id,memory_id,memory_version FROM private_attachment_memory_links WHERE owner=?',(owner,)):
                    by_attachment.setdefault(row['attachment_id'],[]).append(row)
        results=[]
        for row in rows:
            item=dict(row)
            if all(term in item['description'].casefold() for term in terms):
                results.append(item)
            elif management:
                for link in by_attachment.get(item['id'],()):
                    record=linked_memory(management,owner,link['memory_id'],link['memory_version'])
                    if record and all(term in record['search'] for term in terms):
                        results.append(item)
                        break
        return results

    def link(self,management,owner,identifier,memory_id,version):
        with management.kb._memory_write_lock, self.store.connect() as db:
            if not linked_memory(management,owner,memory_id,version):
                raise ValueError('attachment_memory_unavailable')
            db.execute('BEGIN IMMEDIATE')
            if not db.execute('SELECT 1 FROM private_attachments WHERE owner=? AND id=? AND revoked=0',
                              (owner,identifier)).fetchone():
                raise LookupError('attachment_unavailable')
            links=db.execute('SELECT count(*) FROM private_attachment_memory_links WHERE owner=? AND attachment_id=? AND memory_id!=?',
                             (owner,identifier,memory_id)).fetchone()[0]
            if links>=8:
                raise ValueError('attachment_memory_limit')
            db.execute('INSERT OR REPLACE INTO private_attachment_memory_links VALUES(?,?,?,?)',
                       (owner,identifier,memory_id,version))
            db.execute("UPDATE private_attachments SET category='memory' WHERE owner=? AND id=?", (owner,identifier))

    def unlink(self,owner,identifier,memory_id,version):
        with self.store.connect() as db:
            return bool(db.execute('''DELETE FROM private_attachment_memory_links
                WHERE owner=? AND attachment_id=? AND memory_id=? AND memory_version=?''',
                (owner,identifier,memory_id,version)).rowcount)

    def latest(self,owner,*,category=None):
        rows = self.list(owner,category=category)
        return self.get(owner,rows[0]['id']) if rows else None


    def revoke(self,owner,identifier):
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT digest FROM private_attachments WHERE owner=? AND id=? AND revoked=0',
                             (owner,identifier)).fetchone()
            if not row:
                return False
            db.execute("UPDATE private_attachments SET revoked=1,description='' WHERE owner=? AND id=?",
                       (owner,identifier))
            db.execute('DELETE FROM private_attachment_memory_links WHERE owner=? AND attachment_id=?',(owner,identifier))
            db.execute('DELETE FROM private_sticker_usage WHERE owner=? AND attachment_id=?',(owner,identifier))
            db.execute('''DELETE FROM private_attachment_blobs WHERE owner=? AND digest=? AND NOT EXISTS(
                SELECT 1 FROM private_attachments WHERE owner=? AND digest=? AND revoked=0)''',
                (owner,row['digest'],owner,row['digest']))
        return True


def linked_memory(management,owner,memory_id,version):
    from .memory_versions import record_version
    from .memory_v4.models import _contains_secret
    from .qq_memory_access import MemoryActor
    actor = MemoryActor(management.bridge.settings.bot_id,owner,True,True)
    management.require_owner(actor)
    with management.kb._memory_write_lock:
        try:
            record = management._record(memory_id)
        except (LookupError,ValueError):
            return None
        title=str(record.get('title') or '')
        content=str(record.get('content') or '')
        if (record_version(record)!=version or record.get('is_archived')
                or record.get('sensitivity')=='secret' or _contains_secret(title+' '+content)
                or management.kb._is_expired(record) or not management.kb.memory_allowed_for_use(record)
                or str(record.get('status') or 'active') not in {'active','valid'}):
            return None
        return {'memory_id':memory_id,'title':title,'search':(title+' '+content).casefold()}
