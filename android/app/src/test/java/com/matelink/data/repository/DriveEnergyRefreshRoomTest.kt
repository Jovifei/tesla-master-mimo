package com.matelink.data.repository

import android.app.Application
import androidx.room.Room
import com.matelink.data.api.models.*
import com.matelink.data.local.StatsDatabase
import com.matelink.data.sync.toSyncSummary
import com.matelink.data.sync.HistoryResourceFixture
import com.matelink.domain.analytics.*
import com.matelink.ui.screens.drives.historyEnergy
import com.matelink.ui.screens.drives.toQualifiedHistoryMetrics
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, application = Application::class, sdk = [28])
class DriveEnergyRefreshRoomTest {
    @get:Rule val temp = TemporaryFolder()
    private val raw = DriveData(4, startDate = "2026-11-29T00:00:00Z",
        endDate = "2026-11-29T00:01:00Z", source = "telemetry_mqtt",
        sourceInstanceId = "stream-A", sourceId = "session-4", sourceRecordId = "session-4",
        qualityState = "observed", batteryDetails = DriveBatteryDetails(80, 79),
        lengthUnit = "km", odometerDetails = DriveOdometerDetails(distance = 2.0))
    private val placeholder = EnergyContract(netEnergy = EnergyMetric(
        source = "telemetry_mqtt", quality = "unknown", reason = "no_verified_driving_net_energy"))
    private fun open() = Room.databaseBuilder(RuntimeEnvironment.getApplication(), StatsDatabase::class.java,
        File(temp.root, "energy.db").absolutePath).allowMainThreadQueries().build()

    @Test fun gapFillContractSurvivesSparseRefreshAndRoomReopen() = runBlocking {
        val metric = EnergyMetric(valueKwh = 0.523240, method = "pack_power_integral",
            measurementPoint = "battery_terminal", source = "telemetry_mqtt",
            sourceField = "PackVoltage*PackCurrent", quality = "estimated",
            reason = "calibrated_pack_power_estimate", startDate = raw.startDate, endDate = raw.endDate,
            observedStartAt = raw.startDate, timeBasis = "collector_received_at", coverageKind = "time",
            coverageSeconds = 48.0, coverageRatio = 0.8, gapFillMethod = "last_valid_sample",
            gapFillSeconds = 12.0, calibrationBasis = "same_vehicle_charge_counter_soc",
            calibrationSampleCount = 232, currentPolarity = "positive_current_charging")
        val drive = raw.copy(energyContract = EnergyContract(netEnergy = metric))
        var db = open()
        try {
            db.driveSummaryDao().upsert(drive.toSyncSummary(-7)!!)
            val sparse = drive.asCachedDetail().copy(batteryDetails = null, energyContract = placeholder)
            db.driveSummaryDao().mergeResolvedDetail(-7, sparse, sparse.resolveDriveEnergy()) {}
            db.close()
            db = open()
            val row = db.driveSummaryDao().get(-7, raw.driveId)!!
            val saved = row.toAnalysisDriveData()
            val card = saved.historyEnergy(row.toQualifiedHistoryMetrics())
            assertEquals(0.523240, card.energyKwh!!, 1e-9)
            assertEquals(0.8, card.coverageRatio!!, 0.0)
            assertTrue(card.isEstimated)
            assertEquals(0.523240, saved.netEnergyKwh!!, 1e-9)
            assertEquals(metric, saved.energyContract!!.netEnergy)
            assertEquals(0.523240, saved.asCachedDetail().resolveDriveEnergy().estimate.energyKwh!!, 1e-9)
        } finally { if (db.isOpen) db.close() }
    }

    @Test fun neutralSummaryCanBeAutomaticallyCalculatedWithoutDetailNetwork() = runBlocking {
        val f = HistoryResourceFixture(File(temp.root, "automatic-energy.db"))
        try {
            f.initialize()
            val history = UnifiedHistoryRepository(f.apiRepo, f.vehicleContexts,
                f.db.driveSummaryDao(), f.db.chargeSummaryDao())
            val proof = (history.resolveContext(1) as ApiResult.Success).data
            val carId = f.localId(1)
            val row = raw.copy(energyContract = placeholder).toSyncSummary(carId)!!
            f.db.driveSummaryDao().upsert(row)
            assertTrue(row.canEnrichPower(proof))
            val before = f.calls.toList()
            enrichDriveHistoryEnergy(proof, listOf(row), f.apiRepo, f.db,
                HistoryDetailRepository(f.db.historyDetailDao()), mutableMapOf()) {}
            val saved = f.db.driveSummaryDao().get(carId, 4)!!
            assertEquals(0.6, saved.toAnalysisDriveData().netEnergyKwh ?: Double.NaN, 1e-12)
            assertEquals(300.0, saved.toAnalysisDriveData().efficiencyWhKm!!, 1e-12)
            assertEquals(before, f.calls.toList())
            assertEquals(HistorySummaryEvidenceCodec.sourceJson(row.apiEvidence),
                HistorySummaryEvidenceCodec.sourceJson(saved.apiEvidence))
            assertFalse(raw.copy(energyContract = EnergyContract(netEnergy = EnergyMetric(
                reason = "counter_reset"))).toSyncSummary(carId)!!.canEnrichPower(proof))
        } finally { f.close() }
    }

    @Test fun malformedPlaceholderCannotEnableListCardSocFallback() {
        assertEquals(0.6, raw.copy(energyContract = placeholder).historyEnergy().energyKwh!!, 1e-12)
        listOf(placeholder.copy(version = 2), placeholder.copy(netEnergy = placeholder.netEnergy!!.copy(
            source = "another_source")), placeholder.copy(netEnergy = placeholder.netEnergy!!.copy(
            startDate = "malformed"))).forEach { rejected ->
            assertNull(raw.copy(energyContract = rejected).historyEnergy().energyKwh)
            val row = raw.copy(energyContract = rejected)
            assertNull(row.historyEnergy(row.toSyncSummary(-7)!!.toQualifiedHistoryMetrics()).energyKwh)
            assertNull(raw.historyEnergy(row.toSyncSummary(-7)!!.toQualifiedHistoryMetrics()).energyKwh)
        }
    }

    @Test fun fleetScalarCannotOverrideSocCalculationOrUnknownEvidence() {
        val unqualified = raw.copy(energyConsumedNet = 123.0, energyContract = placeholder)
        assertEquals(0.6, unqualified.historyEnergy().energyKwh!!, 1e-12)
        assertEquals(0.6, unqualified.asCachedDetail().resolveDriveEnergy().estimate.energyKwh!!, 1e-12)
        assertNull(unqualified.copy(batteryDetails = null).historyEnergy().energyKwh)
    }

    @Test fun neutralCardCannotBorrowMismatchedMetricsOrConflictedRecord() {
        val detail = raw.asCachedDetail()
        val metrics = raw.toSyncSummary(-7)!!.withResolvedDriveEnergy(detail,
            detail.resolveDriveEnergy()).toQualifiedHistoryMetrics()
        assertNull(raw.copy(source = "another_source", energyContract = placeholder.copy(
            netEnergy = placeholder.netEnergy!!.copy(source = "another_source"))).historyEnergy(metrics).energyKwh)
        assertNull(raw.copy(energyContract = placeholder, sourceId = "conflicting-record")
            .historyEnergy().energyKwh)
        assertNull(raw.copy(energyContract = placeholder).historyEnergy(metrics.copy(
            energyKwh = 1.2, historySource = null)).energyKwh)
    }

    @Test fun newerUnqualifiedMetricsCannotBorrowOldRowEnergy() {
        val detail = raw.asCachedDetail()
        val old = raw.toSyncSummary(-7)!!.withResolvedDriveEnergy(detail, detail.resolveDriveEnergy(60.0))
            .toAnalysisDriveData()
        assertEquals(0.6, old.netEnergyKwh!!, 1e-12)
        listOf(EnergyContract(netEnergy = EnergyMetric(source = raw.source, reason = "counter_reset")),
            placeholder.copy(version = 2), old.energyContract!!.copy(version = 2)).forEach { revoked ->
            val metrics = raw.copy(energyContract = revoked).toSyncSummary(-7)!!.toQualifiedHistoryMetrics()
            assertNull(metrics.energyKwh)
            assertNull(old.historyEnergy(metrics).energyKwh)
        }
    }

    @Test fun newerEnergyWithUnknownDistanceCannotBorrowOldRowEfficiency() {
        val detail = raw.asCachedDetail()
        val old = raw.toSyncSummary(-7)!!.withResolvedDriveEnergy(detail, detail.resolveDriveEnergy(60.0))
            .toAnalysisDriveData()
        val next = raw.copy(odometerDetails = null)
        val nextDetail = next.asCachedDetail()
        val metrics = next.toSyncSummary(-7)!!.withResolvedDriveEnergy(nextDetail,
            nextDetail.resolveDriveEnergy(90.0)).toQualifiedHistoryMetrics()
        assertNull(metrics.efficiencyWhKm)
        val card = old.historyEnergy(metrics)
        assertEquals(0.9, card.energyKwh!!, 1e-12)
        assertNull(card.efficiencyWhKm)
    }

    @Test fun missingEnergyPlaceholderPreservesVerifiedSameWindowAfterRoomReopen() = runBlocking {
        var db = open()
        try {
            val dao = db.driveSummaryDao()
            val original = raw.toSyncSummary(-7)!!
            dao.upsert(original)
            val detail = raw.asCachedDetail()
            dao.mergeResolvedDetail(-7, detail, detail.resolveDriveEnergy(60.0)) {}
            assertEquals(0.6, dao.get(-7, 4)!!.energyConsumed!!, 1e-12)
            val sparse = detail.copy(batteryDetails = null, energyContract = placeholder)
            assertNull(sparse.resolveDriveEnergy().estimate.energyKwh)
            dao.mergeResolvedDetail(-7, sparse, sparse.resolveDriveEnergy()) {}
            db.close()
            db = open()
            val saved = db.driveSummaryDao().get(-7, 4)!!
            assertEquals(0.6, saved.energyConsumed ?: Double.NaN, 1e-12)
            assertEquals(300.0, saved.toAnalysisDriveData().efficiencyWhKm!!, 1e-12)
            assertEquals("estimated", saved.toAnalysisDriveData().energyContract!!.netEnergy!!.quality)
            assertEquals(HistorySummaryEvidenceCodec.sourceJson(original.apiEvidence),
                HistorySummaryEvidenceCodec.sourceJson(saved.apiEvidence))
        } finally { if (db.isOpen) db.close() }
    }

    @Test fun placeholderDoesNotBlockStrongerVerifiedCapacity() = runBlocking {
        val db = open()
        try {
            val dao = db.driveSummaryDao()
            dao.upsert(raw.toSyncSummary(-7)!!)
            val detail = raw.asCachedDetail().copy(energyContract = placeholder)
            dao.mergeResolvedDetail(-7, detail, detail.resolveDriveEnergy()) {}
            dao.refineResolvedCapacity(-7, detail, detail.resolveDriveEnergy(
                90.0, capacityBasis = "api_reported_current_capacity")) {}
            val saved = dao.get(-7, 4)!!
            assertEquals(0.9, saved.energyConsumed ?: Double.NaN, 1e-12)
            assertEquals("api_reported_current_capacity", saved.toAnalysisDriveData().energyContract!!.netEnergy!!.capacityBasis)
        } finally { db.close() }
    }

    @Test fun delayedCapacityCannotRefineAReplacedSourceRecordOrInstance() = runBlocking {
        val db = open()
        try {
            val dao = db.driveSummaryDao()
            val expected = raw.asCachedDetail().copy(energyContract = placeholder)
            val proposal = expected.resolveDriveEnergy(90.0, capacityBasis = "api_reported_current_capacity")
            listOf(raw.copy(sourceInstanceId = "stream-B"),
                raw.copy(sourceId = "session-other", sourceRecordId = "session-other")).forEach { other ->
                val detail = other.asCachedDetail()
                val saved = other.toSyncSummary(-7)!!.withResolvedDriveEnergy(detail, detail.resolveDriveEnergy(60.0))
                dao.upsert(saved)
                assertNull(dao.refineResolvedCapacity(-7, expected, proposal) {})
                assertEquals(saved, dao.get(-7, 4))
            }
        } finally { db.close() }
    }

    @Test fun explicitUnknownAndChangedWindowStillInvalidateOldEnergy() = runBlocking {
        val db = open()
        try {
            val dao = db.driveSummaryDao()
            val detail = raw.asCachedDetail()
            val original = raw.toSyncSummary(-7)!!.withResolvedDriveEnergy(detail, detail.resolveDriveEnergy(60.0))
            listOf(
                detail.copy(batteryDetails = null, energyContract = EnergyContract(netEnergy = EnergyMetric(
                    source = "telemetry_mqtt", quality = "unknown", reason = "counter_reset"))),
                detail.copy(batteryDetails = null, startDate = "2026-11-29T00:00:05Z", energyContract = placeholder),
                detail.copy(batteryDetails = null, energyContract = placeholder.copy(version = 2)),
                detail.copy(batteryDetails = null, energyContract = placeholder.copy(
                    netEnergy = placeholder.netEnergy!!.copy(unit = "Wh"))),
                detail.copy(batteryDetails = null, energyContract = placeholder.copy(
                    netEnergy = placeholder.netEnergy!!.copy(source = "other_source"))),
                detail.copy(batteryDetails = null, energyContract = placeholder.copy(
                    netEnergy = placeholder.netEnergy!!.copy(valueKwh = 1.5))),
                detail.copy(batteryDetails = null, energyContract = placeholder.copy(
                    netEnergy = placeholder.netEnergy!!.copy(method = "drive_power_integral"))),
                detail.copy(batteryDetails = null, energyContract = placeholder.copy(
                    netEnergy = placeholder.netEnergy!!.copy(coveredEnergyKwh = 0.3))),
                detail.copy(batteryDetails = null, energyContract = placeholder.copy(
                    netEnergy = placeholder.netEnergy!!.copy(startDate = "2026-11-28T00:00:00Z")))
            ).forEach { replacement ->
                dao.upsert(original)
                dao.mergeResolvedDetail(-7, replacement, replacement.resolveDriveEnergy()) {}
                assertNull(dao.get(-7, 4)!!.energyConsumed)
            }
        } finally { db.close() }
    }

    @Test fun historyRefreshKeepsDetailEnergyAndTheActualNewRawPlaceholder() = runBlocking {
        var db = open()
        try {
            val dao = db.driveSummaryDao()
            val detail = raw.asCachedDetail()
            dao.upsert(raw.toSyncSummary(-7)!!.withResolvedDriveEnergy(detail, detail.resolveDriveEnergy(60.0)))
            val incoming = raw.copy(energyContract = placeholder).toSyncSummary(-7)!!
            dao.upsertPreservingEvidence(listOf(incoming))
            db.close()
            db = open()
            val saved = db.driveSummaryDao().get(-7, 4)!!
            assertEquals(0.6, saved.toAnalysisDriveData().netEnergyKwh ?: Double.NaN, 1e-12)
            assertEquals(HistorySummaryEvidenceCodec.sourceJson(incoming.apiEvidence),
                HistorySummaryEvidenceCodec.sourceJson(saved.apiEvidence))
            assertEquals(placeholder, saved.toRawAnalysisDriveData().energyContract)
        } finally { if (db.isOpen) db.close() }
    }

    @Test fun historyPlaceholderRecomputesCorrectedSocInsteadOfKeepingOldEnergy() = runBlocking {
        val db = open()
        try {
            val dao = db.driveSummaryDao()
            val detail = raw.asCachedDetail()
            dao.upsert(raw.toSyncSummary(-7)!!.withResolvedDriveEnergy(detail, detail.resolveDriveEnergy(60.0)))
            val incoming = raw.copy(batteryDetails = DriveBatteryDetails(80, 78),
                energyContract = placeholder).toSyncSummary(-7)!!
            dao.upsertPreservingEvidence(listOf(incoming))
            val saved = dao.get(-7, 4)!!
            assertEquals(1.2, saved.toAnalysisDriveData().netEnergyKwh ?: Double.NaN, 1e-12)
            assertEquals(600.0, saved.toAnalysisDriveData().efficiencyWhKm!!, 1e-12)
            assertEquals(78, saved.toAnalysisDriveData().endBatteryLevel)
            assertEquals(HistorySummaryEvidenceCodec.sourceJson(incoming.apiEvidence),
                HistorySummaryEvidenceCodec.sourceJson(saved.apiEvidence))
        } finally { db.close() }
    }

    @Test fun conflictingSourceRecordCannotBorrowCachedEnergy() = runBlocking {
        val db = open()
        try {
            val dao = db.driveSummaryDao()
            val detail = raw.asCachedDetail()
            val original = raw.toSyncSummary(-7)!!.withResolvedDriveEnergy(detail, detail.resolveDriveEnergy(60.0))
            dao.upsert(original)
            val other = detail.copy(batteryDetails = null, sourceId = "session-other",
                sourceRecordId = "session-other", energyContract = placeholder)
            try {
                dao.mergeResolvedDetail(-7, other, other.resolveDriveEnergy()) {}
                fail("different source record accepted")
            } catch (_: IllegalArgumentException) { }
            assertEquals(original, dao.get(-7, 4))
        } finally { db.close() }
    }
    @Test fun coveredDetailSurvivesSparseDetailAndListRefreshWithoutChangingRawReceipt() = runBlocking {
        var db = open()
        try {
            val subset = EnergyMetric(valueKwh = -0.125, unit = "kWh", source = raw.source,
                method = "pack_power_integral", measurementPoint = "battery_terminal",
                startDate = raw.startDate, endDate = raw.endDate, coverageSeconds = 30.0, coverageRatio = 0.5)
            for (contract in listOf(null, placeholder)) {
                val withoutSoc = raw.copy(batteryDetails = null, energyContract = contract)
                val initial = withoutSoc.toSyncSummary(-7)!!
                var dao = db.driveSummaryDao()
                dao.upsert(initial)
                val detail = withoutSoc.asCachedDetail().copy(coveredNetEnergy = subset)
                assertNotNull("the source detail must contain verified coverage", detail.verifiedCoveredNetEnergy())
                dao.mergeResolvedDetail(-7, detail, detail.resolveDriveEnergy()) {}
                assertNotNull("the first Room merge must retain coverage",
                    dao.get(-7, 4)!!.toAnalysisDriveData().verifiedCoveredNetEnergy())
                val sparse = detail.copy(coveredNetEnergy = null)
                dao.mergeResolvedDetail(-7, sparse, sparse.resolveDriveEnergy()) {}
                assertNotNull("the sparse detail merge must retain coverage",
                    dao.get(-7, 4)!!.toAnalysisDriveData().verifiedCoveredNetEnergy())

                val refresh = withoutSoc.copy(startAddress = "new address").toSyncSummary(-7)!!
                dao.upsertPreservingEvidence(listOf(refresh))
                assertNotNull("the list refresh must retain detail coverage",
                    dao.get(-7, 4)!!.toAnalysisDriveData().verifiedCoveredNetEnergy())
                db.close()
                db = open()
                dao = db.driveSummaryDao()
                val saved = dao.get(-7, 4)!!
                val result = saved.toAnalysisDriveData()
                assertEquals(-0.125, result.verifiedCoveredNetEnergy()!!.valueKwh!!, 0.0)
                assertEquals(-0.125, result.asCachedDetail().verifiedCoveredNetEnergy()!!.valueKwh!!, 0.0)
                assertNull(result.netEnergyKwh)
                assertNull(result.efficiencyWhKm)
                assertEquals(HistorySummaryEvidenceCodec.sourceJson(refresh.apiEvidence),
                    HistorySummaryEvidenceCodec.sourceJson(saved.apiEvidence))

                val revoked = sparse.copy(energyContract = EnergyContract(netEnergy = EnergyMetric(
                    source = raw.source, quality = "unknown", reason = "counter_reset")))
                dao.mergeResolvedDetail(-7, revoked, revoked.resolveDriveEnergy()) {}
                assertNull(dao.get(-7, 4)!!.toAnalysisDriveData().verifiedCoveredNetEnergy())
            }
        } finally { if (db.isOpen) db.close() }
    }

    @Test fun coveredListReceiptSurvivesSparseListAndKeepsLatestRawSource() = runBlocking {
        var db = open()
        try {
            val subset = EnergyMetric(valueKwh = 0.0, unit = "kWh", source = raw.source,
                method = "pack_power_integral", measurementPoint = "battery_terminal",
                startDate = raw.startDate, endDate = raw.endDate, coverageSeconds = 30.0, coverageRatio = 0.5)
            for (contract in listOf(null, placeholder)) {
                var dao = db.driveSummaryDao()
                val initial = raw.copy(batteryDetails = null, energyContract = contract, coveredNetEnergy = subset)
                assertNotNull("the source list must contain verified coverage", initial.verifiedCoveredNetEnergy())
                dao.upsert(initial.toSyncSummary(-7)!!)
                assertNotNull("the first Room row must retain coverage",
                    dao.get(-7, 4)!!.toAnalysisDriveData().verifiedCoveredNetEnergy())
                val refresh = initial.copy(coveredNetEnergy = null, startAddress = "new address").toSyncSummary(-7)!!
                dao.upsertPreservingEvidence(listOf(refresh))
                assertNotNull("the sparse list refresh must retain coverage",
                    dao.get(-7, 4)!!.toAnalysisDriveData().verifiedCoveredNetEnergy())
                db.close()
                db = open()
                dao = db.driveSummaryDao()
                val saved = dao.get(-7, 4)!!
                assertEquals(0.0, saved.toAnalysisDriveData().verifiedCoveredNetEnergy()!!.valueKwh!!, 0.0)
                assertEquals(HistorySummaryEvidenceCodec.sourceJson(refresh.apiEvidence),
                    HistorySummaryEvidenceCodec.sourceJson(saved.apiEvidence))
                assertNull(saved.toRawAnalysisDriveData().coveredNetEnergy)

                val revoke = initial.copy(coveredNetEnergy = null, energyContract = EnergyContract(netEnergy = EnergyMetric(
                    source = raw.source, quality = "unknown", reason = "counter_reset"))).toSyncSummary(-7)!!
                dao.upsertPreservingEvidence(listOf(revoke))
                assertNull(dao.get(-7, 4)!!.toAnalysisDriveData().verifiedCoveredNetEnergy())
            }
        } finally { if (db.isOpen) db.close() }
    }

    @Test fun coveredDetailIsNotCarriedAcrossWindowOrInvalidReplacement() = runBlocking {
        val db = open()
        try {
            val dao = db.driveSummaryDao()
            val base = raw.copy(batteryDetails = null, energyContract = placeholder)
            val subset = EnergyMetric(valueKwh = 0.25, unit = "kWh", source = raw.source,
                method = "pack_power_integral", measurementPoint = "battery_terminal",
                startDate = raw.startDate, endDate = raw.endDate, coverageSeconds = 30.0, coverageRatio = 0.5)
            val detail = base.asCachedDetail().copy(coveredNetEnergy = subset)
            assertNotNull("the source detail must contain verified coverage", detail.verifiedCoveredNetEnergy())
            val original = base.toSyncSummary(-7)!!.withResolvedDriveEnergy(detail, detail.resolveDriveEnergy())
            assertNotNull("the saved detail must retain verified coverage",
                original.toAnalysisDriveData().verifiedCoveredNetEnergy())
            listOf(detail.copy(coveredNetEnergy = subset.copy(source = "teslamate_archive")),
                detail.copy(startDate = "2026-11-29T00:00:05Z", coveredNetEnergy = null),
                detail.copy(coveredNetEnergy = subset.copy(coverageRatio = 0.9))).forEach { replacement ->
                dao.upsert(original)
                dao.mergeResolvedDetail(-7, replacement, replacement.resolveDriveEnergy()) {}
                assertNull(dao.get(-7, 4)!!.toAnalysisDriveData().verifiedCoveredNetEnergy())
            }
            dao.upsert(original)
            val differentRecord = detail.copy(sourceId = "different", sourceRecordId = "different")
            assertTrue(runCatching {
                dao.mergeResolvedDetail(-7, differentRecord, differentRecord.resolveDriveEnergy()) {}
            }.isFailure)
            assertNotNull(dao.get(-7, 4)!!.toAnalysisDriveData().verifiedCoveredNetEnergy())

            val full = detail.copy(coveredNetEnergy = null, energyContract = EnergyContract(netEnergy = EnergyMetric(
                valueKwh = 1.0, unit = "kWh", source = raw.source, method = "api_reported_net",
                measurementPoint = "reported_net", quality = "reported", startDate = raw.startDate, endDate = raw.endDate)))
            dao.mergeResolvedDetail(-7, full, full.resolveDriveEnergy()) {}
            val saved = dao.get(-7, 4)!!.toAnalysisDriveData()
            assertEquals(1.0, saved.netEnergyKwh!!, 0.0)
            assertNull(saved.verifiedCoveredNetEnergy())
        } finally { db.close() }
    }

}
