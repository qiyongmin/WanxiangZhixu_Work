"""Notes V3.7 Project Notebook: one shared Section set per L1 project.

Ordinary Sections belong to the L1 root. Every Page keeps its original
``owner_id`` (the L1/L2/L3 level it was written for), so each level shows the
same Notebook automatically filtered to its own subtree. Journal Sections and
Event bodies stay owned per level; the unified V3.6 Timeline already scopes them.

The migration is explicit, additive and reversible: Page IDs, owners, titles,
HTML and history stay unchanged; each moved Page gets one new Revision row and
an entry in ``work_note_v37_page_moves``; emptied per-level Sections are
soft-archived with their original role recorded for rollback.
"""
from __future__ import annotations

import hashlib
import json
import uuid

import work_hub_nodes as nodes
import work_notebook as nb

META_KEY = 'notebook_v37_project_ready'
MOVES = 'work_note_v37_page_moves'
ARCHIVED = 'work_note_v37_section_archive'
RUNS = 'work_note_v37_runs'
DDL = (
    f"""CREATE TABLE IF NOT EXISTS {MOVES}(
 run_id TEXT NOT NULL, page_id TEXT NOT NULL REFERENCES work_note_pages(id),
 owner_id TEXT NOT NULL, old_section_id TEXT NOT NULL, new_section_id TEXT NOT NULL,
 old_revision INTEGER NOT NULL, new_revision INTEGER NOT NULL, source TEXT NOT NULL,
 moved_at TEXT NOT NULL, rolled_back_at TEXT, PRIMARY KEY(run_id,page_id))""",
    f"""CREATE TABLE IF NOT EXISTS {ARCHIVED}(
 run_id TEXT NOT NULL, section_id TEXT NOT NULL REFERENCES work_note_sections(id),
 owner_id TEXT NOT NULL, old_title TEXT NOT NULL, old_role TEXT, old_updated_at TEXT NOT NULL,
 archived_at TEXT NOT NULL, rolled_back_at TEXT, PRIMARY KEY(run_id,section_id))""",
    f"""CREATE TABLE IF NOT EXISTS {RUNS}(
 run_id TEXT PRIMARY KEY, occurred_at TEXT NOT NULL, moved INTEGER NOT NULL,
 archived INTEGER NOT NULL, created_sections_json TEXT NOT NULL, content_digest TEXT NOT NULL,
 rolled_back_at TEXT)""",
)


def ready(con):
    try:
        return con.execute('SELECT 1 FROM work_meta WHERE key=?', (META_KEY,)).fetchone() is not None
    except Exception:  # noqa: BLE001 - work_meta missing on very old databases
        return False


def status(path=None):
    with nodes._reader(path) as con:
        return {'ready': ready(con), 'version': 37}


def root_of(con, owner):
    """L1 root of a notebook owner (validated through the normal notebook rules)."""
    return nb._node(con, owner)[1]


def scope_ids(con, owner, index=None):
    """The owner plus its active descendants: what a level's Notebook shows."""
    index = index or nodes._Index(con)
    return [owner, *index.descendants(owner)]


def _body_or_draft(con, page_id):
    import work_notebook_v36 as v36
    return bool(v36.ready(con) and (
        con.execute(f'SELECT 1 FROM {v36.TABLE} WHERE page_id=?', (page_id,)).fetchone()
        or con.execute(f'SELECT 1 FROM {v36.DRAFT} WHERE page_id=?', (page_id,)).fetchone()))


def general_section(con, root):
    """Active shared General Section of the L1 root, created on demand."""
    row = con.execute("SELECT * FROM work_note_sections WHERE owner_id=? AND role='general' "
                      "AND archived_at IS NULL", (root,)).fetchone()
    if row:
        return dict(row)
    row = con.execute("SELECT * FROM work_note_sections WHERE owner_id=? AND archived_at IS NULL "
                      "AND (role IS NULL OR role!='journal') AND lower(trim(title))='general' "
                      "ORDER BY position,id LIMIT 1", (root,)).fetchone()
    if row:
        return dict(row)
    taken = con.execute("SELECT 1 FROM work_note_sections WHERE owner_id=? AND role='general'",
                        (root,)).fetchone()
    return nb._section_create(con, root, 'General', None if taken else 'general', migrating=True)


def _target_section(con, root, source, created):
    """Shared L1 Section for a Page: General stays General, other titles merge by name."""
    existing = {r[0] for r in con.execute('SELECT id FROM work_note_sections WHERE owner_id=?', (root,))}
    import work_notebook_v38 as v38
    node = v38.bound_node(con, source.get('id')) if source.get('id') else None
    if node:
        # An L2's automatic Section follows the L2 into its new project.
        con.execute(f'DELETE FROM {v38.BIND} WHERE section_id=?', (source['id'],))
        target = v38.materialize(con, node)
        if target['id'] not in existing:
            created.append(target['id'])
        return target
    if source['role'] == 'general':
        target = general_section(con, root)
    else:
        row = con.execute("SELECT * FROM work_note_sections WHERE owner_id=? AND archived_at IS NULL "
                          "AND (role IS NULL OR role!='journal') AND lower(trim(title))=lower(trim(?)) "
                          "ORDER BY position,id LIMIT 1", (root, source['title'])).fetchone()
        target = dict(row) if row else nb._section_create(con, root, source['title'], None, migrating=True)
    if target['id'] not in existing:
        created.append(target['id'])
    return target


def _move_page(con, page, target_id, run_id, source, now):
    """Move one Page between Sections: new Revision, same title/HTML/owner."""
    position = con.execute('SELECT coalesce(max(position),-1)+1 FROM work_note_pages WHERE section_id=?',
                           (target_id,)).fetchone()[0]
    revision = page['revision'] + 1
    # updated_at stays: the content did not change and lists sort by it.
    con.execute('UPDATE work_note_pages SET section_id=?,position=?,revision=? WHERE id=?',
                (target_id, position, revision, page['id']))
    con.execute('INSERT INTO work_note_page_revisions VALUES(?,?,?,?,?,?,?)',
                (page['id'], revision, page['title'], page['html'], 'migration', source, now))
    import work_notebook_v35 as v35
    if v35.ready(con) and v35._doc_row(con, page['id']):
        con.execute('UPDATE work_note_v35_docs SET source_revision=? WHERE page_id=?', (revision, page['id']))
        doc = v35._doc_row(con, page['id'])
        con.execute('INSERT INTO work_note_v35_history VALUES(?,?,?,?,?)',
                    (page['id'], revision, doc['json_text'], doc['markdown_text'], doc['html_text']))
        con.execute('INSERT INTO work_note_v35_index_outbox VALUES(?,?,?,?) ON CONFLICT(page_id) DO UPDATE SET '
                    'revision=excluded.revision,status=excluded.status,updated_at=excluded.updated_at',
                    (page['id'], revision, 'pending', now))
    con.execute(f'INSERT INTO {MOVES} VALUES(?,?,?,?,?,?,?,?,?,NULL)',
                (run_id, page['id'], page['owner_id'], page['section_id'], target_id,
                 page['revision'], revision, source, now))


def _pages_outside_root(con, index, owners=None):
    """Ordinary Pages whose Section is not owned by the Page owner's L1 root."""
    rows = con.execute(
        "SELECT p.*,s.owner_id AS s_owner,s.role AS s_role,s.title AS s_title,s.archived_at AS s_archived "
        "FROM work_note_pages p JOIN work_note_sections s ON s.id=p.section_id "
        "WHERE (s.role IS NULL OR s.role!='journal') ORDER BY p.owner_id,s.position,p.position,p.id").fetchall()
    found, skipped = [], []
    for row in rows:
        if owners is not None and row['owner_id'] not in owners:
            continue
        if _body_or_draft(con, row['id']):
            continue
        root = index.top(row['owner_id'])
        if root is None or row['s_owner'] == root:
            continue
        if row['s_archived']:
            skipped.append({'pageId': row['id'], 'reason': 'section_archived'})
            continue
        found.append((row, root))
    return found, skipped


def _content_digest(con):
    rows = con.execute('SELECT id,owner_id,title,html,legacy_id,created_at,archived_at '
                       'FROM work_note_pages ORDER BY id').fetchall()
    return hashlib.sha256(json.dumps([tuple(r) for r in rows], ensure_ascii=False).encode()).hexdigest()


def migrate(path=None):
    """One transaction. Caller MUST create and verify a Work-only backup first."""
    import work_notebook_v36 as v36
    with nodes._writer(path) as con:
        nb._require(con)
        if not v36.ready(con):
            nb._err('Notes V3.6 is required before the Project Notebook', 'notebook_v36_migration_required', 409)
        for sql in DDL:
            con.execute(sql)
        before_digest = _content_digest(con)
        before_count = con.execute('SELECT count(*) FROM work_note_pages').fetchone()[0]
        index = nodes._Index(con)
        run_id = 'v37_' + uuid.uuid4().hex
        now = nb._stamp()
        created, moved = [], 0
        candidates, skipped = _pages_outside_root(con, index)
        for row, root in candidates:
            source = {'role': row['s_role'], 'title': row['s_title']}
            target = _target_section(con, root, source, created)
            _move_page(con, row, target['id'], run_id, 'notebook-v37-project-move', now)
            moved += 1
        archived = 0
        for section in con.execute("SELECT s.* FROM work_note_sections s WHERE s.archived_at IS NULL "
                                   "AND (s.role IS NULL OR s.role!='journal')").fetchall():
            root = index.top(section['owner_id'])
            if root is None or root == section['owner_id']:
                continue
            if con.execute('SELECT 1 FROM work_note_pages WHERE section_id=? LIMIT 1', (section['id'],)).fetchone():
                continue
            con.execute(f'INSERT INTO {ARCHIVED} VALUES(?,?,?,?,?,?,?,NULL)',
                        (run_id, section['id'], section['owner_id'], section['title'], section['role'],
                         section['updated_at'], now))
            # role=NULL keeps UNIQUE(owner_id,role) free, as notebook-section-delete does.
            con.execute('UPDATE work_note_sections SET archived_at=?,role=NULL,updated_at=? WHERE id=?',
                        (now, now, section['id']))
            archived += 1
        remaining, _ = _pages_outside_root(con, nodes._Index(con))
        if remaining:
            nb._err('Some Pages are still outside their project Sections', 'notebook_v37_incomplete', 409)
        if _content_digest(con) != before_digest or con.execute(
                'SELECT count(*) FROM work_note_pages').fetchone()[0] != before_count:
            nb._err('Page content changed during migration; rolled back', 'notebook_v37_content_changed', 409)
        if con.execute('PRAGMA foreign_key_check').fetchone() or \
                con.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            nb._err('Migration integrity failed', 'notebook_v37_integrity', 409)
        con.execute(f'INSERT INTO {RUNS} VALUES(?,?,?,?,?,?,NULL)',
                    (run_id, now, moved, archived, json.dumps(created), before_digest))
        con.execute('INSERT INTO work_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET '
                    'value=excluded.value,updated_at=excluded.updated_at', (META_KEY, run_id, now))
        return {'ready': True, 'runId': run_id, 'movedPages': moved, 'archivedSections': archived,
                'createdSections': len(created), 'skipped': skipped}


def rollback(run_id, path=None):
    """Undo one run: Pages go back to their original Section with a new Revision."""
    with nodes._writer(path) as con:
        run = con.execute(f'SELECT * FROM {RUNS} WHERE run_id=?', (run_id,)).fetchone()
        if not run or run['rolled_back_at']:
            nb._err('Unknown or already rolled back Project Notebook run', 'notebook_v37_rollback_invalid', 409)
        now = nb._stamp()
        for entry in con.execute(f'SELECT * FROM {ARCHIVED} WHERE run_id=? AND rolled_back_at IS NULL',
                                 (run_id,)).fetchall():
            role = entry['old_role']
            if role and con.execute('SELECT 1 FROM work_note_sections WHERE owner_id=? AND role=? AND id!=?',
                                    (entry['owner_id'], role, entry['section_id'])).fetchone():
                role = None
            con.execute('UPDATE work_note_sections SET archived_at=NULL,role=?,updated_at=? WHERE id=?',
                        (role, now, entry['section_id']))
            con.execute(f'UPDATE {ARCHIVED} SET rolled_back_at=? WHERE run_id=? AND section_id=?',
                        (now, run_id, entry['section_id']))
        restored, kept = 0, []
        for move in con.execute(f'SELECT * FROM {MOVES} WHERE run_id=? AND rolled_back_at IS NULL',
                                (run_id,)).fetchall():
            page = con.execute('SELECT * FROM work_note_pages WHERE id=?', (move['page_id'],)).fetchone()
            if page is None or page['section_id'] != move['new_section_id']:
                kept.append(move['page_id'])  # moved again by the user: leave the newer choice alone
                continue
            position = con.execute('SELECT coalesce(max(position),-1)+1 FROM work_note_pages WHERE section_id=?',
                                   (move['old_section_id'],)).fetchone()[0]
            revision = page['revision'] + 1
            con.execute('UPDATE work_note_pages SET section_id=?,position=?,revision=? WHERE id=?',
                        (move['old_section_id'], position, revision, page['id']))
            con.execute('INSERT INTO work_note_page_revisions VALUES(?,?,?,?,?,?,?)',
                        (page['id'], revision, page['title'], page['html'], 'migration',
                         'notebook-v37-rollback', now))
            import work_notebook_v35 as v35
            if v35.ready(con) and v35._doc_row(con, page['id']):
                con.execute('UPDATE work_note_v35_docs SET source_revision=? WHERE page_id=?', (revision, page['id']))
                doc = v35._doc_row(con, page['id'])
                con.execute('INSERT INTO work_note_v35_history VALUES(?,?,?,?,?)',
                            (page['id'], revision, doc['json_text'], doc['markdown_text'], doc['html_text']))
            con.execute(f'UPDATE {MOVES} SET rolled_back_at=? WHERE run_id=? AND page_id=?',
                        (now, run_id, page['id']))
            restored += 1
        for section_id in json.loads(run['created_sections_json']):
            if not con.execute('SELECT 1 FROM work_note_pages WHERE section_id=? LIMIT 1', (section_id,)).fetchone():
                con.execute('UPDATE work_note_sections SET archived_at=?,role=NULL,updated_at=? WHERE id=?',
                            (now, now, section_id))
        con.execute(f'UPDATE {RUNS} SET rolled_back_at=? WHERE run_id=?', (now, run_id))
        con.execute('DELETE FROM work_meta WHERE key=?', (META_KEY,))
        return {'rolledBack': True, 'restoredPages': restored, 'keptPages': kept}


def rehome_subtree(con, node_id):
    """After a node moves to another L1, bring its ordinary Pages into the new project's Sections."""
    if not ready(con):
        return 0
    index = nodes._Index(con)
    owners = {node_id}
    stack = [node_id]
    while stack:  # include archived descendants: their Pages must follow the subtree too
        current = stack.pop()
        for child in index.children.get(current, ()):
            if child not in owners:
                owners.add(child)
                stack.append(child)
    candidates, _ = _pages_outside_root(con, index, owners)
    if not candidates:
        return 0
    for sql in DDL:
        con.execute(sql)
    run_id = 'v37_rehome_' + uuid.uuid4().hex
    now = nb._stamp()
    created = []
    for row, root in candidates:
        target = _target_section(con, root, {'role': row['s_role'], 'title': row['s_title'], 'id': row['section_id']}, created)
        _move_page(con, row, target['id'], run_id, 'notebook-v37-rehome', now)
    con.execute(f'INSERT INTO {RUNS} VALUES(?,?,?,?,?,?,NULL)',
                (run_id, now, len(candidates), 0, json.dumps(created), _content_digest(con)))
    return len(candidates)


# ---- read views used by the V3.4 dispatchers once the Project Notebook is ready ----

def sections_view(con, owner, archived):
    _, root = nb._node(con, owner)
    index = nodes._Index(con)
    scope = scope_ids(con, owner, index)
    placeholders = ','.join('?' for _ in scope)
    lifecycle = 'IS NOT NULL' if archived else 'IS NULL'
    journal = [dict(r) for r in con.execute(
        "SELECT * FROM work_note_sections WHERE owner_id=? AND role='journal' AND archived_at " + lifecycle,
        (owner,))]
    shared = [dict(r) for r in con.execute(
        "SELECT * FROM work_note_sections WHERE owner_id=? AND (role IS NULL OR role!='journal') "
        "AND archived_at " + lifecycle + " ORDER BY position,id", (root,))]
    counts = {r['section_id']: r['count'] for r in con.execute(
        "SELECT section_id,count(*) AS count FROM work_note_pages WHERE archived_at IS NULL AND owner_id IN (" +
        placeholders + ") GROUP BY section_id", scope)}
    for section in journal + shared:
        section['pageCount'] = counts.get(section['id'], 0)
    manageable = owner == root
    import work_notebook_v38 as v38
    auto = v38.ready(con) and not archived
    if auto:
        shared = v38.decorate(con, root, owner, shared, index)
    container = v38.container_of(con, owner, index) if auto else None
    # Lower levels only show Sections that hold their Pages, plus their default place to write:
    # the L2's automatic Section (V3.8) or General.
    visible = shared if manageable or archived else [
        s for s in shared if s['pageCount'] or (s.get('autoFor') == container if container else
                                               (s['role'] == 'general' or s['title'].strip().lower() == 'general'))]
    targets = [{'id': s['id'], 'title': s['title']} for s in shared] if not archived else []
    if archived and not manageable:
        visible = []
    return {'sections': journal + visible, 'moveTargets': targets,
            'project': {'rootId': root, 'manageable': manageable}}


def pages_where(con, owner, source=''):
    """SQL fragment + args replacing ``p.owner_id=?`` with the level's subtree.

    ``source='self'`` keeps only Pages written at this level; a node id inside the
    subtree narrows to that node and its own sub-levels.
    """
    scope = scope_ids(con, owner)
    if source == 'self':
        scope = [owner]
    elif source:
        if source not in scope:
            nb._err('Pages filter is outside this Notebook', 'notebook_scope')
        scope = scope_ids(con, source)
    return 'p.owner_id IN (' + ','.join('?' for _ in scope) + ')', scope


def page_sources(con, owner, section):
    """Per-owner active Page counts in one Section, in tree order (for the level filter)."""
    index = nodes._Index(con)
    scope = scope_ids(con, owner, index)
    placeholders = ','.join('?' for _ in scope)
    counts = {r['owner_id']: r['n'] for r in con.execute(
        'SELECT owner_id,count(*) AS n FROM work_note_pages WHERE archived_at IS NULL AND section_id=? '
        'AND owner_id IN (' + placeholders + ') GROUP BY owner_id', (section, *scope))}
    return [{'nodeId': n, 'title': index.rows[n]['title'], 'level': len(index.chain(n)), 'count': counts[n]}
            for n in scope if counts.get(n)]


def owner_labels(con, rows, owner):
    index = nodes._Index(con)
    for row in rows:
        if row['owner_id'] != owner and row['owner_id'] in index.rows:
            row['ownerTitle'] = index.rows[row['owner_id']]['title']
            row['ownerDepth'] = len(index.chain(row['owner_id']))
    return rows


def page_visible(con, owner, page_owner):
    return page_owner == owner or page_owner in scope_ids(con, owner)


def main(argv=None):
    """Explicit operator migration/rollback on the Work DB after a verified Work-only backup."""
    import argparse
    from pathlib import Path
    import work_backup
    parser = argparse.ArgumentParser(description='Notes V3.7 Project Notebook migration')
    parser.add_argument('--db', type=Path, required=True)
    parser.add_argument('--verified-backup', type=Path, required=True)
    parser.add_argument('--rollback', metavar='RUN_ID')
    args = parser.parse_args(argv)
    db = args.db.expanduser().resolve()
    backup = args.verified_backup.expanduser().resolve()
    if db.name != 'work.sqlite3' or not db.is_file() or not backup.is_file() or \
            'KB_Site' in str(db) or 'KB_Site' in str(backup):
        parser.error('Refusing non-Work database/backup or missing verified inputs')
    verified = work_backup.verify(backup)
    if not verified['verified'] or not verified['workOnly']:
        parser.error('Work-only backup verification failed')
    result = rollback(args.rollback, path=db) if args.rollback else migrate(path=db)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
