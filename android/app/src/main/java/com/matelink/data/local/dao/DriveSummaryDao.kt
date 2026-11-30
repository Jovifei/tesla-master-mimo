package com.matelink.data.local.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Upsert
import androidx.room.Transaction
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import com.matelink.data.local.HistorySourceReceiptArchive
import com.matelink.data.local.HistorySourceArchiveException
import com.matelink.data.local.entity.HistoryDetailReceipt
import com.matelink.domain.analytics.HistorySummaryEvidenceCodec
import com.matelink.data.repository.mergeStoredDrive
import com.matelink.data.local.entity.DriveSummary
import kotlinx.coroutines.flow.Flow
import com.matelink.data.api.models.DriveDetail
import com.matelink.data.api.models.forDriveEnergyResolution
import com.matelink.domain.analytics.ResolvedDriveEnergy
import com.matelink.domain.analytics.resolveDriveEnergy
import com.matelink.domain.analytics.withResolvedDriveEnergy
import com.matelink.domain.analytics.toAnalysisDriveData
import com.matelink.domain.analytics.asCachedDetail
import com.matelink.domain.analytics.sameChargeSourceInstance
import com.matelink.util.parseIsoInstant

@Dao
interface DriveSummaryDao {
    @Query("SELECT * FROM drives_summary WHERE carId = :carId AND qualityState != 'quarantined' ORDER BY startDate DESC")
    suspend fun getAllForCar(carId: Int): List<DriveSummary>

    @Query("SELECT COUNT(*) FROM drives_summary WHERE carId = :carId AND qualityState != 'quarantined'")
    suspend fun countDiagnosticHistory(carId: Int): Int

    @Query("SELECT COUNT(*) FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived') AND energyConsumed BETWEEN -1.0e100 AND 1.0e100 AND apiEvidence IS NOT NULL AND apiEvidence != '' AND energySource IN ('api', 'power_samples', 'energy_remaining_delta', 'soc_capacity_estimate')")
    suspend fun countDiagnosticEnergy(carId: Int): Int


    /** Read newest receipt, merge its detail, and roll back if the verified scope changes. */
    @Transaction
    suspend fun mergeResolvedDetail(
        carId: Int,
        detail: DriveDetail,
        proposed: ResolvedDriveEnergy? = null,
        ensureCurrent: suspend () -> Unit
    ): DriveSummary? {
        ensureCurrent()
        val newest = get(carId, detail.driveId)
        ensureCurrent()
        if (newest == null) return null
        val updated = newest.withResolvedDriveEnergy(detail, proposed ?: detail.resolveDriveEnergy())
        ensureCurrent()
        upsert(updated)
        ensureCurrent() // Throwing cancellation here rolls back the transaction, including the upsert.
        return updated
    }

    /** Optional car metadata refines capacity only; stale SOC/detail values are never written back. */
    @Transaction
    suspend fun refineResolvedCapacity(
        carId: Int,
        expected: DriveDetail,
        proposal: ResolvedDriveEnergy,
        ensureCurrent: suspend () -> Unit
    ): DriveSummary? {
        ensureCurrent()
        val newest = get(carId, expected.driveId)
        ensureCurrent()
        if (newest == null) return null
        val latest = newest.toAnalysisDriveData().asCachedDetail()
        if (latest.source != expected.source ||
            !sameChargeSourceInstance(latest.sourceInstanceId, latest.sourceRecordIdentity,
                expected.sourceInstanceId, expected.sourceRecordIdentity) ||
            parseIsoInstant(latest.startDate) == null || parseIsoInstant(latest.endDate) == null ||
            parseIsoInstant(latest.startDate) != parseIsoInstant(expected.startDate) ||
            parseIsoInstant(latest.endDate) != parseIsoInstant(expected.endDate)) return null
        val basis = proposal.evidence
        // Explicit unknown/provider contracts and stronger non-SOC results remain authoritative.
        if (expected.energyContract.forDriveEnergyResolution(expected.source, expected.startDate, expected.endDate) != null ||
            basis.capacityKwh == null || latest.netEnergyKwh == null ||
            latest.energyContract?.netEnergy?.method != "soc_capacity_estimate") return newest
        val input = latest.copy(energyContract = null, energyConsumedNet = null, consumptionNet = null)
        val recalculated = input.resolveDriveEnergy(basis.capacityKwh, basis.capacityModel, basis.capacityTrim, basis.capacityBasis)
        val updated = newest.withResolvedDriveEnergy(input, recalculated)
        ensureCurrent()
        upsert(updated)
        ensureCurrent()
        return updated
    }

    /** Serialize read/merge/upsert without deleting older records or detail aggregates. */
    @Transaction
    suspend fun upsertPreservingEvidence(rows: List<DriveSummary>) {
        persistDriveRowsWithoutEvidenceLoss(rows, ::getAnyForPersistence, ::upsert) { previous ->
            val original = HistorySourceReceiptArchive.capture(previous)
            if (original != null) archivePrior(original)
        }
    }

    /** Retain a missing detail as visible unknown; rollback a concurrent identity change. */
    @Transaction
    suspend fun markDetailTerminal404(carId: Int, id: Int, expectedEvidence: String?, ensureCurrent: suspend () -> Unit) {
        ensureCurrent()
        val newest = get(carId, id) ?: return
        if (newest.apiEvidence != expectedEvidence) return
        upsert(newest.copy(apiEvidence = HistorySummaryEvidenceCodec.markDetailTerminal404(newest.apiEvidence, carId)))
        ensureCurrent()
    }

    @Query("SELECT COUNT(*) FROM history_detail_receipts WHERE receiptId = :receiptId")
    suspend fun archiveExists(receiptId: String): Int

    @Query("SELECT COALESCE(SUM(encodedByteCount), 0) FROM history_detail_receipts WHERE state='archived_source_conflict' AND kind='archived_drive_source'")
    suspend fun archiveUsedBytes(): Long

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertConflictArchive(receipt: HistoryDetailReceipt)

    suspend fun archivePrior(receipt: HistoryDetailReceipt) {
        if (archiveExists(receipt.receiptId) > 0) return
        val maxBytes = 64L * 1024 * 1024
        val used = archiveUsedBytes()
        if (receipt.encodedByteCount < 0L || used < 0L || used > maxBytes || receipt.encodedByteCount > maxBytes - used)
            throw HistorySourceArchiveException("history_conflict_archive_budget_exceeded")
        insertConflictArchive(receipt)
    }

    // === CRUD Operations ===

    @Upsert
    suspend fun upsertAll(drives: List<DriveSummary>)

    @Upsert
    suspend fun upsert(drive: DriveSummary)

    @Query("""
        INSERT OR IGNORE INTO drives_summary (
            driveId, carId, startDate, endDate, durationMin, startAddress, endAddress,
            distance, speedMax, speedAvg, powerMax, powerMin, startBatteryLevel,
            endBatteryLevel, outsideTempAvg, insideTempAvg, energyConsumed, efficiency,
            energySource, energyCoverageSeconds, energyCoverageRatio, apiEvidence,
            qualityState, qualityReason
        )
        SELECT driveId, :targetCarId, startDate, endDate, durationMin, startAddress, endAddress,
            distance, speedMax, speedAvg, powerMax, powerMin, startBatteryLevel,
            endBatteryLevel, outsideTempAvg, insideTempAvg, energyConsumed, efficiency,
            energySource, energyCoverageSeconds, energyCoverageRatio, apiEvidence,
            qualityState, qualityReason
        FROM drives_summary WHERE carId = :legacyCarId
    """)
    suspend fun copyFromLegacy(legacyCarId: Int, targetCarId: Int)

    /** Bounded, all-quality adjacency veto. DATE parsing handles offset timestamps, not string ordering. */
    @Query("""
        SELECT EXISTS(SELECT 1 FROM drives_summary
        WHERE carId = :carId AND driveId NOT IN (:olderDriveId, :newerDriveId)
          AND (julianday(startDate) IS NULL OR julianday(startDate) < julianday(:newerDriveEnd))
          AND (julianday(endDate) IS NULL OR julianday(endDate) > julianday(:olderDriveStart)))
    """)
    suspend fun hasInterveningParkedDrive(
        carId: Int, olderDriveId: Int, newerDriveId: Int,
        olderDriveStart: String, newerDriveEnd: String
    ): Boolean

    @Query("SELECT * FROM drives_summary WHERE driveId = :driveId AND carId = :carId AND qualityState != 'quarantined'")
    suspend fun get(carId: Int, driveId: Int): DriveSummary?

    /** Preserve quarantined raw receipts too; the presentation get() intentionally hides them. */
    @Query("SELECT * FROM drives_summary WHERE carId = :carId AND driveId = :id LIMIT 1")
    suspend fun getAnyForPersistence(carId: Int, id: Int): DriveSummary?

    @Query("SELECT * FROM drives_summary WHERE carId = :carId AND qualityState != 'quarantined' ORDER BY startDate DESC")
    fun observeAll(carId: Int): Flow<List<DriveSummary>>

    /** Hidden rows must remain in the live chronology so they can block parking adjacency. */
    @Query("SELECT * FROM drives_summary WHERE carId = :carId ORDER BY startDate ASC")
    fun observeAllForAdjacency(carId: Int): Flow<List<DriveSummary>>

    @Query("SELECT MAX(driveId) FROM drives_summary WHERE carId = :carId")
    suspend fun getMaxDriveId(carId: Int): Int?

    @Query("DELETE FROM drives_summary WHERE carId = :carId")
    suspend fun deleteAllForCar(carId: Int)

    @Query("DELETE FROM drives_summary WHERE carId = :carId AND driveId = :driveId")
    suspend fun deleteDriveById(carId: Int, driveId: Int)

    @Query("DELETE FROM drives_summary WHERE carId = :carId AND driveId IN (:driveIds)")
    suspend fun deleteDrivesByIds(carId: Int, driveIds: List<Int>)

    /** All drives for a car, ordered chronologically for trip detection. */
    @Query("SELECT * FROM drives_summary WHERE carId = :carId AND qualityState != 'quarantined' ORDER BY startDate ASC")
    suspend fun getAllChronological(carId: Int): List<DriveSummary>

    /** Display filtering must happen after adjacency is proved against every stored quality. */
    @Query("SELECT * FROM drives_summary WHERE carId = :carId ORDER BY startDate ASC")
    suspend fun getAllChronologicalForAdjacency(carId: Int): List<DriveSummary>

    /** Latest drive with a non-empty endAddress to resolve last known parked location. */
    @Query("SELECT * FROM drives_summary WHERE carId = :carId AND qualityState != 'quarantined' AND endAddress != '' ORDER BY startDate DESC LIMIT 1")
    suspend fun getLatestWithEndAddress(carId: Int): DriveSummary?

    @Query("SELECT * FROM drives_summary WHERE qualityState != 'quarantined' AND endAddress != '' ORDER BY startDate DESC LIMIT 1")
    suspend fun getLatestWithEndAddressAnyCar(): DriveSummary?

    @Query("SELECT * FROM drives_summary WHERE qualityState != 'quarantined' ORDER BY startDate DESC LIMIT 1")
    suspend fun getLatestAnyCar(): DriveSummary?

    @Query("SELECT * FROM drives_summary WHERE qualityState != 'quarantined' ORDER BY startDate DESC")
    fun observeAllAnyCar(): Flow<List<DriveSummary>>

    @Query("SELECT * FROM drives_summary WHERE qualityState != 'quarantined' ORDER BY startDate DESC")
    suspend fun getAllAnyCar(): List<DriveSummary>

    /** Drive ending immediately on or before a given timestamp (e.g. arrival before charge). */
    @Query("SELECT * FROM drives_summary WHERE carId = :carId AND qualityState != 'quarantined' AND endDate <= :beforeDate ORDER BY endDate DESC LIMIT 1")
    suspend fun getDriveEndingBefore(carId: Int, beforeDate: String): DriveSummary?

    /** Drive starting immediately on or after a given timestamp (e.g. departure after charge). */
    @Query("SELECT * FROM drives_summary WHERE carId = :carId AND qualityState != 'quarantined' AND startDate >= :afterDate ORDER BY startDate ASC LIMIT 1")
    suspend fun getDriveStartingAfter(carId: Int, afterDate: String): DriveSummary?

    // === Quick Stats Queries ===

    // Total count
    @Query("SELECT COUNT(*) FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived')")
    suspend fun count(carId: Int): Int

    // Flow-based count for real-time progress updates
    @Query("SELECT COUNT(*) FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived')")
    fun observeCount(carId: Int): kotlinx.coroutines.flow.Flow<Int>

    @Query("""
        SELECT COUNT(*) FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
    """)
    suspend fun countInRange(carId: Int, startDate: String, endDate: String): Int

    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
        ORDER BY startDate ASC
    """)
    suspend fun getDrivesInRange(carId: Int, startDate: String, endDate: String): List<DriveSummary>

    /** Bounded history read for local-time annual projections, including trusted legacy rows. */
    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId AND qualityState != 'quarantined'
        AND startDate >= :startDate AND startDate < :endDate
        ORDER BY startDate ASC
    """)
    suspend fun getHistoryDrivesInRange(carId: Int, startDate: String, endDate: String): List<DriveSummary>

    // Total distance
    @Query("SELECT COALESCE(SUM(distance), 0) FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived')")
    suspend fun sumDistance(carId: Int): Double

    @Query("""
        SELECT COALESCE(SUM(distance), 0) FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
    """)
    suspend fun sumDistanceInRange(carId: Int, startDate: String, endDate: String): Double

    // Total energy consumed
    @Query("SELECT SUM(energyConsumed) FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived') AND energyConsumed IS NOT NULL")
    suspend fun sumEnergyConsumed(carId: Int): Double?

    @Query("""
        SELECT SUM(energyConsumed) FROM drives_summary
        WHERE carId = :carId AND energyConsumed IS NOT NULL
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
    """)
    suspend fun sumEnergyConsumedInRange(carId: Int, startDate: String, endDate: String): Double?

    // Average efficiency
    @Query("""
        SELECT SUM(energyConsumed) * 1000.0 / NULLIF(SUM(distance), 0)
        FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived')
        AND energyConsumed IS NOT NULL AND distance > 0
    """)
    suspend fun avgEfficiency(carId: Int): Double?

    @Query("""
        SELECT SUM(energyConsumed) * 1000.0 / NULLIF(SUM(distance), 0)
        FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND energyConsumed IS NOT NULL AND distance > 0
        AND startDate >= :startDate AND startDate < :endDate
    """)
    suspend fun avgEfficiencyInRange(carId: Int, startDate: String, endDate: String): Double?

    // Max speed ever
    @Query("SELECT MAX(speedMax) FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived')")
    suspend fun maxSpeed(carId: Int): Int?

    @Query("""
        SELECT MAX(speedMax) FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
    """)
    suspend fun maxSpeedInRange(carId: Int, startDate: String, endDate: String): Int?

    // Longest drive (by distance)
    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        ORDER BY distance DESC LIMIT 1
    """)
    suspend fun longestDrive(carId: Int): DriveSummary?

    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
        ORDER BY distance DESC LIMIT 1
    """)
    suspend fun longestDriveInRange(carId: Int, startDate: String, endDate: String): DriveSummary?

    // Drive with max speed
    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        ORDER BY speedMax DESC LIMIT 1
    """)
    suspend fun fastestDrive(carId: Int): DriveSummary?

    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
        ORDER BY speedMax DESC LIMIT 1
    """)
    suspend fun fastestDriveInRange(carId: Int, startDate: String, endDate: String): DriveSummary?

    // Best efficiency (lowest Wh/km, excluding very short drives)
    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId AND qualityState IN ('observed', 'derived') AND efficiency > 0 AND distance > 5
        ORDER BY efficiency ASC LIMIT 1
    """)
    suspend fun mostEfficientDrive(carId: Int): DriveSummary?

    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId AND qualityState IN ('observed', 'derived') AND efficiency > 0 AND distance > 5
        AND startDate >= :startDate AND startDate < :endDate
        ORDER BY efficiency ASC LIMIT 1
    """)
    suspend fun mostEfficientDriveInRange(carId: Int, startDate: String, endDate: String): DriveSummary?

    // Worst efficiency (highest Wh/km)
    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId AND qualityState IN ('observed', 'derived') AND efficiency > 0 AND distance > 5
        ORDER BY efficiency DESC LIMIT 1
    """)
    suspend fun leastEfficientDrive(carId: Int): DriveSummary?

    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId AND qualityState IN ('observed', 'derived') AND efficiency > 0 AND distance > 5
        AND startDate >= :startDate AND startDate < :endDate
        ORDER BY efficiency DESC LIMIT 1
    """)
    suspend fun leastEfficientDriveInRange(carId: Int, startDate: String, endDate: String): DriveSummary?

    // Average drive duration
    @Query("SELECT AVG(durationMin) FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived')")
    suspend fun avgDuration(carId: Int): Double?

    // First drive date
    @Query("SELECT MIN(startDate) FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived')")
    suspend fun firstDriveDate(carId: Int): String?

    // Busiest day (most drives)
    @Query("""
        SELECT DATE(startDate) as day, COUNT(*) as count
        FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        GROUP BY DATE(startDate)
        ORDER BY count DESC LIMIT 1
    """)
    suspend fun busiestDay(carId: Int): BusiestDayResult?

    @Query("""
        SELECT DATE(startDate) as day, COUNT(*) as count
        FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
        GROUP BY DATE(startDate)
        ORDER BY count DESC LIMIT 1
    """)
    suspend fun busiestDayInRange(carId: Int, startDate: String, endDate: String): BusiestDayResult?

    // Count of unique driving days
    @Query("SELECT COUNT(DISTINCT DATE(startDate)) FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived')")
    suspend fun countDrivingDays(carId: Int): Int

    @Query("SELECT COUNT(DISTINCT DATE(startDate)) FROM drives_summary WHERE carId = :carId AND qualityState IN ('observed', 'derived') AND startDate >= :startDate AND startDate < :endDate")
    suspend fun countDrivingDaysInRange(carId: Int, startDate: String, endDate: String): Int

    // Most distance in a single day
    @Query("""
        SELECT DATE(startDate) as day, SUM(distance) as totalDistance
        FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        GROUP BY DATE(startDate)
        ORDER BY totalDistance DESC LIMIT 1
    """)
    suspend fun mostDistanceDay(carId: Int): MostDistanceDayResult?

    @Query("""
        SELECT DATE(startDate) as day, SUM(distance) as totalDistance
        FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
        GROUP BY DATE(startDate)
        ORDER BY totalDistance DESC LIMIT 1
    """)
    suspend fun mostDistanceDayInRange(carId: Int, startDate: String, endDate: String): MostDistanceDayResult?

    // === Queries for Detail Sync ===

    // Get drive IDs that need detail processing
    @Query("""
        SELECT d.driveId FROM drives_summary d
        LEFT JOIN drive_detail_aggregates a ON d.carId = a.carId AND d.driveId = a.driveId
        WHERE d.carId = :carId
        AND d.qualityState != 'quarantined' AND d.qualityReason NOT LIKE 'detail_terminal_404%'
        AND COALESCE(d.apiEvidence,'') NOT LIKE ('{"_matelink_detail_terminal_404_car_id":' || d.carId || ',"_matelink_local_evidence_version":1,%')
        AND (a.driveId IS NULL OR a.schemaVersion < :currentVersion)
        ORDER BY d.driveId
    """)
    suspend fun getUnprocessedDriveIds(carId: Int, currentVersion: Int): List<Int>

    @Query("""
        SELECT d.driveId FROM drives_summary d
        LEFT JOIN drive_detail_aggregates a ON d.carId = a.carId AND d.driveId = a.driveId
        WHERE d.carId = :carId AND d.qualityState != 'quarantined' AND d.qualityReason NOT LIKE 'detail_terminal_404%'
        AND COALESCE(d.apiEvidence,'') NOT LIKE ('{"_matelink_detail_terminal_404_car_id":' || d.carId || ',"_matelink_local_evidence_version":1,%')
        AND (a.driveId IS NULL OR a.schemaVersion < :currentVersion)
        ORDER BY d.driveId LIMIT :limit
    """)
    suspend fun getUnprocessedDriveBatchIds(carId: Int, currentVersion: Int, limit: Int): List<Int>

    // Count unprocessed drives
    @Query("""
        SELECT COUNT(*) FROM drives_summary d
        LEFT JOIN drive_detail_aggregates a ON d.carId = a.carId AND d.driveId = a.driveId
        WHERE d.carId = :carId
        AND d.qualityState != 'quarantined' AND d.qualityReason NOT LIKE 'detail_terminal_404%'
        AND COALESCE(d.apiEvidence,'') NOT LIKE ('{"_matelink_detail_terminal_404_car_id":' || d.carId || ',"_matelink_local_evidence_version":1,%')
        AND (a.driveId IS NULL OR a.schemaVersion < :currentVersion)
    """)
    suspend fun countUnprocessedDrives(carId: Int, currentVersion: Int): Int

    // === Year List for Filter ===

    @Query("""
        SELECT DISTINCT CAST(strftime('%Y', startDate) AS INTEGER) as year
        FROM drives_summary
        WHERE carId = :carId
        AND qualityState != 'quarantined'
        ORDER BY year DESC
    """)
    suspend fun getYears(carId: Int): List<Int>

    // === Range Record Queries ===

    /**
     * Get all drives between two dates (exclusive), ordered by start date.
     * Used for showing drives in a "longest range" record.
     */
    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId
          AND qualityState IN ('observed', 'derived')
          AND startDate > :afterDate
          AND startDate < :beforeDate
        ORDER BY startDate ASC
    """)
    suspend fun getDrivesBetweenDates(carId: Int, afterDate: String, beforeDate: String): List<DriveSummary>

    /**
     * Find the longest gap (in days) between two consecutive drives.
     */
    @Query("""
        SELECT
            prev.driveId as fromDriveId,
            curr.driveId as toDriveId,
            CAST(julianday(curr.startDate) - julianday(prev.endDate) AS REAL) as gapDays,
            prev.startDate as fromDate,
            curr.startDate as toDate
        FROM drives_summary curr
        INNER JOIN drives_summary prev ON prev.carId = curr.carId
            AND prev.startDate = (
                SELECT MAX(p.startDate)
                FROM drives_summary p
                WHERE p.carId = curr.carId AND p.startDate < curr.startDate
            )
        WHERE curr.carId = :carId
            AND curr.qualityState IN ('observed', 'derived')
            AND prev.qualityState IN ('observed', 'derived')
        ORDER BY gapDays DESC
        LIMIT 1
    """)
    suspend fun longestGapBetweenDrives(carId: Int): GapBetweenDrivesResult?

    @Query("""
        SELECT
            prev.driveId as fromDriveId,
            curr.driveId as toDriveId,
            CAST(julianday(curr.startDate) - julianday(prev.endDate) AS REAL) as gapDays,
            prev.startDate as fromDate,
            curr.startDate as toDate
        FROM drives_summary curr
        INNER JOIN drives_summary prev ON prev.carId = curr.carId
            AND prev.startDate = (
                SELECT MAX(p.startDate)
                FROM drives_summary p
                WHERE p.carId = curr.carId AND p.startDate < curr.startDate
            )
        WHERE curr.carId = :carId
            AND curr.qualityState IN ('observed', 'derived')
            AND prev.qualityState IN ('observed', 'derived')
            AND prev.startDate >= :startDate
            AND curr.startDate < :endDate
        ORDER BY gapDays DESC
        LIMIT 1
    """)
    suspend fun longestGapBetweenDrivesInRange(
        carId: Int,
        startDate: String,
        endDate: String
    ): GapBetweenDrivesResult?

    /**
     * Find the drive with the biggest battery drain (startBatteryLevel - endBatteryLevel).
     */
    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        ORDER BY (startBatteryLevel - endBatteryLevel) DESC
        LIMIT 1
    """)
    suspend fun biggestBatteryDrainDrive(carId: Int): DriveSummary?

    @Query("""
        SELECT * FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
        ORDER BY (startBatteryLevel - endBatteryLevel) DESC
        LIMIT 1
    """)
    suspend fun biggestBatteryDrainDriveInRange(
        carId: Int,
        startDate: String,
        endDate: String
    ): DriveSummary?

    /**
     * Get all distinct driving days (for computing streak in Kotlin).
     */
    @Query("""
        SELECT DISTINCT DATE(startDate) as day
        FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        ORDER BY day ASC
    """)
    suspend fun getDistinctDrivingDays(carId: Int): List<String>

    @Query("""
        SELECT DISTINCT DATE(startDate) as day
        FROM drives_summary
        WHERE carId = :carId
        AND qualityState IN ('observed', 'derived')
        AND startDate >= :startDate AND startDate < :endDate
        ORDER BY day ASC
    """)
    suspend fun getDistinctDrivingDaysInRange(carId: Int, startDate: String, endDate: String): List<String>

}

data class BusiestDayResult(
    val day: String,
    val count: Int
)

data class MostDistanceDayResult(
    val day: String,
    val totalDistance: Double
)

/**
 * Result of longest gap between drives query.
 */
data class GapBetweenDrivesResult(
    val fromDriveId: Int,
    val toDriveId: Int,
    val gapDays: Double,
    val fromDate: String,
    val toDate: String
)

data class MonthlyDriveAggregation(
    val month: Int,
    val totalDistance: Double?,
    val totalEnergy: Double?,
    val driveCount: Int,
    val distanceSampleCount: Int,
    val energySampleCount: Int
)

/**
 * This is the actual Room @Transaction read/merge/upsert orchestration, with
 * isolated I/O ports for deterministic same-ID storage tests. No deletes,
 * backfills or cross-vehicle numeric-ID fallbacks.
 */
internal suspend fun persistDriveRowsWithoutEvidenceLoss(
    rows: List<DriveSummary>,
    get: suspend (Int, Int) -> DriveSummary?,
    upsert: suspend (DriveSummary) -> Unit,
    archive: suspend (DriveSummary) -> Unit = {}
) {
    rows.forEach { incoming ->
        val prior = get(incoming.carId, incoming.driveId)
        if (prior != null && prior.apiEvidence.isNullOrBlank() && prior != incoming)
            throw HistorySourceArchiveException("history_legacy_unverified_preservation_required")
        val superseded = prior != null && HistorySourceReceiptArchive.replaced(prior, incoming)
        val merged = mergeStoredDrive(incoming, prior)
        if (superseded) {
            // Archive the DISCARDED original, not always the prior row.
            // A foreign observed-looking import can be correctly rejected by
            // the resolver; silently dropping its distinct raw bytes would
            // still lose history. Room's enclosing @Transaction is atomic.
            val priorBytes = prior!!.apiEvidence
            val incomingBytes = incoming.apiEvidence
            when {
                merged.apiEvidence == priorBytes && merged.apiEvidence != incomingBytes ->
                    archive(incoming)
                merged.apiEvidence == incomingBytes && merged.apiEvidence != priorBytes ->
                    archive(prior)
                else -> {
                    archive(prior)
                    archive(incoming)
                }
            }
        } else if (prior != null) {
            val previousSource = HistorySummaryEvidenceCodec.sourceEvidence(prior.apiEvidence)
                ?: prior.apiEvidence?.takeIf(String::isNotBlank)
            val incomingSource = HistorySummaryEvidenceCodec.sourceEvidence(incoming.apiEvidence)
                ?: incoming.apiEvidence?.takeIf(String::isNotBlank)
            val nextSource = HistorySummaryEvidenceCodec.sourceEvidence(merged.apiEvidence)
                ?: merged.apiEvidence?.takeIf(String::isNotBlank)
            if (previousSource != null && previousSource != nextSource) {
                // Keep source bytes and units, including an undecodable original.
                archive(prior.copy(apiEvidence = previousSource))
            }
            if (incomingSource != null && incomingSource != nextSource && incomingSource != previousSource) {
                archive(incoming.copy(apiEvidence = incomingSource))
            }
        }
        val marked = merged.copy(apiEvidence = HistorySummaryEvidenceCodec.carryDetailTerminal404(
            merged.apiEvidence, prior?.apiEvidence, incoming.carId))
        // Legacy terminal rows lost their original qualification in older code. Do not guess it back.
        upsert(if (prior?.qualityReason?.startsWith("detail_terminal_404") == true) {
            val sameReceipt = HistorySummaryEvidenceCodec.sourceJson(incoming.apiEvidence) ==
                HistorySummaryEvidenceCodec.sourceJson(prior.apiEvidence)
            marked.copy(qualityState = prior.qualityState,
                qualityReason = if (sameReceipt) prior.qualityReason else incoming.qualityReason)
        } else marked)
    }
}
