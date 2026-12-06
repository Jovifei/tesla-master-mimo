# MateLink 执行手册

从 [下阶段计划](NEXT-STAGE-20261206.md) 领取独立工作单。执行者把固定候选、可重新定位的脱敏样本、已安装软件和数据源身份各自登记；没有自然事件时，保持真实通知未验。

更新时间为 2026-12-05。此文件帮助新接手的 Agent 将需求、代码、测试和证据对应起来。入口是 [手册索引](README.md)，先读 [用户需求](USER-REQUIREMENTS.md)、[阶段计划](STAGE-GATES.md) 和 [验收矩阵](ACCEPTANCE-MATRIX.md)。

## 授权与当前基线

执行前阅读 [AI 执行规则](../AI-RULES.md)、[当前生产配置](../CURRENT-PRODUCTION-CONFIG.md) 和 [执行门禁](../EXECUTION-PLAYBOOK.md)，并核对本轮授权。2026-12-05 的 App main 合并提交为 d22a2c06c1400e175c434fac07de5e6030487238，主干工作流 [47503486290](https://github.com/Jovifei/tesla-master-mimo/actions/runs/47503486290) 的 16 项任务通过。该固定点是历史证据，开工必须重新核对远端和工作树，不把主干源码当成手机当前安装身份。

本轮保持未发布，只对 已授权车主 已授权账号和车辆的既有可回退灰度。自然行程或充电完成通知连弹未验。手机操作、账户同步或后台部署需有适用的具体授权。无手机独占或授权状态不清时，停止相关操作并保留结果。当前要求不操作车控、不启用 TalkBack。涉及无障碍设计的既有要求仍按其他获准方式记录，不能把未执行的 TalkBack 检查记为通过。

历史 [Android SOP](../release-quality/SOP-ANDROID-DEVICE-DEPLOYMENT-AND-VERIFICATION.md) 是旧记录，其中安装 Debug、卸载应用、直接推 main、删除 Room WAL/SHM 和导入数据库的步骤不得执行。遵循当前原版数据保留规则。

## 1. 固定源码和工作区

在独立工作树执行 `git status --short --branch`、`git rev-parse HEAD` 和 `git rev-parse HEAD^{tree}`。保留现有未提交修改，提交时显式暂存并记录 PR、源码和验证范围。

## 2. 本机定向与完整回归

### Android

前置为 JDK 17、Android SDK 和已配置 Gradle，先在实际工作树的 android 下运行受影响类定向测试。以下类名仅为行程能耗示例，应根据任务替换。

~~~powershell
Set-Location (Join-Path $repo 'android')
.\gradlew.bat :app:testDebugUnitTest --tests 'com.matelink.data.repository.DriveEnergyRefreshRoomTest' --console=plain
.\gradlew.bat :app:testDebugUnitTest :app:testReleaseUnitTest :app:lintDebug :app:lintRelease --console=plain
~~~

从各任务 app/build/test-results/testDebugUnitTest 和 testReleaseUnitTest 的 XML 分别计数 tests、failures、errors、skipped，读取两套 lint 结果及进程退出码。Robolectric SDK 28 的 CI 预置和校验在仓库根的 tools/energy-stage/prepare-robolectric-sdk.sh 与 tools/energy-stage/android-ci.sh。完整 GitHub Android job 执行两个变体、两套 lint、Debug/Release assemble 和 Release R8。CI Linux 脚本依赖其 workflow 设置的 JDK、SDK、隔离临时目录及 Gradle 环境，参见 [工作流](https://github.com/Jovifei/tesla-master-mimo/blob/d22a2c06c1400e175c434fac07de5e6030487238/.github/workflows/history-memory-review.yml)。

### Go 后端与隔离 PostgreSQL

Go 后端根是 deploy/jourvolt-dev-mock，其依赖与版本以 go.mod 为准。普通命令不自动证明真实数据库测试及 race 已执行。

~~~powershell
Set-Location (Join-Path $repo 'deploy\jourvolt-dev-mock')
go test ./... -count=1 -json
go vet ./...
go mod verify
go build ./...
~~~


### 微信、小程序、Web 与 iOS

微信小程序在实际工作树 miniprogram 中执行已锁依赖环境下的 npm run typecheck、npm test、npm run build:weapp，来源命令见 [小程序 package.json](https://github.com/Jovifei/tesla-master-mimo/blob/d22a2c06c1400e175c434fac07de5e6030487238/miniprogram/package.json)。安装依赖前先核对网络下载目录及进程缓存路径。导出测试报告和构建摘要，检查域名校验设置。模拟器通过只能记录模拟器结果。真实微信安卓及 iOS、官方授权、具体页面与自然数据须分别留证。

Web 在 web_matelink 中执行 npm run lint 与 npm run build，记录实际退出码和构建身份。Windows 对 iOS 只能审阅源码及 ios/project.yml 等工程配置。iOS 原生构建、模拟器及真机需在 Mac、Xcode 和适用签名环境分别执行，缺环境时保留未验。早期 [iOS README](https://github.com/Jovifei/tesla-master-mimo/blob/d22a2c06c1400e175c434fac07de5e6030487238/ios/README.md) 的分支和日期为历史线索，应重新核对当前分支。

## 3. PR 和主干验证

~~~powershell
gh pr view 66 --repo Jovifei/tesla-master-mimo --json state,mergedAt,mergeCommit,headRefOid,baseRefName
gh run list --repo Jovifei/tesla-master-mimo --workflow history-memory-review.yml --commit d22a2c06c1400e175c434fac07de5e6030487238 --event push --json databaseId,headSha,status,conclusion,url
gh run view 47503486290 --repo Jovifei/tesla-master-mimo --json status,conclusion,jobs
~~~

示例仅查询已完成的历史 PR 和工作流。新改动依次固定候选 SHA、树、父提交、工作树干净状态，完成独立评审及该提交的必过检查。只有权限和必要门禁齐备才按项目规则合入。合入后读取真实 merge SHA 与树，等待该 SHA 对应的 main push 工作流终态，并核对各项结论。失败时从对应 job 和原始报告定位、修复、重跑并保留失败证据。只记录实际执行的结果。

## 4. 原版手机与回退

新候选需要本轮手机独占和同签覆盖授权。先只读核对连接设备及状态，记录设备脱敏身份、当前 com.matelink 版本、签名、安装包哈希和首次安装时间。核对待装 APK 包名、非调试、签名、生成的 Release BuildConfig 云端地址、源码 SHA 和 APK SHA-256。只有匹配且已授权才执行 adb install -r，成功后读回同样身份及首次安装时间，按 [验收矩阵](ACCEPTANCE-MATRIX.md) 测试同车同记录。原版数据不得清空或卸载。

用实际 Android SDK 中的 `adb`、`apksigner` 和 `aapt`。只读预检可用 `adb devices -l`、`adb -s <获准设备> shell pm path com.matelink`、`adb -s <获准设备> shell dumpsys package com.matelink`（输出仅保留版本和首次安装时间）、`aapt dump badging <候选.apk>`、`apksigner verify --print-certs <apk>`、`Get-FileHash -Algorithm SHA256 -LiteralPath <apk>`。原版证书从已授权读取的已装 APK 或与当前实装身份一致的原有签名证据核对。多设备或基准证书证据不明确就停。`adb install -r` 是有写入的门槛步骤，审批通过后用 `-s` 固定同一设备；安装失败保留错误和原数据。

交接演练优先用矩阵的历史脱敏样本命令和隔离 fixture。`CHG-20261205-R2` 可复核历史证据；真实复验仍要从获准的私有映射固定记录及时间窗，映射不可取就单列待验。定向隔离回归从 `android` 目录选 `com.matelink.data.repository.ChargeDetailResponseIdentityTest`、`com.matelink.data.repository.ChargeDetailLocalPersistenceTest` 和受影响同步路径，按前述 Gradle 配置运行；在批准过的测试工作区读原始结果。定向通过后继续按对应阶段门槛执行。

本轮禁止正式发布。出现签名、包名、来源、窗口、账号或车辆不匹配，或设备授权中断时立即停止并记录。后台灰度仅按既有授权车辆和原部署回执核查。需要恢复时，先核对可用的原镜像、配置、数据和恢复范围，再按该阶段已获授权的回退流程操作并读回，不能声称“可回退”即等于已演练回退。原来的资料、已安装包和证据保留。

## 5. 证据交接模板

每个任务落盘记录需求 ID、现象和同一脱敏记录、源码 SHA/tree、测试名称与退出码、原始结果位置、候选包和实装包 SHA、设备和后端身份、已通过/失败/未验、回退依据及下一步。实机数据与模拟数据分别标识。发布状态和自然通知连弹状态在每次阶段交接保留。先核对 [阶段计划](STAGE-GATES.md) 和 [验收矩阵](ACCEPTANCE-MATRIX.md)，再更新需要的进度与知识库。
