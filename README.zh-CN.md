<p align="center"><img src="web/public/wanxiang-work.svg" width="104" alt="万象知序标志"></p>

# 万象知序 · Work

**收集万象，整理成序，专注于真正重要的事。**

[English](README.md) · [安装指南](DEPLOYMENT_WINDOWS_WSL_ZH.md) · [使用指南](docs/USER_GUIDE.md)

一个独立开发、开源、本地优先的个人效率工作台，聚合待办清单、Kanban 看板、笔记、时间线、文件管理与 AI 资源。

![万象知序项目工作台](docs/screenshots/hero.svg)

真实应用截图，采用虚构演示数据。

## 为什么开发万象知序？

日常信息往往分散在任务管理工具、笔记软件、文件夹和收藏夹中。万象知序希望将这些活动整合进同一个彼此关联的工作空间，帮助你整理信息、管理优先事项、跟踪进度和积累知识。独立运行无需云端账号。

## 让信息彼此连接

![围绕项目组织任务、笔记、时间线及资料](docs/assets/connected-workspace.svg)

| 功能 | 用途 |
| --- | --- |
| Cockpit 全局工作台 | 查看优先事项、跟进提醒、近期任务和进度。 |
| Projects 项目管理 | 按项目、工作流、任务进行层级组织。 |
| Kanban 与待办清单 | 管理状态、截止日期、优先级及已完成任务。 |
| Notebook 笔记本 | OneNote 风格的分区、页面、富文本、表格、图片及附件。 |
| Journal 与 Timeline | 记录事件、决策、里程碑，关联笔记和任务。 |
| Materials 与 File Hub | 分组、关联、预览及管理文件，保留版本历史和本地原件。 |
| Quick Access | 快速访问常用链接和本地文件夹。 |
| AI Resources | 管理本地 Skills、Prompts、MCP 配置及 Agent 定义；完全可选。 |

## 功能实景

| 全局工作台 | 看板 |
| --- | --- |
| ![Cockpit](docs/screenshots/cockpit.svg) | ![Kanban](docs/screenshots/kanban.svg) |
| **笔记** | **文件资料** |
| ![Notebook](docs/screenshots/notebook.svg) | ![Materials](docs/screenshots/materials.svg) |

[查看全部 11 张截图，包括时间线、AI 资源、深色模式及响应式布局](docs/GALLERY.md)

## 你的信息，由你掌控

默认独立单用户模式（Mode A），SQLite 数据和文件存储在自己的设备中。外部 AI 集成为可选能力，明确配置并使用时可能传输信息。新安装默认为空白工作区，也可主动体验虚构 Demo。本地服务不适合直接开放到公网，可选 Portal 模式尚未启用于真实数据。

## 快速开始

推荐 Windows + WSL2 / Ubuntu 24.04 或 Linux，Python 3.12+，Node.js 22.12+。Windows 原生模式尚未完整验收。Office 预览建议安装 LibreOffice，Excel 表格预览可选 openpyxl。

从 GitHub 的 Code 按钮复制本仓库 HTTPS 地址，在 Linux 用户目录执行：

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

打开 http://localhost:8001/app/，使用 `./stop.sh 8001` 停止。可选虚构 Demo（仅限空白工作区）：

```bash
python3 tools/work_demo.py --confirm-synthetic-demo
```

如需完整展示版，请建立独立的演示工作区，不向已有工作区导入演示数据：

```bash
python3 tools/work_demo.py --profile showcase --output ~/KB_Work_Demo --confirm-synthetic-demo
cd ~/KB_Work_Demo
npm --prefix web ci
npm --prefix web run build
./start.sh 8002 --no-browser
```

打开 http://localhost:8002/app/（请使用空闲端口）。

## 文档

- [Windows / WSL 中文安装指南](DEPLOYMENT_WINDOWS_WSL_ZH.md) · [英文安装与故障排除](docs/GETTING_STARTED.md)
- [使用指南](docs/USER_GUIDE.md)
- [技术架构](ARCHITECTURE.md) · [数据模型](DATA_MODEL.md) · [运行维护](OPERATIONS.md)
- [开发指南](DEVELOPMENT.md) · [安全说明](SECURITY.md) · [发布规范](PUBLIC_RELEASE.md)

采用 React、TypeScript、Vite、Python 和 SQLite。优先保证独立运行，持续改善易用性及可选集成，不强制依赖云端服务。

## 开源与贡献

欢迎反馈问题、提出建议及贡献代码。参见 [贡献指南](CONTRIBUTING.md)、[MIT 许可](LICENSE) 和 [第三方许可](THIRD_PARTY_NOTICES.md)。
