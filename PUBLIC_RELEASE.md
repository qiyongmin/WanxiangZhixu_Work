# Public Release Guide

KB_Work is an independently developed, MIT-licensed, local-first personal productivity workspace.

## Public source boundary

Publish application source, documentation, tests, synthetic examples and reviewed product images only. Keep personal records, databases, attachments, local files, backups, Skills, Prompts, MCP and Agent configurations, credentials and local audit logs private. Do not include generated builds or local configuration.

## Documentation and product images

Keep English and Chinese introductions accurate and consistent. Capture product images from an isolated synthetic workspace. Remove unnecessary metadata, review the visible content and record its provenance. Never capture an active personal workspace. To generate candidates, run `python3 tools/work_screenshot.py --generate --output /tmp/kbw-screenshot-review` using a new external directory, Pillow and an installed Playwright Chromium. Inspect all eleven images, update the exact manifest with reviewed hashes, and run `python3 tools/work_screenshot.py --verify`. The current SVG transport contains only fixed markup around metadata-free WebP bytes. A manifest records review, not a guarantee of privacy; the maintainer must inspect the images and staged changes before publishing.

## Quality checks

Before publishing an update, run:

```bash
python3 tools/work_github_public.py --require-history
python3 tools/work_screenshot.py --verify
python3 tools/work_source_audit.py
python3 -m unittest tests.test_work_source_audit tests.test_work_github_public tests.test_work_ui_design_system tests.test_work_install_docs -q
npm --prefix web run typecheck
npm --prefix web run test -- --run
npm --prefix web run build
python3 -m unittest tests.test_work_gitlab_fresh_clone -q
```

Check documentation links, dependency licenses and the exact staged changes. Preserve the established public history; never import unrelated private history. Keep branch protection, dependency monitoring, secret scanning and least-privilege CI where available. Automated checks complement human review.

## Local-first commitment

Standalone use must remain independent of cloud services. New installations start empty; fictional demo data is opt-in. Publishing source does not publish personal data or enable remote access to a local instance.

## License

See [LICENSE](LICENSE) and [Third-party notices](THIRD_PARTY_NOTICES.md).
