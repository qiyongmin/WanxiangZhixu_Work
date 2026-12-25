"""Notes V3.10: page tree (sub-pages) and page/task references (backlinks).

* ``work_note_v39_page_tree`` stores the parent of a sub-page. A page without a
  row is a top-level page of its Section. Order among siblings is still the
  Section-wide ``work_note_pages.position``; no page row or Revision changes
  when a page is nested or un-nested (like reordering).
* A parent and its sub-pages always share one Section. Moving a page to another
  Section moves its sub-pages too (one normal Revision each).
* Archiving a page promotes its direct sub-pages to its own parent, so nothing
  disappears from the tree. Permanent delete does the same.
* ``work_note_v39_page_refs`` lists the internal links in each page's current
  HTML (``/app/n/<owner>/notes?...page=<id>`` and ``/app/n/<node>/...``). It is
  rebuilt on every save and powers "Linked from".
* Additive only: existing tables, ids, HTML and Revisions are never rewritten.
"""
from __future__ import annotations

import html as _html
import json
import re
import uuid

import work_hub_nodes as nodes
import work_notebook as nb

META_KEY = 'notebook_v39_tree_ready'
TREE = 'work_note_v39_page_tree'
REFS = 'work_note_v39_page_refs'
AUDIT = 'work_note_v39_tree_audit'
MAX_DEPTH = 5
MAX_TREE = 3000
DDL = (
    f"""CREATE TABLE IF NOT EXISTS {TREE}(
 page_id TEXT PRIMARY KEY, parent_page_id TEXT NOT NULL, updated_at TEXT NOT NULL)""",
    f"CREATE INDEX IF NOT EXISTS {TREE}_parent ON {TREE}(parent_page_id)",
    f"""CREATE TABLE IF NOT EXISTS {REFS}(
 page_id TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
 PRIMARY KEY(page_id,target_type,target_id))""",
    f"CREATE INDEX IF NOT EXISTS {REFS}_target ON {REFS}(target_type,target_id)",
    f"""CREATE TABLE IF NOT EXISTS {AUDIT}(
 id TEXT PRIMARY KEY, page_id TEXT NOT NULL, action TEXT NOT NULL,
 before_parent TEXT, after_parent TEXT, occurred_at TEXT NOT NULL)""",
)
_HREF = re.compile(r'<a\b[^>]*\bhref="([^"]+)"', re.I)
_PAGE_LINK = re.compile(r'^/app/n/[-\w%]+/notes\?(?:[-\w%.=&]*&)?page=(np_[0-9a-f]{32})(?:&|$)')
_NODE_LINK = re.compile(r'^/app/n/([-\w]+)(?:/[a-z]+)?(?:\?|$)')


def ready(con):
    try:
        return con.execute('SELECT 1 FROM work_meta WHERE key=?', (META_KEY,)).fetchone() is not None
    except Exception:  # noqa: BLE001
        return False


def status(path=None):
    with nodes._reader(path) as con:
        return {'ready': ready(con), 'version': 39}


def _require(con):
    nb._require(con)
    if not ready(con):
        nb._err('Notes V3.10 page tree is not migrated', 'notebook_v39_migration_required', 409)


# ---------------------------------------------------------------- references
def extract_refs(con, html_text):
    """Internal page and node links in sanitized page HTML."""
    found = set()
    for raw in _HREF.findall(html_text or ''):
        href = _html.unescape(raw)
        page = _PAGE_LINK.match(href)
        if page:
            found.add(('page', page.group(1)))
            continue
        node = _NODE_LINK.match(href)
        if node and con.execute('SELECT 1 FROM records WHERE id=?', (node.group(1),)).fetchone():
            found.add(('node', node.group(1)))
    return found


def refresh_refs(con, page_id, html_text):
    if not ready(con):
        return
    con.execute(f'DELETE FROM {REFS} WHERE page_id=?', (page_id,))
    for kind, target in sorted(extract_refs(con, html_text)):
        if kind == 'page' and target == page_id:
            continue
        con.execute(f'INSERT OR IGNORE INTO {REFS} VALUES(?,?,?)', (page_id, kind, target))


# ---------------------------------------------------------------- tree helpers
def parent_of(con, page_id):
    row = con.execute(f'SELECT parent_page_id FROM {TREE} WHERE page_id=?', (page_id,)).fetchone()
    return row[0] if row else None


def _children(con, page_id):
    return [r[0] for r in con.execute(f'SELECT page_id FROM {TREE} WHERE parent_page_id=?', (page_id,))]


def descendants(con, page_id):
    out, todo = [], [page_id]
    while todo:
        current = todo.pop()
        for child in _children(con, current):
            if child not in out and child != page_id:
                out.append(child)
                todo.append(child)
    return out


def _depth(con, page_id):
    depth, seen, current = 1, set(), page_id
    while True:
        parent = parent_of(con, current)
        if not parent or parent in seen:
            return depth
        seen.add(parent)
        depth += 1
        current = parent


def _subtree_height(con, page_id):
    best = 1
    for child in _children(con, page_id):
        best = max(best, 1 + _subtree_height(con, child))
    return best


def _audit(con, page_id, action, before, after):
    con.execute(f'INSERT INTO {AUDIT} VALUES(?,?,?,?,?,?)',
                ('nt_' + uuid.uuid4().hex, page_id, action, before, after, nb._stamp()))


def _plain_page(con, page_id):
    """Active page that is a normal notebook page (not a Journal Event body or draft)."""
    page = nb._page(con, page_id)
    import work_notebook_v36 as v36
    if v36.ready(con):
        if con.execute(f'SELECT 1 FROM {v36.TABLE} WHERE page_id=?', (page_id,)).fetchone() or \
                con.execute(f'SELECT 1 FROM {v36.DRAFT} WHERE page_id=?', (page_id,)).fetchone():
            nb._err('Journal entries cannot be nested', 'notebook_v39_scope', 409)
    return page


def set_parent(con, page_id, parent_id, action='nest'):
    """Nest ``page_id`` under ``parent_id`` (same Section) or make it top-level (None)."""
    page = _plain_page(con, page_id)
    before = parent_of(con, page_id)
    if parent_id:
        parent = _plain_page(con, parent_id)
        if parent['section_id'] != page['section_id']:
            nb._err('A sub-page must stay in its parent\'s Section', 'notebook_v39_section', 409)
        if parent_id == page_id or parent_id in descendants(con, page_id):
            nb._err('A page cannot be nested inside itself', 'notebook_v39_cycle', 409)
        if _depth(con, parent_id) + _subtree_height(con, page_id) > MAX_DEPTH:
            nb._err(f'Pages can be nested at most {MAX_DEPTH} levels deep', 'notebook_v39_depth', 409)
        nb._same_root(con, page['owner_id'], parent['owner_id'])
    if before == parent_id:
        return False
    if parent_id:
        con.execute(f'INSERT INTO {TREE} VALUES(?,?,?) ON CONFLICT(page_id) DO UPDATE SET '
                    'parent_page_id=excluded.parent_page_id,updated_at=excluded.updated_at',
                    (page_id, parent_id, nb._stamp()))
    else:
        con.execute(f'DELETE FROM {TREE} WHERE page_id=?', (page_id,))
    _audit(con, page_id, action, before, parent_id)
    return True


def promote_children(con, page_id, action='promote'):
    """Direct sub-pages move up to ``page_id``'s own parent (or become top-level)."""
    if not ready(con):
        return
    grand = parent_of(con, page_id)
    for child in _children(con, page_id):
        if grand:
            con.execute(f'UPDATE {TREE} SET parent_page_id=?,updated_at=? WHERE page_id=?',
                        (grand, nb._stamp(), child))
        else:
            con.execute(f'DELETE FROM {TREE} WHERE page_id=?', (child,))
        _audit(con, child, action, page_id, grand)


def _bump(con, page, section_id, now, source):
    """One normal Page Revision for a Section change (content unchanged)."""
    revision = page['revision'] + 1
    con.execute('UPDATE work_note_pages SET section_id=?,revision=?,updated_at=? WHERE id=?',
                (section_id, revision, now, page['id']))
    con.execute('INSERT INTO work_note_page_revisions VALUES(?,?,?,?,?,?,?)',
                (page['id'], revision, page['title'], page['html'], 'user', source, now))
    import work_notebook_v35 as v35
    if v35.ready(con) and v35._doc_row(con, page['id']):
        con.execute('UPDATE work_note_v35_docs SET source_revision=? WHERE page_id=?', (revision, page['id']))
        doc = v35._doc_row(con, page['id'])
        con.execute('INSERT INTO work_note_v35_history VALUES(?,?,?,?,?)',
                    (page['id'], revision, doc['json_text'], doc['markdown_text'], doc['html_text']))
        con.execute('INSERT INTO work_note_v35_index_outbox VALUES(?,?,?,?) ON CONFLICT(page_id) DO UPDATE SET '
                    'revision=excluded.revision,status=excluded.status,updated_at=excluded.updated_at',
                    (page['id'], revision, 'pending', now))


def after_page_change(con, page_before, action, html_text, section_id):
    """Hook from ``work_notebook.page_action`` after the page row was written."""
    if not ready(con):
        return
    page_id = page_before['id']
    if action == 'notebook-page-save':
        refresh_refs(con, page_id, html_text)
    elif action == 'notebook-page-move' and section_id != page_before['section_id']:
        # The page leaves its parent; its whole subtree follows it to the new Section.
        before = parent_of(con, page_id)
        if before:
            con.execute(f'DELETE FROM {TREE} WHERE page_id=?', (page_id,))
            _audit(con, page_id, 'move', before, None)
        now = nb._stamp()
        for child in descendants(con, page_id):
            row = con.execute('SELECT * FROM work_note_pages WHERE id=?', (child,)).fetchone()
            if row and row['section_id'] != section_id:
                _bump(con, row, section_id, now, 'notebook:v39-subtree-move')
    elif action == 'notebook-page-archive':
        promote_children(con, page_id, 'archive-promote')
        before = parent_of(con, page_id)
        if before:
            con.execute(f'DELETE FROM {TREE} WHERE page_id=?', (page_id,))
            _audit(con, page_id, 'archive', before, None)


def forget_page(con, page_id):
    """Permanent delete: keep sub-pages in the tree, drop this page's rows."""
    if not ready(con):
        return
    promote_children(con, page_id, 'purge-promote')
    con.execute(f'DELETE FROM {TREE} WHERE page_id=?', (page_id,))
    con.execute(f'DELETE FROM {REFS} WHERE page_id=?', (page_id,))


# ---------------------------------------------------------------- views
def _hidden_clause(con):
    import work_notebook_v36 as v36
    if not v36.ready(con):
        return ''
    return (f' AND NOT EXISTS(SELECT 1 FROM {v36.DRAFT} d WHERE d.page_id=p.id)'
            f' AND NOT EXISTS(SELECT 1 FROM {v36.TABLE} b WHERE b.page_id=p.id)')


def _scope(con, owner):
    import work_notebook_v37 as v37
    if v37.ready(con):
        return v37.pages_where(con, owner, '')
    return 'p.owner_id=?', [owner]


def tree_view(params, path=None):
    """Every active page of a notebook with its parent, in Section order. No HTML."""
    with nodes._reader(path) as con:
        _require(con)
        owner = params.get('id')
        nb._node(con, owner)
        where, args = _scope(con, owner)
        rows = [dict(r) for r in con.execute(
            'SELECT p.id,p.owner_id,p.section_id,p.title,p.position,p.revision,p.updated_at,'
            f't.parent_page_id AS parentId FROM work_note_pages p '
            'JOIN work_note_sections s ON s.id=p.section_id '
            f'LEFT JOIN {TREE} t ON t.page_id=p.id '
            'WHERE ' + where + ' AND p.archived_at IS NULL AND s.archived_at IS NULL' + _hidden_clause(con) +
            ' ORDER BY p.section_id,p.position,p.id LIMIT ?', (*args, MAX_TREE + 1))]
        truncated = len(rows) > MAX_TREE
        rows = rows[:MAX_TREE]
        ids = {r['id'] for r in rows}
        for row in rows:
            # A parent outside the visible set (e.g. other level filter) shows the page at top level.
            if row['parentId'] not in ids:
                row['parentId'] = None
        import work_notebook_v37 as v37
        if v37.ready(con):
            v37.owner_labels(con, rows, owner)
        return {'items': rows, 'total': len(rows), 'truncated': truncated}


def _excerpt(con, page):
    import work_notebook_v35 as v35
    doc = v35._doc_row(con, page['id']) if v35.ready(con) else None
    text = doc['markdown_text'] if doc else re.sub(r'<[^>]+>', ' ', page['html'] or '')
    text = _html.unescape(re.sub(r'[#>*_`|\[\]!-]+', ' ', text))
    return re.sub(r'\s+', ' ', text).strip()[:220]


def cards_view(params, path=None):
    """Top-level pages of a Section (or the sub-pages of ``parent``) with a short excerpt."""
    with nodes._reader(path) as con:
        _require(con)
        owner = params.get('id')
        nb._node(con, owner)
        parent = params.get('parent') or ''
        where, args = _scope(con, owner)
        if parent:
            where += f' AND t.parent_page_id=?'
            args = [*args, parent]
        else:
            section = params.get('section') or ''
            if isinstance(section, list):  # "section" is a multi-value API parameter
                section = section[0] if section else ''
            nb._section(con, owner, section)
            where += ' AND p.section_id=? AND (t.parent_page_id IS NULL OR NOT EXISTS('
            where += 'SELECT 1 FROM work_note_pages q WHERE q.id=t.parent_page_id AND q.archived_at IS NULL))'
            args = [*args, section]
        rows = con.execute(
            'SELECT p.* FROM work_note_pages p JOIN work_note_sections s ON s.id=p.section_id '
            f'LEFT JOIN {TREE} t ON t.page_id=p.id WHERE ' + where +
            ' AND p.archived_at IS NULL AND s.archived_at IS NULL' + _hidden_clause(con) +
            ' ORDER BY p.position,p.id LIMIT 200', args).fetchall()
        items = []
        for row in rows:
            children = con.execute(f'SELECT count(*) FROM {TREE} t JOIN work_note_pages c ON c.id=t.page_id '
                                   'WHERE t.parent_page_id=? AND c.archived_at IS NULL', (row['id'],)).fetchone()[0]
            items.append({'id': row['id'], 'owner_id': row['owner_id'], 'section_id': row['section_id'],
                          'title': row['title'], 'updated_at': row['updated_at'], 'revision': row['revision'],
                          'excerpt': _excerpt(con, row), 'childCount': children})
        import work_notebook_v37 as v37
        if v37.ready(con):
            v37.owner_labels(con, items, owner)
        return {'items': items, 'total': len(items)}


def backlinks_view(params, path=None):
    """Pages (and Journal entries) of the same L1 that link to a page or a Work item."""
    with nodes._reader(path) as con:
        _require(con)
        owner = params.get('id')
        _, root = nb._node(con, owner)
        page_id, node_id = params.get('page') or '', params.get('node') or ''
        if page_id:
            kind, target = 'page', page_id
        elif node_id:
            kind, target = 'node', node_id
        else:
            nb._err('Choose a page or an item')
        import work_notebook_v36 as v36
        event_join = (f' LEFT JOIN {v36.TABLE} b ON b.page_id=p.id LEFT JOIN work_note_events e ON e.id=b.event_id'
                      if v36.ready(con) else '')
        event_cols = ',e.id AS eventId,e.event_date AS eventDate' if v36.ready(con) else ''
        rows = con.execute(
            'SELECT p.id,p.title,p.owner_id,p.section_id,p.updated_at' + event_cols +
            f' FROM {REFS} r JOIN work_note_pages p ON p.id=r.page_id '
            'JOIN work_note_sections s ON s.id=p.section_id' + event_join +
            ' WHERE r.target_type=? AND r.target_id=? AND p.archived_at IS NULL AND s.archived_at IS NULL '
            'ORDER BY p.updated_at DESC LIMIT 60', (kind, target)).fetchall()
        index = nodes._Index(con)
        items = []
        for row in rows:
            try:
                chain = index.chain(row['owner_id'])
            except (KeyError, ValueError):
                continue
            if not chain or chain[0] != root:
                continue
            if v36.ready(con) and con.execute(f'SELECT 1 FROM {v36.DRAFT} WHERE page_id=?', (row['id'],)).fetchone():
                continue
            item = dict(row)
            item['ownerTitle'] = index.rows[row['owner_id']]['title']
            items.append(item)
        return {'items': items, 'total': len(items)}


# ---------------------------------------------------------------- actions
def nest_action(body, path=None):
    """``notebook-page-nest`` {pageId, parentPageId|null}."""
    with nodes._writer(path) as con:
        _require(con)
        page_id = body.get('pageId') or ''
        parent = body.get('parentPageId') or None
        if parent is not None and not isinstance(parent, str):
            nb._err('Invalid parent page')
        page = _plain_page(con, page_id)
        nb._node(con, page['owner_id'])
        section = con.execute('SELECT archived_at FROM work_note_sections WHERE id=?', (page['section_id'],)).fetchone()
        if section and section['archived_at']:
            nb._err('Restore the Section before changing its pages', 'notebook_section_archived', 409)
        changed = set_parent(con, page_id, parent)
        return {'changed': changed, 'pageId': page_id, 'parentPageId': parent}


# ---------------------------------------------------------------- migration
def migrate(path=None):
    """Create the tree/reference tables and index the links of every page. Back up first."""
    import work_notebook_v37 as v37
    with nodes._writer(path) as con:
        nb._require(con)
        if not v37.ready(con):
            nb._err('Notes V3.7 Project Notebook is required first', 'notebook_v37_required', 409)
        for sql in DDL:
            con.execute(sql)
        before = v37._content_digest(con)
        if not ready(con):
            con.execute('INSERT INTO work_meta(key,value,updated_at) VALUES(?,?,?)',
                        (META_KEY, '1', nb._stamp()))
        indexed = 0
        for row in con.execute('SELECT id,html FROM work_note_pages').fetchall():
            refresh_refs(con, row['id'], row['html'])
            indexed += 1
        if v37._content_digest(con) != before:
            nb._err('Page content changed during migration; rolled back', 'notebook_v39_content_changed', 409)
        refs = con.execute(f'SELECT count(*) FROM {REFS}').fetchone()[0]
        return {'ready': True, 'indexedPages': indexed, 'references': refs}


def rollback(path=None):
    """Remove the V3.10 side tables. Pages, ids and Revisions are untouched."""
    with nodes._writer(path) as con:
        nested = con.execute(f'SELECT count(*) FROM {TREE}').fetchone()[0] if ready(con) else 0
        for table in (TREE, REFS, AUDIT):
            con.execute(f'DROP TABLE IF EXISTS {table}')
        con.execute('DELETE FROM work_meta WHERE key=?', (META_KEY,))
        return {'rolledBack': True, 'subPagesFlattened': nested}


def main(argv=None):
    import argparse
    from pathlib import Path
    import work_backup
    parser = argparse.ArgumentParser(description='Notes V3.10 page tree + references migration')
    parser.add_argument('--db', type=Path, required=True)
    parser.add_argument('--verified-backup', type=Path, required=True)
    parser.add_argument('--rollback', action='store_true')
    args = parser.parse_args(argv)
    db, backup = args.db.expanduser().resolve(), args.verified_backup.expanduser().resolve()
    if db.name != 'work.sqlite3' or not db.is_file() or not backup.is_file() or \
            'KB_Site' in str(db) or 'KB_Site' in str(backup):
        parser.error('Refusing non-Work database/backup or missing verified inputs')
    verified = work_backup.verify(backup)
    if not verified['verified'] or not verified['workOnly']:
        parser.error('Work-only backup verification failed')
    print(json.dumps(rollback(path=db) if args.rollback else migrate(path=db), ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
