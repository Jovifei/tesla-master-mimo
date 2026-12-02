package com.matelink.data.repository

import com.matelink.data.api.models.ChargeData
import com.matelink.data.api.models.DriveData
import com.matelink.data.api.models.EnergyContract
import com.matelink.data.api.models.EnergyMetric
import com.matelink.data.local.HistoryReadScope
import com.matelink.data.api.models.CarData
import com.matelink.data.api.models.HistoryContextData
import com.matelink.data.api.models.isValidFor
import com.matelink.data.api.models.validHistoryVehicleUid
import com.matelink.data.api.models.driveEnergySource
import com.matelink.data.api.models.forDriveEnergyResolution
import com.matelink.data.api.models.verifiedCoveredNetEnergy
import com.matelink.data.local.cloudOriginVehicleStableIdentity
import com.matelink.data.local.selfHostedVehicleStableIdentity
import com.matelink.data.local.HistoryConnectionSource
import com.matelink.data.local.HistoryIdentityUnavailableException
import com.matelink.data.local.HistorySourceArchiveException
import com.matelink.data.local.VehicleContext
import com.matelink.data.local.VehicleContextRepository
import com.matelink.data.local.dao.ChargeSummaryDao
import com.matelink.data.local.dao.DriveSummaryDao
import com.matelink.data.local.entity.ChargeSummary
import com.matelink.data.local.entity.DriveSummary
import com.matelink.domain.analytics.toAnalysisChargeData
import com.matelink.domain.analytics.toAnalysisDriveData
import com.matelink.domain.analytics.toRawAnalysisDriveData
import com.matelink.domain.analytics.toRawAnalysisChargeData
import com.matelink.domain.analytics.asCachedDetail
import com.matelink.domain.analytics.resolveDriveEnergy
import com.matelink.domain.analytics.withSafeHistoryDisplay
import com.matelink.domain.analytics.sameChargeSourceInstance
import com.matelink.domain.analytics.withQualifiedEnergy
import com.matelink.domain.analytics.HistorySummaryEvidenceCodec
import com.matelink.domain.telemetry.usableVehicleCoordinates
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import java.time.Instant
import android.util.Log
import javax.inject.Inject
import javax.inject.Singleton

/** A page reads only its declared data family; the combined entry remains available. */
internal enum class HistoryFamilies(val drives: Boolean, val charges: Boolean) {
    ALL(true, true), DRIVES(true, false), CHARGES(false, true)
}

data class UnifiedHistory(
    val context: VehicleContext,
    val drives: List<DriveData>,
    val charges: List<ChargeData>,
    val drivesFromRemote: Boolean,
    val chargesFromRemote: Boolean,
    val fetchedAt: Instant = Instant.now(),
    val drivesSyncError: String? = null,
    val chargesSyncError: String? = null,
    val localArchiveLinkPending: Boolean = false,
    /** Request success does not prove that every retained local receipt was refreshed. */
    val drivesIncludeCachedEvidence: Boolean = false,
    val chargesIncludeCachedEvidence: Boolean = false
) {
    /** Original proof/generation captured by load; used locally without a second discovery request. */
    internal var verifiedReadContext: VerifiedHistoryReadContext? = null
}

internal const val HISTORY_IDENTITY_UNAVAILABLE = "history_identity_unavailable"

internal fun historyIdentityUnavailableError(): ApiResult.Error =
    ApiResult.Error(
        message = HISTORY_IDENTITY_UNAVAILABLE,
        details = HISTORY_IDENTITY_UNAVAILABLE,
        kind = ApiErrorKind.CONFIGURATION
    )

internal data class VerifiedHistoryReadContext(
    val scope: HistoryReadScope,
    val context: VehicleContext,
    val remoteAuthorized: Boolean,
    val identityError: ApiResult.Error?,
    val localArchiveLinkPending: Boolean
) {
    fun matchesCar(car: CarData): Boolean {
        if (car.carId != context.remoteApiCarId) return false
        val identity = runCatching {
            if (scope.source == HistoryConnectionSource.CLOUD)
                cloudOriginVehicleStableIdentity(scope.accountNamespace.orEmpty(), scope.effectiveApiOrigin, car.vehicleUid.orEmpty())
            else selfHostedVehicleStableIdentity(scope.serverIdentity, car.carId)
        }.getOrNull()
        return identity == context.stableIdentity
    }
}

/** Narrow side-effect ports allow the actual load orchestration to be tested without Android services. */
internal data class HistoryReadDependencies(
    val captureScope: suspend () -> HistoryReadScope,
    val getCars: suspend () -> ApiResult<List<CarData>>,
    val getHistoryContext: suspend (Int) -> ApiResult<HistoryContextData>,
    val resolveCar: (CarData, HistoryReadScope) -> VehicleContext,
    val cachedContext: (Int, HistoryReadScope) -> VehicleContext?,
    val localDrives: suspend (Int) -> List<DriveSummary>,
    val localCharges: suspend (Int) -> List<ChargeSummary>,
    val getDrives: suspend (Int, String?, String?, Int) -> ApiResult<List<DriveData>>,
    val getCharges: suspend (Int, String?, String?, Int) -> ApiResult<List<ChargeData>>,
    val persistDrives: suspend (List<DriveSummary>) -> Unit,
    val persistCharges: suspend (List<ChargeSummary>) -> Unit,
    val reportFailure: (String, Instant, ApiResult.Error) -> Unit = { _, _, _ -> },
    val legacyLinkPending: (Int, HistoryReadScope, VehicleContext) -> Boolean = { _, _, _ -> false },
    val scopeChanges: Flow<HistoryReadScope?>? = null
)

/** One read path for remote history plus the vehicle-scoped Room cache. */
@Singleton
class UnifiedHistoryRepository internal constructor(private val reads: HistoryReadDependencies) {
    @Inject constructor(
        teslamateRepository: TeslamateRepository,
        vehicleContextRepository: VehicleContextRepository,
        driveSummaryDao: DriveSummaryDao,
        chargeSummaryDao: ChargeSummaryDao
    ) : this(HistoryReadDependencies(
        captureScope = { vehicleContextRepository.captureReadScope() },
        getCars = { teslamateRepository.getCars() },
        getHistoryContext = { teslamateRepository.getHistoryContext(it) },
        resolveCar = { car, scope -> vehicleContextRepository.resolveVerifiedHistoryCar(car, scope) },
        cachedContext = { id, scope -> vehicleContextRepository.cachedVerifiedHistoryContext(id, scope) },
        localDrives = { driveSummaryDao.getAllChronological(it) },
        localCharges = { chargeSummaryDao.getAllForCar(it) },
        getDrives = { id, start, end, page -> teslamateRepository.getDrives(id, start, end, page = page, show = 50) },
        getCharges = { id, start, end, page -> teslamateRepository.getCharges(id, start, end, page = page, show = 50) },
        persistDrives = { driveSummaryDao.upsertPreservingEvidence(it) },
        persistCharges = { chargeSummaryDao.upsertPreservingEvidence(it) },
        reportFailure = { stage, requestedAt, error ->
            Log.w("HistorySync", historyFailureDiagnostic(stage, requestedAt, error))
        },
        legacyLinkPending = { id, scope, context -> vehicleContextRepository.hasUnlinkedLegacyHistoryContext(id, scope, context) },
        scopeChanges = vehicleContextRepository.historyScopeChanges
    ))

    /** Invalidates persistent UI consumers when account, origin or mode changes. */
    internal val scopeChanges: Flow<HistoryReadScope?>? get() = reads.scopeChanges

    /** Identity-only read shared by lists and details; never loads history pages or aggregates. */
    internal suspend fun resolveContext(remoteApiCarId: Int): ApiResult<VerifiedHistoryReadContext> {
        currentCoroutineContext().ensureActive()
        val readScope = try { reads.captureScope() }
            catch (_: HistoryIdentityUnavailableException) { return historyIdentityUnavailableError() }
        suspend fun scopeUnchanged(): Boolean = try {
            currentCoroutineContext().ensureActive()
            reads.captureScope() == readScope
        } catch (_: HistoryIdentityUnavailableException) { false }
        fun recordFailure(stage: String, requestedAt: Instant, error: ApiResult.Error?) {
            if (error == null) return
            reads.reportFailure(stage, requestedAt, error)
        }
        suspend fun discoverCars(): ApiResult<List<CarData>> {
            val requestedAt = Instant.now()
            val result = reads.getCars()
            recordFailure("cars", requestedAt, result as? ApiResult.Error)
            return result
        }
        val discovered = if (readScope.source == HistoryConnectionSource.CLOUD) {
            val requestedAt = Instant.now()
            val result = reads.getHistoryContext(remoteApiCarId)
            if (!scopeUnchanged()) return historyIdentityUnavailableError()
            recordFailure("history_context", requestedAt, result as? ApiResult.Error)
            when (result) {
                is ApiResult.Success -> if (result.data.isValidFor(remoteApiCarId)) {
                    ApiResult.Success(listOf(CarData(remoteApiCarId, vehicleUid = result.data.vehicleUid)))
                } else {
                    ApiResult.Error("history_identity_response_invalid", code = 200, kind = ApiErrorKind.INVALID_RESPONSE)
                        .also { recordFailure("history_context", requestedAt, it) }
                }
                is ApiResult.Error -> if (result.code == 404) discoverCars() else result
            }
        } else discoverCars()
        val carResult = if (discovered is ApiResult.Success &&
            (discovered.data.count { it.carId == remoteApiCarId } > 1 ||
                (readScope.source == HistoryConnectionSource.CLOUD &&
                    discovered.data.any { it.carId == remoteApiCarId && !validHistoryVehicleUid(it.vehicleUid) }))) {
            ApiResult.Error("history_identity_response_invalid", kind = ApiErrorKind.INVALID_RESPONSE)
        } else discovered
        if (!scopeUnchanged()) return historyIdentityUnavailableError()
        val car = when (carResult) {
            is ApiResult.Success -> carResult.data.firstOrNull { it.carId == remoteApiCarId }
            is ApiResult.Error -> null
        }
        val context = try {
            if (car != null) {
                reads.resolveCar(car, readScope)
            } else {
                reads.cachedContext(remoteApiCarId, readScope)
                    ?: return when (carResult) {
                        is ApiResult.Error -> carResult
                        is ApiResult.Success -> ApiResult.Error(message = "vehicle_not_found", code = 404)
                    }
            }
        } catch (_: HistoryIdentityUnavailableException) {
            return historyIdentityUnavailableError()
        }
        if (!scopeUnchanged()) return historyIdentityUnavailableError()
        return ApiResult.Success(VerifiedHistoryReadContext(readScope, context, car != null,
            carResult as? ApiResult.Error, reads.legacyLinkPending(remoteApiCarId, readScope, context)))
    }

    internal suspend fun isContextCurrent(resolved: VerifiedHistoryReadContext): Boolean {
        currentCoroutineContext().ensureActive()
        return try {
            reads.captureScope() == resolved.scope &&
                reads.cachedContext(resolved.context.remoteApiCarId, resolved.scope)?.localHistoryCarId == resolved.context.localHistoryCarId
        } catch (_: HistoryIdentityUnavailableException) { false }
    }


    /** A read-only, offline-first view of already persisted history. This never
     * calls provider discovery, upgrades a legacy namespace, or writes evidence.
     * A verified account/origin/vehicle mapping must exist from a prior read.
     */
    suspend fun loadCached(remoteApiCarId: Int): ApiResult<UnifiedHistory> =
        loadCached(remoteApiCarId, HistoryFamilies.ALL)

    internal suspend fun loadCached(remoteApiCarId: Int, families: HistoryFamilies): ApiResult<UnifiedHistory> {
        if (remoteApiCarId <= 0) return historyIdentityUnavailableError()
        val scope = try { reads.captureScope() }
            catch (_: HistoryIdentityUnavailableException) { return historyIdentityUnavailableError() }
        val context = reads.cachedContext(remoteApiCarId, scope)
            ?: return historyIdentityUnavailableError()
        if (context.remoteApiCarId != remoteApiCarId || context.localHistoryCarId >= 0 ||
            context.connectionSource != scope.source || context.serverIdentity != scope.serverIdentity ||
            context.stableIdentity.isBlank()) return historyIdentityUnavailableError()

        val drives = if (families.drives) reads.localDrives(context.localHistoryCarId) else emptyList()
        val charges = if (families.charges) reads.localCharges(context.localHistoryCarId) else emptyList()
        currentCoroutineContext().ensureActive()
        val stillBound = try {
            reads.captureScope() == scope && reads.cachedContext(remoteApiCarId, scope) == context
        } catch (_: HistoryIdentityUnavailableException) { false }
        if (!stillBound) return historyIdentityUnavailableError()
        if (drives.isEmpty() && charges.isEmpty()) {
            return ApiResult.Error("history_cache_empty", kind = ApiErrorKind.CONFIGURATION)
        }
        val proof = VerifiedHistoryReadContext(scope, context, false, null, false)
        return ApiResult.Success(UnifiedHistory(
            context = context,
            drives = drives.map { it.toAnalysisDriveData() },
            charges = charges.map { it.toAnalysisChargeData() },
            drivesFromRemote = false,
            chargesFromRemote = false,
            // Room has no complete last-fetch receipt: do not pretend this read
            // observed history at the current instant.
            fetchedAt = Instant.EPOCH,
            drivesSyncError = if (families.drives) "cached_only" else null,
            chargesSyncError = if (families.charges) "cached_only" else null,
            drivesIncludeCachedEvidence = drives.isNotEmpty(),
            chargesIncludeCachedEvidence = charges.isNotEmpty()
        ).also { it.verifiedReadContext = proof })
    }

    suspend fun load(
        remoteApiCarId: Int,
        startDate: String? = null,
        endDate: String? = null
    ): ApiResult<UnifiedHistory> = load(remoteApiCarId, startDate, endDate) {}

    internal suspend fun loadDrives(
        remoteApiCarId: Int, startDate: String? = null, endDate: String? = null,
        onResolvedContext: suspend (VerifiedHistoryReadContext) -> Unit = {}
    ): ApiResult<UnifiedHistory> = load(remoteApiCarId, startDate, endDate,
        HistoryFamilies.DRIVES, onResolvedContext)

    internal suspend fun loadCharges(
        remoteApiCarId: Int, startDate: String? = null, endDate: String? = null
    ): ApiResult<UnifiedHistory> = load(remoteApiCarId, startDate, endDate, HistoryFamilies.CHARGES) {}

    /** Live consumers adopt this read's identity before any history endpoint can stall. */
    internal suspend fun load(
        remoteApiCarId: Int,
        startDate: String?,
        endDate: String?,
        families: HistoryFamilies = HistoryFamilies.ALL,
        onResolvedContext: suspend (VerifiedHistoryReadContext) -> Unit
    ): ApiResult<UnifiedHistory> {
        val resolved = when (val result = resolveContext(remoteApiCarId)) {
            is ApiResult.Error -> return result
            is ApiResult.Success -> result.data
        }
        val context = resolved.context
        suspend fun scopeUnchanged() = isContextCurrent(resolved)
        if (!scopeUnchanged()) return historyIdentityUnavailableError()
        onResolvedContext(resolved)
        if (!scopeUnchanged()) return historyIdentityUnavailableError()
        fun recordFailure(stage: String, requestedAt: Instant, error: ApiResult.Error?) {
            if (error != null) reads.reportFailure(stage, requestedAt, error)
        }
        // History lists include incomplete legacy summaries. Analytics-only DAO
        // range queries must not silently hide those records on an offline phone.
        val localDrives = if (families.drives) reads.localDrives(context.localHistoryCarId)
            .filter { historyInRange(it.startDate, startDate, endDate) } else emptyList()
        val localCharges = if (families.charges) reads.localCharges(context.localHistoryCarId)
            .filter { historyInRange(it.startDate, startDate, endDate) } else emptyList()
        // Only a vehicle identity verified in this read authorizes remote history. Cached contexts
        // are origin-scoped and may preserve offline display, never authorize a numeric-ID fallback.
        val canReadHistory = resolved.remoteAuthorized
        val unavailable = resolved.identityError
            ?: ApiResult.Error("vehicle_discovery_unavailable", code = 404, kind = ApiErrorKind.CONFIGURATION)
        val remoteDrives = if (canReadHistory && families.drives) {
            loadHistoryPages(id = DriveData::driveId) { page ->
                if (!scopeUnchanged()) return@loadHistoryPages historyIdentityUnavailableError()
                val requestedAt = Instant.now()
                val response = reads.getDrives(context.remoteApiCarId, startDate, endDate, page)
                recordFailure("drives", requestedAt, response as? ApiResult.Error)
                if (!scopeUnchanged()) return@loadHistoryPages historyIdentityUnavailableError()
                response
            }
        } else HistoryPageLoad<DriveData>(emptyList(), if (families.drives) unavailable else null)
        if (!scopeUnchanged()) return historyIdentityUnavailableError()
        // Keep the wire/Room archive raw while the displayed projection hides
        // unqualified energy. Re-encoding a projected value destroys the only
        // recoverable source scalar and can contaminate a same-ID cache upsert.
        val rawDrives = mergeDrivesRaw(remoteDrives.items.map { it.withLegacyRemoteQuality() },
            localDrives.map { it.toRawAnalysisDriveData() })
        // The EXACT same DAO read/merge/transaction projection that writes
        // Room also constructs the visible list. Raw bytes remain in apiEvidence;
        // detail metadata/energy is a separately guarded snapshot.
        val priorDrives = localDrives.associateBy { it.driveId }
        val remoteDriveCandidates = remoteDrives.items.associateBy { it.driveId }
        val driveRows = rawDrives.mapNotNull { raw ->
            val prior = priorDrives[raw.driveId]
            val actual = remoteDriveCandidates[raw.driveId]
            // Never encode a cross-record presentation as a provider receipt.
            val candidate = actual?.withLegacyRemoteQuality()
                ?.toLocalSummary(context.localHistoryCarId)
                ?: prior ?: raw.toLocalSummary(context.localHistoryCarId)
            candidate?.let { row ->
                mergeStoredDrive(row, prior)
            }
        }
        // A completed drive read belongs to this verified vehicle even if the independent
        // charge endpoint later stalls or the caller cancels its remaining read budget.
        if (!scopeUnchanged()) return historyIdentityUnavailableError()
        val driveArchiveBlocked = try {
            if (families.drives) reads.persistDrives(driveRows)
            false
        } catch (_: HistorySourceArchiveException) {
            // The DAO transaction kept all prior receipts; charges can still refresh.
            Log.w("HistorySync", "event=drive_source_archive_blocked")
            true
        }
        if (!scopeUnchanged()) return historyIdentityUnavailableError()

        val remoteCharges = if (canReadHistory && families.charges) {
            loadHistoryPages(id = ChargeData::chargeId) { page ->
                if (!scopeUnchanged()) return@loadHistoryPages historyIdentityUnavailableError()
                val requestedAt = Instant.now()
                val response = reads.getCharges(context.remoteApiCarId, startDate, endDate, page)
                recordFailure("charges", requestedAt, response as? ApiResult.Error)
                if (!scopeUnchanged()) return@loadHistoryPages historyIdentityUnavailableError()
                response
            }
        } else HistoryPageLoad<ChargeData>(emptyList(), if (families.charges) unavailable else null)
        if (!scopeUnchanged()) return historyIdentityUnavailableError()
        val rawCharges = mergeChargesRaw(remoteCharges.items.map { it.withLegacyRemoteQuality() },
            localCharges.map { it.toRawAnalysisChargeData() })
        val priorCharges = localCharges.associateBy { it.chargeId }
        val remoteChargeCandidates = remoteCharges.items.associateBy { it.chargeId }
        val chargeRows = rawCharges.mapNotNull { raw ->
            val prior = priorCharges[raw.chargeId]
            val actual = remoteChargeCandidates[raw.chargeId]
            val candidate = actual?.withLegacyRemoteQuality()
                ?.toLocalSummary(context.localHistoryCarId)
                ?: prior ?: raw.toLocalSummary(context.localHistoryCarId)
            candidate?.let { row ->
                mergeStoredCharge(row, prior)
            }
        }
        if (!scopeUnchanged()) return historyIdentityUnavailableError()
        val chargeArchiveBlocked = try {
            if (families.charges) reads.persistCharges(chargeRows)
            false
        } catch (_: HistorySourceArchiveException) {
            Log.w("HistorySync", "event=charge_source_archive_blocked")
            true
        }
        if (!scopeUnchanged()) return historyIdentityUnavailableError()
        // A historic incomplete session lacking either boundary cannot be
        // persisted into the existing Room summary schema, but MUST remain
        // visible in this response. Do not silently drop such old rows while
        // sharing one qualified projection with the DAO persisted subset.
        val visibleRawDrives = if (driveArchiveBlocked)
            localDrives.map { it.toRawAnalysisDriveData() }.sortedByDescending { historyTimestamp(it.startDate) }
        else rawDrives
        val byDriveId = (if (driveArchiveBlocked) localDrives else driveRows).associateBy { it.driveId }
        val visibleRawCharges = if (chargeArchiveBlocked)
            localCharges.map { it.toRawAnalysisChargeData() }.sortedByDescending { historyTimestamp(it.startDate) }
        else rawCharges
        val byChargeId = (if (chargeArchiveBlocked) localCharges else chargeRows).associateBy { it.chargeId }
        val drives = visibleRawDrives.map { raw ->
            byDriveId[raw.driveId]?.toAnalysisDriveData() ?: raw.withSafeHistoryDisplay()
        }
        val charges = visibleRawCharges.map { raw ->
            byChargeId[raw.chargeId]?.toAnalysisChargeData() ?: raw.withQualifiedEnergy()
        }

        if (drives.isEmpty() && charges.isEmpty() && !canReadHistory) resolved.identityError?.let { return it }
        if (drives.isEmpty() && charges.isEmpty()) {
            remoteDrives.error?.let { return it }
            remoteCharges.error?.let { return it }
        }
        return ApiResult.Success(
            UnifiedHistory(
                context = context,
                drives = drives,
                charges = charges,
                drivesFromRemote = families.drives && !driveArchiveBlocked && canReadHistory && remoteDrives.error == null,
                chargesFromRemote = families.charges && !chargeArchiveBlocked && canReadHistory && remoteCharges.error == null,
                drivesIncludeCachedEvidence = driveArchiveBlocked || rawDrives.any {
                    remoteDriveCandidates[it.driveId]?.withLegacyRemoteQuality() != it
                },
                chargesIncludeCachedEvidence = chargeArchiveBlocked || rawCharges.any {
                    remoteChargeCandidates[it.chargeId]?.withLegacyRemoteQuality() != it
                },
                drivesSyncError = if (driveArchiveBlocked) "history_cached" else
                    remoteDrives.error?.let { if (remoteDrives.items.isEmpty()) "history_cached" else "history_partial" },
                chargesSyncError = if (chargeArchiveBlocked) "history_cached" else
                    remoteCharges.error?.let { if (remoteCharges.items.isEmpty()) "history_cached" else "history_partial" },
                localArchiveLinkPending = resolved.localArchiveLinkPending
            ).also { it.verifiedReadContext = resolved }
        )
    }

    companion object {
        /** A successful empty response is not allowed to hide a local archive. */
        fun remoteEmptyKeepsLocal(
            remote: List<DriveData>,
            local: List<DriveData>
        ): List<DriveData> {
            val merged = mergeDrives(remote, local)
            return merged
        }

        fun remoteEmptyKeepsLocalCharges(remote: List<ChargeData>, local: List<ChargeData>): List<ChargeData> {
            val merged = mergeCharges(remote, local)
            return merged
        }

        fun mergeDrives(remote: List<DriveData>, local: List<DriveData>): List<DriveData> =
            mergeDrivesRaw(remote, local).map { it.withSafeHistoryDisplay() }

        /** Raw wire and local provenance is retained until AFTER persistence. */
        internal fun mergeDrivesRaw(remote: List<DriveData>, local: List<DriveData>): List<DriveData> {
            val localById = local.associateBy { it.driveId }
            val merged = remote.map { drive ->
                drive.mergeWith(localById[drive.driveId])
            }
            val canonical = mutableListOf<DriveData>()
            for (row in merged + local) {
                val index = canonical.indexOfFirst { it.driveId == row.driveId }
                if (index < 0) canonical += row else canonical[index] = canonical[index].mergeWith(row)
            }
            return canonical.sortedByDescending { historyTimestamp(it.startDate) }
        }

        fun mergeCharges(remote: List<ChargeData>, local: List<ChargeData>): List<ChargeData> =
            mergeChargesRaw(remote, local).map { it.withQualifiedEnergy() }

        internal fun mergeChargesRaw(remote: List<ChargeData>, local: List<ChargeData>): List<ChargeData> {
            val localById = local.associateBy { it.chargeId }
            val merged = remote.map { charge ->
                charge.mergeWith(localById[charge.chargeId])
            }
            val canonical = mutableListOf<ChargeData>()
            for (row in merged + local) {
                val index = canonical.indexOfFirst { it.chargeId == row.chargeId }
                if (index < 0) canonical += row else canonical[index] = canonical[index].mergeWith(row)
            }
            return canonical.sortedByDescending { historyTimestamp(it.startDate) }
        }
    }
}

private fun DriveData.sameSession(other: DriveData): Boolean =
    sameHistorySession(startDate, endDate, other.startDate, other.endDate)

private fun ChargeData.sameSession(other: ChargeData): Boolean =
    sameHistorySession(startDate, endDate, other.startDate, other.endDate)

private fun DriveData.withLegacyRemoteQuality(): DriveData =
    if (qualityState == null && source != "local_import") copy(qualityState = "observed", qualityReason = "legacy_remote_api") else this

private fun ChargeData.withLegacyRemoteQuality(): ChargeData =
    if (qualityState == null && source != "local_import") copy(qualityState = "observed", qualityReason = "legacy_remote_api") else this

private fun DriveData.mergeWith(cached: DriveData?): DriveData = cached?.let {
    if (qualityState == "quarantined") return this
    // Record ID alone cannot join different source instances. A local import
    // retains archival provenance even if it claims quality="observed".
    if (source != null && it.source != null && source != it.source) {
        return if (hasTrustedHistoryEvidence(qualityState, source) &&
            !hasTrustedHistoryEvidence(it.qualityState, it.source)) this else it
    }
    if (!sameChargeSourceInstance(sourceInstanceId, sourceRecordIdentity, it.sourceInstanceId, it.sourceRecordIdentity)) return this
    if (!sameSession(it)) return this
    if (hasTrustedHistoryEvidence(it.qualityState, it.source) && !hasTrustedHistoryEvidence(qualityState, source)) return it.copy(driveId = driveId)
    if (hasTrustedHistoryEvidence(qualityState, source) && !hasTrustedHistoryEvidence(it.qualityState, it.source)) return this
    val sameRecord = driveId == it.driveId && source == it.source
    val missingLengthUnit = sameRecord && !com.matelink.data.api.models.knownDriveLengthUnit(lengthUnit)
    val lengthForDisplay = if (missingLengthUnit && com.matelink.data.api.models.knownDriveLengthUnit(it.lengthUnit)) it.lengthUnit else lengthUnit
    val sameLengthUnit = com.matelink.data.api.models.knownDriveLengthUnit(lengthForDisplay) &&
        com.matelink.data.api.models.sameDriveLengthUnit(lengthForDisplay, it.lengthUnit)
    val incomingTemperatureKnown = com.matelink.data.api.models.sameHistoryTemperatureUnit(temperatureUnit, source, temperatureUnit, source)
    val cachedTemperatureKnown = com.matelink.data.api.models.sameHistoryTemperatureUnit(it.temperatureUnit, it.source, it.temperatureUnit, it.source)
    val missingTemperatureUnit = sameRecord && !incomingTemperatureKnown
    val temperatureForDisplay = if (missingTemperatureUnit && cachedTemperatureKnown) it.temperatureUnit else temperatureUnit
    val sameTemperatureUnit = com.matelink.data.api.models.sameHistoryTemperatureUnit(temperatureForDisplay, source, it.temperatureUnit, it.source)
    val projectedSpeedMax = speedMax.takeUnless { missingLengthUnit }
    val projectedSpeedAvg = speedAvg.takeUnless { missingLengthUnit }
    val usesCachedAverage = projectedSpeedAvg == null && sameLengthUnit && it.speedAvg != null
    val startCoordinates = usableVehicleCoordinates(startLatitude, startLongitude)
        ?: usableVehicleCoordinates(it.startLatitude, it.startLongitude)
    val endCoordinates = usableVehicleCoordinates(endLatitude, endLongitude)
        ?: usableVehicleCoordinates(it.endLatitude, it.endLongitude)
    copy(
        startDate = startDate ?: it.startDate,
        endDate = endDate ?: it.endDate,
        startAddress = startAddress ?: it.startAddress,
        endAddress = endAddress ?: it.endAddress,
        odometerDetails = if (sameLengthUnit) odometerDetails.takeUnless { missingLengthUnit }.mergeWith(it.odometerDetails)
            else odometerDetails.takeUnless { missingLengthUnit },
        durationMin = durationMin ?: it.durationMin,
        durationStr = durationStr ?: it.durationStr,
        speedMax = projectedSpeedMax ?: it.speedMax.takeIf { sameLengthUnit },
        speedAvg = projectedSpeedAvg ?: it.speedAvg.takeIf { sameLengthUnit },
        speedMetricsSource = if (usesCachedAverage) it.speedMetricsSource else speedMetricsSource.takeUnless { missingLengthUnit },
        speedSampleCount = if (usesCachedAverage) it.speedSampleCount else speedSampleCount.takeUnless { missingLengthUnit },
        powerMax = powerMax ?: it.powerMax,
        powerMin = powerMin ?: it.powerMin,
        batteryDetails = batteryDetails.mergeWith(it.batteryDetails),
        rangeIdeal = if (sameLengthUnit) rangeIdeal.takeUnless { missingLengthUnit }.mergeWith(it.rangeIdeal)
            else rangeIdeal.takeUnless { missingLengthUnit },
        rangeRated = if (sameLengthUnit) rangeRated.takeUnless { missingLengthUnit }.mergeWith(it.rangeRated)
            else rangeRated.takeUnless { missingLengthUnit },
        outsideTempAvg = outsideTempAvg.takeUnless { missingTemperatureUnit } ?: it.outsideTempAvg.takeIf { sameTemperatureUnit },
        insideTempAvg = insideTempAvg.takeUnless { missingTemperatureUnit } ?: it.insideTempAvg.takeIf { sameTemperatureUnit },
        energyConsumedNet = energyConsumedNet ?: it.energyConsumedNet,
        consumptionNet = consumptionNet.takeUnless { missingLengthUnit } ?: it.consumptionNet.takeIf { sameLengthUnit },
        energyContract = energyContract ?: it.energyContract,
        coveredNetEnergy = coveredNetEnergy ?: it.verifiedCoveredNetEnergy()?.takeIf {
            sameRecord && energyContract.forDriveEnergyResolution(source, startDate, endDate) == null
        },
        source = source ?: it.source,
        qualityState = qualityState ?: it.qualityState,
        qualityReason = qualityReason ?: it.qualityReason,
        lengthUnit = lengthForDisplay,
        temperatureUnit = temperatureForDisplay,
        startLatitude = startCoordinates?.first,
        startLongitude = startCoordinates?.second,
        endLatitude = endCoordinates?.first,
        endLongitude = endCoordinates?.second
    )
} ?: this

private fun ChargeData.mergeWith(cached: ChargeData?): ChargeData = cached?.let {
    val sameLengthUnit = com.matelink.data.api.models.sameChargeLengthUnit(lengthUnit, it.lengthUnit)
    val sameTemperatureUnit = com.matelink.data.api.models.sameHistoryTemperatureUnit(temperatureUnit, source, it.temperatureUnit, it.source)
    if (qualityState == "quarantined") return this
    // Record ID alone cannot join different source instances. A local import
    // retains archival provenance even if it claims quality="observed".
    if (source != null && it.source != null && source != it.source) {
        return if (hasTrustedHistoryEvidence(qualityState, source) &&
            !hasTrustedHistoryEvidence(it.qualityState, it.source)) this else it
    }
    // A new receipt from a different (or newly unknown) instance stands alone.
    // Never fill its absent proof, costs or presentation from the saved instance.
    if (!sameChargeSourceInstance(sourceInstanceId, sourceRecordIdentity, it.sourceInstanceId, it.sourceRecordIdentity)) return this
    if (!sameSession(it)) return this
    if (hasTrustedHistoryEvidence(it.qualityState, it.source) && !hasTrustedHistoryEvidence(qualityState, source)) return it.copy(chargeId = chargeId)
    if (hasTrustedHistoryEvidence(qualityState, source) && !hasTrustedHistoryEvidence(it.qualityState, it.source)) return this
    val coordinates = usableVehicleCoordinates(latitude, longitude)
        ?: usableVehicleCoordinates(it.latitude, it.longitude)
    val rawCoordinates = if (latitude != null || longitude != null) latitude to longitude else it.latitude to it.longitude
    copy(
        startDate = startDate ?: it.startDate,
        endDate = endDate ?: it.endDate,
        address = address ?: it.address,
        chargeEnergyAdded = chargeEnergyAdded ?: it.chargeEnergyAdded,
        chargeEnergyUsed = chargeEnergyUsed ?: it.chargeEnergyUsed,
        energyContract = energyContract ?: it.energyContract,
        chargeType = chargeType ?: it.chargeType,
        cost = cost ?: it.cost,
        durationMin = durationMin ?: it.durationMin,
        durationStr = durationStr ?: it.durationStr,
        batteryDetails = batteryDetails.mergeWith(it.batteryDetails),
        rangeIdeal = if (sameLengthUnit) rangeIdeal.mergeWith(it.rangeIdeal) else rangeIdeal,
        rangeRated = if (sameLengthUnit) rangeRated.mergeWith(it.rangeRated) else rangeRated,
        outsideTempAvg = outsideTempAvg ?: it.outsideTempAvg.takeIf { sameTemperatureUnit },
        odometer = odometer ?: it.odometer.takeIf { sameLengthUnit },
        latitude = coordinates?.first ?: rawCoordinates.first,
        longitude = coordinates?.second ?: rawCoordinates.second,
        source = source ?: it.source,
        qualityState = qualityState ?: it.qualityState,
        qualityReason = qualityReason ?: it.qualityReason
    )
} ?: this

private fun com.matelink.data.api.models.DriveOdometerDetails?.mergeWith(
    cached: com.matelink.data.api.models.DriveOdometerDetails?
) = when {
    this == null -> cached
    cached == null -> this
    else -> copy(
        odometerStart = odometerStart ?: cached.odometerStart,
        odometerEnd = odometerEnd ?: cached.odometerEnd,
        distance = distance ?: cached.distance
    )
}

private fun com.matelink.data.api.models.DriveBatteryDetails?.mergeWith(
    cached: com.matelink.data.api.models.DriveBatteryDetails?
) = when {
    this == null -> cached
    cached == null -> this
    else -> copy(
        startBatteryLevel = startBatteryLevel ?: cached.startBatteryLevel,
        endBatteryLevel = endBatteryLevel ?: cached.endBatteryLevel,
        isRangeIdeal = isRangeIdeal ?: cached.isRangeIdeal
    )
}

private fun com.matelink.data.api.models.DriveRange?.mergeWith(
    cached: com.matelink.data.api.models.DriveRange?
) = when {
    this == null -> cached
    cached == null -> this
    else -> copy(
        startRange = startRange ?: cached.startRange,
        endRange = endRange ?: cached.endRange,
        rangeDiff = rangeDiff ?: cached.rangeDiff
    )
}

private fun com.matelink.data.api.models.ChargeBatteryDetails?.mergeWith(
    cached: com.matelink.data.api.models.ChargeBatteryDetails?
) = when {
    this == null -> cached
    cached == null -> this
    else -> copy(
        startBatteryLevel = startBatteryLevel ?: cached.startBatteryLevel,
        endBatteryLevel = endBatteryLevel ?: cached.endBatteryLevel,
        currentBatteryLevel = currentBatteryLevel ?: cached.currentBatteryLevel
    )
}

private fun com.matelink.data.api.models.ChargeRange?.mergeWith(
    cached: com.matelink.data.api.models.ChargeRange?
) = when {
    this == null -> cached
    cached == null -> this
    else -> copy(
        startRange = startRange ?: cached.startRange,
        endRange = endRange ?: cached.endRange
    )
}

internal fun DriveData.toLocalSummary(historyCarId: Int): DriveSummary? {
    val start = startDate ?: return null
    val end = endDate ?: return null
    val qualified = withQualifiedEnergy()
    return DriveSummary(
        driveId = driveId,
        carId = historyCarId,
        startDate = start,
        endDate = end,
        durationMin = durationMin ?: 0,
        startAddress = startAddress?.takeIf { !it.contains("°N") && it != "30.27°N, 120.15°E" && it != "杭州市西湖区西溪路" } ?: "",
        endAddress = endAddress?.takeIf { !it.contains("°N") && it != "30.27°N, 120.15°E" && it != "杭州市西湖区西溪路" } ?: "",
        distance = distanceKm ?: 0.0,
        speedMax = speedMaxKmh?.toInt() ?: 0,
        speedAvg = speedAvgKmh?.toInt() ?: 0,
        powerMax = powerMax ?: 0,
        powerMin = powerMin ?: 0,
        startBatteryLevel = batteryDetails?.startBatteryLevel ?: 0,
        endBatteryLevel = batteryDetails?.endBatteryLevel ?: 0,
        outsideTempAvg = outsideTempAvg,
        insideTempAvg = insideTempAvg,
        // Analytic columns are a qualified projection. Raw scalar/source/quality
        // remain untouched in apiEvidence, including an unverified Fleet 8 kWh.
        energyConsumed = qualified.energyConsumedNet,
        efficiency = qualified.efficiencyWhKm,
        energySource = qualified.energyConsumedNet?.let { energyContract?.netEnergy.driveEnergySource() },
        apiEvidence = HistorySummaryEvidenceCodec.encode(this),
        qualityState = qualityState ?: "incomplete",
        qualityReason = qualityReason ?: "remote_quality_unavailable"
    )
}

internal fun ChargeData.toLocalSummary(historyCarId: Int): ChargeSummary? {
    val start = startDate ?: return null
    val end = endDate ?: return null
    val qualified = withQualifiedEnergy()
    return ChargeSummary(
        chargeId = chargeId,
        carId = historyCarId,
        startDate = start,
        endDate = end,
        durationMin = durationMin ?: 0,
        address = address ?: "",
        latitude = latitude ?: 0.0,
        longitude = longitude ?: 0.0,
        energyAdded = qualified.batteryInputKwh ?: 0.0,
        energyUsed = qualified.inputEnergyKwh,
        cost = cost,
        startBatteryLevel = batteryDetails?.startBatteryLevel ?: 0,
        endBatteryLevel = batteryDetails?.endBatteryLevel ?: 0,
        outsideTempAvg = outsideTempAvg,
        odometer = odometer ?: 0.0,
        apiEvidence = HistorySummaryEvidenceCodec.encode(this),
        qualityState = qualityState ?: "incomplete",
        qualityReason = qualityReason ?: "remote_quality_unavailable"
    )
}

private fun hasTrustedHistoryEvidence(quality: String?, source: String?): Boolean =
    source !in setOf("local_import", "local_history") &&
        (quality in setOf("observed", "derived") || quality == null)

/** Shared by foreground restore and background sync; @Upsert must not downgrade evidence. */
/** Shared by foreground recovery and background Room @Transaction. This
 * function never mutates immutable raw receipt bytes and never copies a
 * detail presentation across car IDs, source instances or instant windows.
 */
internal fun mergeStoredDrive(incoming: DriveSummary, cached: DriveSummary?): DriveSummary {
    if (cached == null) return incoming
    require(incoming.carId == cached.carId && incoming.driveId == cached.driveId)
    // Legacy rows without a source receipt must remain byte-for-byte intact.
    if (incoming == cached && cached.apiEvidence == null) return cached
    val inRaw = incoming.toRawAnalysisDriveData()
    val cachedRaw = cached.toRawAnalysisDriveData()
    // A numeric ID is not a global session identity. When a different
    // source-instance, source-record or physical window reuses it, preserve
    // the incoming raw receipt byte-for-byte. The enclosing DAO transaction
    // separately archives the superseded receipt before any upsert.
    // Never encode a display-projection quality reason into the wire envelope.
    val distinctSession = inRaw.source != cachedRaw.source ||
        !sameChargeSourceInstance(inRaw.sourceInstanceId, inRaw.sourceRecordIdentity,
            cachedRaw.sourceInstanceId, cachedRaw.sourceRecordIdentity) ||
        !sameHistorySession(inRaw.startDate, inRaw.endDate,
            cachedRaw.startDate, cachedRaw.endDate)
    if (distinctSession) {
        val incomingTrusted = hasTrustedHistoryEvidence(inRaw.qualityState, inRaw.source)
        val cachedTrusted = hasTrustedHistoryEvidence(cachedRaw.qualityState, cachedRaw.source)
        val foreign = inRaw.source != cachedRaw.source
        // The numeric drive ID is not authority to replace a different source.
        // Same-source instance A->B is handled as a separately archived session.
        if (incomingTrusted && (!cachedTrusted || !foreign)) return incoming
        if (foreign && cachedTrusted && !incomingTrusted) {
            // A fully qualified zero, negative-regeneration or measured
            // energy is protected from an untrusted foreign import.
            if (cached.toAnalysisDriveData().netEnergyKwh != null) return cached
            // Only old unsupported pre-contract scalars are unqualified.
            // Preserve the byte-identical historical receipt but scrub only
            // its scalar analysis columns (not its raw signed energy).
            return cached.copy(energyConsumed = null, efficiency = null,
                energySource = null, energyCoverageSeconds = 0L, energyCoverageRatio = 0.0)
        }
        return cached
    }

    val raw = UnifiedHistoryRepository.mergeDrivesRaw(listOf(inRaw), listOf(cachedRaw)).single()
    val base = raw.toLocalSummary(incoming.carId) ?: return cached
    val incomingSnapshot = HistorySummaryEvidenceCodec.drivePresentation(
        incoming.apiEvidence, incoming.carId, incoming.driveId,
        inRaw.source, incoming.startDate, incoming.endDate
    ) != null
    val cachedSnapshot = HistorySummaryEvidenceCodec.drivePresentation(
        cached.apiEvidence, cached.carId, cached.driveId,
        cachedRaw.source, cached.startDate, cached.endDate
    ) != null
    // New explicit source proof (including explicit unknown) takes precedence.
    // Only proof admitted into the canonical scoped source can supersede
    // existing detail. An observed-looking local import from another source
    // is not allowed to revoke or transplant a Fleet measurement.
    val newProof = raw.energyContract != null &&
        raw.energyContract != cachedRaw.energyContract && inRaw.source == raw.source &&
        sameChargeSourceInstance(raw.sourceInstanceId, raw.sourceRecordIdentity, inRaw.sourceInstanceId, inRaw.sourceRecordIdentity)
    val sameSource = raw.source == cachedRaw.source &&
        sameChargeSourceInstance(raw.sourceInstanceId, raw.sourceRecordIdentity, cachedRaw.sourceInstanceId, cachedRaw.sourceRecordIdentity)
    val sameWindow = sameHistorySession(raw.startDate, raw.endDate, cachedRaw.startDate, cachedRaw.endDate)
    val sameEnergyInputs = com.matelink.data.api.models.sameDriveLengthUnit(inRaw.lengthUnit, cachedRaw.lengthUnit) && inRaw.batteryDetails == cachedRaw.batteryDetails &&
        inRaw.odometerDetails == cachedRaw.odometerDetails && inRaw.rangeIdeal == cachedRaw.rangeIdeal &&
        inRaw.rangeRated == cachedRaw.rangeRated && inRaw.powerMax == cachedRaw.powerMax &&
        inRaw.powerMin == cachedRaw.powerMin && inRaw.durationMin == cachedRaw.durationMin
    val weakReceipt = sameSource && sameWindow && !newProof &&
        inRaw.source == cachedRaw.source && inRaw.startDate == cachedRaw.startDate &&
        inRaw.endDate == cachedRaw.endDate && inRaw.energyConsumedNet == null &&
        cachedRaw.energyConsumedNet != null && sameEnergyInputs
    val unchangedPhysicalReceipt = com.matelink.data.api.models.sameDriveLengthUnit(raw.lengthUnit, cachedRaw.lengthUnit) &&
        raw.copy(qualityState = null, qualityReason = null, lengthUnit = cachedRaw.lengthUnit) ==
            cachedRaw.copy(qualityState = null, qualityReason = null)
    val unknownLengthChanged = inRaw.lengthUnit != null &&
        !com.matelink.data.api.models.knownDriveLengthUnit(inRaw.lengthUnit) &&
        (inRaw.lengthUnit != cachedRaw.lengthUnit || inRaw.odometerDetails != null || inRaw.rangeIdeal != null ||
            inRaw.rangeRated != null || inRaw.speedMax != null || inRaw.speedAvg != null || inRaw.consumptionNet != null)
    val unknownTemperatureChanged = inRaw.temperatureUnit != null &&
        !com.matelink.data.api.models.sameHistoryTemperatureUnit(inRaw.temperatureUnit, inRaw.source, inRaw.temperatureUnit, inRaw.source) &&
        (inRaw.temperatureUnit != cachedRaw.temperatureUnit || inRaw.outsideTempAvg != null || inRaw.insideTempAvg != null)
    val incomingUnknownUnit = (!hasTrustedHistoryEvidence(cachedRaw.qualityState, cachedRaw.source) ||
        hasTrustedHistoryEvidence(inRaw.qualityState, inRaw.source)) && (unknownLengthChanged || unknownTemperatureChanged)
    val canonicalReceipt = when {
        incomingUnknownUnit -> HistorySummaryEvidenceCodec.sourceEvidence(incoming.apiEvidence)
        unchangedPhysicalReceipt || weakReceipt ->
            HistorySummaryEvidenceCodec.sourceEvidence(cached.apiEvidence)
        raw == inRaw -> HistorySummaryEvidenceCodec.sourceEvidence(incoming.apiEvidence)
        raw == cachedRaw -> HistorySummaryEvidenceCodec.sourceEvidence(cached.apiEvidence)
        // Fusion belongs to presentation, never the immutable source receipt.
        // Prefer the admitted incoming source; a rejected foreign/weak source
        // keeps the complete cached receipt instead.
        raw.source == inRaw.source && raw.startDate == inRaw.startDate && raw.endDate == inRaw.endDate ->
            HistorySummaryEvidenceCodec.sourceEvidence(incoming.apiEvidence)
        else -> HistorySummaryEvidenceCodec.sourceEvidence(cached.apiEvidence)
    } ?: HistorySummaryEvidenceCodec.encode(if (raw.source == inRaw.source) inRaw else cachedRaw)
    val carryIncomingSnapshot = incomingSnapshot && raw.source == inRaw.source &&
        sameChargeSourceInstance(raw.sourceInstanceId, raw.sourceRecordIdentity, inRaw.sourceInstanceId, inRaw.sourceRecordIdentity) &&
        raw.startDate == inRaw.startDate && raw.endDate == inRaw.endDate
    val carryCachedSnapshot = !carryIncomingSnapshot && cachedSnapshot && sameSource && sameWindow
    // A qualified provider scalar is independent of sparse non-energy fields.
    val scalarReceipt = if (raw.source == "teslamate_archive" && raw.energyContract == null && inRaw.energyContract == null && sameSource && sameWindow &&
        com.matelink.data.api.models.knownDriveLengthUnit(inRaw.lengthUnit) &&
        com.matelink.data.api.models.sameDriveLengthUnit(inRaw.lengthUnit, cachedRaw.lengthUnit)) {
        when {
            inRaw.netEnergyKwh != null && hasTrustedHistoryEvidence(inRaw.qualityState, inRaw.source) -> inRaw
            inRaw.energyConsumedNet == null && cachedRaw.netEnergyKwh != null &&
                hasTrustedHistoryEvidence(cachedRaw.qualityState, cachedRaw.source) -> cachedRaw
            else -> null
        }
    } else null
    val scalarContract = scalarReceipt?.let { EnergyContract(netEnergy = it.asCachedDetail().resolveDriveEnergy().evidence) }
    val currentReceipt = when {
        carryIncomingSnapshot -> HistorySummaryEvidenceCodec.rebaseDriveRaw(incoming.apiEvidence, canonicalReceipt) ?: canonicalReceipt
        carryCachedSnapshot -> HistorySummaryEvidenceCodec.rebaseDriveRaw(cached.apiEvidence, canonicalReceipt) ?: canonicalReceipt
        unchangedPhysicalReceipt && !incomingUnknownUnit && cached.apiEvidence != null -> cached.apiEvidence
        raw == inRaw -> canonicalReceipt
        else -> HistorySummaryEvidenceCodec.withDetail(
            canonicalReceipt, raw, if (raw.verifiedCoveredNetEnergy() != null) {
                EnergyContract(netEnergy = EnergyMetric(source = raw.source, startDate = raw.startDate,
                    endDate = raw.endDate, reason = "no_verified_driving_net_energy"))
            } else raw.energyContract ?: scalarContract ?: EnergyContract(netEnergy = EnergyMetric(
                quality = "unknown", reason = "source_energy_unqualified", source = raw.source,
                startDate = raw.startDate, endDate = raw.endDate)),
            null, raw.source, raw.startDate, raw.endDate, incoming.carId, raw
        )
    }
    val receipt = HistorySummaryEvidenceCodec.retainPriorDriveReceipt(currentReceipt, cached.apiEvidence, incoming.carId)
    val merged = base.copy(
        apiEvidence = receipt,
        // The detail clock may carry subsecond precision lacking in original
        // immutable list JSON; never round or invent source sample intervals.
        startDate = if (carryCachedSnapshot || receipt == cached.apiEvidence) cached.startDate else incoming.startDate,
        endDate = if (carryCachedSnapshot || receipt == cached.apiEvidence) cached.endDate else incoming.endDate
    )
    val display = merged.toAnalysisDriveData()
    val value = display.netEnergyKwh
    val metric = display.energyContract?.netEnergy
    return merged.copy(
        startDate = display.startDate ?: merged.startDate,
        endDate = display.endDate ?: merged.endDate,
        durationMin = display.durationMin ?: merged.durationMin,
        startAddress = display.startAddress.orEmpty(),
        endAddress = display.endAddress.orEmpty(),
        distance = display.distanceKm?.takeIf { it.isFinite() && it >= 0.0 } ?: 0.0,
        speedMax = display.speedMaxKmh?.toInt() ?: 0,
        speedAvg = display.speedAvgKmh?.toInt() ?: 0,
        powerMax = display.powerMax ?: merged.powerMax,
        powerMin = display.powerMin ?: merged.powerMin,
        startBatteryLevel = display.startBatteryLevel ?: 0,
        endBatteryLevel = display.endBatteryLevel ?: 0,
        outsideTempAvg = display.outsideTempAvg?.takeIf(Double::isFinite),
        insideTempAvg = display.insideTempAvg?.takeIf(Double::isFinite),
        energyConsumed = value,
        efficiency = display.efficiencyWhKm,
        energySource = value?.let { metric.driveEnergySource() },
        energyCoverageSeconds = metric?.coverageSeconds
            ?.takeIf { it.isFinite() && it >= 0.0 }?.toLong() ?: 0L,
        energyCoverageRatio = metric?.coverageRatio
            ?.takeIf { it.isFinite() && it in 0.0..1.0 } ?: 0.0
    )
}

internal fun mergeStoredCharge(incoming: ChargeSummary, cached: ChargeSummary?): ChargeSummary {
    if (cached == null) return incoming
    require(incoming.carId == cached.carId && incoming.chargeId == cached.chargeId)
    val inRaw = incoming.toRawAnalysisChargeData()
    val cachedRaw = cached.toRawAnalysisChargeData()
    // A numeric ID is not a global session identity. When a different
    // source-instance, source-record or physical window reuses it, preserve
    // the incoming raw receipt byte-for-byte. The enclosing DAO transaction
    // separately archives the superseded receipt before any upsert.
    // Never encode a display-projection quality reason into the wire envelope.
    val distinctSession = inRaw.source != cachedRaw.source ||
        !sameChargeSourceInstance(inRaw.sourceInstanceId, inRaw.sourceRecordIdentity,
            cachedRaw.sourceInstanceId, cachedRaw.sourceRecordIdentity) ||
        !sameHistorySession(inRaw.startDate, inRaw.endDate,
            cachedRaw.startDate, cachedRaw.endDate)
    if (distinctSession) {
        val incomingTrusted = hasTrustedHistoryEvidence(inRaw.qualityState, inRaw.source)
        val cachedTrusted = hasTrustedHistoryEvidence(cachedRaw.qualityState, cachedRaw.source)
        // A foreign TeslaMate/import source marked "observed" cannot replace
        // a qualified Fleet detail/cost/address by numeric ID alone.
        // Same-source distinct instances remain separate and archived.
        return if (incomingTrusted && (!cachedTrusted || inRaw.source == cachedRaw.source))
            incoming else cached
    }

    val raw = UnifiedHistoryRepository.mergeChargesRaw(listOf(inRaw), listOf(cachedRaw)).single()
    val base = raw.toLocalSummary(incoming.carId) ?: return cached
    val incomingSnapshot = HistorySummaryEvidenceCodec.chargePresentation(
        incoming.apiEvidence, incoming.carId, incoming.chargeId,
        inRaw.source, incoming.startDate, incoming.endDate
    ) != null
    val cachedSnapshot = HistorySummaryEvidenceCodec.chargePresentation(
        cached.apiEvidence, cached.carId, cached.chargeId,
        cachedRaw.source, cached.startDate, cached.endDate
    ) != null
    // Only proof admitted into the canonical scoped source can supersede
    // existing detail. An observed-looking local import from another source
    // is not allowed to revoke or transplant a Fleet measurement.
    val newProof = raw.energyContract != null &&
        raw.energyContract != cachedRaw.energyContract && inRaw.source == raw.source &&
        sameChargeSourceInstance(raw.sourceInstanceId, raw.sourceRecordIdentity, inRaw.sourceInstanceId, inRaw.sourceRecordIdentity)
    val sameSource = raw.source == cachedRaw.source &&
        sameChargeSourceInstance(raw.sourceInstanceId, raw.sourceRecordIdentity, cachedRaw.sourceInstanceId, cachedRaw.sourceRecordIdentity)
    val sameWindow = sameHistorySession(raw.startDate, raw.endDate,
        cachedRaw.startDate, cachedRaw.endDate)
    // A missing field in a same-session page is weak; a new trusted, non-null
    // scalar is a correction and must not inherit an older detail snapshot.
    val correctedScalar = sameSource && sameWindow &&
        hasTrustedHistoryEvidence(inRaw.qualityState, inRaw.source) &&
        ((inRaw.chargeEnergyAdded != null &&
            inRaw.chargeEnergyAdded != cachedRaw.chargeEnergyAdded) ||
            (inRaw.chargeEnergyUsed != null &&
                inRaw.chargeEnergyUsed != cachedRaw.chargeEnergyUsed))
    val receipt = when {
        incomingSnapshot && raw.source == inRaw.source &&
            sameChargeSourceInstance(raw.sourceInstanceId, raw.sourceRecordIdentity, inRaw.sourceInstanceId, inRaw.sourceRecordIdentity) &&
            sameHistorySession(raw.startDate, raw.endDate, inRaw.startDate, inRaw.endDate) ->
            incoming.apiEvidence
        !newProof && HistorySummaryEvidenceCodec.sourceJson(incoming.apiEvidence) != null &&
            HistorySummaryEvidenceCodec.sourceJson(incoming.apiEvidence) == HistorySummaryEvidenceCodec.sourceJson(cached.apiEvidence) ->
            cached.apiEvidence // Local recovery metadata does not make an unchanged wire receipt new.
        cachedSnapshot && sameSource && sameWindow && !newProof && !correctedScalar -> cached.apiEvidence
        raw == cachedRaw && cached.apiEvidence != null -> cached.apiEvidence
        else -> base.apiEvidence
    }
    val merged = base.copy(
        apiEvidence = receipt,
        startDate = if (receipt == cached.apiEvidence) cached.startDate else incoming.startDate,
        endDate = if (receipt == cached.apiEvidence) cached.endDate else incoming.endDate
    )
    val display = merged.toAnalysisChargeData()
    return merged.copy(
        startDate = display.startDate ?: merged.startDate,
        endDate = display.endDate ?: merged.endDate,
        durationMin = display.durationMin ?: merged.durationMin,
        address = display.address.orEmpty(),
        latitude = display.latitude?.takeIf(Double::isFinite) ?: merged.latitude,
        longitude = display.longitude?.takeIf(Double::isFinite) ?: merged.longitude,
        odometer = display.odometer?.takeIf(Double::isFinite) ?: merged.odometer,
        startBatteryLevel = display.startBatteryLevel ?: 0,
        endBatteryLevel = display.endBatteryLevel ?: 0,
        outsideTempAvg = display.outsideTempAvg?.takeIf(Double::isFinite),
        energyAdded = display.batteryInputKwh ?: 0.0,
        energyUsed = display.inputEnergyKwh,
        cost = display.cost?.takeIf { it.isFinite() && it >= 0.0 }
    )
}
