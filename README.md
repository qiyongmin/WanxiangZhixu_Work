<p align="center"><img src="web/public/wanxiang-work.svg" width="104" alt="万象知序 logo"></p>

# 万象知序 · Work

**Organize everything. Focus on what matters.**

[简体中文](README.zh-CN.md) · [Getting started](docs/GETTING_STARTED.md) · [User guide](docs/USER_GUIDE.md)

![MIT License](https://img.shields.io/badge/license-MIT-blue) ![Local-first](https://img.shields.io/badge/local--first-personal-468a72)

An open-source, local-first personal productivity workspace that brings tasks, Kanban, notebooks, timelines, file management and AI resources together.

![KB_Work project workspace](docs/screenshots/hero.svg)

Real application capture with fictional demo data.

## Why KB_Work?

Everyday information is often scattered across to-do lists, notebooks, folders and bookmarks. KB_Work is an independently developed personal tool for organizing that information, managing priorities and building knowledge over time. No cloud account is required for standalone use.

## Everything in one connected workspace

![Tasks, notes, timelines and materials organized around projects](docs/assets/connected-workspace.svg)

| Feature | What you can do |
| --- | --- |
| Cockpit | See priorities, follow-ups, upcoming tasks and progress. |
| Projects | Organize initiatives, workstreams and tasks in a hierarchy. |
| Kanban & To-do List | Track status, deadlines, priorities and completed tasks. |
| Notebook | OneNote-style sections, pages, rich text, tables, images and attachments. |
| Journal & Timeline | Record events, decisions and milestones with related notes and tasks. |
| Materials & File Hub | Group, link, preview and manage files, with version history and local originals. |
| Quick Access | Keep frequently used links and local folders within reach. |
| AI Resources | Organize local Skills, Prompts, MCP configurations and Agent definitions; optional, not required. |

## A closer look

| Cockpit | Kanban |
| --- | --- |
| ![Cockpit](docs/screenshots/cockpit.svg) | ![Kanban](docs/screenshots/kanban.svg) |
| **Notebook** | **Materials** |
| ![Notebook](docs/screenshots/notebook.svg) | ![Materials](docs/screenshots/materials.svg) |

[Explore all 11 screenshots, including timeline, AI resources, dark mode and responsive views](docs/GALLERY.md)

## Your data, your workspace

Standalone (Mode A) is the default single-user mode. SQLite records and local files stay on your own device. External AI connections are optional and may transmit data when explicitly configured and used. Start with an empty workspace, or opt into a fictional demo. The local service is not designed for public network access. The optional Portal mode is not enabled for real data.

## Quick start

Recommended: Windows with WSL2 / Ubuntu 24.04, or Linux, Python 3.12+, Node.js 22.12+. Native Windows is not fully validated. Use `wsl --install -d Ubuntu-24.04` in PowerShell if needed. Install Node.js inside WSL. For document previews, install optional LibreOffice (`libreoffice`) and `openpyxl` for Excel.

Copy this repository's HTTPS URL from GitHub's **Code** button and clone into your Linux home filesystem:

```bash
git clone <repository-url> KB_Work
cd KB_Work
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
npm --prefix web ci
npm --prefix web run build
python3 tools/work_init.py
python3 tools/work_doctor.py
./start.sh 8001 --no-browser
```

Open http://localhost:8001/app/. Stop with `./stop.sh 8001`. The `start.bat` entry is experimental; use WSL2 for the validated Windows experience.

Optional fictional demo (empty workspace only):

```bash
python3 tools/work_demo.py --confirm-synthetic-demo
```

For the richer showcase, create a separate disposable workspace from the source; never seed your existing workspace:

```bash
python3 tools/work_demo.py --profile showcase --output ~/KB_Work_Demo --confirm-synthetic-demo
cd ~/KB_Work_Demo
npm --prefix web ci
npm --prefix web run build
./start.sh 8002 --no-browser
```

Open http://localhost:8002/app/ (choose an unused port).

## Documentation

- [Installation and troubleshooting](docs/GETTING_STARTED.md) · [Windows / WSL 中文安装指南](DEPLOYMENT_WINDOWS_WSL_ZH.md)
- [User guide](docs/USER_GUIDE.md)
- [Architecture](ARCHITECTURE.md) · [Data model](DATA_MODEL.md) · [Operations](OPERATIONS.md)
- [Development](DEVELOPMENT.md) · [Security](SECURITY.md) · [Public release guide](PUBLIC_RELEASE.md)

Built with React, TypeScript, Vite, Python and SQLite. Standalone operation is the priority; optional integrations and usability improvements evolve without making cloud services mandatory.

## Contributing & license

Suggestions, bug reports and contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md), [MIT License](LICENSE) and [Third-party notices](THIRD_PARTY_NOTICES.md).
