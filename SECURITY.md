# Security Policy — KB_Work Public Source

This is a **single-user localhost application**. Do not expose it through public tunnels or Internet access. Local loopback Host/Origin checks are **not remote authentication or authorization**. For Windows use the WSL2+Ubuntu setup documented in [README](README.md); do not treat native `start.bat` as a validated standalone service/Office/Explorer platform.

Do not commit private records, credentials, personal projects, database files, backups, local paths or private Skills. The MIT copyright notice in LICENSE and explicit About-page author credit are intentional public attribution; unrelated personal names, private paths, business records and credentials remain excluded.

Report suspected vulnerabilities privately to repository maintainers using the configured GitHub private vulnerability reporting channel once available, or via a channel approved by the code owner. Never file a public issue containing secrets, source records, employer systems or production URLs.

Remote access requires authentication, authorization, secrets management, network restrictions, backups, audit retention and incident response. Source publication does not enable remote access. The source is MIT-licensed. Preserve the established public history and review dependencies and staged source changes. See [Public Release Checklist](PUBLIC_RELEASE.md).
