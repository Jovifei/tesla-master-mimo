package com.matelink.data.repository

import androidx.room.withTransaction
import com.matelink.data.api.models.ChargeDetail
import com.matelink.data.api.models.DriveDetail
import com.matelink.data.local.HistoryConnectionSource
import com.matelink.data.local.HistorySourceReceiptArchive
import com.matelink.data.local.StatsDatabase
import com.matelink.data.local.VehicleContext
import com.matelink.data.local.entity.ChargeSummary
import com.matelink.data.local.entity.DriveSummary
import com.matelink.data.local.entity.HistoryDetailReceipt
import com.matelink.domain.analytics.ResolvedDriveEnergy
import kotlinx.coroutines.CancellationException

data class PersistedHistoryDetail<T>(val summary: T, val receipt: HistoryDetailReceipt?)

class HistoryDetailPointSaveRejected(val reason: String) : IllegalStateException(reason)

internal data class RefetchedChargeSummary(val previousEvidence: String, val fresh: ChargeSummary)

internal fun HistoryDetailIdentity.chargeScopeMismatch(detail: ChargeDetail): String? =
    scopeMismatch(detail.chargeId, detail.source, detail.sourceInstanceId, detail.startDate,
        detail.endDate, detail.sourceId, detail.sourceRecordId)

internal fun HistoryDetailIdentity.canRefetchNativeChargeSummary(context: VehicleContext, detail: ChargeDetail): Boolean =
    context.connectionSource == HistoryConnectionSource.CLOUD && detail.source == "telemetry_mqtt" &&
        chargeScopeMismatch(detail) == "source_instance"

private fun rejectChargePersistence(reason: String, mismatch: String? = null): Nothing? {
    val field = mismatch?.let { " mismatch=$it" }.orEmpty()
    android.util.Log.w("HistorySync", "stage=charge_detail_persist reason=$reason$field")
    return null
}

/** A detail must match the current saved list receipt before either projection or points are written. */
internal suspend fun persistVerifiedChargeDetail(
    database: StatsDatabase,
    pointStore: HistoryDetailRepository,
    context: VehicleContext,
    detail: ChargeDetail,
    refetched: RefetchedChargeSummary? = null,
    ensureCurrent: suspend () -> Unit
): PersistedHistoryDetail<ChargeSummary>? {
    var rejectedIdentity: HistoryDetailIdentity? = null
    try {
        val persisted = database.withTransaction {
    ensureCurrent()
    val dao = database.chargeSummaryDao()
    val before = dao.get(context.localHistoryCarId, detail.chargeId)
        ?: return@withTransaction rejectChargePersistence("summary_missing")
    val originalIdentity = before.verifiedDetailIdentity(context)
        ?: return@withTransaction rejectChargePersistence("summary_identity_unverified")
    val mismatch = originalIdentity.chargeScopeMismatch(detail)
    val identity = if (mismatch == null) originalIdentity else {
        val fresh = refetched?.takeIf { it.previousEvidence == before.apiEvidence }?.fresh
        val freshIdentity = fresh?.verifiedDetailIdentity(context)
        if (!originalIdentity.canRefetchNativeChargeSummary(context, detail) || fresh == null ||
            fresh.qualityState == "quarantined" || freshIdentity == null ||
            freshIdentity.chargeScopeMismatch(detail) != null
        ) return@withTransaction rejectChargePersistence("detail_scope_mismatch", mismatch)
        // The independent current list, not the detail itself, supplies the new identity.
        val archived = HistorySourceReceiptArchive.capture(before)
            ?: return@withTransaction rejectChargePersistence("summary_archive_unavailable")
        dao.archivePrior(archived)
        dao.discardChargeAggregate(before.carId, before.chargeId)
        dao.upsert(fresh)
        freshIdentity
    }
    rejectedIdentity = identity
    if (!dao.mergeDetail(context.localHistoryCarId, detail, ensureCurrent)) {
        if (mismatch != null) throw HistoryDetailPointSaveRejected("summary_merge_rejected")
        return@withTransaction rejectChargePersistence("summary_merge_rejected")
    }
    if (detail.chargePoints == null) {
        // A qualified session scalar does NOT imply that individual points were supplied.
        // Preserve the scalar and an explicit missing-point reason independently.
        try { pointStore.recordFailure(identity, "charge_points_not_provided") }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* The scalar is still valid; a missing marker is not an invented trace. */ }
        ensureCurrent()
        return@withTransaction PersistedHistoryDetail(
            checkNotNull(dao.get(context.localHistoryCarId, detail.chargeId)), null)
    }
    val points = pointStore.saveCharge(identity, detail, ensureCurrent = ensureCurrent)
    if (points is HistoryDetailWriteResult.Rejected) throw HistoryDetailPointSaveRejected(points.reason)
    ensureCurrent()
    val saved = checkNotNull(dao.get(context.localHistoryCarId, detail.chargeId))
    PersistedHistoryDetail(saved, (points as HistoryDetailWriteResult.Stored).receipt)
        }
        persisted?.receipt?.let {
            android.util.Log.i("HistorySync", "stage=charge_detail_persist result=stored sample_count=${it.pointCount}")
        }
        return persisted
    } catch (e: HistoryDetailPointSaveRejected) {
        rejectChargePersistence(e.reason.takeIf { it in setOf("detail_identity_mismatch", "storage_limit",
            "charge_points_missing", "provider_point_count_mismatch", "detail_cache_corrupt", "total_storage_limit") }
            ?: "points_rejected")
        // The outer transaction rolled back both the summary merge and point write.
        // Record only a bounded reason after rollback; an older complete receipt survives.
        rejectedIdentity?.let { identity ->
            try { pointStore.recordFailure(identity, e.reason) }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { /* A full disk may also reject the failure marker. */ }
        }
        throw e
    }
}

suspend fun persistVerifiedDriveDetail(
    database: StatsDatabase,
    pointStore: HistoryDetailRepository,
    context: VehicleContext,
    detail: DriveDetail,
    proposed: ResolvedDriveEnergy? = null,
    ensureCurrent: suspend () -> Unit
): PersistedHistoryDetail<DriveSummary>? {
    var rejectedIdentity: HistoryDetailIdentity? = null
    try {
        return database.withTransaction {
    ensureCurrent()
    val before = database.driveSummaryDao().get(context.localHistoryCarId, detail.driveId)
        ?: return@withTransaction null
    val identity = before.verifiedDetailIdentity(context) ?: return@withTransaction null
    rejectedIdentity = identity
    if (!identity.matches(detail.driveId, detail.source, detail.sourceInstanceId,
            detail.startDate, detail.endDate, detail.sourceId, detail.sourceRecordId)) return@withTransaction null
    val saved = database.driveSummaryDao().mergeResolvedDetail(context.localHistoryCarId,
        detail, proposed, ensureCurrent) ?: return@withTransaction null
    if (detail.positions == null) {
        try { pointStore.recordFailure(identity, "drive_points_not_provided") }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* No curve proof; session energy remains independently qualified. */ }
        ensureCurrent()
        return@withTransaction PersistedHistoryDetail(saved, null)
    }
    val points = pointStore.saveDrive(identity, detail, ensureCurrent = ensureCurrent)
    if (points is HistoryDetailWriteResult.Rejected) throw HistoryDetailPointSaveRejected(points.reason)
    ensureCurrent()
    PersistedHistoryDetail(saved, (points as HistoryDetailWriteResult.Stored).receipt)
        }
    } catch (e: HistoryDetailPointSaveRejected) {
        rejectedIdentity?.let { identity ->
            try {
                database.withTransaction {
                    ensureCurrent()
                    pointStore.recordFailure(identity, e.reason)
                    ensureCurrent()
                }
            }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { /* The prior receipt is still intact. */ }
        }
        throw e
    }
}
