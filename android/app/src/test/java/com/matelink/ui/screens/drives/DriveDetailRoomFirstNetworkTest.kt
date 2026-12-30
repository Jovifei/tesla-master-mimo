package com.matelink.ui.screens.drives

import android.app.Application
import androidx.lifecycle.viewModelScope
import com.matelink.data.api.OpenMeteoApi
import com.matelink.data.api.models.DriveData
import com.matelink.data.api.models.DriveOdometerDetails
import com.matelink.data.api.models.EnergyContract
import com.matelink.data.api.models.EnergyMetric
import com.matelink.data.repository.HistoryDetailRepository
import com.matelink.data.repository.UnifiedHistoryRepository
import com.matelink.data.repository.WeatherRepository
import com.matelink.data.sync.HistoryResourceFixture
import com.matelink.data.sync.toSyncSummary
import com.matelink.domain.TripDetector
import com.matelink.domain.TripRepository
import java.io.File
import java.lang.reflect.Proxy
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Actual Room + actual VM + intercepted HTTP; the held network cannot hide a verified cold cache. */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [28], manifest = Config.NONE)
class DriveDetailRoomFirstNetworkTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun gapFillDetailSurvivesColdRoomAndFailedIdentityDiscovery() = runBlocking<Unit> {
        val fixture = HistoryResourceFixture(File(temp.root, "gap-fill-room-first.db"))
        val entered = CompletableDeferred<Unit>()
        val gate = CompletableDeferred<Unit>()
        Dispatchers.setMain(UnconfinedTestDispatcher())
        var vm: DriveDetailViewModel? = null
        try {
            fixture.initialize()
            val context = fixture.vehicleContexts.cachedContextForRemote(1)!!
            val start = "2026-10-14T00:00:00Z"
            val end = "2026-10-14T00:01:00Z"
            val metric = EnergyMetric(valueKwh = 0.6, method = "pack_power_integral",
                measurementPoint = "battery_terminal", source = "telemetry_mqtt",
                sourceField = "PackVoltage*PackCurrent", quality = "estimated",
                reason = "calibrated_pack_power_estimate", startDate = start, endDate = end,
                observedStartAt = start, timeBasis = "collector_received_at", coverageKind = "time",
                coverageSeconds = 48.0, coverageRatio = 0.8, gapFillMethod = "last_valid_sample",
                gapFillSeconds = 12.0, calibrationBasis = "same_vehicle_charge_counter_soc",
                calibrationSampleCount = 4, currentPolarity = "positive_current_charging")
            val drive = DriveData(64, startDate = start, endDate = end, source = "telemetry_mqtt",
                qualityState = "observed", odometerDetails = DriveOdometerDetails(distance = 3.0),
                energyContract = EnergyContract(netEnergy = metric))
            fixture.db.driveSummaryDao().upsert(drive.toSyncSummary(context.localHistoryCarId)!!)
            fixture.reopen()
            fixture.status = { 503 }
            fixture.onRequest = { path -> if (path.endsWith("/cars")) {
                entered.complete(Unit)
                gate.await()
            } }
            val trips = TripRepository(fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao(),
                fixture.db.aggregateDao(), fixture.db.savedTripDao(), TripDetector())
            val noWeather = Proxy.newProxyInstance(OpenMeteoApi::class.java.classLoader,
                arrayOf(OpenMeteoApi::class.java)) { _, _, _ -> error("No route weather must be requested") } as OpenMeteoApi
            val page = DriveDetailViewModel(fixture.apiRepo, fixture.db.driveSummaryDao(),
                UnifiedHistoryRepository(fixture.apiRepo, fixture.vehicleContexts, fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao()),
                WeatherRepository(noWeather), trips, fixture.geocodingRepository, fixture.db,
                HistoryDetailRepository(fixture.db.historyDetailDao()))
            vm = page
            page.loadDriveDetail(1, 64)
            withTimeout(10_000) { entered.await() }
            val cached = page.uiState.value.stats!!.energy
            assertEquals(0.6, cached.energyKwh!!, 1e-9)
            assertEquals(200.0, cached.efficiencyWhKm!!, 1e-9)
            assertEquals(0.8, cached.coverageRatio!!, 0.0)
            assertTrue(cached.isEstimated)
            gate.complete(Unit)
            val failed = withTimeout(10_000) { page.uiState.first { !it.isLoading && !it.isRefreshing } }
            val retained = failed.stats!!.energy
            assertEquals(0.6, retained.energyKwh!!, 1e-9)
            assertEquals(0.8, retained.coverageRatio!!, 0.0)
            assertTrue(retained.isEstimated)
        } finally {
            gate.complete(Unit)
            vm?.viewModelScope?.coroutineContext?.get(Job)?.cancelAndJoin()
            fixture.close()
            Dispatchers.resetMain()
        }
    }

    @Test fun cachedDetailIsPublishedBeforeSlowIdentityDiscoveryAndSurvivesNetworkFailure() = runBlocking<Unit> {
        val fixture = HistoryResourceFixture(File(temp.root, "drive-room-first.db"))
        val entered = CompletableDeferred<Unit>()
        val gate = CompletableDeferred<Unit>()
        Dispatchers.setMain(UnconfinedTestDispatcher())
        var vm: DriveDetailViewModel? = null
        try {
            fixture.initialize()
            val context = fixture.vehicleContexts.cachedContextForRemote(1)!!
            fixture.db.driveSummaryDao().upsert(DriveData(64, startDate="2026-10-14T00:00:00Z",
                endDate="2026-10-14T00:01:00Z", source="teslamate_archive", sourceInstanceId="archive-A",
                qualityState="observed", startAddress="cached A", endAddress="cached B").toSyncSummary(context.localHistoryCarId)!!)
            fixture.reopen()
            fixture.status = { 503 }
            fixture.onRequest = { path -> if (path.endsWith("/cars")) {
                entered.complete(Unit)
                gate.await()
            } }
            val trips = TripRepository(fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao(),
                fixture.db.aggregateDao(), fixture.db.savedTripDao(), TripDetector())
            val noWeather = Proxy.newProxyInstance(OpenMeteoApi::class.java.classLoader,
                arrayOf(OpenMeteoApi::class.java)) { _, _, _ -> error("No distance/route weather must be requested") } as OpenMeteoApi
            val page = DriveDetailViewModel(fixture.apiRepo, fixture.db.driveSummaryDao(),
                UnifiedHistoryRepository(fixture.apiRepo, fixture.vehicleContexts, fixture.db.driveSummaryDao(), fixture.db.chargeSummaryDao()),
                WeatherRepository(noWeather), trips, fixture.geocodingRepository, fixture.db,
                HistoryDetailRepository(fixture.db.historyDetailDao()))
            vm = page
            page.loadDriveDetail(1, 64)
            withTimeout(10_000) { entered.await() }
            assertEquals("cold Room cache must precede the held provider request", 64, page.uiState.value.driveDetail?.driveId)
            assertEquals("cached A", page.uiState.value.driveDetail?.startAddress)
            assertFalse(page.uiState.value.isLoading)
            gate.complete(Unit)
            val failedRefresh = withTimeout(10_000) { page.uiState.first { !it.isLoading && !it.isRefreshing } }
            assertEquals(64, failedRefresh.driveDetail?.driveId)
            assertEquals("cached A", failedRefresh.driveDetail?.startAddress)
        } finally {
            gate.complete(Unit)
            vm?.viewModelScope?.coroutineContext?.get(Job)?.cancelAndJoin()
            fixture.close()
            Dispatchers.resetMain()
        }
    }
}
