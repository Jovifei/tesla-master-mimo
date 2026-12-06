# MateLink Documentation Index

## 当前需求、进度和计划

- [交接入口](handbook/README.md) 汇总当前需求、阶段门槛和执行手册。
- [当前状态](handbook/CURRENT-STATE.md) 记录源码、实装包和未验项。
- [历史测试与验收报告索引](release-quality/REPORT-ARCHIVE-INDEX.md) 从分类查询旧证据。
- [App 全盘审核](handbook/APP-REVIEW-20261206.md) 和 [下阶段计划](handbook/NEXT-STAGE-20261206.md) 记录本轮对照、阶段顺序和出关条件。
- [微信项目开发纪律](PROJECT-REQUIREMENTS.md) 仍用于小程序工程。

> **Notice**: Historical documentation in subdirectories serves as audit evidence and historical records only; it does NOT represent current active configuration. Always consult the root authority files for current contracts and configuration.

## Current Authority & Index Files (Root)

- [AI-RULES.md](AI-RULES.md) - **Mandatory AI execution rules**, identity bounds, package naming, and cloud URL rules.
- [CURRENT-PRODUCTION-CONFIG.md](CURRENT-PRODUCTION-CONFIG.md) - Active production endpoint (`https://api.teslalink.joviluma.com/`), App Link host, and build parameters.
- [EXECUTION-PLAYBOOK.md](EXECUTION-PLAYBOOK.md) - Mandatory commit, build, production-diagnosis, and compile-error playbook.
- [ANDROID-RELEASE-LOG.md](ANDROID-RELEASE-LOG.md) - Historical release ledger, build versions, and APK hashes.
- [APP-ISSUE-VERSIONS.md](APP-ISSUE-VERSIONS.md) - Issues tracked across application versions.
- [BUG-REGISTER.md](BUG-REGISTER.md) - Historical bug catalog and resolutions.
- [CHANGE-INDEX.md](CHANGE-INDEX.md) - Change index and delivery milestones.
- [Local execution checklist](EXECUTION-PLAYBOOK.md) - Local preflight and development verification.

## Categorized Historical Archives

- `architecture/` - Architecture Decision Records (ADRs) and structural RFCs.
- `server/` - Server deployment, cloud API contracts, and infrastructure configuration.
- `data-history/` - Data foundation, Room offline cache, and database schema history.
- `ui-ux/` - UI design prompts, Apple style guidelines, and visual audit reports.
- `release-quality/` - Device qualification reports, QA plans, and release gate validations.
- `energy/` - Energy consumption, efficiency calculation, and battery history retention docs.
- `plans-handoffs/` - Historical phase handoffs and execution plans.
- `reports/` - Verification and test execution reports.
- `setup-contracts/` - Setup guides and onboarding contracts.
- `wechat/` - WeChat MiniProgram data and integration documentation.
