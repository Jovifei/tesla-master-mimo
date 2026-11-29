# 底栏导航独立验证源码

本目录保留实际执行过的冻结导航测试原字节，SHA256 CBCD57174CCA6A4D60EBF7270BBC5203E0369F3D825ACFD14887D15FF2351988。它使用真实 MateLinkBottomBar、NavController 和生产 navigateToDashboardAfterTeslaAuth helper，HomeProbe 仅为 entry 作用域替身。

旧导航逻辑红灯2项1失败、退出1；当前逻辑独立 Debug2/2、Release2/2、退出0。使用 sdk28 的 Robolectric Native 图形环境；复验需明确将本目录注入 test sourceSet，临时添加原有 Compose BOM 2024.12.01、ui-test-junit4、androidx.test.ext:junit1.2.1、core1.6.1、espresso-core3.6.1，并单独过滤 DashboardBottomNavigationRegressionTest。生产与普通测试依赖保持不变。

本机已经执行的完整 init、命令日志和 JUnit 在 E:/AI_Tools/Codex/data/ml-nav-regression-261129 与上阶段 nav-fix 目录。当前普通套件不自动发现本目录；原生 UI profile 合入大套件存在工具耦合，不能声称合跑通过。测试源码归档不改变已装 APK，也未因此重新构建。详见 [变更记录](../../../docs/变更记录/ML-ANDROID-20261129-01.md)。
