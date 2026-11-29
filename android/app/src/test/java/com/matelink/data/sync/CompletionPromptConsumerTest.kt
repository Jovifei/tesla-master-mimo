package com.matelink.data.sync

import android.app.Application
import com.matelink.data.api.models.ChargeData
import com.matelink.data.api.models.CarData
import com.matelink.data.api.models.DriveData
import com.matelink.data.local.CompletedChargeEventStore
import com.matelink.data.local.completionScopeKey
import com.matelink.ui.components.CompletedChargePromptViewModel
import java.io.File
import java.time.Instant
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Before
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, application = Application::class, sdk = [28])
class CompletionPromptConsumerTest {
    @get:Rule val temp = TemporaryFolder()
    private var previousSecurity: SecurityManager? = null

    @Before fun blockAllNetwork() {
        previousSecurity = System.getSecurityManager()
        System.setSecurityManager(object : SecurityManager() {
            override fun checkPermission(permission: java.security.Permission?) { previousSecurity?.checkPermission(permission) }
            override fun checkConnect(host: String?, port: Int) { throw SecurityException("offline test") }
            override fun checkConnect(host: String?, port: Int, context: Any?) { throw SecurityException("offline test") }
        })
    }

    @After fun restoreNetworkGuard() { System.setSecurityManager(previousSecurity) }

    private suspend fun HistoryResourceFixture.useUniqueAccount() {
        sessions.save("fixture-access", "fixture-refresh", 3600, "account-${temp.root.name}")
        val scope = vehicleContexts.captureReadScope()
        vehicleContexts.resolveVerifiedHistoryCar(CarData(1, vehicleUid = "synthetic-vehicle-1"), scope)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun eventArrivingAfterDisplayedPromptIsNotConsumedByItsDismissal() = runBlocking(Dispatchers.IO) {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val fixture = HistoryResourceFixture(File(temp.root, "prompt-consumer.db"))
        try {
            fixture.initialize(cloud = true)
            fixture.useUniqueAccount()
            val scope = fixture.vehicleContexts.captureReadScope()
            val localId = fixture.localId(1)
            val key = completionScopeKey(scope, localId, 1)
            val store = CompletedChargeEventStore(RuntimeEnvironment.getApplication())
            store.record(localId, 1, emptyList(), key)
            delay(100)
            val end = Instant.now()
            val start = end.minusSeconds(60)
            fun charge(id: Int) = ChargeData(id, startDate = start.toString(), endDate = end.toString(),
                source = "telemetry_mqtt", qualityState = "incomplete", qualityReason = "partial_or_missing_charge_counter")
                .toSyncSummary(localId)!!
            val first = charge(101)
            fixture.db.chargeSummaryDao().upsert(first)
            store.record(localId, 1, listOf(first.completionReceipt(scope.source)!!), key)
            val model = CompletedChargePromptViewModel(store, fixture.vehicleContexts, fixture.settings,
                fixture.sessions, fixture.modes, fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao())
            val displayed = withTimeout(15000) { model.pending(1).first { it != null }!! }
            val later = charge(102)
            fixture.db.chargeSummaryDao().upsert(later)
            store.record(localId, 1, listOf(later.completionReceipt(scope.source)!!), key)
            val dismissed = CompletableDeferred<Unit>()
            model.dismiss(displayed, 1) { dismissed.complete(Unit) }
            withTimeout(15000) { dismissed.await() }
            val remaining = store.events(localId, key).first()
            assertTrue("later event must remain eligible for foreground display",
                remaining.any { it.chargeId == 102 && !it.appConsumed })
            assertTrue(remaining.first { it.chargeId == 101 }.appConsumed)
            assertFalse(model.isCurrent(displayed))
            val next = withTimeout(15000) { model.pending(1).first { it != null }!! }
            assertEquals(listOf(102), next.events.map { it.chargeId })
        } finally {
            fixture.close()
            Dispatchers.resetMain()
        }
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun mixedSnapshotIsConsumedInOneStoreEmissionAndOldSnapshotCannotReopen() = runBlocking(Dispatchers.IO) {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val fixture = HistoryResourceFixture(File(temp.root, "prompt-mixed.db"))
        try {
            fixture.initialize(cloud = true)
            fixture.useUniqueAccount()
            val scope = fixture.vehicleContexts.captureReadScope()
            val localId = fixture.localId(1)
            val key = completionScopeKey(scope, localId, 1)
            val store = CompletedChargeEventStore(RuntimeEnvironment.getApplication())
            store.record(localId, 1, emptyList(), key)
            store.record(localId, 1, emptyList(), key, "drive")
            delay(100)
            val end = Instant.now()
            val start = end.minusSeconds(60).toString()
            val drive = DriveData(201, startDate = start, endDate = end.minusMillis(1).toString(),
                source = "telemetry_mqtt", qualityState = "observed").toSyncSummary(localId)!!
            val charge = ChargeData(202, startDate = start, endDate = end.toString(), source = "telemetry_mqtt",
                qualityState = "incomplete", qualityReason = "partial_or_missing_charge_counter").toSyncSummary(localId)!!
            fixture.db.driveSummaryDao().upsert(drive)
            fixture.db.chargeSummaryDao().upsert(charge)
            store.record(localId, 1, listOf(drive.completionReceipt(scope.source)!!), key, "drive")
            store.record(localId, 1, listOf(charge.completionReceipt(scope.source)!!), key)
            val model = CompletedChargePromptViewModel(store, fixture.vehicleContexts, fixture.settings,
                fixture.sessions, fixture.modes, fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao())
            val snapshot = withTimeout(15000) { model.pending(1).first { it?.events?.size == 2 }!! }
            assertEquals("charge", snapshot.latest.kind)
            try {
                store.consumeAppBatch(listOf(snapshot.events[0], snapshot.events[1].copy(scopeKey = "another-scope"))) { true }
                fail("mixed scopes must be rejected")
            } catch (_: IllegalArgumentException) { }
            store.consumeAppBatch(listOf(snapshot.latest.copy(startDate = "2020-01-01T00:00:00Z"))) { true }
            var checks = 0
            try {
                store.consumeAppBatch(snapshot.events) { ++checks == 1 }
                fail("identity change inside edit must abort both kinds")
            } catch (_: com.matelink.data.local.HistoryIdentityUnavailableException) { }
            assertTrue(store.appEvents(localId, key).first().none { it.appConsumed })
            val states = java.util.concurrent.CopyOnWriteArrayList<List<Boolean>>()
            val collecting = CompletableDeferred<Unit>()
            val collector = launch {
                store.appEvents(localId, key).collect { events ->
                    states.add(events.sortedBy { it.kind }.map { it.appConsumed })
                    collecting.complete(Unit)
                }
            }
            withTimeout(15000) { collecting.await() }
            val opened = CompletableDeferred<Unit>()
            val job = model.dismiss(snapshot, 1) { opened.complete(Unit) }!!
            assertFalse(model.isCurrent(snapshot))
            withTimeout(15000) { job.join(); opened.await() }
            withTimeout(15000) { while (states.none { it == listOf(true, true) }) delay(10) }
            assertTrue(states.contains(listOf(false, false)))
            assertFalse(states.any { it == listOf(true, false) || it == listOf(false, true) })
            assertFalse(model.isCurrent(snapshot))
            assertNull(model.dismiss(snapshot, 1))
            collector.cancelAndJoin()
        } finally {
            fixture.close()
            Dispatchers.resetMain()
        }
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun accountChangeAfterDisplayCannotConsumeOrOpenOldReceipt() = runBlocking(Dispatchers.IO) {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val fixture = HistoryResourceFixture(File(temp.root, "prompt-account.db"))
        try {
            fixture.initialize(cloud = true)
            fixture.useUniqueAccount()
            val scope = fixture.vehicleContexts.captureReadScope()
            val localId = fixture.localId(1)
            val key = completionScopeKey(scope, localId, 1)
            val store = CompletedChargeEventStore(RuntimeEnvironment.getApplication())
            store.record(localId, 1, emptyList(), key)
            delay(100)
            val end = Instant.now()
            val charge = ChargeData(303, startDate = end.minusSeconds(60).toString(), endDate = end.toString(),
                source = "telemetry_mqtt", qualityState = "incomplete", qualityReason = "partial_or_missing_charge_counter")
                .toSyncSummary(localId)!!
            fixture.db.chargeSummaryDao().upsert(charge)
            store.record(localId, 1, listOf(charge.completionReceipt(scope.source)!!), key)
            val model = CompletedChargePromptViewModel(store, fixture.vehicleContexts, fixture.settings,
                fixture.sessions, fixture.modes, fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao())
            val snapshot = withTimeout(15000) { model.pending(1).first { it != null }!! }
            fixture.sessions.save("other-access", "other-refresh", 3600, "other-account")
            var opened = false
            model.dismiss(snapshot, 1) { opened = true }!!.join()
            assertFalse(opened)
            assertFalse(store.events(localId, key).first().single().appConsumed)
        } finally {
            fixture.close()
            Dispatchers.resetMain()
        }
    }
}
