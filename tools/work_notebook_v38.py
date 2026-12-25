"""Notes V3.8: one auto Section per L2 Workstream/Campaign in the L1 Project Notebook.

* Each L2 container (workstream/campaign) is bound to at most one ordinary
  Section of its L1 (``work_note_v38_section_nodes``).
* Until a page exists the Section is *virtual*: ``notebook-sections`` returns
  ``auto:<nodeId>`` and nothing is stored. Writing or moving a page into it
  materializes the real Section, so no empty Sections pile up.
* New ordinary pages from an L2/L3 context default to that Section.
* The migration moves pages of L2/L3 owners out of the L1 General Section into
  their L2 Section (one new Revision each; ids, owners, content unchanged) and is
  reversible with ``rollback(run_id)``.
"""
from __future__ import annotations

import json
import uuid

import work_hub_nodes as nodes
import work_notebook as nb

META_KEY = 'notebook_v38_auto_sections_ready'
BIND = 'work_note_v38_section_nodes'
RUNS = 'work_note_v38_runs'
MOVES = 'work_note_v38_page_moves'
CONTAINERS = ('workstream', 'campaign')
PREFIX = 'auto:'
DDL = (
    f"""CREATE TABLE IF NOT EXISTS {BIND}(
 section_id TEXT PRIMARY KEY REFERENCES work_note_sections(id),
 node_id TEXT NOT NULL UNIQUE REFERENCES records(id), created_at TEXT NOT NULL)""",
    f"""CREATE TABLE IF NOT EXISTS {RUNS}(
 run_id TEXT PRIMARY KEY, occurred_at TEXT NOT NULL, moved INTEGER NOT NULL,
 created_sections_json TEXT NOT NULL, rolled_back_at TEXT)""",
    f"""CREATE TABLE IF NOT EXISTS {MOVES}(
 run_id TEXT NOT NULL, page_id TEXT NOT NULL REFERENCES work_note_pages(id),
 old_section_id TEXT NOT NULL, new_section_id TEXT NOT NULL,
 old_revision INTEGER NOT NULL, new_revision INTEGER NOT NULL, rolled_back_at TEXT,
 PRIMARY KEY(run_id,page_id))""",
)


def ready(con):
    try:
        return con.execute('SELECT 1 FROM work_meta WHERE key=?', (META_KEY,)).fetchone() is not None
    except Exception:  # noqa: BLE001
        return False


def status(path=None):
    with nodes._reader(path) as con:
        return {'ready': ready(con), 'version': 38}


def _has_table(con):
    return con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (BIND,)).fetchone() is not None


def container_of(con, owner, index=None):
    """The L2 Workstream/Campaign above (or equal to) ``owner``, if any."""
    index = index or nodes._Index(con)
    chain = index.chain(owner)
    if len(chain) >= 2 and index.rows[chain[1]]['kind'] in CONTAINERS:
        return chain[1]
    return None


def bound_section(con, node_id, active=True):
    if not _has_table(con):
        return None
    row = con.execute(f'SELECT s.* FROM {BIND} b JOIN work_note_sections s ON s.id=b.section_id '
                      'WHERE b.node_id=?' + (' AND s.archived_at IS NULL' if active else ''), (node_id,)).fetchone()
    return dict(row) if row else None


def bound_node(con, section_id):
    if not _has_table(con):
        return None
    row = con.execute(f'SELECT node_id FROM {BIND} WHERE section_id=?', (section_id,)).fetchone()
    return row['node_id'] if row else None


def materialize(con, node_id, created=None):
    """Real bound Section for an L2 container (write transactions only)."""
    for sql in DDL:
        con.execute(sql)
    found = bound_section(con, node_id, active=False)
    if found:
        if found['archived_at']:
            nb._err('The Section for this Workstream is archived; restore it first', 'notebook_section_archived', 409)
        return found
    row, root = nb._node(con, node_id)
    if row['kind'] not in CONTAINERS or row['id'] == root:
        nb._err('Only L2 Workstreams/Campaigns have automatic Sections', 'notebook_scope')
    section = nb._section_create(con, root, row['title'], None, migrating=True)
    con.execute(f'INSERT INTO {BIND} VALUES(?,?,?)', (section['id'], node_id, nb._stamp()))
    if created is not None:
        created.append(section['id'])
    return section


def resolve(con, section_id):
    """Turn ``auto:<nodeId>`` into a real Section id (writes); other ids pass through."""
    if isinstance(section_id, str) and section_id.startswith(PREFIX):
        return materialize(con, section_id[len(PREFIX):])['id']
    return section_id


def default_section(con, owner):
    """Where a new ordinary page goes when no Section is given."""
    container = container_of(con, owner)
    if container:
        return materialize(con, container)
    import work_notebook_v37 as v37
    return v37.general_section(con, nb._node(con, owner)[1])


def decorate(con, root, owner, sections, index=None):
    """Add auto metadata, virtual entries and tree order to a sections list (read path)."""
    index = index or nodes._Index(con)
    containers = [c for c in index.active_children(root) if index.rows[c]['kind'] in CONTAINERS]
    order = {c: i for i, c in enumerate(containers)}
    bound = {}
    if _has_table(con):
        bound = {r['section_id']: r['node_id'] for r in con.execute(f'SELECT section_id,node_id FROM {BIND}')}
    has_section = set()
    for section in sections:
        node = bound.get(section['id'])
        if node:
            section['autoFor'] = node
            has_section.add(node)
            if node in index.rows:
                section['title'] = index.rows[node]['title']
    for node in containers:
        if node in has_section or bound_section(con, node, active=False):
            continue
        sections.append({'id': PREFIX + node, 'owner_id': root, 'title': index.rows[node]['title'], 'role': None,
                         'position': 10_000 + order[node], 'pageCount': 0, 'virtual': True, 'autoFor': node,
                         'created_at': '', 'updated_at': '', 'archived_at': None})
    journal = [s for s in sections if s.get('role') == 'journal']
    free = [s for s in sections if s.get('role') != 'journal' and not s.get('autoFor')]
    auto = sorted((s for s in sections if s.get('autoFor')), key=lambda s: order.get(s['autoFor'], 10_000))
    return journal + free + auto


def _move(con, page, target, run_id, now):
    position = con.execute('SELECT coalesce(max(position),-1)+1 FROM work_note_pages WHERE section_id=?',
                           (target,)).fetchone()[0]
    revision = page['revision'] + 1
    con.execute('UPDATE work_note_pages SET section_id=?,position=?,revision=? WHERE id=?',
                (target, position, revision, page['id']))
    con.execute('INSERT INTO work_note_page_revisions VALUES(?,?,?,?,?,?,?)',
                (page['id'], revision, page['title'], page['html'], 'migration', 'notebook-v38-auto-section', now))
    import work_notebook_v35 as v35
    if v35.ready(con) and v35._doc_row(con, page['id']):
        con.execute('UPDATE work_note_v35_docs SET source_revision=? WHERE page_id=?', (revision, page['id']))
        doc = v35._doc_row(con, page['id'])
        con.execute('INSERT INTO work_note_v35_history VALUES(?,?,?,?,?)',
                    (page['id'], revision, doc['json_text'], doc['markdown_text'], doc['html_text']))
        con.execute('INSERT INTO work_note_v35_index_outbox VALUES(?,?,?,?) ON CONFLICT(page_id) DO UPDATE SET '
                    'revision=excluded.revision,status=excluded.status,updated_at=excluded.updated_at',
                    (page['id'], revision, 'pending', now))
    con.execute(f'INSERT INTO {MOVES} VALUES(?,?,?,?,?,?,NULL)',
                (run_id, page['id'], page['section_id'], target, page['revision'], revision))


def migrate(path=None):
    """Move L2/L3 pages out of each L1 General into their L2 Section. Back up first."""
    import work_notebook_v37 as v37
    with nodes._writer(path) as con:
        nb._require(con)
        if not v37.ready(con):
            nb._err('Notes V3.7 Project Notebook is required first', 'notebook_v37_required', 409)
        for sql in DDL:
            con.execute(sql)
        before = v37._content_digest(con)
        index = nodes._Index(con)
        run_id = 'v38_' + uuid.uuid4().hex
        now = nb._stamp()
        created, moved = [], 0
        rows = con.execute("SELECT p.* FROM work_note_pages p JOIN work_note_sections s ON s.id=p.section_id "
                           "WHERE s.role='general' ORDER BY p.position,p.id").fetchall()
        for page in rows:
            if v37._body_or_draft(con, page['id']):
                continue
            container = container_of(con, page['owner_id'], index)
            if not container or index.rows[container]['archived_at'] or index.rows[container]['deleted_at']:
                continue
            target = materialize(con, container, created)
            _move(con, page, target['id'], run_id, now)
            moved += 1
        if v37._content_digest(con) != before:
            nb._err('Page content changed during migration; rolled back', 'notebook_v38_content_changed', 409)
        if con.execute('PRAGMA foreign_key_check').fetchone() or \
                con.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            nb._err('Migration integrity failed', 'notebook_v38_integrity', 409)
        con.execute(f'INSERT INTO {RUNS} VALUES(?,?,?,?,NULL)', (run_id, now, moved, json.dumps(created)))
        con.execute('INSERT INTO work_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET '
                    'value=excluded.value,updated_at=excluded.updated_at', (META_KEY, run_id, now))
        return {'ready': True, 'runId': run_id, 'movedPages': moved, 'createdSections': len(created)}


def rollback(run_id, path=None):
    with nodes._writer(path) as con:
        run = con.execute(f'SELECT * FROM {RUNS} WHERE run_id=?', (run_id,)).fetchone()
        if not run or run['rolled_back_at']:
            nb._err('Unknown or already rolled back run', 'notebook_v38_rollback_invalid', 409)
        now = nb._stamp()
        restored, kept = 0, []
        for move in con.execute(f'SELECT * FROM {MOVES} WHERE run_id=? AND rolled_back_at IS NULL', (run_id,)).fetchall():
            page = con.execute('SELECT * FROM work_note_pages WHERE id=?', (move['page_id'],)).fetchone()
            if page is None or page['section_id'] != move['new_section_id']:
                kept.append(move['page_id'])
                continue
            revision = page['revision'] + 1
            position = con.execute('SELECT coalesce(max(position),-1)+1 FROM work_note_pages WHERE section_id=?',
                                   (move['old_section_id'],)).fetchone()[0]
            con.execute('UPDATE work_note_pages SET section_id=?,position=?,revision=? WHERE id=?',
                        (move['old_section_id'], position, revision, page['id']))
            con.execute('INSERT INTO work_note_page_revisions VALUES(?,?,?,?,?,?,?)',
                        (page['id'], revision, page['title'], page['html'], 'migration', 'notebook-v38-rollback', now))
            import work_notebook_v35 as v35
            if v35.ready(con) and v35._doc_row(con, page['id']):
                con.execute('UPDATE work_note_v35_docs SET source_revision=? WHERE page_id=?', (revision, page['id']))
                doc = v35._doc_row(con, page['id'])
                con.execute('INSERT INTO work_note_v35_history VALUES(?,?,?,?,?)',
                            (page['id'], revision, doc['json_text'], doc['markdown_text'], doc['html_text']))
            con.execute(f'UPDATE {MOVES} SET rolled_back_at=? WHERE run_id=? AND page_id=?', (now, run_id, page['id']))
            restored += 1
        for section_id in json.loads(run['created_sections_json']):
            if not con.execute('SELECT 1 FROM work_note_pages WHERE section_id=? LIMIT 1', (section_id,)).fetchone():
                con.execute(f'DELETE FROM {BIND} WHERE section_id=?', (section_id,))
                con.execute('UPDATE work_note_sections SET archived_at=?,updated_at=? WHERE id=?', (now, now, section_id))
        con.execute(f'UPDATE {RUNS} SET rolled_back_at=? WHERE run_id=?', (now, run_id))
        con.execute('DELETE FROM work_meta WHERE key=?', (META_KEY,))
        return {'rolledBack': True, 'restoredPages': restored, 'keptPages': kept}


def rebind_after_move(con, node_id):
    """An L2 moved to another L1: its old bound Section stays behind as a normal Section."""
    if not ready(con) or not _has_table(con):
        return
    row = con.execute(f'SELECT b.section_id,s.owner_id FROM {BIND} b JOIN work_note_sections s ON s.id=b.section_id '
                      'WHERE b.node_id=?', (node_id,)).fetchone()
    if row and row['owner_id'] != nodes._Index(con).top(node_id):
        con.execute(f'DELETE FROM {BIND} WHERE section_id=?', (row['section_id'],))


def main(argv=None):
    import argparse
    from pathlib import Path
    import work_backup
    parser = argparse.ArgumentParser(description='Notes V3.8 auto L2 Sections migration')
    parser.add_argument('--db', type=Path, required=True)
    parser.add_argument('--verified-backup', type=Path, required=True)
    parser.add_argument('--rollback', metavar='RUN_ID')
    args = parser.parse_args(argv)
    db, backup = args.db.expanduser().resolve(), args.verified_backup.expanduser().resolve()
    if db.name != 'work.sqlite3' or not db.is_file() or not backup.is_file() or \
            'KB_Site' in str(db) or 'KB_Site' in str(backup):
        parser.error('Refusing non-Work database/backup or missing verified inputs')
    verified = work_backup.verify(backup)
    if not verified['verified'] or not verified['workOnly']:
        parser.error('Work-only backup verification failed')
    print(json.dumps(rollback(args.rollback, path=db) if args.rollback else migrate(path=db), ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
