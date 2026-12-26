"""Unified capture: one input that writes a Journal note, or parks text in a server-side Inbox.

* ``capture-note`` writes a Journal Event + body Page for a Work node in one
  transaction (same shape as V3.6 status events, editable in the Event editor).
  Optional ``kind`` (journal/meeting/decision/milestone/other) and ``eventDate``.
* ``inbox-add`` stores text that has no project yet (idempotent per ``clientId``,
  used to import the old browser-only Quick Capture entries).
* ``inbox-resolve`` turns an Inbox item into a Journal note, links it to a Task
  created through the normal ``node-create`` path, or dismisses it. Items are
  never deleted; resolution is recorded on the row.
"""
from __future__ import annotations

import html
import uuid

import work_hub_nodes as nodes
import work_notebook as nb

TABLE = 'work_inbox'
DDL = (f"""CREATE TABLE IF NOT EXISTS {TABLE}(
 id TEXT PRIMARY KEY, client_id TEXT UNIQUE, text TEXT NOT NULL,
 source_path TEXT, source_title TEXT, context_id TEXT, origin TEXT NOT NULL,
 created_at TEXT NOT NULL, resolved_at TEXT, result_kind TEXT, result_id TEXT)""",
       f"CREATE INDEX IF NOT EXISTS {TABLE}_open ON {TABLE}(resolved_at,created_at)")
MAX_TEXT = 20000


def _err(message, code='capture_invalid', status=400):
    raise nodes.NodeError(message, code=code, status=status)


def _text(value):
    if not isinstance(value, str) or not value.strip():
        _err('Write something first')
    value = value.strip()
    if len(value) > MAX_TEXT:
        _err('Capture is too long (max 20000 characters)')
    return value


def split(text):
    """First line becomes the title; the full text is kept as the body."""
    first = text.splitlines()[0].strip() or 'Note'
    title = first if len(first) <= 120 else first[:117].rstrip() + '…'
    body = ''.join('<p>' + (html.escape(line, quote=False) or '<br>') + '</p>' for line in text.splitlines())
    return title, body


def _ensure(con):
    for sql in DDL:
        con.execute(sql)


def _local_day():
    import datetime as dt
    return dt.datetime.now().astimezone().date().isoformat()


def _write_note(con, owner, text, day=None, kind='journal'):
    import work_notebook_v34 as v34
    import work_notebook_v36 as v36
    nb._require(con)
    if not v36.ready(con):
        _err('Notes V3.6 is required for capture', 'notebook_v36_migration_required', 409)
    nb._node(con, owner)
    if kind not in nb.TYPES:
        _err('Unknown Event type')
    title, body = split(text)
    day = day or _local_day()
    nb._event_stamp(day)
    section = nb._find_or_create(con, owner, 'journal', 'Journal')
    page = nb._make_page(con, owner, section['id'], title, body)
    event_id = v36._new_event(con, owner, title, day, kind)
    v34.ensure_page_date(con, page['id'], day)
    nb._event_revision(con, v36._event_any(con, event_id))
    v36._body(con, event_id, page['id'])
    return {'eventId': event_id, 'pageId': page['id'], 'ownerId': owner, 'title': title, 'eventDate': day, 'kind': kind}


def capture_note(body, path=None):
    with nodes._writer(path) as con:
        return _write_note(con, body.get('id'), _text(body.get('text')), body.get('eventDate'), body.get('kind') or 'journal')


def inbox_add(body, path=None):
    with nodes._writer(path) as con:
        _ensure(con)
        text = _text(body.get('text'))
        client = body.get('clientId')
        if client is not None and (not isinstance(client, str) or not 1 <= len(client) <= 200):
            _err('Invalid clientId')
        if client:
            found = con.execute(f'SELECT * FROM {TABLE} WHERE client_id=?', (client,)).fetchone()
            if found:
                return {'item': dict(found), 'created': False}
        context = body.get('contextId')
        if context:
            try:
                nb._node(con, context)
            except nodes.NodeError:
                context = None
        created = body.get('createdAt') if isinstance(body.get('createdAt'), str) else None
        row = ('inb_' + uuid.uuid4().hex, client, text,
               str(body.get('sourcePath') or '')[:500] or None, str(body.get('sourceTitle') or '')[:200] or None,
               context, 'browser-import' if body.get('origin') == 'browser-import' else 'capture',
               created or nb._stamp())
        con.execute(f'INSERT INTO {TABLE}(id,client_id,text,source_path,source_title,context_id,origin,created_at) '
                    'VALUES(?,?,?,?,?,?,?,?)', row)
        return {'item': dict(con.execute(f'SELECT * FROM {TABLE} WHERE id=?', (row[0],)).fetchone()), 'created': True}


def inbox_view(params, path=None):
    with nodes._reader(path) as con:
        if not con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (TABLE,)).fetchone():
            return {'items': [], 'total': 0}
        rows = [dict(r) for r in con.execute(
            f'SELECT * FROM {TABLE} WHERE resolved_at IS NULL ORDER BY created_at DESC LIMIT 100')]
        total = con.execute(f'SELECT count(*) FROM {TABLE} WHERE resolved_at IS NULL').fetchone()[0]
        return {'items': rows, 'total': total}


def inbox_resolve(body, path=None):
    with nodes._writer(path) as con:
        _ensure(con)
        item = con.execute(f'SELECT * FROM {TABLE} WHERE id=?', (body.get('itemId') or '',)).fetchone()
        if not item:
            _err('Inbox item not found', 'inbox_not_found', 404)
        if item['resolved_at']:
            _err('Inbox item was already handled', 'inbox_resolved', 409)
        result = body.get('result')
        out = {}
        if result == 'note':
            out = _write_note(con, body.get('nodeId'), item['text'])
            result_id = out['eventId']
        elif result == 'task':
            task_id = body.get('taskId')
            task = con.execute("SELECT kind FROM records WHERE id=? AND deleted_at IS NULL", (task_id or '',)).fetchone()
            if not task or task['kind'] not in ('task', 'action'):
                _err('Create the Task first, then link it to the Inbox item')
            result_id = task_id
        elif result == 'dismiss':
            result_id = None
        else:
            _err('Unknown Inbox result')
        con.execute(f'UPDATE {TABLE} SET resolved_at=?,result_kind=?,result_id=? WHERE id=?',
                    (nb._stamp(), result, result_id, item['id']))
        return {'resolved': True, 'result': result, **out}
