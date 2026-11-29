"""Create a rich fictional workspace in a NEW, separate checkout.

No existing data root is imported, overwritten, or modified. The destination
is published by a single directory rename only after seeding succeeds.
"""
from __future__ import annotations

import argparse
from datetime import date, timedelta
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PROJECTS = (
    ("Website Redesign", "initiative", ("Research & Planning", "Visual Design", "Development", "Launch Preparation")),
    ("Home Organization", "initiative", ("Documents", "Room improvement")),
    ("Learning Python", "knowledge_collection", ("Foundations", "Practice")),
    ("Reading Notes", "knowledge_collection", ("Book summaries",)),
    ("AI Experiments", "knowledge_collection", ("Prompt library", "Experiments")),
    ("Weekly Review", "initiative", ("Plan the week",)),
    ("Travel Planning", "initiative", ("Research", "Itinerary")),
)
TASKS = (
    ("Write project goals", "Review reference designs", "Summarize research"),
    ("Choose a color palette", "Design the dashboard", "Review typography"),
    ("Build the navigation", "Test responsive layouts", "Review accessibility"),
    ("Prepare launch checklist", "Write release notes", "Review final changes"),
)
STATUSES = ("Planned", "In Progress", "Waiting", "Blocked", "Done")


def isolated_env():
    # Ignore all inherited application paths, startup profiles and Python paths.
    return {k: v for k, v in os.environ.items()
            if not k.startswith("KB_") and k not in ("PYTHONPATH", "PYTHONHOME")}


def create_showcase(destination: Path):
    from work_github_export import export_review_copy
    destination = destination.expanduser().resolve()
    if destination.exists() or not destination.parent.is_dir():
        raise ValueError("Choose a new directory under an existing parent")
    if destination.is_relative_to(ROOT) or ROOT.is_relative_to(destination):
        raise ValueError("Demo destination must be separate from this checkout")
    with tempfile.TemporaryDirectory(prefix=".kbw-showcase-", dir=destination.parent) as tmp:
        stage = Path(tmp) / "workspace"
        export_review_copy(stage)
        env = isolated_env()
        def run(*args):
            return subprocess.check_output([sys.executable, *args], cwd=stage, env=env, text=True)
        run("tools/work_init.py")
        result = json.loads(run("tools/work_demo_showcase.py", "--seed-new-copy"))
        # Rename an owned, fully populated directory only into a new destination.
        if destination.exists():
            raise FileExistsError("Demo destination already exists")
        stage.rename(destination)
        return result


def seed_new_copy():
    import work_hub_nodes as nodes
    import work_hub_store as store
    import work_notebook as notebook
    import work_notebook_v36 as journal
    import file_hub
    import work_resources
    from work_demo import install_demo
    db = ROOT / "content/work-hub/work.sqlite3"
    # This internal entry point requires a source-only copy, not a Git checkout.
    # Explicit roots and a clean environment prevent an inherited data redirect.
    if (ROOT / ".git").exists() or any(k.startswith("KB_") for k in os.environ):
        raise ValueError("Showcase seed requires a new isolated source-only copy")
    if file_hub.LIBRARY != ROOT / "library" or work_resources.data_root() != ROOT:
        raise ValueError("Unexpected local data root")
    registry = ROOT / ".agents/skills/registry.json"
    for folder in (ROOT / "content/ai-resources", ROOT / ".agents"):
        if folder.is_symlink():
            raise ValueError("Unexpected resource directory")
        for p in folder.rglob("*"):
            if p.is_symlink() or (p.is_file() and p != registry):
                raise ValueError("Existing resources prevent demo seeding")
    if registry.is_file() and json.loads(registry.read_text(encoding="utf-8")).get("skills") != []:
        raise ValueError("Existing Skills prevent demo seeding")
    basic = install_demo(ROOT)
    import work_hub_sections as sections
    import work_notebook_v35 as structured
    for sid, title in ((sections.SEC_INITIATIVES,'Daily Planning'),(sections.SEC_TEAM,'Personal Topics'),
                       (sections.SEC_KNOWLEDGE,'Learning & Knowledge'),(sections.SEC_PROJECTS,'Personal Projects')):
        sections.section_rename({'id':sid,'title':title},path=db)
    today = date.today()
    root_ids = []
    first_page = first_event = None
    task_count = 2
    notes = events = materials = shortcuts = 0

    def add(kind, title, parent=None, **extra):
        payload = {"kind": kind, "title": title, **extra}
        if parent:
            payload["parentId"] = parent
        return nodes.node_create(payload, path=db)["node"]

    def update(node, **changes):
        return nodes.node_update({"id": node["id"], "baseRevision": node["revision"],
                                  "changes": changes}, path=db)["node"]

    for i, (title, kind, streams) in enumerate(PROJECTS):
        root = add(kind, title, **({"sectionId": "sec-projects"} if kind == "initiative" else {}))
        root = update(root, description=f"Fictional personal project: {title}. Keep plans, actions and reference material together.")
        root_ids.append(root["id"])
        root = update(root, resourceLinks=[{"id": "shortcut-"+format(i+1, "032x"), "kind": "link",
                                             "title": "Sample reference", "target": "https://example.com/reference"}])
        shortcuts += 1
        project_tasks = []
        for j, stream in enumerate(streams):
            child = add("workstream", stream, root["id"])
            titles = TASKS[j] if i == 0 else (f"Plan {stream.lower()}", f"Complete {stream.lower()}")
            for k, label in enumerate(titles):
                status = STATUSES[(i+j+k) % len(STATUSES)]
                task = add("task", label, child["id"], priority=("High", "Medium", "Low")[k % 3],
                           dueDate=(today+timedelta(days=(i+j+k)%9-3)).isoformat())
                if status != "Planned":
                    task = update(task, status=status)
                project_tasks.append(task["id"])
                task_count += 1
        pages = []
        for j, name in enumerate(("Project brief", "Ideas & decisions")):
            def paragraph(value):
                return {"type":"paragraph","content":[{"type":"text","text":value}]}
            def heading(value,level=2):
                return {"type":"heading","attrs":{"level":level},"content":[{"type":"text","text":value}]}
            document = {"type":"doc","content":[heading(title,1),
                paragraph("Fictional personal project · organized around clear next actions."),
                heading("Objectives"),
                {"type":"bulletList","content":[{"type":"listItem","content":[paragraph(v)]} for v in
                    ("Keep next actions visible.","Collect useful references in one place.","Record decisions and lessons as the project evolves.")]},
                heading("Project approach"),paragraph("Start with a small plan, review the first draft, and use the Journal to capture progress."),
                heading("Next review"),paragraph("Review the plan, update priorities and link relevant materials before the next checkpoint.")]}
            page = notebook.page_action({"action":"notebook-page-create", "id":root["id"],
                                          "title":name, "html":""}, path=db)["page"]
            page = structured.document_save({"pageId":page["id"],"baseRevision":page["revision"],
                                              "title":name,"json":document},path=db)["page"]
            pages.append(page["id"])
            notes += 1
            if first_page is None:
                first_page = page["id"]
        for j, name in enumerate(("Planning review", "Progress checkpoint")):
            draft = journal.draft_create({"id":root["id"]},db)["page"]
            event = journal.event_save({"pageId":draft["id"],"bodyBaseRevision":draft["revision"],
                "kind":"milestone", "title":name, "eventDate":(today+timedelta(days=j-2)).isoformat(),
                "json":{"type":"doc","content":[heading("What changed"),paragraph("Reviewed the latest project plan and clarified the next actions."),
                    heading("Decisions"),paragraph("Keep the scope small and use the linked project brief as the reference."),
                    heading("Follow-up"),paragraph("Update the task status and collect the supporting materials before the next review.")]},
                "referencePageIds":[pages[j]],"relatedTaskIds":project_tasks[:1]}, db)["event"]
            if first_event is None:
                first_event = event["id"]
            events += 1
        # The link is a reserved example domain, never opened by the demo.
        root_record = store.get_record(root["id"],path=db)
        nodes.material_add({"id":root["id"],"baseRevision":root_record["revision"],
                            "type":"link","title":"Sample reading list",
                            "url":"https://example.com/reading-list"},path=db)
        materials += 1
    file_hub._init()
    file_hub.folder_create("Projects/Showcase")
    for name, body in (("Design brief.md", "# Design brief\nFictional project goals and scope.\n"),
                       ("Launch checklist.txt", "Review layout\nCheck links\nPrepare notes\n"),
                       ("Milestones.csv", "Milestone,Status\nPlan,Done\nBuild,In Progress\n")):
        file = file_hub.upload("Projects/Showcase", name, body.encode("utf-8"))
        file_hub.link(file["id"], "initiative", root_ids[0], "reference")
        materials += 1
    for kind, names in (("skill", ("Weekly review", "Outline a document", "Summarize a reading")),
                        ("prompt", ("Reflection questions", "Plan a project")),
                        ("mcp", ("Example configuration",)),
                        ("agent", ("Reading companion", "Planning assistant"))):
        for name in names:
            work_resources.create_draft({"type":kind, "name":name,
                "description":"Fictional demonstration; no external service is configured or executed.",
                "category":"Showcase", "tags":["demo"]})
    with sqlite3.connect(db) as con:
        if con.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise RuntimeError("Demo database integrity failed")
        if con.execute("PRAGMA foreign_key_check").fetchall():
            raise RuntimeError("Demo foreign key check failed")
    return {"dataset":"synthetic-demo-v2", "rootId":root_ids[0], "pageId":first_page,
            "eventId":first_event, "projectCount":len(root_ids)+1, "taskCount":task_count,
            "pageCount":notes+1,"eventCount":events+1,"materialCount":materials+1,
            "shortcutCount":shortcuts,"resourceCount":8,"basicRootId":basic["rootId"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed-new-copy", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--confirm-synthetic-demo", action="store_true")
    args = parser.parse_args()
    if args.seed_new_copy:
        result = seed_new_copy()
    elif args.output and args.confirm_synthetic_demo:
        result = create_showcase(args.output)
    else:
        parser.error("Use --output NEW_DIRECTORY --confirm-synthetic-demo")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
