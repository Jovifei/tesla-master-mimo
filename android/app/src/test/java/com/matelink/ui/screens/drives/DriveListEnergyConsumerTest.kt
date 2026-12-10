package com.matelink.ui.screens.drives

import com.matelink.data.api.models.DriveData
import com.matelink.data.api.models.DriveOdometerDetails
import com.matelink.data.api.models.EnergyContract
import com.matelink.data.api.models.EnergyMetric
import com.matelink.data.sync.toSyncSummary
import com.matelink.domain.analytics.DriveEnergySource
import com.matelink.domain.analytics.asCachedDetail
import com.matelink.domain.analytics.resolveDriveEnergy
import com.matelink.domain.analytics.toAnalysisDriveData
import com.matelink.domain.analytics.withResolvedDriveEnergy
import org.junit.Assert.*
import org.junit.Test

class DriveListEnergyConsumerTest {
    private fun gapFillDrive(start: String, end: String, observedStart: String, energy: Double,
        distance: Double, coverage: Double, ratio: Double, fill: Double): DriveData {
        val raw = """{"value_kwh":$energy,"method":"pack_power_integral","measurement_point":"battery_terminal","source":"telemetry_mqtt","source_field":"PackVoltage*PackCurrent","quality":"estimated","reason":"calibrated_pack_power_estimate","start_date":"$start","end_date":"$end","observed_start_at":"$observedStart","time_basis":"collector_received_at","coverage_kind":"time","coverage_seconds":$coverage,"coverage_ratio":$ratio,"calibration_basis":"same_vehicle_charge_counter_soc","calibration_sample_count":232,"current_polarity":"positive_current_charging","gap_fill_method":"last_valid_sample","gap_fill_seconds":$fill}"""
        val moshi = com.squareup.moshi.Moshi.Builder().add(com.squareup.moshi.kotlin.reflect.KotlinJsonAdapterFactory()).build()
        val metric = moshi.adapter(EnergyMetric::class.java).fromJson(raw)!!
        return DriveData(7, startDate = start, endDate = end, source = "telemetry_mqtt",
            odometerDetails = DriveOdometerDetails(distance = distance), energyContract = EnergyContract(netEnergy = metric))
    }

    @Test fun realGapFillContractsReachListAndDashboardCards() {
        val drives = listOf(
            gapFillDrive("2026-12-08T00:21:56.438053Z", "2026-12-08T00:38:27.442233Z",
                "2026-12-08T00:22:03.457984348Z", 0.899263, 5.49,
                770.9697607070001, 0.7779682228050744, 213.01448794500004) to "16.4",
            gapFillDrive("2026-12-08T12:06:02.960409Z", "2026-12-08T12:15:45.699190Z",
                "2026-12-08T12:06:03.001002045Z", 0.523240, 3.0300001439172775,
                481.67863811400053, 0.8265772826847447, 101.019549841) to "17.3"
        )
        drives.forEach { (drive, expected) ->
            val summary = drive.toSyncSummary(-7)!!
            listOf(drive.historyEnergy(), drive.historyEnergy(summary.toQualifiedHistoryMetrics()),
                summary.toAnalysisDriveData().historyEnergy()).forEach { card ->
                assertEquals(drive.netEnergyKwh!!, card.energyKwh!!, 1e-9)
                assertEquals(drive.energyContract!!.netEnergy!!.coverageRatio!!, card.coverageRatio!!, 0.0)
                assertTrue(card.isEstimated)
                assertEquals("≈$expected", driveHistoryEfficiencyText(card))
            }
        }
    }

    @Test fun gapFillHistoryMetricsRejectDifferentWindow() {
        val drive = gapFillDrive("2026-12-08T12:06:02.960409Z", "2026-12-08T12:15:45.699190Z",
            "2026-12-08T12:06:03.001002045Z", 0.523240, 3.0300001439172775,
            481.67863811400053, 0.8265772826847447, 101.019549841)
        val metrics = drive.toSyncSummary(-7)!!.toQualifiedHistoryMetrics()
        assertNull(drive.copy(startDate = "2026-12-08T12:06:03Z").historyEnergy(metrics).energyKwh)
    }

    private fun drive(energy: Double?) = DriveData(4,
        startDate = "2026-10-12T00:00:00Z", endDate = "2026-10-12T00:01:00Z",
        source = "teslamate_archive", odometerDetails = DriveOdometerDetails(distance = 2.0),
        energyConsumedNet = energy)

    @Test fun listAndDashboardDisplayQualifiedEfficiencyPer100Km() {
        val drive = drive(0.5)
        val saved = drive.toSyncSummary(-7)!!
        val card = drive.historyEnergy(saved.toQualifiedHistoryMetrics())
        assertEquals(0.5, card.energyKwh ?: Double.NaN, 1e-12)
        assertEquals(250.0, card.efficiencyWhKm ?: Double.NaN, 1e-12)
        assertEquals(visualTripNumber(25.0), driveHistoryEfficiencyText(card))
        assertEquals(visualTripNumber(25.0),
            driveHistoryEfficiencyText(saved.toAnalysisDriveData().historyEnergy()))
    }

    @Test fun listCardPreservesSignedNetEnergyAndEfficiency() {
        val drive = drive(-0.5)
        val card = drive.historyEnergy(drive.toSyncSummary(-7)!!.toQualifiedHistoryMetrics())
        assertEquals(-0.5, card.energyKwh ?: Double.NaN, 1e-12)
        assertEquals(-250.0, card.efficiencyWhKm ?: Double.NaN, 1e-12)
        assertEquals(visualTripNumber(-25.0), driveHistoryEfficiencyText(card))
    }

    @Test fun listCardDistinguishesRealZeroFromMissingEnergy() {
        assertEquals(0.0, drive(0.0).historyEnergy().energyKwh ?: Double.NaN, 0.0)
        assertNull(drive(null).historyEnergy().energyKwh)
        assertEquals(visualTripNumber(0.0), driveHistoryEfficiencyText(drive(0.0).historyEnergy()))
        assertNull(driveHistoryEfficiencyText(drive(null).historyEnergy()))
        val withoutDistance = drive(0.5).copy(odometerDetails = DriveOdometerDetails(distance = 0.0))
        assertNull(driveHistoryEfficiencyText(withoutDistance.historyEnergy()))
    }

    @Test fun detailSavedToRoomRestoresSocCapacityEstimateInListAndOfflineReload() {
        val initialDrive = DriveData(
            driveId = 101,
            startDate = "2026-10-12T08:00:00Z",
            endDate = "2026-10-12T08:30:00Z",
            source = "telemetry_mqtt",
            odometerDetails = DriveOdometerDetails(distance = 20.0),
            batteryDetails = com.matelink.data.api.models.DriveBatteryDetails(startBatteryLevel = 80, endBatteryLevel = 75),
            energyConsumedNet = null
        )
        val initialSummary = initialDrive.toSyncSummary(carId = 1)!!

        val detail = com.matelink.data.api.models.DriveDetail(
            driveId = 101,
            startDate = "2026-10-12T08:00:00Z",
            endDate = "2026-10-12T08:30:00Z",
            source = "telemetry_mqtt",
            odometerDetails = DriveOdometerDetails(distance = 20.0),
            batteryDetails = com.matelink.data.api.models.DriveBatteryDetails(startBatteryLevel = 80, endBatteryLevel = 75),
            energyConsumedNet = null
        )

        // 1. Detail resolves energy using vehicle capacity (78.4 kWh for Long Range)
        val resolved = detail.resolveDriveEnergy(batteryCapacityKwh = 78.4)
        assertEquals(DriveEnergySource.SOC_CAPACITY_ESTIMATE, resolved.estimate.source)
        assertEquals(3.92, resolved.estimate.energyKwh ?: Double.NaN, 1e-12)

        // 2. Room database enrichment with withResolvedDriveEnergy
        val enrichedSummary = initialSummary.withResolvedDriveEnergy(detail, resolved)

        // 3. Offline list reload parses summary into analysis drive
        val reloadedDrive = enrichedSummary.toAnalysisDriveData()
        val reloadedMetrics = enrichedSummary.toQualifiedHistoryMetrics()

        assertEquals(3.92, reloadedDrive.netEnergyKwh ?: Double.NaN, 1e-12)
        assertEquals(196.0, reloadedDrive.efficiencyWhKm ?: Double.NaN, 1e-12)
        assertEquals("soc_capacity_estimate", reloadedMetrics.source)

        // 4. UI presentation on DrivesScreen card
        val card = reloadedDrive.historyEnergy(reloadedMetrics)
        assertEquals(3.92, card.energyKwh ?: Double.NaN, 1e-12)
        assertEquals(196.0, card.efficiencyWhKm ?: Double.NaN, 1e-12)
        assertEquals("≈${visualTripNumber(19.6)}", driveHistoryEfficiencyText(card))

        // 5. Offline detail reopen (cached.toAnalysisDriveData().asCachedDetail().resolveDriveEnergy())
        val offlineDetail = reloadedDrive.asCachedDetail().resolveDriveEnergy()
        assertEquals(DriveEnergySource.SOC_CAPACITY_ESTIMATE, offlineDetail.estimate.source)
        assertEquals(3.92, offlineDetail.estimate.energyKwh ?: Double.NaN, 1e-12)
        assertEquals(196.0, offlineDetail.estimate.efficiencyWhKm ?: Double.NaN, 1e-12)
    }

    @Test fun listCardDirectlyEstimatesEnergyFromSocWhenUnenriched() {
        val driveWithSocChange = DriveData(
            driveId = 102,
            startDate = "2026-10-12T21:10:00+08:00",
            endDate = "2026-10-12T21:20:00+08:00",
            source = "telemetry_mqtt",
            odometerDetails = DriveOdometerDetails(distance = 3.3),
            batteryDetails = com.matelink.data.api.models.DriveBatteryDetails(startBatteryLevel = 65, endBatteryLevel = 64),
            durationMin = 10,
            energyConsumedNet = null
        )
        // Resolves via Tier 4 directly on list card using 60.0 kWh standard capacity
        val card = driveWithSocChange.historyEnergy(metrics = null, batteryCapacityKwh = 60.0)
        assertEquals(0.60, card.energyKwh ?: Double.NaN, 1e-12)
        assertEquals(181.818, card.efficiencyWhKm ?: Double.NaN, 1e-2)
        assertEquals(DriveDetailEnergySource.SOC_CAPACITY_ESTIMATE, card.source)
    }

    @Test fun unchangedIntegerSocWithoutEnergyEvidenceRemainsUnknown() {
        val shortTrip = DriveData(
            driveId = 103,
            startDate = "2026-10-13T08:49:00+08:00",
            endDate = "2026-10-13T08:52:00+08:00",
            source = "telemetry_mqtt",
            odometerDetails = DriveOdometerDetails(distance = 0.8),
            batteryDetails = com.matelink.data.api.models.DriveBatteryDetails(startBatteryLevel = 60, endBatteryLevel = 60),
            durationMin = 3,
            energyConsumedNet = null
        )
        val card = shortTrip.historyEnergy(metrics = null, batteryCapacityKwh = 60.0)
        assertNull(card.energyKwh)
        assertNull(card.efficiencyWhKm)
        assertNull(card.source)
    }
}
