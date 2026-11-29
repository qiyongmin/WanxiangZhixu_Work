# Getting started

See [product overview](../README.md) or [中文安装指南](../DEPLOYMENT_WINDOWS_WSL_ZH.md).

## 2. Choose your installation path

| Host computer | Recommended server environment | Status |
|---|---|---|
| **Windows 11** | **WSL2 + Ubuntu 24.04 LTS**; browser runs in Windows | **Recommended and verified baseline** |
| Windows 10 with compatible WSL2 | WSL2 + supported Ubuntu; browser runs in Windows | Supported architecture; verify system requirements |
| Linux / Ubuntu | Native Linux Python + Node.js | Compatible with the tested Linux runtime |
| Windows without WSL2 | Native Windows Python using `start.bat` | **Experimental, not fully validated; not the recommended installation path** |

Why WSL2 on Windows? The current safe service stop logic relies on Linux `/proc`; the File Hub “open location” and folder shortcut features use the Windows/WSL bridge (`explorer.exe` and `wslpath`). LibreOffice PDF conversion is also validated with Linux executables, not native Windows `soffice.exe`. The presence of `start.bat` does **not** establish native Windows feature parity.

**Important storage rule:** On Windows/WSL2 clone KB_Work into the **Linux home filesystem** (`~/workspace/KB_Work`), not `/mnt/c/...`, `C:\...` or a `\\wsl.localhost\...` share used by **Windows Python**. Keep SQLite and File Hub on the filesystem of the process running the server. Linux files under `~/...` are available to Windows Explorer through the WSL integration, without starting the backend using Windows Python.

## 3. Dependencies: required vs optional

| Component | Minimum / recommendation | Why |
|---|---|---|
| **Windows WSL2** | For Windows users: Windows 11 + Ubuntu 24.04 LTS recommended | Linux backend with browser on Windows |
| **Git** | Required | Clone/update reviewed public source |
| **Python** | **3.12+ recommended** (3.12.3 tested) | HTTP API, SQLite, local file operations |
| **Node.js + npm** | **Node 22.12+ in the supported Node 22 line** (22.23.2 tested) | React/Vite build; Node 18 is insufficient |
| **Python `cryptography`** | `requirements.txt` (mandatory) | Local encrypted provider key vault |
| **LibreOffice** | Optional, **strongly recommended** for Materials | Headless high-fidelity Word/Excel/PowerPoint → PDF preview |
| **Python `openpyxl`** | Optional, recommended for Excel | XLSX Sheet Browser; independent of LibreOffice |
| **CJK fonts** | Optional (`fonts-noto-cjk`) | Improves Chinese/Japanese/Korean text in Office-generated PDF |

**Without LibreOffice:** Work, Tasks, Notes, upload, download and other file-management functions still operate. Office files do **not** get high-fidelity PDF conversion, and the UI may fall back to text-only previews. The website does not edit original Office documents. Actual edits take place in the original local folder and are reindexed by File Hub.

## 4. Step-by-step: Windows 11 + WSL2 (recommended)

### Step 1 — Install WSL2 / Ubuntu (Windows PowerShell)

If WSL2 is not already installed, run **PowerShell as Administrator**:

```powershell
wsl --install -d Ubuntu-24.04
```

Restart Windows if requested. Open **Ubuntu 24.04** and create your Linux username/password. Verify from PowerShell:

```powershell
wsl --list --verbose
```

The Ubuntu distribution should show **VERSION 2**. Installation may require administrator privileges and virtualization support.

### Step 2 — Install Linux dependencies (Ubuntu terminal)

All subsequent commands in this section must run **inside Ubuntu/WSL**, not in Windows PowerShell:

```bash
sudo apt update
sudo apt install -y git python3 python3-venv python3-pip
python3 --version
git --version
```

Install **Node.js 22** in **Ubuntu** using the official Node.js distribution or a Node version manager. If `nvm` is installed:

```bash
nvm install 22
nvm use 22
node --version
npm --version
```

Confirm Node is at least **22.12**. Installing Node only in Windows does not establish a working WSL toolchain. Do not use an unknown `curl | bash` bootstrap script .

### Step 3 — Install LibreOffice (recommended)

For full Office-to-PDF preview:

```bash
sudo apt install -y libreoffice fonts-noto-cjk
command -v libreoffice
libreoffice --version
```

The runtime searches for `libreoffice` or `soffice` in its **PATH**. This is **not a core startup dependency**, but highly recommended for the complete Materials experience. Excel Sheet Browser is separately enabled in Step 5.

### Step 4 — Clone the GitHub repository

Copy the HTTPS URL using the Code button on the repository homepage. Never transfer another user's `content/`, `library/`, `projects/`, `.agents/` or backups.

```bash
mkdir -p ~/workspace
cd ~/workspace
git clone <repository-url> KB_Work
cd KB_Work
```

Replace the placeholder with the repository URL. Clone contains the generic code only; initialize your own empty data separately.

### Step 5 — Python environment and frontend build

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt

# Optional but recommended for the Excel XLSX sheet browser:
python -m pip install openpyxl

npm --prefix web ci
npm --prefix web run build
```

A React `app/` directory is generated locally from `web/src/` (it is intentionally not checked into public GitHub). If direct npm/PyPI downloads are unavailable, use a trusted package mirror; install your own dependencies.

### Step 6 — Initialize **your own empty workspace** (once)

```bash
python tools/work_init.py
python tools/work_doctor.py
```

First initialization creates an empty Work SQLite database, four Sections (**Initiatives, Team Management, Knowledge, Projects**), an empty File Hub and Notes V3 schema, and local Agent instructions. The initializer refuses to overwrite existing data. `work_doctor.py` is read-only: it checks versions, optional Office preview dependencies, initialization and the built app, without reading business content or credentials.

An optional, entirely fabricated demo is available **only on a fresh empty workspace** and **only when explicitly chosen**:

```bash
python tools/work_demo.py --confirm-synthetic-demo
```

Skip this if you want a clean workspace. The demo is never seeded automatically.

### Step 7 — Start, open and stop

```bash
./start.sh 8001 --no-browser
python tools/work_server_health.py 8001 --wait
```

Open in your **Windows** browser: **http://localhost:8001/app/**

Stop/restart inside WSL:

```bash
./stop.sh 8001
./start.sh 8001 --no-browser
```

`./start.sh` starts the genuine local service in the background; `./stop.sh` verifies the process belongs to the current KB_Work checkout rather than killing an unrelated application. Foreground mode is also available: `./start.sh 8001 --foreground --no-restart` (Ctrl+C stops it).

### Step 8 — First-run acceptance checks

1. `python tools/work_doctor.py` reports `readyToStart: true` and finds LibreOffice if full Office preview is desired.
2. The browser shows 万象知序 · Work with its Logo, Cockpit and four initial Sections; there are **no preloaded real projects**.
3. Create a test Initiative → Workstream → Task; edit Status, Notes and a test Material.
4. Upload a **non-confidential synthetic DOCX/XLSX/PPTX**, verify the Materials PDF preview. For XLSX, check the Sheet Browser if `openpyxl` is installed.
5. Use File Hub's “Open Storage Location” **from the same Windows machine hosting WSL**; the operation opens the server host's Explorer, not a remote user's computer.
6. Stop and restart the service; confirm the newly created test items persist. Remove fictional test items through Work UI operations if desired.

## 5. Linux / Ubuntu installation

On a native Ubuntu machine, start at [Step 2](#step-2--install-linux-dependencies-ubuntu-terminal) and follow the same Python/Node/LibreOffice/clone steps. Run `./start.sh` and visit `http://localhost:8001/app/` **on the same machine**. Windows Explorer shortcut features are **WSL-host-specific** and not available on generic Linux; links, Notes, File Hub and previews remain available.

## 6. Native Windows: current limitations

Native Windows is **not a supported, end-to-end-verified distribution** today. The existing `start.bat` may launch the Python HTTP server when the project is on a local Windows drive, but:

- `stop.bat` calls a stop verifier that currently relies on Linux `/proc`; a safe Windows-native stop is **not guaranteed**.
- Quick Access local-folder launching and File Hub “Open Storage Location” depend on WSL and are **not implemented as native Windows bridges**.
- Office conversion discovers `libreoffice` / `soffice` in PATH and its isolated PDF-conversion flow was validated on Linux. Installing Windows LibreOffice alone does not validate this application path.
- SQLite on a Windows Python process accessing `\\wsl.localhost\...` can exhibit file locking problems. Do **not** use that combination.

**Recommendation:** Avoid `start.bat` native setup until a separate Windows test matrix covers service shutdown, LibreOffice conversion, file locks, folder launch and database recovery. WSL2 already provides the required Windows desktop experience with a Linux backend.

## 7. Troubleshooting

| Symptom | What to check |
|---|---|
| `wsl` is not recognized / access denied | Windows version, WSL2/virtualization support and administrator privileges |
| `npm` / `node` not found in Ubuntu | Install **Node inside WSL**; check `node --version` ≥ 22.12 |
| `No module named cryptography` | Activate `.venv`; run `python -m pip install -r requirements.txt` |
| Frontend blank / old UI | Run `npm --prefix web run build`, then `./start.sh 8001 --no-browser` and refresh `/app/` |
| `Office PDF preview unavailable` | `command -v libreoffice`, `libreoffice --version`; restart server after installing; fallback is expected if absent |
| `XLSX Sheet Browser unavailable` | `python -m pip install openpyxl` in the same Python environment that starts the server |
| Port 8001 occupied | `./stop.sh 8001` verifies KB_Work ownership; do not `kill -9` an unknown process |
| Database seems missing / empty | Verify you are in your own WSL clone and use the correct `content/work-hub/` root; do **not** import another user's DB |
| “Open Storage Location” unavailable | Must be a local Windows + WSL host with working `explorer.exe` and `wslpath`; not supported on native Linux or remote browsers |
| Browser on another device cannot connect | Expected: backend is localhost-only and has no remote authentication; do not bind it to `0.0.0.0` |

For advanced diagnostics, see [Operations](../OPERATIONS.md). The repository includes a small Work-only test suite; historical implementation notes and stage-by-stage tests remain local.

