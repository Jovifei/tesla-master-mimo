package com.matelink.data.sync

import android.app.Application
import androidx.work.*
import androidx.work.impl.WorkDatabase
import androidx.work.impl.WorkManagerImpl
import androidx.work.impl.utils.futures.SettableFuture
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLog
import java.io.File
import java.util.UUID
import java.util.concurrent.Executor

/** Actual DataSyncWorker.doWork, initialized repository, fake HTTP, disk WorkManager and Room.
 * Database/manager reconstruction simulates process recreation; no physical device claim. */
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [28])
class HistoryWorkContinuationTest {
    @get:Rule val temp = TemporaryFolder()
    private val ownedManagers = mutableListOf<WorkManagerImpl>()
    private suspend fun initialize(fixture: HistoryResourceFixture): WorkManagerImpl {
        // This fixture installs intercepted HTTP; never inherit mock-provider
        // selection from another test's application settings DataStore.
        com.matelink.data.repository.SettingsRepository(fixture.context).setMockMode(false)
        // Android Startup may already initialize its default manager in the rendered test manifest.
        // Build the actual manager directly, then bind only this Robolectric sandbox's delegate.
        val manager = Class.forName("androidx.work.impl.WorkManagerImplExtKt")
            .getMethod("createWorkManager", android.content.Context::class.java, Configuration::class.java)
            .invoke(null, fixture.context, Configuration.Builder().build()) as WorkManagerImpl
        manager.cancelAllWork().result.get()
        WorkManagerImpl.setDelegate(manager)
        ownedManagers += manager
        return manager
    }
    @org.junit.After fun releaseDelegate() {
        ownedManagers.lastOrNull()?.cancelAllWork()?.result?.get()
        WorkManagerImpl.setDelegate(null)
        ownedManagers.forEach { it.workDatabase.close() }
    }

    private fun worker(fixture: HistoryResourceFixture, manager: WorkManagerImpl, input: Data): DataSyncWorker {
        val completed = { SettableFuture.create<Void>().apply { set(null) } }
        val params = WorkerParameters(UUID.randomUUID(), input, listOf(DataSyncWorker.TAG),
            WorkerParameters.RuntimeExtras(), 0, 0, Executor { it.run() }, manager.workTaskExecutor,
            WorkerFactory.getDefaultWorkerFactory(), ProgressUpdater { _, _, _ -> completed() },
            ForegroundUpdater { _, _, _ -> completed() })
        return DataSyncWorker(fixture.context, params, fixture.apiRepo, fixture.repo, fixture.syncManager, fixture.log)
    }
    private suspend fun input(fixture: HistoryResourceFixture, ids: List<Int> = listOf(1, 2)): Data = workDataOf(
        "history_sync_intent" to "DETAIL_CONTINUATION", "history_scope_epoch" to fixture.repo.captureContinuationFence(),
        "history_car_ids" to ids.toIntArray(), "history_car_proof" to fixture.repo.continuationCarProof(ids))

    @Test fun actualWorkerPersistsContinuationReopensAndExplicitlyRebuildsAfterCancelWithoutCloudWrites() = runBlocking(kotlinx.coroutines.Dispatchers.IO) {
        val fixture = HistoryResourceFixture(File(temp.root, "worker.db"))
        try {
            fixture.initialize(cloud = true); fixture.seed(1, 351, 500); fixture.seed(2, 1, 1)
            var manager = initialize(fixture)
            val actual = worker(fixture, manager, input(fixture))
            val result = actual.doWork()
            val logs = fixture.log.logs.value
            // Only fixed event counters: no request URLs, tokens, identities or
            // throwable messages from the underlying diagnostic buffer.
            val logSummary = mapOf(
                "starts" to logs.count { it.contains("[DataSyncWorker] Starting data sync worker") },
                "foregroundUnavailable" to logs.count { it.contains("Could not set foreground service") },
                "unexpectedFailures" to logs.count { it.contains("Unexpected error in sync worker") },
                "networkRetries" to logs.count { it.contains("Network error, will retry") },
                "geocodingScheduled" to logs.count { it.contains("Ensured geocoding worker is scheduled") }
            )
            assertTrue("result=${result.javaClass.simpleName}; httpCalls=${fixture.calls.size}; logEvents=$logSummary",
                result is ListenableWorker.Result.Success)
            assertEquals(20, fixture.calls.size)
            val first = manager.getWorkInfosForUniqueWork(DataSyncWorker.WORK_NAME).get().single()
            val saved = requireNotNull(manager.workDatabase.workSpecDao().getWorkSpec(first.id.toString()))
            assertEquals("DETAIL_CONTINUATION", saved.input.getString("history_sync_intent"))
            assertNotNull(saved.input.getString("history_scope_epoch"))
            assertTrue(saved.input.keyValueMap.keys.none { it.contains("token") })
            // Reconstruct WorkManager over its actual existing disk DB and preserve exact queued task identity.
            val coldDatabase = WorkDatabase.create(fixture.context, manager.configuration.executor, manager.configuration.clock, false)
            val cold = Class.forName("androidx.work.impl.WorkManagerImplExtKt")
                .getMethod("createWorkManager", android.content.Context::class.java, Configuration::class.java,
                    androidx.work.impl.utils.taskexecutor.TaskExecutor::class.java, WorkDatabase::class.java)
                .invoke(null, fixture.context, manager.configuration, manager.workTaskExecutor, coldDatabase) as WorkManagerImpl
            ownedManagers += cold
            WorkManagerImpl.setDelegate(cold); manager = cold
            val restored = requireNotNull(manager.workDatabase.workSpecDao().getWorkSpec(first.id.toString()))
            assertEquals(saved.input, restored.input)
            assertEquals(WorkInfo.State.ENQUEUED, restored.state)
            fixture.reopen()
            fixture.calls.clear()
            assertTrue(worker(fixture, manager, restored.input).doWork() is ListenableWorker.Result.Success)
            assertEquals(20, fixture.calls.size)
            assertTrue(fixture.calls.all { it.matches(Regex("/api/v1/cars/[12]/(drives|charges)/[0-9]+")) })
            manager.cancelUniqueWork(DataSyncWorker.WORK_NAME).result.get()
            assertTrue(manager.getWorkInfosForUniqueWork(DataSyncWorker.WORK_NAME).get().all { it.state == WorkInfo.State.CANCELLED })
            val rebuilt = worker(fixture, manager, input(fixture))
            rebuilt.scheduleDetailContinuation(fixture.repo.captureContinuationFence(), listOf(1, 2), fixture.repo.continuationCarProof(listOf(1, 2)), 0)
            val after = manager.getWorkInfosForUniqueWork(DataSyncWorker.WORK_NAME).get()
            assertTrue(after.any { it.state == WorkInfo.State.ENQUEUED && it.id != first.id })
        } finally { fixture.close() }
    }

    @Test fun oldPersistedEpochCannotRunAfterAccountABAAndRestart() = runBlocking(kotlinx.coroutines.Dispatchers.IO) {
        val fixture = HistoryResourceFixture(File(temp.root, "aba-worker.db"))
        try {
            fixture.initialize(cloud = true); fixture.seed(1, 3, 3)
            val manager = initialize(fixture)
            val old = input(fixture)
            fixture.sessions.save("synthetic-B", "synthetic-refresh", 3600, "synthetic-other-account")
            fixture.sessions.save("synthetic-A2", "synthetic-refresh", 3600, "synthetic-account")
            fixture.reopen()
            assertTrue(worker(fixture, manager, old).doWork() is ListenableWorker.Result.Failure)
            assertTrue("stale continuation must perform no HTTP", fixture.calls.isEmpty())
        } finally { fixture.close() }
    }

    @Test fun actualWorkerPropagatesCancellationDuringDetailDeliveryWithoutContinuationOrCloudWrites() = runBlocking {
        val fixture = HistoryResourceFixture(File(temp.root, "cancel-worker.db"))
        try {
            fixture.initialize(cloud = true); fixture.seed(1, 3, 3)
            val manager = initialize(fixture)
            val actual = worker(fixture, manager, input(fixture))
            val before = manager.getWorkInfosForUniqueWork(DataSyncWorker.WORK_NAME).get().map { it.id }
            fixture.onRequest = {
                // The HTTP response arrives after the source's ABA invalidation. The production
                // requireIdentity guard throws CancellationException before persisting the detail.
                fixture.sessions.save("synthetic-B", "synthetic-refresh", 3600, "synthetic-other-account")
                fixture.sessions.save("synthetic-A2", "synthetic-refresh", 3600, "synthetic-account")
            }
            try {
                actual.doWork()
                fail("Actual DataSyncWorker must propagate cancellation, never turn it into a Result")
            } catch (_: kotlinx.coroutines.CancellationException) { }
            assertEquals(1, fixture.calls.size)
            assertTrue(fixture.calls.single().matches(Regex("/api/v1/cars/1/drives/[0-9]+")))
            assertEquals(before, manager.getWorkInfosForUniqueWork(DataSyncWorker.WORK_NAME).get().map { it.id })
            assertEquals(3, fixture.db.driveSummaryDao().countUnprocessedDrives(fixture.localId(1),
                com.matelink.data.local.entity.SchemaVersion.DRIVE_ENERGY))
            assertEquals(3, fixture.db.chargeSummaryDao().countUnprocessedCharges(fixture.localId(1),
                com.matelink.data.local.entity.SchemaVersion.CURRENT))
        } finally { fixture.close() }
    }

    @Test fun newFullSyncStillDiscoversAndFetchesIncrementalSummaries() = runBlocking(kotlinx.coroutines.Dispatchers.IO) {
        val fixture = HistoryResourceFixture(File(temp.root, "full-worker.db"))
        try {
            fixture.initialize()
            val manager = initialize(fixture)
            assertTrue(worker(fixture, manager, Data.EMPTY).doWork() is ListenableWorker.Result.Success)
            assertTrue(fixture.calls.any { it.endsWith("/cars") })
            assertTrue(fixture.calls.any { it.endsWith("/drives") })
            assertTrue(fixture.calls.any { it.endsWith("/charges") })
        } finally { fixture.close() }
    }

    @Test fun actualSummaryAuthFailuresKeepTheirStageAndCodeWithoutLeakingResponse() = runBlocking(kotlinx.coroutines.Dispatchers.IO) {
        val fixture = HistoryResourceFixture(File(temp.root, "summary-auth-worker.db"))
        try {
            fixture.initialize()
            fixture.seed(1, 1, 1)
            val manager = initialize(fixture)
            val localCar = fixture.localId(1)
            val secret = "synthetic-private-token-and-body"
            data class Case(val drives: Int, val charges: Int, val stage: String, val code: Int, val category: String)
            val cases = listOf(
                Case(401, 200, "drives", 401, "authentication"),
                Case(200, 403, "charges", 403, "authorization"),
                Case(503, 401, "charges", 401, "authentication")
            )
            for (case in cases) {
                fixture.status = { path -> when {
                    path.endsWith("/drives") -> case.drives
                    path.endsWith("/charges") -> case.charges
                    else -> 200
                } }
                fixture.detailResponse = { path ->
                    if ((path.endsWith("/drives") && case.drives != 200) ||
                        (path.endsWith("/charges") && case.charges != 200)) """{"error":"$secret"}""" else null
                }
                fixture.log.clear()
                ShadowLog.clear()
                val result = worker(fixture, manager, Data.EMPTY).doWork()
                assertTrue("$case should be terminal", result is ListenableWorker.Result.Failure)
                val output = (result as ListenableWorker.Result.Failure).outputData
                assertEquals("failed", output.getString("history_sync_state"))
                assertEquals("auth_required", output.getString("history_sync_reason"))
                assertEquals(case.stage, output.getString("history_sync_stage"))
                assertEquals(case.code, output.getInt("history_sync_http", -1))
                assertEquals(case.category, output.getString("history_sync_category"))
                val progress = requireNotNull(fixture.syncManager.getProgressForCar(localCar))
                assertEquals(com.matelink.domain.model.SyncPhase.ERROR, progress.phase)
                assertTrue(requireNotNull(progress.message).contains("stage=${case.stage} http=${case.code} category=${case.category}"))
                val logs = fixture.log.logs.value + ShadowLog.getLogsForTag("HistorySync").map { it.msg }
                assertTrue(logs.any { it.contains("stage=${case.stage}") && it.contains("http=${case.code}") })
                if (case.drives == 503) assertTrue(logs.any { it.contains("stage=drives") && it.contains("http=503") })
                assertFalse(logs.any { it.contains(secret) })
                assertFalse(output.toString().contains(secret))
                assertNotNull(fixture.db.driveSummaryDao().get(localCar, 1))
                assertNotNull(fixture.db.chargeSummaryDao().get(localCar, 1))
            }
        } finally { fixture.close() }
    }

    @Test fun actualSummaryTransientFailuresRetryWithSafeDiagnostic() = runBlocking(kotlinx.coroutines.Dispatchers.IO) {
        val fixture = HistoryResourceFixture(File(temp.root, "summary-retry-worker.db"))
        try {
            fixture.initialize()
            val manager = initialize(fixture)
            data class Case(val drives: Int, val charges: Int, val stage: String, val code: Int, val category: String)
            for (case in listOf(Case(429, 200, "drives", 429, "rate_limited"),
                    Case(200, 503, "charges", 503, "server"))) {
                fixture.status = { path -> when {
                    path.endsWith("/drives") -> case.drives
                    path.endsWith("/charges") -> case.charges
                    else -> 200
                } }
                fixture.log.clear()
                val result = worker(fixture, manager, Data.EMPTY).doWork()
                assertTrue("$case should retry", result is ListenableWorker.Result.Retry)
                assertTrue(fixture.log.logs.value.any {
                    it.contains("stage=${case.stage} http=${case.code} category=${case.category}")
                })
            }

            val secret = "synthetic-private-host-and-token"
            fixture.status = { 200 }
            fixture.onRequest = { path ->
                if (path.endsWith("/drives")) throw java.net.UnknownHostException(secret)
            }
            fixture.log.clear()
            ShadowLog.clear()
            assertTrue(worker(fixture, manager, Data.EMPTY).doWork() is ListenableWorker.Result.Retry)
            val logs = fixture.log.logs.value + ShadowLog.getLogsForTag("HistorySync").map { it.msg }
            assertTrue(logs.any { it.contains("stage=drives") && it.contains("category=dns") })
            assertFalse(logs.any { it.contains(secret) })
        } finally { fixture.close() }
    }

    @Test fun syncDiagnosticUsesOnlyAllowlistedStageAndTypedFailureFields() {
        val secret = "synthetic-token-and-server-body"
        val error = com.matelink.data.repository.ApiResult.Error(secret, 403, details = secret)
        val summary = safeSyncFailureSummary(secret, error)
        assertEquals("stage=unknown http=403 category=authorization", summary)
        assertFalse(summary.contains(secret))
    }
}
