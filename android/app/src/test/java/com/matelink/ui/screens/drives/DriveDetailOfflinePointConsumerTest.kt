package com.matelink.ui.screens.drives

import android.app.Application
import androidx.lifecycle.viewModelScope
import com.matelink.data.api.OpenMeteoApi
import com.matelink.data.api.models.DriveData
import com.matelink.data.api.models.DriveDetail
import com.matelink.data.api.models.DriveOdometerDetails
import com.matelink.data.api.models.DrivePosition
import com.matelink.data.api.models.EnergyContract
import com.matelink.data.api.models.EnergyMetric
import com.matelink.data.local.dao.HistoryDetailDao
import com.matelink.data.repository.HistoryDetailIdentity
import com.matelink.data.repository.HistoryDetailRepository
import com.matelink.data.repository.HistoryDetailWriteResult
import com.matelink.data.repository.UnifiedHistoryRepository
import com.matelink.data.repository.WeatherRepository
import com.matelink.data.sync.HistoryResourceFixture
import com.matelink.data.sync.toSyncSummary
import com.matelink.domain.TripDetector
import com.matelink.domain.TripRepository
import com.matelink.domain.analytics.asCachedDetail
import com.matelink.domain.analytics.resolveDriveEnergy
import com.matelink.domain.analytics.withResolvedDriveEnergy
import java.io.File
import java.lang.reflect.Proxy
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Real drive VM replays scoped Room points and suppresses a damaged local trace. */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [28])
class DriveDetailOfflinePointConsumerTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun sparseSameWindowDetailRetainsVerifiedMeasurementsAndDisplaysCurrentPoints() = runBlocking {
        val fixture = HistoryResourceFixture(File(temp.root, "drive-vm-sparse.db"))
        Dispatchers.setMain(UnconfinedTestDispatcher())
        var vm: DriveDetailViewModel? = null
        val requested = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        try {
            fixture.initialize()
            val context = fixture.vehicleContexts.cachedContextForRemote(1)!!
            val start = "2026-10-14T00:00:00Z"
            val end = "2026-10-14T00:01:00Z"
            val list = DriveData(64, startDate = start, endDate = end,
                source = "teslamate_archive", sourceInstanceId = "archive-A",
                sourceId = "record-64", qualityState = "observed", lengthUnit = "km",
                odometerDetails = DriveOdometerDetails(distance = 2.0))
            val qualified = list.asCachedDetail().copy(energyContract = EnergyContract(netEnergy = EnergyMetric(
                valueKwh = 1.0, method = "api_reported_net", measurementPoint = "reported_net",
                source = list.source, quality = "reported", startDate = start, endDate = end)))
            val summary = list.toSyncSummary(context.localHistoryCarId)!!
                .withResolvedDriveEnergy(qualified, qualified.resolveDriveEnergy())
            fixture.db.driveSummaryDao().upsert(summary)
            fixture.reopen()
            fixture.onRequest = { path ->
                if (path.endsWith("/drives/64")) { requested.complete(Unit); release.await() }
            }
            fixture.detailResponse = { path -> if (path.endsWith("/drives/64")) """
                {"data":{"drive":{"drive_id":64,"start_date":"$start","end_date":"$end",
                "source":"teslamate_archive","source_instance_id":"archive-A","source_id":"record-64",
                "quality_state":"observed","odometer_details":{"odometer_start":10,"odometer_distance":null},
                "energy_contract":{"version":1,"net_energy":{"unit":"kWh","source":"teslamate_archive",
                "quality":"unknown","reason":"no_verified_driving_net_energy"}},
                "drive_details":[{"date":"$start","speed":3},{"date":"$end","speed":12}]},
                "units":{"unit_of_length":"km"}}}
            """.trimIndent() else null }
            val tripRepo = TripRepository(fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao(),
                fixture.db.aggregateDao(), fixture.db.savedTripDao(), TripDetector())
            val noWeather = Proxy.newProxyInstance(OpenMeteoApi::class.java.classLoader,
                arrayOf(OpenMeteoApi::class.java)) { _, _, _ -> error("Unexpected weather request") } as OpenMeteoApi
            val viewModel = DriveDetailViewModel(fixture.apiRepo, fixture.db.driveSummaryDao(),
                UnifiedHistoryRepository(fixture.apiRepo, fixture.vehicleContexts,
                    fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao()),
                WeatherRepository(noWeather), tripRepo, fixture.geocodingRepository,
                fixture.db, HistoryDetailRepository(fixture.db.historyDetailDao()))
            vm = viewModel
            viewModel.loadDriveDetail(1, 64)
            withTimeout(10_000) { requested.await() }
            assertEquals(2.0, viewModel.uiState.value.stats!!.distance!!, 0.0)
            assertEquals(1.0, viewModel.uiState.value.stats!!.energy.energyKwh!!, 0.0)
            release.complete(Unit)
            val updated = withTimeout(10_000) {
                viewModel.uiState.first { !it.isRefreshing && it.driveDetail?.positions?.size == 2 }
            }
            assertEquals(2.0, updated.stats!!.distance!!, 0.0)
            assertEquals(1.0, updated.stats!!.energy.energyKwh!!, 0.0)
            assertEquals(500.0, updated.stats!!.energy.efficiencyWhKm!!, 0.0)
            assertTrue(updated.showsSavedMeasurements)
            assertEquals(10.0, updated.driveDetail!!.odometerDetails!!.odometerStart!!, 0.0)
            assertEquals(3.0, updated.driveDetail!!.positions!![0].speed!!, 0.0)
            assertEquals(12.0, updated.driveDetail!!.positions!![1].speed!!, 0.0)
        } finally {
            release.complete(Unit)
            vm?.viewModelScope?.cancel()
            fixture.close()
            Dispatchers.resetMain()
        }
    }

    @Test fun summaryPrecedesBlockedPointReadThenReplaysPointsAndRejectsCorruptChunk() = runBlocking {
        val fixture = HistoryResourceFixture(File(temp.root, "drive-vm-points.db"))
        Dispatchers.setMain(UnconfinedTestDispatcher())
        var vm: DriveDetailViewModel? = null
        val pointReadStarted = CompletableDeferred<Unit>()
        val releasePointRead = CompletableDeferred<Unit>()
        try {
            fixture.initialize()
            val context = fixture.vehicleContexts.cachedContextForRemote(1)!!
            val start = "2026-10-14T00:00:00Z"
            val end = "2026-10-14T00:01:00Z"
            val list = DriveData(64, startDate = start, endDate = end,
                source = "teslamate_archive", sourceInstanceId = "archive-A",
                sourceId = "record-64", qualityState = "observed")
            fixture.db.driveSummaryDao().upsert(list.toSyncSummary(context.localHistoryCarId)!!)
            val identity = HistoryDetailIdentity.create(context, HistoryDetailIdentity.DRIVE,
                64, list.source, list.sourceInstanceId, start, end, list.sourceId)
            val detail = DriveDetail(64, startDate = start, endDate = end,
                source = list.source, sourceInstanceId = list.sourceInstanceId,
                sourceId = list.sourceId, lengthUnit = "km",
                positions = listOf(
                    DrivePosition(date = start, speed = 0.0, power = -55.0, batteryLevel = 80),
                    DrivePosition(date = start, speed = null, power = null),
                    DrivePosition(date = end, speed = 12.0, power = 10.0, batteryLevel = 79)))
            assertTrue(HistoryDetailRepository(fixture.db.historyDetailDao())
                .saveDrive(identity, detail) is HistoryDetailWriteResult.Stored)
            fixture.reopen()
            fixture.status = { 503 }

            val tripRepo = TripRepository(fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao(),
                fixture.db.aggregateDao(), fixture.db.savedTripDao(), TripDetector())
            val noWeather = Proxy.newProxyInstance(OpenMeteoApi::class.java.classLoader,
                arrayOf(OpenMeteoApi::class.java)) { _, _, _ ->
                error("Weather must not be requested for a distance-less cached drive")
            } as OpenMeteoApi
            val dao = fixture.db.historyDetailDao()
            val heldPoints = object : HistoryDetailDao by dao {
                override suspend fun latestCompleteCandidates(identityKey: String, limit: Int) =
                    dao.latestCompleteCandidates(identityKey, limit).also {
                        pointReadStarted.complete(Unit)
                        releasePointRead.await()
                    }
            }
            val viewModel = DriveDetailViewModel(fixture.apiRepo, fixture.db.driveSummaryDao(),
                UnifiedHistoryRepository(fixture.apiRepo, fixture.vehicleContexts,
                    fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao()),
                WeatherRepository(noWeather), tripRepo, fixture.geocodingRepository,
                fixture.db, HistoryDetailRepository(heldPoints))
            vm = viewModel
            viewModel.loadDriveDetail(1, 64)
            withTimeout(10_000) { pointReadStarted.await() }
            val summary = viewModel.uiState.value
            assertEquals("Room summary must be visible while points are still blocked", 64, summary.driveDetail?.driveId)
            assertFalse(summary.isLoading)
            assertNull(summary.driveDetail?.positions)
            releasePointRead.complete(Unit)
            val restored = withTimeout(10_000) { viewModel.uiState.first { it.driveDetail?.positions?.size == 3 } }
            assertEquals(3, restored.driveDetail?.positions?.size)
            assertEquals(-55.0, restored.driveDetail!!.positions!![0].power!!, 0.0)
            assertEquals(0.0, restored.driveDetail!!.positions!![0].speed!!, 0.0)
            assertEquals("history_detail_cached_total_unverified", restored.historySyncWarning)

            val receiptId = HistoryDetailRepository(fixture.db.historyDetailDao()).readDrive(identity)
                .receipt!!.receiptId
            fixture.db.openHelper.writableDatabase.execSQL(
                "UPDATE history_detail_chunks SET payload = X'00' WHERE receiptId = ? AND chunkIndex = 0",
                arrayOf(receiptId))
            viewModel.loadDriveDetail(1, 64)
            val damaged = withTimeout(10_000) {
                viewModel.uiState.first { it.historySyncWarning == "history_detail_cache_corrupt" }
            }
            assertNull(damaged.driveDetail?.positions)
            assertEquals("history_detail_cache_corrupt", damaged.historySyncWarning)
            assertFalse(damaged.isLoading)
        } finally {
            releasePointRead.complete(Unit)
            vm?.viewModelScope?.cancel()
            fixture.close()
            Dispatchers.resetMain()
        }
    }
}
