package com.matelink.ui.screens.auth

import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.emptyPreferences
import androidx.lifecycle.viewModelScope
import com.matelink.BuildConfig
import com.matelink.data.api.TeslamateApi
import com.matelink.data.api.models.*
import com.matelink.data.local.*
import com.matelink.data.repository.*
import com.matelink.di.TeslamateApiFactory
import com.matelink.ui.navigation.Screen
import com.matelink.ui.navigation.StartDestinationViewModel
import com.squareup.moshi.Moshi
import java.lang.reflect.Proxy
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.Assert.*
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import okhttp3.ResponseBody.Companion.toResponseBody
import retrofit2.Response

/** Actual login VM -> repository -> API adapter -> durable settings; no HTTP or provider I/O. */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, application = Application::class, sdk = [28])
class AppReleaseAuthSelectionTest {
    private val fixtureStoreScopes = mutableListOf<CoroutineScope>()

    @After fun closeFixtureStores() = runBlocking {
        fixtureStoreScopes.forEach { it.coroutineContext[Job]?.cancelAndJoin() }
    }

    internal class MemoryStore : DataStore<Preferences> {
        private val state = MutableStateFlow(emptyPreferences())
        var beforeSnapshot: (suspend () -> Unit)? = null
        override val data: Flow<Preferences> = flow {
            val snapshot = state.value
            val hook = beforeSnapshot
            beforeSnapshot = null
            hook?.invoke()
            emit(snapshot)
            emitAll(state)
        }
        override suspend fun updateData(transform: suspend (Preferences) -> Preferences): Preferences =
            transform(state.value).also { state.value = it }
    }
    private fun field(target: Any, name: String, value: Any) = target.javaClass.getDeclaredField(name)
        .apply { isAccessible = true }.set(target, value)
    private fun <T> allocate(type: Class<T>): T {
        val unsafeType = Class.forName("sun.misc.Unsafe")
        val unsafe = unsafeType.getDeclaredField("theUnsafe").apply { isAccessible = true }.get(null)
        return type.cast(unsafeType.getMethod("allocateInstance", Class::class.java).invoke(unsafe, type))
    }
    internal inner class Fixture {
        val app: Application = RuntimeEnvironment.getApplication()
        private val id = UUID.randomUUID().toString()
        val sessions = JourVoltSessionStore(app.getSharedPreferences("auth-selection-$id", Context.MODE_PRIVATE))
        val modePreferences = MemoryStore()
        val modes = ConnectionModeStore(modePreferences)
        val selection = SettingsRepository(app)
        private val storeScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            .also { fixtureStoreScopes += it }
        val onboard = TeslaOnboardingStateStore(PreferenceDataStoreFactory.create(scope = storeScope) {
            app.filesDir.resolve("datastore/onboarding-$id.preferences_pb").also {
                check(it.canonicalPath.startsWith(java.io.File(System.getProperty("java.io.tmpdir")).canonicalPath +
                    java.io.File.separator)) { "Fixture storage escaped the approved process temp directory" }
            }
        })
        val pairingReads = AtomicInteger()
        val configureCalls = AtomicInteger()
        @Volatile var pairingReply = TelemetryPairingStatus(status = "ready", configSynced = true)
        @Volatile var carsHttpStatus: Int? = null
        var cars = listOf(CarData(7, vehicleUid = "verified-seven"))
        var statusReply = CarStatusResponse(CarStatusData(CarStatus(odometer = 123.0),
            Units("mi", "psi", "F"), ApiDataMeta(source = "fleet_api", observedAt = "2026-10-26T01:02:03Z")))
        var beforeCars: () -> Unit = {}
        val api = Proxy.newProxyInstance(TeslamateApi::class.java.classLoader,
            arrayOf(TeslamateApi::class.java)) { _, method, _ ->
            when (method.name) {
                "getCars" -> {
                    beforeCars()
                    carsHttpStatus?.let { Response.error<CarsResponse>(it, "{}".toResponseBody()) }
                        ?: Response.success(CarsResponse(CarsData(cars)))
                }
                "getCarStatus" -> Response.success(statusReply)
                "configureTelemetry" -> {
                    configureCalls.incrementAndGet()
                    Response.success(TelemetryConfigureResponse(TelemetryConfigureResult("ready")))
                }
                "getTelemetryPairing" -> {
                    pairingReads.incrementAndGet()
                    Response.success(TelemetryPairingResponse(pairingReply))
                }
                else -> error("Unexpected fixture API call: ${method.name}")
            }
        } as TeslamateApi
        val moshi = Moshi.Builder().build()
        private val secure = allocate(SecureSettingsDataStore::class.java).also {
            field(it, "securePrefs", app.getSharedPreferences("selection-secure-$id", Context.MODE_PRIVATE))
            field(it, "_apiTokenFlow", MutableStateFlow(""))
            field(it, "_httpBasicPasswordFlow", MutableStateFlow(""))
            field(it, "_amapKeyFlow", MutableStateFlow(""))
        }
        private val settings = SettingsDataStore(MemoryStore(), secure,
            app.getSharedPreferences("selection-language-$id", Context.MODE_PRIVATE))
        private val factory = TeslamateApiFactory(settings, sessions, JourVoltSessionRefresher(sessions), modes, moshi)
        val repository = TeslamateRepository(factory, settings, selection, modes)
        suspend fun login(account: String = "alice") {
            selection.setMockMode(false)
            sessions.save("fixture-access", "fixture-refresh", 3600, account)
            modes.set(ConnectionMode.TESLA_CLOUD)
            // Every valid factory key resolves to the fake; a normalization change cannot issue HTTP.
            field(factory, "apiCache", object : LinkedHashMap<Any, TeslamateApi>() {
                override fun get(key: Any): TeslamateApi = api
            })
        }
        fun vm(auth: TeslaAuthApi? = null): TeslaLoginViewModel = if (auth == null)
            TeslaLoginViewModel(moshi, sessions, modes, JourVoltConsentStore(app), repository, selection, onboard, app)
        else TeslaLoginViewModel(moshi, sessions, modes, JourVoltConsentStore(app), repository, selection, onboard, app, auth)
        fun startVm() = StartDestinationViewModel(settings, selection, sessions,
            InstanceDataStore(app, secure), modes, onboard)
    }
    private suspend fun awaitReady(vm: TeslaLoginViewModel) {
        withTimeout(5000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Ready || it is TeslaLoginOnboardingState.Blocked } }
    }

    private class ExchangeAuthApi(
        private val onExchange: suspend (TeslaAuthExchangeRequest) -> Response<TeslaAuthSessionResponse>
    ) : TeslaAuthApi {
        override suspend fun startAuthorization(termsVersion: String, privacyVersion: String): Response<TeslaAuthStartResponse> =
            error("Unexpected authorization start")
        override suspend fun exchange(request: TeslaAuthExchangeRequest): Response<TeslaAuthSessionResponse> = onExchange(request)
        override suspend fun logout(authorization: String): Response<Unit> = error("Unexpected logout")
        override suspend fun deleteAccount(authorization: String): Response<TeslaAccountDeletionResponse> = error("Unexpected account deletion")
    }

    private fun callback(ticket: String) = Intent(Intent.ACTION_VIEW,
        Uri.parse("https://${BuildConfig.JOURVOLT_AUTH_HOST}/oauth/callback?ticket=$ticket"))

    private suspend fun awaitRequest(vm: TeslaLoginViewModel) {
        val job = vm.javaClass.getDeclaredField("requestJob").apply { isAccessible = true }.get(vm) as Job
        withTimeout(10_000) { job.join() }
    }

    private suspend fun awaitPersistence(vm: TeslaLoginViewModel) {
        val field = vm.javaClass.getDeclaredField("onboardingPersistenceJob").apply { isAccessible = true }
        repeat(8) {
            val job = field.get(vm) as? Job ?: return
            withTimeout(5000) { job.join() }
            if (field.get(vm) === job) return
        }
        error("Onboarding persistence kept changing")
    }

    private suspend fun awaitSnapshot(f: Fixture, vm: TeslaLoginViewModel,
        expected: String, predicate: (TeslaOnboardingSnapshot) -> Boolean): TeslaOnboardingSnapshot =
        try {
            withTimeout(5000) { f.onboard.state.first(predicate) }
        } catch (error: TimeoutCancellationException) {
            throw AssertionError("Expected $expected; persisted=${f.onboard.state.first()}; " +
                "published=${vm.postLoginOnboarding.value}; loginEpoch=${f.sessions.loginIdentitySnapshot().second}", error)
        }

    @Test fun pendingColdStartKeepsSessionAndStartsDashboard() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.login()
        f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.PENDING, "alice", 7))
        val before = f.sessions.loginIdentitySnapshot()
        val vm = f.startVm()
        try {
            val destination = withTimeout(5000) { vm.startDestination.first { it != null } }
            assertEquals("Authenticated pending setup should not block the dashboard on restart",
                Screen.Dashboard, destination)
            assertEquals(before, f.sessions.loginIdentitySnapshot())
            val migrated = f.onboard.state.first()
            assertTrue(migrated.dashboardAllowed)
            assertEquals(before.second, migrated.loginEpoch)
            assertEquals(f.modes.persistentIdentityEpoch(), migrated.modeEpoch)
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun migratedPendingCannotReplayAfterLoginOrModeEpochChanges() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        try {
            for (change in listOf("login_epoch", "mode_epoch")) {
                val f = Fixture()
                f.login()
                f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.PENDING, "alice", 7))
                val start = f.startVm()
                try {
                    assertEquals(Screen.Dashboard, withTimeout(5000) { start.startDestination.first { it != null } })
                } finally { start.viewModelScope.cancel() }
                val saved = f.onboard.state.first()
                assertTrue(saved.dashboardAllowed)
                assertNotNull(saved.loginEpoch)
                assertNotNull(saved.modeEpoch)
                if (change == "login_epoch") f.sessions.save("new", "r", 3600, "alice")
                else {
                    f.modes.set(ConnectionMode.SELF_HOSTED)
                    f.modes.set(ConnectionMode.TESLA_CLOUD)
                }
                val nextStart = f.startVm()
                try {
                    assertEquals("Old $change must not provide an allowance", Screen.TeslaLogin,
                        withTimeout(5000) { nextStart.startDestination.first { it != null } })
                } finally { nextStart.viewModelScope.cancel() }
                val entered = CountDownLatch(1)
                val release = CountDownLatch(1)
                f.beforeCars = {
                    entered.countDown()
                    check(release.await(15, TimeUnit.SECONDS))
                }
                val currentLoginEpoch = f.sessions.loginIdentitySnapshot().second
                val currentModeEpoch = f.modes.persistentIdentityEpoch()
                val vm = f.vm()
                try {
                    withTimeout(5000) { vm.onboardingStateRestored.first { it } }
                    assertTrue(withContext(Dispatchers.IO) { entered.await(5, TimeUnit.SECONDS) })
                    assertEquals("Old $change must cause a fresh check", TeslaLoginOnboardingState.Checking,
                        vm.postLoginOnboarding.value)
                    assertFalse(vm.openDashboardAfterLogin.value)
                    assertEquals(0, f.pairingReads.get())
                    awaitPersistence(vm)
                    val checking = awaitSnapshot(f, vm, "CHECKING at login=$currentLoginEpoch mode=$currentModeEpoch") {
                        it.phase == TeslaOnboardingPhase.CHECKING && it.loginEpoch == currentLoginEpoch &&
                            it.modeEpoch == currentModeEpoch
                    }
                    assertFalse(checking.dashboardAllowed)
                } finally { release.countDown(); vm.viewModelScope.cancel() }
            }
        } finally { Dispatchers.resetMain() }
    }

    @Test fun newScopedPendingWithoutContinueStillStartsOnLogin() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.login()
        f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.PENDING, "alice", 7,
            dashboardAllowed = false, loginEpoch = f.sessions.loginIdentitySnapshot().second,
            modeEpoch = f.modes.persistentIdentityEpoch()))
        val start = f.startVm()
        try {
            assertEquals(Screen.TeslaLogin, withTimeout(5000) { start.startDestination.first { it != null } })
        } finally { start.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun startupUsesTheSelectedModeWhenItChangesDuringInitialRead() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        try {
            for (target in listOf(ConnectionMode.TESLA_CLOUD, ConnectionMode.SELF_HOSTED)) {
                val f = Fixture()
                f.login()
                f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.PERMISSION_REQUIRED,
                    "alice", 7, reason = "insufficient_scope"))
                f.modes.set(if (target == ConnectionMode.TESLA_CLOUD)
                    ConnectionMode.SELF_HOSTED else ConnectionMode.TESLA_CLOUD)
                // Return the old persisted value once, while the real store switches modes.
                f.modePreferences.beforeSnapshot = { f.modes.set(target) }
                val start = f.startVm()
                try {
                    assertEquals(if (target == ConnectionMode.TESLA_CLOUD) Screen.TeslaLogin else Screen.Dashboard,
                        withTimeout(5000) { start.startDestination.first { it != null } })
                    assertEquals(target, start.connectionMode.value)
                    assertEquals(0, f.configureCalls.get())
                } finally { start.viewModelScope.cancel() }
            }
        } finally { Dispatchers.resetMain() }
    }

    @Test fun staleLegacyBindingDoesNotOverrideAChangedIdentityOrNewChoice() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        try {
            for (change in listOf("login_epoch", "mode_epoch")) {
                val f = Fixture()
                f.login()
                f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.PENDING, "alice", 7))
                val oldLoginEpoch = f.sessions.loginIdentitySnapshot().second
                val oldModeEpoch = f.modes.persistentIdentityEpoch()
                val oldGeneration = f.modes.currentIdentityGeneration()
                if (change == "mode_epoch") {
                    f.modes.set(ConnectionMode.SELF_HOSTED)
                    f.modes.set(ConnectionMode.TESLA_CLOUD)
                }
                var changed = false
                f.onboard.bindLegacyPending("alice", oldLoginEpoch, oldModeEpoch) {
                    if (change == "login_epoch" && !changed) {
                        changed = true
                        f.sessions.save("new", "r", 3600, "alice")
                    }
                    f.sessions.loginIdentitySnapshot().second == oldLoginEpoch &&
                        f.modes.currentIdentityGeneration() == oldGeneration
                }
                val sealed = f.onboard.state.first()
                assertFalse("Stale $change must not grant access", sealed.dashboardAllowed)
                assertEquals(oldLoginEpoch, sealed.loginEpoch)
                assertEquals(oldModeEpoch, sealed.modeEpoch)
                val start = f.startVm()
                try {
                    assertEquals(Screen.TeslaLogin, withTimeout(5000) { start.startDestination.first { it != null } })
                } finally { start.viewModelScope.cancel() }
                val newChoice = TeslaOnboardingSnapshot(TeslaOnboardingPhase.PENDING, "alice", 7,
                    dashboardAllowed = true, loginEpoch = f.sessions.loginIdentitySnapshot().second,
                    modeEpoch = f.modes.persistentIdentityEpoch())
                f.onboard.save(newChoice)
                f.onboard.bindLegacyPending("alice", oldLoginEpoch, oldModeEpoch) { false }
                assertEquals("A stale migration must not overwrite a new scoped choice", newChoice, f.onboard.state.first())
                f.onboard.save(TeslaOnboardingSnapshot()) { false }
                assertEquals("An obsolete reset must not erase a new scoped choice", newChoice, f.onboard.state.first())
            }
        } finally { Dispatchers.resetMain() }
    }

    @Test fun lateReadyAfterContinueDoesNotRequestDashboardAgain() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(7); f.login()
        f.pairingReply = TelemetryPairingStatus(status = "waiting_vehicle", configSynced = false)
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.retryTeslaOnboarding()
            withTimeout(5000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Pending } }
            vm.continueAfterTeslaOnboarding()
            assertTrue("Continue must immediately request the dashboard", vm.openDashboardAfterLogin.value)
            vm.consumeDashboardAfterLogin()
            f.pairingReply = TelemetryPairingStatus(status = "ready", configSynced = true)
            withTimeout(10_000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Ready } }
            assertFalse("A late successful poll must not navigate away from the user's current page",
                vm.openDashboardAfterLogin.value)
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun restoredAllowedPendingDoesNotReopenDashboardAfterItIsVisible() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.login()
        f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.PENDING, "alice", 7,
            dashboardAllowed = true, loginEpoch = f.sessions.loginIdentitySnapshot().second,
            modeEpoch = f.modes.persistentIdentityEpoch()))
        f.pairingReply = TelemetryPairingStatus(status = "waiting_vehicle", configSynced = false)
        val vm = f.vm()
        try {
            vm.markDashboardVisible()
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            withTimeout(5000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Pending } }
            f.pairingReply = TelemetryPairingStatus(status = "ready", configSynced = true)
            awaitRequest(vm)
            assertEquals(TeslaLoginOnboardingState.Ready, vm.postLoginOnboarding.value)
            assertFalse("A restored setup must not navigate the visible dashboard again", vm.openDashboardAfterLogin.value)
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun restoredPendingFollowedBy503StillStartsDashboard() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.login()
        f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.PENDING, "alice", 7))
        f.carsHttpStatus = 503
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            withTimeout(5000) { vm.postLoginOnboarding.first { it is TeslaLoginOnboardingState.Blocked } }
            awaitRequest(vm)
            awaitPersistence(vm)
            val saved = awaitSnapshot(f, vm, "BLOCKED after 503") { it.phase == TeslaOnboardingPhase.BLOCKED }
            assertTrue("The allowed dashboard decision must survive the background failure", saved.dashboardAllowed)
        } finally { vm.viewModelScope.cancel() }
        val start = f.startVm()
        try {
            assertEquals(Screen.Dashboard, withTimeout(5000) { start.startDestination.first { it != null } })
            assertEquals("alice", f.sessions.current()?.userId)
        } finally { start.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun ownerRequiredPhasesStillOpenLoginAfterAnEarlierContinue() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.login()
        try {
            for (phase in listOf(TeslaOnboardingPhase.PAIRING_REQUIRED, TeslaOnboardingPhase.PERMISSION_REQUIRED)) {
                f.onboard.save(TeslaOnboardingSnapshot(phase, "alice", 7, dashboardAllowed = true))
                val start = f.startVm()
                try {
                    assertEquals(phase.toString(), Screen.TeslaLogin,
                        withTimeout(5000) { start.startDestination.first { it != null } })
                } finally { start.viewModelScope.cancel() }
            }
            f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.BLOCKED, "alice", 7,
                reason = "billing_blocked", dashboardAllowed = true))
            val blockedStart = f.startVm()
            try {
                assertEquals(Screen.TeslaLogin,
                    withTimeout(5000) { blockedStart.startDestination.first { it != null } })
            } finally { blockedStart.viewModelScope.cancel() }
        } finally { Dispatchers.resetMain() }
    }

    @Test fun restoredPending401And403StillRequireOwnerConfirmation() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        try {
            for (status in listOf(401, 403)) {
                val f = Fixture()
                f.login()
                f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.PENDING, "alice", 7))
                f.carsHttpStatus = status
                val vm = f.vm()
                try {
                    withTimeout(5000) { vm.onboardingStateRestored.first { it } }
                    withTimeout(5000) { vm.postLoginOnboarding.first { it is TeslaLoginOnboardingState.PermissionRequired } }
                    awaitRequest(vm)
                    val save = vm.javaClass.getDeclaredField("onboardingPersistenceJob").apply { isAccessible = true }
                        .get(vm) as Job
                    withTimeout(5000) { save.join() }
                    val saved = f.onboard.state.first()
                    assertEquals("HTTP $status persistence was $saved", TeslaOnboardingPhase.PERMISSION_REQUIRED, saved.phase)
                    val start = f.startVm()
                    try {
                        assertEquals("HTTP $status", Screen.TeslaLogin,
                            withTimeout(5000) { start.startDestination.first { it != null } })
                        assertEquals("alice", f.sessions.current()?.userId)
                    } finally { start.viewModelScope.cancel() }
                } finally { vm.viewModelScope.cancel() }
            }
        } finally { Dispatchers.resetMain() }
    }

    @Test fun realPairingRequirementStillWaitsForOwnerWithoutBackgroundConfiguration() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.login()
        f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.CHECKING, "alice", 7))
        f.pairingReply = TelemetryPairingStatus(status = "pairing_required", configSynced = false,
            updatedAt = "2026-11-29T00:00:00Z")
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            withTimeout(5000) { vm.postLoginOnboarding.first { it is TeslaLoginOnboardingState.PairingRequired } }
            assertFalse(vm.openDashboardAfterLogin.value)
            assertEquals("A background status check must not configure the vehicle", 0, f.configureCalls.get())
            vm.continueAfterTeslaPairing()
            assertTrue("Owner-selected continue should navigate", vm.openDashboardAfterLogin.value)
            assertTrue(vm.consumeDashboardAfterLogin())
            assertEquals("alice", f.sessions.current()?.userId)
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun continueDecisionDoesNotCarryIntoANewLoginEpoch() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(7); f.login()
        f.pairingReply = TelemetryPairingStatus(status = "waiting_vehicle", configSynced = false)
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.retryTeslaOnboarding()
            withTimeout(5000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Pending } }
            vm.continueAfterTeslaOnboarding()
            awaitPersistence(vm)
            val continued = f.onboard.state.first()
            assertTrue("Continue persistence was $continued",
                continued.phase == TeslaOnboardingPhase.PENDING && continued.dashboardAllowed)
            assertTrue(vm.consumeDashboardAfterLogin())
            f.sessions.save("new", "r", 3600, "alice")
            f.pairingReply = TelemetryPairingStatus(status = "permission_required", configSynced = false)
            vm.retryTeslaOnboarding(); awaitRequest(vm)
            awaitPersistence(vm)
            val saved = awaitSnapshot(f, vm, "PERMISSION_REQUIRED") { it.phase == TeslaOnboardingPhase.PERMISSION_REQUIRED }
            assertFalse("An earlier login's continue decision must not carry to a new login", saved.dashboardAllowed)
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun unknownPendingStatusAutomaticallyRequestsDashboard() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(7); f.login()
        f.pairingReply = TelemetryPairingStatus(status = "future_status", configSynced = false)
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.retryTeslaOnboarding(); awaitRequest(vm)
            assertEquals(TeslaLoginOnboardingState.Pending, vm.postLoginOnboarding.value)
            assertTrue(vm.openDashboardAfterLogin.value)
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun explicitContinueAfterAnErrorReturnsToDashboardForTheSameLogin() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.login()
        val priorLogin = f.sessions.loginIdentitySnapshot()
        f.onboard.save(TeslaOnboardingSnapshot(TeslaOnboardingPhase.BLOCKED, "alice", 7,
            reason = "telemetry_error", dashboardAllowed = true, loginEpoch = priorLogin.second,
            modeEpoch = f.modes.persistentIdentityEpoch()))
        val vm = f.vm(ExchangeAuthApi { Response.error(401, "".toResponseBody()) })
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.markDashboardVisible()
            // A failed incoming ticket reveals login without starting a new reauthorization.
            vm.handleAuthorizationCallback(callback("failed-ticket-after-dashboard"))
            awaitRequest(vm)
            assertTrue(vm.revealLoginError.value)
            vm.consumeRevealLoginError()
            assertFalse(vm.reauthorizing.value)
            assertTrue(vm.postLoginOnboarding.value is TeslaLoginOnboardingState.Blocked)
            assertFalse("A failed ticket must not automatically navigate", vm.openDashboardAfterLogin.value)
            vm.continueAfterTeslaOnboarding()
            assertTrue("A new explicit Continue must not be suppressed by the earlier dashboard handoff",
                vm.openDashboardAfterLogin.value)
            assertTrue(vm.consumeDashboardAfterLogin())
            assertFalse("A second consumer must not replay the same Continue", vm.consumeDashboardAfterLogin())
            assertEquals(priorLogin, f.sessions.loginIdentitySnapshot())
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun latePermissionAndBlockedResultsDoNotSwallowTheContinueEvent() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        try {
            for (status in listOf("permission_required", "billing_blocked")) {
                val f = Fixture()
                f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(7); f.login()
                f.pairingReply = TelemetryPairingStatus(status = "waiting_vehicle", configSynced = false)
                val vm = f.vm()
                try {
                    withTimeout(5000) { vm.onboardingStateRestored.first { it } }
                    vm.retryTeslaOnboarding()
                    withTimeout(5000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Pending } }
                    vm.continueAfterTeslaOnboarding()
                    assertTrue(vm.openDashboardAfterLogin.value)
                    f.pairingReply = TelemetryPairingStatus(status = status, configSynced = false)
                    awaitRequest(vm)
                    assertEquals("$status must not replace an unconsumed navigation", TeslaLoginOnboardingState.Pending,
                        vm.postLoginOnboarding.value)
                    assertFalse("A late owner action must remain visible before navigation", vm.consumeDashboardAfterLogin())
                    if (status == "permission_required")
                        assertTrue(vm.postLoginOnboarding.value is TeslaLoginOnboardingState.PermissionRequired)
                    else assertTrue(vm.postLoginOnboarding.value is TeslaLoginOnboardingState.Blocked)
                    assertFalse(vm.openDashboardAfterLogin.value)
                    vm.continueAfterTeslaOnboarding()
                    assertTrue("Owner can explicitly continue after seeing $status", vm.openDashboardAfterLogin.value)
                    assertTrue(vm.consumeDashboardAfterLogin())
                } finally { vm.viewModelScope.cancel() }
            }
        } finally { Dispatchers.resetMain() }
    }

    @Test fun oldContinueEventCannotNavigateAfterAccountLoginOrModeChanges() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        try {
            for (change in listOf("account", "login_epoch", "mode")) {
                val f = Fixture()
                f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(7); f.login()
                f.pairingReply = TelemetryPairingStatus(status = "waiting_vehicle", configSynced = false)
                val vm = f.vm()
                try {
                    withTimeout(5000) { vm.onboardingStateRestored.first { it } }
                    vm.retryTeslaOnboarding()
                    withTimeout(5000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Pending } }
                    vm.continueAfterTeslaOnboarding()
                    assertTrue(vm.openDashboardAfterLogin.value)
                    when (change) {
                        "account" -> f.sessions.save("b", "r", 3600, "bob")
                        "login_epoch" -> f.sessions.save("new", "r", 3600, "alice")
                        else -> f.modes.set(ConnectionMode.SELF_HOSTED)
                    }
                    assertFalse("Old event survived $change", vm.consumeDashboardAfterLogin())
                    assertFalse(vm.openDashboardAfterLogin.value)
                } finally { vm.viewModelScope.cancel() }
            }
        } finally { Dispatchers.resetMain() }
    }

    @Test fun readyFromASecondCheckCannotHideAnUnconsumedPermissionRequirement() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(7); f.login()
        f.pairingReply = TelemetryPairingStatus(status = "waiting_vehicle", configSynced = false)
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.retryTeslaOnboarding()
            withTimeout(5000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Pending } }
            vm.continueAfterTeslaOnboarding()
            f.pairingReply = TelemetryPairingStatus(status = "permission_required", configSynced = false)
            awaitRequest(vm)
            f.pairingReply = TelemetryPairingStatus(status = "ready", configSynced = true)
            vm.checkVehicleSetupAutomatically(7)
            val job = vm.javaClass.getDeclaredField("automaticVehicleCheckJob").apply { isAccessible = true }.get(vm) as Job
            withTimeout(5000) { job.join() }
            assertFalse("Permission must be shown before navigating", vm.consumeDashboardAfterLogin())
            assertTrue("A concurrent Ready must not hide a required owner permission action",
                vm.postLoginOnboarding.value is TeslaLoginOnboardingState.PermissionRequired)
            vm.continueAfterTeslaOnboarding()
            assertTrue(vm.consumeDashboardAfterLogin())
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun latePermissionWithoutCarRequiresOwnerBeforeNavigation() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(7); f.login()
        f.pairingReply = TelemetryPairingStatus(status = "waiting_vehicle", configSynced = false)
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.retryTeslaOnboarding()
            withTimeout(5000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Pending } }
            vm.continueAfterTeslaOnboarding()
            val generation = vm.javaClass.getDeclaredField("requestGeneration").apply { isAccessible = true }
                .get(vm) as java.util.concurrent.atomic.AtomicLong
            val publish = vm.javaClass.declaredMethods.single { it.name == "publishPermissionRequired" && it.parameterCount == 3 }
            publish.isAccessible = true
            publish.invoke(vm, null, "permission_required", generation.get())
            assertFalse("Null-car permission must not be bypassed", vm.consumeDashboardAfterLogin())
            val state = vm.postLoginOnboarding.value as TeslaLoginOnboardingState.PermissionRequired
            assertNull(state.carId)
            assertFalse(vm.consumeDashboardAfterLogin())
            vm.continueAfterTeslaOnboarding()
            assertTrue(vm.consumeDashboardAfterLogin())
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun sameSessionCanContinueAfterPriorRequestGenerationIsInvalidated() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(7); f.login()
        f.pairingReply = TelemetryPairingStatus(status = "waiting_vehicle", configSynced = false)
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.retryTeslaOnboarding()
            withTimeout(5000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Pending } }
            vm.cancelReauthorization()
            vm.continueAfterTeslaOnboarding()
            assertTrue("A current owner action must not be rejected solely because an old request ended",
                vm.openDashboardAfterLogin.value)
            assertTrue(vm.consumeDashboardAfterLogin())
            assertEquals("alice", f.sessions.current()?.userId)
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun changedIdentityCannotContinueAfterPriorRequestIsInvalidated() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        try {
            for (change in listOf("account", "login_epoch", "mode")) {
                val f = Fixture()
                f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(7); f.login()
                f.pairingReply = TelemetryPairingStatus(status = "waiting_vehicle", configSynced = false)
                val vm = f.vm()
                try {
                    withTimeout(5000) { vm.onboardingStateRestored.first { it } }
                    vm.retryTeslaOnboarding()
                    withTimeout(5000) { vm.postLoginOnboarding.first { it == TeslaLoginOnboardingState.Pending } }
                    when (change) {
                        "account" -> f.sessions.save("b", "r", 3600, "bob")
                        "login_epoch" -> f.sessions.save("new", "r", 3600, "alice")
                        else -> f.modes.set(ConnectionMode.SELF_HOSTED)
                    }
                    vm.cancelReauthorization()
                    vm.continueAfterTeslaOnboarding()
                    assertFalse("Stale onboarding survived $change", vm.openDashboardAfterLogin.value)
                } finally { vm.viewModelScope.cancel() }
            }
        } finally { Dispatchers.resetMain() }
    }

    private suspend fun assertNewTicketFailureDoesNotOpenOldAccount(httpStatus: Int) {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot())
        f.selection.setCurrentCarId(7)
        f.login("alice")
        val priorLogin = f.sessions.loginIdentitySnapshot()
        val exchangeCalls = AtomicInteger()
        val ticket = "fresh-failed-$httpStatus"
        val auth = ExchangeAuthApi { request ->
            assertEquals(ticket, request.ticket)
            exchangeCalls.incrementAndGet()
            Response.error(httpStatus, "".toResponseBody())
        }
        val vm = f.vm(auth)
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.reauthorize { }
            assertTrue(vm.reauthorizing.value)
            vm.handleAuthorizationCallback(callback(ticket))
            awaitRequest(vm)

            assertEquals(1, exchangeCalls.get())
            assertEquals("A failed new ticket must preserve the existing login", priorLogin,
                f.sessions.loginIdentitySnapshot())
            assertFalse("HTTP $httpStatus for a new ticket must not navigate using Alice's session",
                vm.openDashboardAfterLogin.value)
            assertTrue("A rejected ticket must remain in the explicit authorization flow", vm.reauthorizing.value)
            assertTrue(vm.uiState.value is TeslaLoginUiState.Error)
            assertTrue(vm.revealLoginError.value)
            assertEquals(TeslaLoginOnboardingState.Idle, vm.postLoginOnboarding.value)
            assertEquals("A failed ticket must not start onboarding for the old account", 0, f.pairingReads.get())
            assertEquals(7, f.selection.currentCarId.first())
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun newTicket401CannotNavigateUsingAnExistingAliceSession() = runBlocking {
        assertNewTicketFailureDoesNotOpenOldAccount(401)
    }

    @Test fun newTicket403CannotNavigateUsingAnExistingAliceSession() = runBlocking {
        assertNewTicketFailureDoesNotOpenOldAccount(403)
    }

    @Test fun successfulNewTicketChangesAccountAndDuplicateCallbacksDoNotExchangeAgain() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot())
        f.selection.setCurrentCarId(7)
        f.login("alice")
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val exchangeCalls = AtomicInteger()
        val ticket = "fresh-success-bob"
        val auth = ExchangeAuthApi { request ->
            assertEquals(ticket, request.ticket)
            exchangeCalls.incrementAndGet()
            entered.complete(Unit)
            release.await()
            f.cars = listOf(CarData(22, vehicleUid = "bob-twenty-two"))
            Response.success(TeslaAuthSessionResponse("bob-access", "bob-refresh", 3600, TeslaAuthUser("bob")))
        }
        val vm = f.vm(auth)
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.reauthorize { }
            vm.handleAuthorizationCallback(callback(ticket))
            withTimeout(5000) { entered.await() }
            vm.handleAuthorizationCallback(callback(ticket))
            assertEquals("An in-flight duplicate must not exchange again", 1, exchangeCalls.get())
            assertEquals("alice", f.sessions.current()?.userId)
            assertFalse(vm.openDashboardAfterLogin.value)

            release.complete(Unit)
            awaitRequest(vm)
            assertEquals("bob", f.sessions.current()?.userId)
            assertEquals("bob-access", f.sessions.current()?.accessToken)
            assertEquals(22, f.selection.currentCarId.first())
            assertEquals(TeslaLoginOnboardingState.Ready, vm.postLoginOnboarding.value)
            assertFalse(vm.reauthorizing.value)
            assertTrue(vm.openDashboardAfterLogin.value)
            assertEquals(1, f.pairingReads.get())
            val acceptedLogin = f.sessions.loginIdentitySnapshot()

            vm.consumeDashboardAfterLogin()
            assertFalse(vm.openDashboardAfterLogin.value)
            vm.handleAuthorizationCallback(callback(ticket))
            awaitRequest(vm)
            assertEquals("A successfully handled ticket must not exchange again", 1, exchangeCalls.get())
            assertEquals(acceptedLogin, f.sessions.loginIdentitySnapshot())
            assertEquals(22, f.selection.currentCarId.first())
            assertEquals(TeslaLoginOnboardingState.Ready, vm.postLoginOnboarding.value)
            assertTrue(vm.openDashboardAfterLogin.value)
        } finally { release.complete(Unit); vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun nonOneFirstCarIsPersistedBeforeDashboardNavigationAndSurvivesRecreation() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(1); f.login()
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.retryTeslaOnboarding()
            awaitRequest(vm)
            assertEquals(TeslaLoginOnboardingState.Ready, vm.postLoginOnboarding.value)
            assertTrue(vm.openDashboardAfterLogin.value)
            assertEquals("The selected /cars row must reach every main navigation consumer", 7,
                SettingsRepository(f.app).currentCarId.first())
        } finally {
            try {
                vm.viewModelScope.coroutineContext[Job]?.cancelAndJoin()
            } finally {
                Dispatchers.resetMain()
            }
        }
    }

    @Test fun accountChangeRepairsOldGlobalSelectionUsingOnlyCurrentAuthenticatedCars() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(7); f.login("bob")
        f.cars = listOf(CarData(22, vehicleUid = "bob-twenty-two"))
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.retryTeslaOnboarding(); awaitReady(vm)
            assertEquals(22, f.selection.currentCarId.first())
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }

    @Test fun invalidOwnershipProofNeverWritesSelectionOrStartsPairing() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(1); f.login()
        f.cars = listOf(CarData(7, vehicleUid = null))
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.retryTeslaOnboarding(); awaitReady(vm)
            assertTrue("Missing current UID must fail closed", vm.postLoginOnboarding.value is TeslaLoginOnboardingState.Blocked)
            assertEquals(1, f.selection.currentCarId.first())
            assertEquals(0, f.pairingReads.get())
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }
    @Test fun actualLogoutViewModelCompletesAfterSameLoginRefreshButRejectsFreshSameUserLogin() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        try {
            for (freshLogin in listOf(false, true)) {
                val f = Fixture()
                f.onboard.save(TeslaOnboardingSnapshot()); f.login()
                val entered = CompletableDeferred<Unit>()
                val release = CompletableDeferred<Unit>()
                val completed = CompletableDeferred<Unit>()
                val api = object : TeslaAuthApi {
                    override suspend fun startAuthorization(termsVersion: String, privacyVersion: String): Response<TeslaAuthStartResponse> = error("Unused")
                    override suspend fun exchange(request: TeslaAuthExchangeRequest): Response<TeslaAuthSessionResponse> = error("Unused")
                    override suspend fun deleteAccount(authorization: String): Response<TeslaAccountDeletionResponse> = error("Unused")
                    override suspend fun logout(authorization: String): Response<Unit> {
                        entered.complete(Unit); release.await(); return Response.success(Unit)
                    }
                }
                val vm = f.vm(api)
                try {
                    withTimeout(5000) { vm.onboardingStateRestored.first { it } }
                    vm.logout { completed.complete(Unit) }
                    withTimeout(5000) { entered.await() }
                    if (freshLogin) f.sessions.save("new-a", "new-r", 3600, "alice")
                    else {
                        val captured = f.sessions.identitySnapshot()
                        assertTrue(f.sessions.rotateIfCurrent(captured.first!!, captured.second, "a2", "r2", 3600))
                    }
                    release.complete(Unit)
                    val job = vm.javaClass.getDeclaredField("requestJob").apply { isAccessible = true }.get(vm) as Job
                    withTimeout(5000) { job.join() }
                    if (freshLogin) {
                        assertEquals("new-a", f.sessions.current()?.accessToken)
                        assertFalse(completed.isCompleted)
                    } else {
                        assertNull("Explicit logout must survive a same-login refresh", f.sessions.current())
                        assertTrue(completed.isCompleted)
                    }
                } finally { release.complete(Unit); vm.viewModelScope.cancel() }
            }
        } finally { Dispatchers.resetMain() }
    }

    @Test fun legacyStatusRepositoryRetainsTheReceivedUnitsAndOptionalMetadata() = runBlocking {
        val f = Fixture()
        f.login()
        val result = f.repository.getCarStatus(7) as ApiResult.Success
        assertEquals(Units("mi", "psi", "F"), result.data.units)
        assertEquals(123.0, result.data.status.odometer!!, 0.0)
        assertEquals("fleet_api", result.metadata?.source)
        assertEquals("2026-10-26T01:02:03Z", result.metadata?.observedAt)
    }

    @Test fun lateCarListFromPriorLoginCannotPersistSelectionAfterSameUserLoginOrAccountAba() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        try {
            for (aba in listOf(false, true)) {
                val f = Fixture()
                f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(1); f.login()
                f.beforeCars = {
                    if (aba) f.sessions.save("b", "br", 3600, "bob")
                    f.sessions.save("new-a", "new-r", 3600, "alice")
                }
                val vm = f.vm()
                try {
                    withTimeout(5000) { vm.onboardingStateRestored.first { it } }
                    vm.retryTeslaOnboarding()
                    val job = vm.javaClass.getDeclaredField("requestJob").apply { isAccessible = true }.get(vm) as Job
                    withTimeout(5000) { job.join() }
                    assertEquals(1, f.selection.currentCarId.first())
                    assertEquals(0, f.pairingReads.get())
                    assertFalse(vm.openDashboardAfterLogin.value)
                } finally { vm.viewModelScope.cancel() }
            }
        } finally { Dispatchers.resetMain() }
    }

    @Test fun duplicateAuthenticatedCarIdsCannotBeSelectedOrPaired() = runBlocking {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val f = Fixture()
        f.onboard.save(TeslaOnboardingSnapshot()); f.selection.setCurrentCarId(1); f.login()
        f.cars = listOf(CarData(7, vehicleUid = "first"), CarData(7, vehicleUid = "second"))
        val vm = f.vm()
        try {
            withTimeout(5000) { vm.onboardingStateRestored.first { it } }
            vm.retryTeslaOnboarding(); awaitReady(vm)
            assertTrue(vm.postLoginOnboarding.value is TeslaLoginOnboardingState.Blocked)
            assertEquals(1, f.selection.currentCarId.first())
            assertEquals(0, f.pairingReads.get())
        } finally { vm.viewModelScope.cancel(); Dispatchers.resetMain() }
    }
}
