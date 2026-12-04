package com.matelink.ui.screens.dashboard

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.matelink.data.api.models.CarData
import com.matelink.data.api.models.CarStatus
import com.matelink.data.api.models.validHistoryVehicleUid
import com.matelink.data.api.models.DataReadiness
import com.matelink.data.api.models.Units
import com.matelink.data.repository.ApiErrorKind
import com.matelink.data.repository.ApiResult
import com.matelink.data.repository.GeocodingRepository
import com.matelink.data.repository.apiErrorKindFor
import com.matelink.data.repository.SettingsRepository
import com.matelink.data.repository.TeslamateRepository
import com.matelink.data.local.DataReadinessStore
import com.matelink.data.sync.DataSyncWorker
import java.time.Clock
import com.matelink.domain.telemetry.failedSnapshotFreshness
import com.matelink.domain.telemetry.SnapshotFreshness
import com.matelink.domain.telemetry.snapshotEvidence
import com.matelink.domain.telemetry.usableVehicleCoordinates
import com.matelink.domain.map.VehiclePositionResolver
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import javax.inject.Inject
import javax.inject.Singleton

internal fun withCachedPositionEvidence(evidence: com.matelink.domain.telemetry.SnapshotEvidence): com.matelink.domain.telemetry.SnapshotEvidence =
    snapshotEvidence(
        evidence.source,
        evidence.observedAt,
        evidence.fieldSources + mapOf(
            "latitude" to "database_latest",
            "longitude" to "database_latest"
        )
    )

/** No HTTP calls: consumes only an already received, explicitly scoped raw response. */
@Singleton
class DashboardTpmsReceiptCollector @Inject constructor(
    private val vehicleContexts: com.matelink.data.local.VehicleContextRepository,
    private val history: com.matelink.data.repository.TpmsHistoryRepository,
    private val rules: com.matelink.data.local.TpmsChangeRuleStore,
    private val clock: Clock
) {
    internal suspend fun collect(
        scope: com.matelink.data.local.HistoryReadScope,
        car: CarData?, rawStatus: CarStatus?, stillCurrent: () -> Boolean
    ): Boolean {
        if (car == null || rawStatus?.tpmsDetails == null || !stillCurrent()) return false
        val active = try {
            vehicleContexts.captureReadScope()
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: com.matelink.data.local.HistoryIdentityUnavailableException) { return false }
        if (active != scope || !stillCurrent()) return false
        // A foreground status response is not permission to invent or discover a
        // vehicle binding. Missing/mismatched cached UID proof is simply skipped.
        val vehicle = try {
            if (scope.source == com.matelink.data.local.HistoryConnectionSource.CLOUD) {
                vehicleContexts.cachedProofForCar(car, scope)
            } else {
                vehicleContexts.cachedContextForRemote(car.carId, scope)
            }
        } catch (_: com.matelink.data.local.HistoryIdentityUnavailableException) { null } ?: return false
        val context = currentCoroutineContext()
        fun ensureCurrent() {
            context.ensureActive()
            if (!stillCurrent() || !vehicleContexts.isHistoryContextCurrentNow(scope, vehicle)) {
                throw CancellationException("Dashboard TPMS response superseded")
            }
        }
        ensureCurrent()
        val now = clock.millis()
        val samples = com.matelink.data.sync.verifiedTpmsSamples(vehicle.localHistoryCarId, rawStatus.tpmsDetails, now)
        val warnings = com.matelink.data.sync.verifiedTpmsWarnings(rawStatus.tpmsDetails, now)
        if (samples.isEmpty() && warnings.isEmpty()) return false
        val rule = rules.observe(vehicle.localHistoryCarId).first()
        ensureCurrent()
        var accepted = false
        for (sample in samples) {
            ensureCurrent()
            com.matelink.data.sync.admitTpmsObservation(vehicle.localHistoryCarId, sample, rule, history, rules,
                ensureCurrent = { ensureCurrent() }, executionNow = now)
            ensureCurrent()
            val matches = history.hasMatchingVerifiedCollectorReceipt(vehicle.localHistoryCarId, sample)
            ensureCurrent()
            accepted = accepted || matches
        }
        for (warning in warnings) {
            ensureCurrent()
            rules.rememberVerifiedWarning(vehicle.localHistoryCarId, warning.details, warning.observedAt)
            ensureCurrent()
            accepted = true
        }
        return accepted
    }
}

data class DashboardUiState(
    val isLoading: Boolean = true,
    val car: CarData? = null,
    val requestedCarId: Int? = null,
    val status: CarStatus? = null,
    val error: String? = null,
    val errorCode: Int? = null,
    val errorKind: ApiErrorKind? = null,
    val snapshotSource: String? = null,
    val observedAt: String? = null,
    val fieldSources: Map<String, String> = emptyMap(),
    val snapshotFreshness: SnapshotFreshness = SnapshotFreshness.UNAVAILABLE,
    val snapshotMixedSources: Boolean = false,
    val units: Units = Units(),
    val cachedAddress: String? = null,
    val dataReadiness: DataReadiness? = null,
    val dataReadinessCarId: Int? = null,
    val showReadinessIntro: Boolean = false,
    val customPhotoFile: java.io.File? = null,
    val showroomVariant: String? = null,
    val canSelectShowroom: Boolean = false,
    val isAmapConfigured: Boolean = false,
    val isHudDismissed: Boolean = false,
    val recentDrive: com.matelink.data.local.entity.DriveSummary? = null,
    /** Bounded recent history for the dashboard's inline daily SOC curve. */
    val recentDrives: List<com.matelink.data.local.entity.DriveSummary> = emptyList()
)

/** Final publication fence: a late response from a previous login cannot reuse a numeric car id. */
internal fun dashboardStatusMayPublish(
    capturedScope: com.matelink.data.local.HistoryReadScope?,
    vehicle: com.matelink.data.local.VehicleContext?,
    currentScope: com.matelink.data.local.HistoryReadScope?,
    requestedCarId: Int,
    selectedCarId: Int,
    requestGeneration: Long,
    currentGeneration: Long,
    vehicleCurrent: Boolean
): Boolean = capturedScope != null && vehicle != null && capturedScope == currentScope &&
    vehicleCurrent && requestedCarId == selectedCarId && vehicle.remoteApiCarId == requestedCarId &&
    requestGeneration == currentGeneration

internal fun dashboardMayReadOfflineCache(
    cars: ApiResult<*>, adapter: ApiResult<*>, status: ApiResult<*>?
): Boolean {
    val failure = cars as? ApiResult.Error ?: return false
    if (failure.kind !in setOf(ApiErrorKind.NETWORK, ApiErrorKind.SERVICE_UNAVAILABLE, ApiErrorKind.RATE_LIMITED)) return false
    if (failure.code != null && failure.code in 400..499 && failure.code != 429) return false
    if (adapter is ApiResult.Error && (adapter.kind == ApiErrorKind.AUTH_REQUIRED ||
            (adapter.code != null && adapter.code in 400..499 && adapter.code != 429))) return false
    return status !is ApiResult.Error || (status.kind != ApiErrorKind.AUTH_REQUIRED &&
        (status.code == null || status.code !in 400..499 || status.code == 429))
}

/** Cached mapping and UID digest are historical read proof, not permission to write live data. */
internal suspend fun readDashboardOfflineReceipt(
    scope: com.matelink.data.local.HistoryReadScope,
    carId: Int,
    contexts: com.matelink.data.local.VehicleContextRepository,
    statusStore: com.matelink.data.local.VehicleStatusStore,
    isCurrent: suspend (com.matelink.data.local.VehicleContext) -> Boolean
): Pair<com.matelink.data.local.VehicleContext, com.matelink.data.local.CachedVehicleStatusReceipt>? {
    if (scope.source != com.matelink.data.local.HistoryConnectionSource.CLOUD) return null
    val vehicle = contexts.cachedContextForRemote(carId, scope) ?: return null
    if (!isCurrent(vehicle)) return null
    val digest = contexts.cachedVerifiedStatusIdentityDigest(carId, scope, vehicle) ?: return null
    val receipt = statusStore.getCachedReceiptForVerifiedIdentity(scope, vehicle, digest) ?: return null
    if (!isCurrent(vehicle)) return null
    return vehicle to receipt
}

/** Historical motion and charging states must not reopen a live HUD. */
internal fun dashboardHistoricalStatus(status: CarStatus): CarStatus = status.copy(
    state = null,
    stateSince = null,
    drivingDetails = status.drivingDetails?.copy(speed = null, shiftState = null, power = null),
    chargingDetails = status.chargingDetails?.copy(chargingState = null)
)

internal fun dashboardDisplayStatus(
    live: CarStatus?, cached: CarStatus?, hasSelectedHistory: Boolean, displayName: String?
): CarStatus? = live ?: cached ?: if (hasSelectedHistory) CarStatus(displayName = displayName) else null

internal fun dashboardSocObservationMillis(observedAt: String?, now: java.time.Instant): Long? =
    com.matelink.util.parseIsoInstant(observedAt)?.takeIf { !it.isAfter(now) }
        ?.let { runCatching { it.toEpochMilli() }.getOrNull() }

internal data class DashboardHistoryBinding(
    val scope: com.matelink.data.local.HistoryReadScope,
    val vehicle: com.matelink.data.local.VehicleContext,
    val generation: Long = 0L
)

internal fun observeDashboardHistory(
    bindings: Flow<DashboardHistoryBinding?>,
    dao: com.matelink.data.local.dao.DriveSummaryDao,
    isCurrent: suspend (DashboardHistoryBinding) -> Boolean
): Flow<Pair<DashboardHistoryBinding?, List<com.matelink.data.local.entity.DriveSummary>>> = bindings.distinctUntilChanged().flatMapLatest { binding ->
    flow {
        emit(binding to emptyList())
        if (binding != null && isCurrent(binding)) {
            emitAll(dao.observeAll(binding.vehicle.localHistoryCarId).map { rows ->
                binding to if (isCurrent(binding)) rows else emptyList()
            })
        }
    }
}

@HiltViewModel
class DashboardViewModel @Inject constructor(
    @ApplicationContext private val context: Context,
    private val repository: TeslamateRepository,
    private val settingsRepository: SettingsRepository,
    private val geocodingRepository: GeocodingRepository,
    private val dataReadinessStore: DataReadinessStore,
    private val vehiclePhotoStore: com.matelink.data.local.VehiclePhotoStore,
    private val amapSettingsStore: com.matelink.data.local.AmapSettingsStore,
    private val amapReverseGeocoder: com.matelink.data.repository.AmapReverseGeocoder,
    private val vehicleContextRepository: com.matelink.data.local.VehicleContextRepository,
    private val vehicleStatusStore: com.matelink.data.local.VehicleStatusStore,
    private val driveSummaryDao: com.matelink.data.local.dao.DriveSummaryDao,
    private val clock: Clock,
    private val tpmsReceiptCollector: DashboardTpmsReceiptCollector,
    private val socHistoryStore: com.matelink.data.local.SocHistoryStore
) : ViewModel() {

    private val _uiState = MutableStateFlow(DashboardUiState())
    val uiState: StateFlow<DashboardUiState> = _uiState.asStateFlow()

    private val showroomSelectionMutex = Mutex()
    private var requestGeneration = 0L
    private var activePhotoProof: Pair<com.matelink.data.local.HistoryReadScope, com.matelink.data.local.VehicleContext>? = null
    private var pendingPhotoProof: Pair<com.matelink.data.local.HistoryReadScope, com.matelink.data.local.VehicleContext>? = null
    private val historyBinding = MutableStateFlow<DashboardHistoryBinding?>(null)

    private fun logVehicleSnapshot(audit: VehicleSnapshotAudit, state: DashboardUiState,
                                   identityVerified: Boolean = false, cachedIdentityVerified: Boolean = false) {
        try { android.util.Log.i("HistorySync", audit.line(state, identityVerified, cachedIdentityVerified)) }
        catch (_: Exception) { /* Diagnostics never change dashboard behavior. */ }
    }

    init {
        val hasAmap = amapSettingsStore.currentKey().isNotBlank()
        _uiState.update { it.copy(isAmapConfigured = hasAmap) }
        loadDashboard()
        startPolling()
        viewModelScope.launch {
            vehiclePhotoStore.photoUpdateSignal.collect {
                val (scope, vehicle) = activePhotoProof ?: return@collect
                if (!vehicleContextRepository.isHistoryContextCurrentNow(scope, vehicle)) return@collect
                val photo = vehiclePhotoStore.getScopedPhoto(scope, vehicle)
                _uiState.update { state ->
                    if (activePhotoProof == (scope to vehicle)) state.copy(customPhotoFile = photo)
                    else state
                }
            }
        }
        viewModelScope.launch {
            amapSettingsStore.settings.collect { settings ->
                _uiState.update { it.copy(isAmapConfigured = settings.hasKey) }
            }
        }
        viewModelScope.launch {
            val bindings = combine(historyBinding, settingsRepository.currentCarId.distinctUntilChanged(),
                vehicleContextRepository.historyScopeChanges, vehicleContextRepository.verifiedMappingChanges
            ) { binding, id, scope, _ ->
                binding?.takeIf {
                    it.vehicle.remoteApiCarId == id && it.scope == scope &&
                        vehicleContextRepository.isHistoryContextCurrentNow(it.scope, it.vehicle)
                }
            }
            suspend fun current(binding: DashboardHistoryBinding): Boolean =
                try {
                    binding.generation == requestGeneration &&
                        vehicleContextRepository.captureReadScope() == binding.scope &&
                        settingsRepository.currentCarId.first() == binding.vehicle.remoteApiCarId &&
                        vehicleContextRepository.isHistoryContextCurrentNow(binding.scope, binding.vehicle)
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { false }
            observeDashboardHistory(bindings, driveSummaryDao, ::current).collect { (binding, drives) ->
                val currentDrives = if (binding != null && current(binding)) drives else emptyList()
                _uiState.update { it.copy(recentDrive = currentDrives.firstOrNull(), recentDrives = currentDrives) }
            }
        }
        viewModelScope.launch {
            var first = true
            vehicleContextRepository.historyScopeChanges.collect {
                if (first) { first = false; return@collect }
                requestGeneration++
                activePhotoProof = null
                val current = _uiState.value
                _uiState.value = DashboardUiState(isHudDismissed = current.isHudDismissed,
                    isAmapConfigured = current.isAmapConfigured)
                loadDashboard()
            }
        }
    }

    fun toggleHudDismissed() {
        _uiState.update { it.copy(isHudDismissed = !it.isHudDismissed) }
    }

    private suspend fun captureTpmsScope(): com.matelink.data.local.HistoryReadScope? = try {
        vehicleContextRepository.captureReadScope()
    } catch (cancelled: CancellationException) { throw cancelled }
    catch (_: Exception) { null }

    /** Only the current authenticated /cars row may authorize cache binding.
     * No numeric-ID fallback can qualify a UID after failed discovery.
     */
    private fun statusCacheContext(scope: com.matelink.data.local.HistoryReadScope?,
                                   carId: Int, verifiedCar: CarData?): com.matelink.data.local.VehicleContext? {
        if (scope == null || verifiedCar?.carId != carId) return null
        if (scope.source == com.matelink.data.local.HistoryConnectionSource.CLOUD &&
            !validHistoryVehicleUid(verifiedCar.vehicleUid)) return null
        return try {
            vehicleContextRepository.resolve(verifiedCar, scope)
                .takeIf { vehicleContextRepository.isHistoryContextCurrentNow(scope, it) }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { null }
    }

    /** A received live status is displayable without durable UID proof, but
     * may not be written to history, cache, or external geocoding.
     */
    private suspend fun liveScopeCurrent(scope: com.matelink.data.local.HistoryReadScope?,
                                         carId: Int, generation: Long): Boolean {
        if (scope == null || generation != requestGeneration) return false
        return try {
            val current = vehicleContextRepository.captureReadScope()
            val selected = settingsRepository.currentCarId.first()
            generation == requestGeneration && scope == current && carId == selected
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { false }
    }

    private suspend fun statusIdentityCurrent(scope: com.matelink.data.local.HistoryReadScope?,
                                               vehicle: com.matelink.data.local.VehicleContext?,
                                               carId: Int, generation: Long): Boolean {
        if (scope == null || vehicle == null || generation != requestGeneration) return false
        return try {
            dashboardStatusMayPublish(scope, vehicle,
                vehicleContextRepository.captureReadScope(),
                carId, settingsRepository.currentCarId.first(), generation, requestGeneration,
                vehicleContextRepository.isHistoryContextCurrentNow(scope, vehicle))
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { false }
    }

    private suspend fun collectTpms(
        scope: com.matelink.data.local.HistoryReadScope?, car: CarData?, rawStatus: CarStatus?, generation: Long
    ) {
        if (scope == null || generation != requestGeneration) return
        try {
            tpmsReceiptCollector.collect(scope, car, rawStatus) { generation == requestGeneration }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) {
            // Optional history persistence must not turn a usable live response
            // into a dashboard/network error or expose request/account details.
            android.util.Log.w("DashboardViewModel", "event=tpms_receipt_persist_failed category=local_error")
        }
    }

    private fun loadDashboard() {
        val generation = ++requestGeneration
        historyBinding.value = null
        _uiState.update { it.copy(recentDrive = null, recentDrives = emptyList(), cachedAddress = null) }
        viewModelScope.launch {
            val audit = VehicleSnapshotAudit("load")
            var capturedScope: com.matelink.data.local.HistoryReadScope? = null
            var requestedCarId: Int? = null
            try {
                var carId = settingsRepository.currentCarId.first()
                requestedCarId = carId
                val tpmsScope = captureTpmsScope()
                capturedScope = tpmsScope

                val carsResult = repository.getCars()
                var car = when (carsResult) {
                    is ApiResult.Success -> {
                        val cars = carsResult.data
                        if (tpmsScope == null) null else settingsRepository.selectVerifiedCurrentCar(tpmsScope, cars) {
                            generation == requestGeneration && captureTpmsScope() == tpmsScope
                        }
                    }
                    is ApiResult.Error -> null
                }

                carId = car?.carId ?: carId
                requestedCarId = carId
                val effectiveCarId = carId
                if (car == null && carsResult is ApiResult.Success) {
                    if (!liveScopeCurrent(tpmsScope, carId, generation)) return@launch
                    _uiState.value = DashboardUiState(
                        isLoading = false,
                        error = "vehicle_not_found",
                        errorCode = 404,
                        errorKind = ApiErrorKind.CONFIGURATION,
                        isAmapConfigured = amapSettingsStore.currentKey().isNotBlank() || _uiState.value.isAmapConfigured,
                        isHudDismissed = _uiState.value.isHudDismissed
                    )
                    logVehicleSnapshot(audit, _uiState.value)
                    return@launch
                }
                audit.adapterAttempted = true
                val adapterResult = repository.getAdapterSnapshot(effectiveCarId)
                try { audit.adapterResult(adapterResult, clock.instant()) } catch (_: Exception) { }
                val statusResult = if (adapterResult is ApiResult.Error) {
                    audit.statusAttempted = true
                    repository.getCarStatus(effectiveCarId).also {
                        try { audit.statusResult(it, clock.instant()) } catch (_: Exception) { }
                    }
                } else null
                val liveStatus = when {
                    adapterResult is ApiResult.Success -> {
                        adapterResult.data.status
                    }
                    statusResult is ApiResult.Success -> statusResult.data.status
                    else -> null
                }
                if (!liveScopeCurrent(tpmsScope, effectiveCarId, generation)) return@launch
                // Vehicle discovery precedes the first live fetch; configuration may
                // only have been persisted by that fetch. Refresh metadata, not OAuth.
                if (liveStatus != null && car?.carDetails?.model.isNullOrBlank()) {
                    try {
                        val refreshed = repository.getCars()
                        if (refreshed is ApiResult.Success) {
                            car = if (dashboardUidReboundOrMissing(car, refreshed.data)) null
                                else refreshedDashboardCar(car, refreshed.data)
                        }
                    } catch (e: CancellationException) { throw e } catch (_: Exception) { /* keep live state */ }
                }
                if (!liveScopeCurrent(tpmsScope, effectiveCarId, generation)) return@launch
                // Rebinding between the original /cars lookup, snapshot and
                // optional metadata refresh must not write TPMS or live cache
                // under either vehicle identity. Live response remains visible.
                collectTpms(tpmsScope, car.takeIf { carsResult is ApiResult.Success }, liveStatus, generation)
                val cacheContext = statusCacheContext(tpmsScope, effectiveCarId,
                    car.takeIf { carsResult is ApiResult.Success })
                val cacheVerified = cacheContext != null &&
                    statusIdentityCurrent(tpmsScope, cacheContext, effectiveCarId, generation)
                val offlineCache = if (!cacheVerified && liveStatus == null && tpmsScope != null &&
                    dashboardMayReadOfflineCache(carsResult, adapterResult, statusResult)) {
                    readDashboardOfflineReceipt(tpmsScope, effectiveCarId, vehicleContextRepository, vehicleStatusStore) {
                        statusIdentityCurrent(tpmsScope, it, effectiveCarId, generation)
                    }
                } else null
                val cachedReceipt = if (cacheVerified) vehicleStatusStore.getCachedReceipt(tpmsScope!!, cacheContext!!)
                    else offlineCache?.second
                val cachedStatus = cachedReceipt?.displayStatus?.let(::dashboardHistoricalStatus)
                val units = when {
                    adapterResult is ApiResult.Success -> adapterResult.data.units
                    statusResult is ApiResult.Success -> statusResult.data.units
                    else -> cachedReceipt?.units ?: Units()
                }
                val evidence = when {
                    adapterResult is ApiResult.Success -> snapshotEvidence(
                        adapterResult.data.source,
                        adapterResult.data.observedAt,
                        adapterResult.data.fieldSources
                    )
                    statusResult is ApiResult.Success -> snapshotEvidence(
                        statusResult.metadata?.source ?: "teslamate_api",
                        statusResult.metadata?.observedAt, emptyMap()
                    )
                    else -> snapshotEvidence(null, null, emptyMap())
                }
                // Persist the whole raw receipt; later preferences or responses cannot label it.
                val receivedStatus = if (liveStatus != null && cacheVerified)
                    vehicleStatusStore.reconcileAndSave(tpmsScope!!, cacheContext!!, liveStatus,
                        evidence.observedAt, units, evidence.source, evidence.fieldSources)
                else liveStatus

                val historyCarId = if (cacheVerified) cacheContext?.localHistoryCarId else offlineCache?.first?.localHistoryCarId
                // Only a current verified vehicle can own this observed status.
                val socObservedAt = dashboardSocObservationMillis(evidence.observedAt, clock.instant())
                liveStatus?.batteryLevel?.takeIf { cacheVerified && historyCarId != null && socObservedAt != null }?.let { soc ->
                    try {
                        socHistoryStore.record(historyCarId!!, soc, socObservedAt!!, "status")
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        // Optional local SOC history must not break the dashboard.
                    }
                }

                val recentDrives = if (historyCarId == null) emptyList() else try {
                    driveSummaryDao.observeAll(historyCarId).first()
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { emptyList() }
                val latestDrive = if (historyCarId == null) null else try {
                    driveSummaryDao.getLatestWithEndAddress(historyCarId) ?: recentDrives.firstOrNull()
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { recentDrives.firstOrNull() }
                val status = dashboardDisplayStatus(receivedStatus, cachedStatus, recentDrives.isNotEmpty(), car?.displayName)
                // Previous GPS belongs to its own old receipt, never this response.
                val displayEvidence = evidence

                val primaryError = when {
                    carsResult is ApiResult.Error -> carsResult
                    car == null -> ApiResult.Error(message = "vehicle_not_found", code = 404)
                    adapterResult is ApiResult.Error && statusResult is ApiResult.Error -> statusResult
                    else -> null
                }
                if (!liveScopeCurrent(tpmsScope, effectiveCarId, generation)) return@launch
                val hasAmap = amapSettingsStore.currentKey().isNotBlank() || _uiState.value.isAmapConfigured
                // Only fresh, UID-qualified positions can be sent for geocoding.
                val resolvedAddress: String? = if (cacheVerified && liveStatus != null) {
                    loadCachedAddress(liveStatus, effectiveCarId)
                } else if (!latestDrive?.endAddress.isNullOrBlank()) {
                    com.matelink.util.formatRouteAddresses("", latestDrive!!.endAddress, "").second.ifBlank { latestDrive.endAddress }
                } else null
                if (!liveScopeCurrent(tpmsScope, effectiveCarId, generation) ||
                    (cacheContext != null &&
                     !statusIdentityCurrent(tpmsScope, cacheContext, effectiveCarId, generation)) ||
                    (offlineCache != null &&
                     !statusIdentityCurrent(tpmsScope, offlineCache.first, effectiveCarId, generation)))
                    return@launch
                activePhotoProof = if (cacheVerified) tpmsScope!! to cacheContext!! else null
                val historyContext = if (cacheVerified) cacheContext else offlineCache?.first
                historyBinding.value = if (tpmsScope != null && historyContext != null)
                    DashboardHistoryBinding(tpmsScope, historyContext, generation) else null
                val published = DashboardUiState(
                    isLoading = false,
                    car = car,
                    requestedCarId = effectiveCarId,
                    status = status,
                    error = if (status != null) null else primaryError?.message,
                    errorCode = if (status != null) null else primaryError?.code,
                    errorKind = if (status != null) null else primaryError?.kind,
                    snapshotSource = if (liveStatus != null) displayEvidence.source else cachedReceipt?.source,
                    observedAt = if (liveStatus != null) displayEvidence.observedAt
                        else cachedReceipt?.observedAt,
                    fieldSources = if (liveStatus != null) displayEvidence.fieldSources else cachedReceipt?.fieldSources.orEmpty(),
                    snapshotFreshness = if (liveStatus != null) displayEvidence.freshness
                        else if (cachedStatus != null) SnapshotFreshness.HISTORY else SnapshotFreshness.UNAVAILABLE,
                    snapshotMixedSources = if (liveStatus != null) displayEvidence.isMixed else
                        snapshotEvidence(cachedReceipt?.source, cachedReceipt?.observedAt,
                            cachedReceipt?.fieldSources.orEmpty()).isMixed,
                    units = units,
                    cachedAddress = resolvedAddress,
                    customPhotoFile = activePhotoProof?.let { (scope, vehicle) ->
                        vehiclePhotoStore.getScopedPhoto(scope, vehicle)
                    },
                    showroomVariant = activePhotoProof?.let { (scope, vehicle) ->
                        vehiclePhotoStore.getShowroomVariant(scope, vehicle)
                    },
                    canSelectShowroom = activePhotoProof != null,
                    isAmapConfigured = hasAmap,
                    isHudDismissed = _uiState.value.isHudDismissed,
                    recentDrive = recentDrives.firstOrNull(),
                    recentDrives = recentDrives
                )
                _uiState.value = published
                logVehicleSnapshot(audit, published, cacheVerified, offlineCache != null)

                launch {
                    if (!cacheVerified) return@launch
                    val readinessResult = try {
                        repository.getDataReadiness(effectiveCarId)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        null
                    }
                    val readiness = (readinessResult as? ApiResult.Success)?.data ?: return@launch
                    if (!liveScopeCurrent(tpmsScope, effectiveCarId, generation)) return@launch
                    _uiState.update { current ->
                        if (current.car?.carId != effectiveCarId) {
                            current
                        } else {
                            current.copy(
                                dataReadiness = readiness,
                                dataReadinessCarId = effectiveCarId,
                                showReadinessIntro = !dataReadinessStore.hasSeen(readiness, effectiveCarId)
                            )
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!liveScopeCurrent(capturedScope, requestedCarId ?: return@launch,
                        generation)) return@launch
                _uiState.value = DashboardUiState(
                    isLoading = false,
                    error = e.message,
                    errorKind = apiErrorKindFor(null, e.message),
                    isAmapConfigured = amapSettingsStore.currentKey().isNotBlank() || _uiState.value.isAmapConfigured,
                    isHudDismissed = _uiState.value.isHudDismissed
                )
                logVehicleSnapshot(audit, _uiState.value)
            }
        }
    }

    /** Polling displays the request's raw status. Unlike the full /cars loader,
     * it has no fresh UID proof; never persist or geocode it under an old mapping.
     */
    private fun startPolling() {
        viewModelScope.launch {
            while (true) {
                val state = _uiState.value.status
                val speed = state?.speed ?: 0.0
                val delayMs = when {
                    state?.state?.lowercase() == "driving" || speed > 0.0 -> 8000L
                    state?.state?.lowercase() == "charging" -> 15000L
                    state?.state?.lowercase() == "asleep" -> 60000L
                    else -> 10000L
                }
                delay(delayMs)
                val generation = requestGeneration
                var capturedScope: com.matelink.data.local.HistoryReadScope? = null
                var requestedCarId: Int? = null
                val audit = VehicleSnapshotAudit("poll")
                try {
                    val carId = settingsRepository.currentCarId.first()
                    requestedCarId = carId
                    val scope = captureTpmsScope()
                    capturedScope = scope
                    if (!liveScopeCurrent(scope, carId, generation)) continue
                    audit.adapterAttempted = true
                    val snapshot = repository.getAdapterSnapshot(carId)
                    try { audit.adapterResult(snapshot, clock.instant()) } catch (_: Exception) { }
                    val legacy = if (snapshot is ApiResult.Error) {
                        audit.statusAttempted = true
                        repository.getCarStatus(carId).also {
                            try { audit.statusResult(it, clock.instant()) } catch (_: Exception) { }
                        }
                    } else null
                    if (!liveScopeCurrent(scope, carId, generation)) continue
                    val raw = when {
                        snapshot is ApiResult.Success -> snapshot.data.status
                        legacy is ApiResult.Success -> legacy.data.status
                        else -> null
                    }
                    if (raw != null) {
                        val evidence = if (snapshot is ApiResult.Success) snapshotEvidence(
                            snapshot.data.source, snapshot.data.observedAt, snapshot.data.fieldSources)
                        else snapshotEvidence((legacy as? ApiResult.Success)?.metadata?.source ?: "teslamate_api",
                            (legacy as? ApiResult.Success)?.metadata?.observedAt, emptyMap())
                        if (!liveScopeCurrent(scope, carId, generation)) continue
                        val published = _uiState.updateAndGet { ui -> ui.copy(
                            status = raw, error = null, errorCode = null, errorKind = null,
                            snapshotSource = evidence.source, observedAt = evidence.observedAt,
                            fieldSources = evidence.fieldSources, snapshotFreshness = evidence.freshness,
                            snapshotMixedSources = evidence.isMixed,
                            units = when {
                                snapshot is ApiResult.Success -> snapshot.data.units
                                legacy is ApiResult.Success -> legacy.data.units
                                else -> ui.units
                            }, cachedAddress = ui.cachedAddress)
                        }
                        logVehicleSnapshot(audit, published)
                    } else {
                        val failure = (legacy as? ApiResult.Error) ?: (snapshot as? ApiResult.Error)
                        if (!liveScopeCurrent(scope, carId, generation)) continue
                        val published = _uiState.updateAndGet { ui -> ui.copy(
                            snapshotFreshness = failedSnapshotFreshness(
                                ui.observedAt, ui.status != null, clock.instant()),
                            error = failure?.message, errorCode = failure?.code, errorKind = failure?.kind)
                        }
                        logVehicleSnapshot(audit, published)
                    }
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) {
                    // Request generation alone is not sufficient after a new login.
                    if (generation == requestGeneration) {
                        if (!liveScopeCurrent(capturedScope, requestedCarId ?: continue, generation)) continue
                        val published = _uiState.updateAndGet { ui -> ui.copy(
                            snapshotFreshness = failedSnapshotFreshness(
                                ui.observedAt, ui.status != null, clock.instant()),
                            error = "status_poll_unavailable")
                        }
                        logVehicleSnapshot(audit, published)
                    }
                }
            }
        }
    }

    fun selectShowroomVariant(variant: String?) {
        val proof = activePhotoProof ?: return
        viewModelScope.launch {
            showroomSelectionMutex.withLock {
                val (scope, vehicle) = proof
                if (activePhotoProof != proof ||
                    !vehicleContextRepository.isHistoryContextCurrentNow(scope, vehicle)) return@withLock
                try {
                    withContext(Dispatchers.IO) {
                        vehiclePhotoStore.setShowroomVariant(scope, vehicle, variant)
                    }
                    if (activePhotoProof == proof &&
                        vehicleContextRepository.isHistoryContextCurrentNow(scope, vehicle)) {
                        _uiState.update { it.copy(showroomVariant = variant) }
                    }
                } catch (e: CancellationException) { throw e }
                  catch (_: Exception) {
                    if (activePhotoProof == proof)
                        _uiState.update { it.copy(error = "appearance_local_save_failed") }
                }
            }
        }
    }

    fun beginCustomPhotoSelection() {
        pendingPhotoProof = activePhotoProof
    }

    fun cancelCustomPhotoSelection() {
        pendingPhotoProof = null
    }

    fun saveCustomPhoto(inputStream: java.io.InputStream) {
        val proof = pendingPhotoProof
        pendingPhotoProof = null
        if (proof == null) {
            runCatching { inputStream.close() }
            return
        }
        viewModelScope.launch {
            try {
                val (scope, vehicle) = proof
                if (activePhotoProof != proof ||
                    !vehicleContextRepository.isHistoryContextCurrentNow(scope, vehicle)) return@launch
                val file = withContext(Dispatchers.IO) {
                    vehiclePhotoStore.saveScopedPhoto(scope, vehicle, inputStream)
                }
                showroomSelectionMutex.withLock {
                    if (activePhotoProof != proof ||
                        !vehicleContextRepository.isHistoryContextCurrentNow(scope, vehicle)) return@withLock
                    withContext(Dispatchers.IO) {
                        vehiclePhotoStore.setShowroomVariant(scope, vehicle, null)
                    }
                    if (activePhotoProof == proof &&
                        vehicleContextRepository.isHistoryContextCurrentNow(scope, vehicle)) {
                        _uiState.update { it.copy(customPhotoFile = file, showroomVariant = null) }
                    }
                }
            } catch (e: CancellationException) { throw e }
              catch (_: Exception) {
                if (activePhotoProof == proof)
                    _uiState.update { it.copy(error = "photo_local_save_failed") }
            } finally {
                runCatching { inputStream.close() }
            }
        }
    }

    fun clearCustomPhoto() {
        val proof = activePhotoProof ?: return
        viewModelScope.launch {
            val (scope, vehicle) = proof
            if (activePhotoProof != proof ||
                !vehicleContextRepository.isHistoryContextCurrentNow(scope, vehicle)) return@launch
            try {
                withContext(Dispatchers.IO) {
                    vehiclePhotoStore.clearScopedPhoto(scope, vehicle)
                }
                if (activePhotoProof != proof ||
                    !vehicleContextRepository.isHistoryContextCurrentNow(scope, vehicle)) return@launch
                _uiState.update { it.copy(customPhotoFile = null) }
            } catch (e: CancellationException) { throw e }
              catch (_: Exception) { }
        }
    }

    fun switchCar(carId: Int) {
        _uiState.update { it.copy(recentDrive = null, recentDrives = emptyList(), cachedAddress = null) }
        viewModelScope.launch {
            settingsRepository.setCurrentCarId(carId)
            loadDashboard()
        }
    }

    fun refresh() {
        triggerDataSync()
        loadDashboard()
    }

    fun dismissReadinessIntro() {
        val readiness = _uiState.value.dataReadiness ?: return
        val carId = _uiState.value.dataReadinessCarId ?: return
        _uiState.update { it.copy(showReadinessIntro = false) }
        viewModelScope.launch {
            dataReadinessStore.markSeen(readiness, carId)
        }
    }

    private fun triggerDataSync() {
        val request = OneTimeWorkRequestBuilder<DataSyncWorker>()
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build()
            )
            .addTag(DataSyncWorker.TAG)
            .build()

        WorkManager.getInstance(context).enqueueUniqueWork(
            DataSyncWorker.WORK_NAME,
            ExistingWorkPolicy.REPLACE,
            request
        )
    }

    private suspend fun loadCachedAddress(status: CarStatus?, carId: Int): String? {
        val coordinates = usableVehicleCoordinates(status?.latitude, status?.longitude)
        if (coordinates != null) {
            val location = amapReverseGeocoder.reverse(coordinates.first, coordinates.second)
            if (location != null) {
                val addr = location.address?.trim()?.takeIf { it.isNotEmpty() }
                if (addr != null) return addr
                val fallback = listOfNotNull(location.city, location.regionName, location.countryName)
                    .map(String::trim)
                    .filter(String::isNotEmpty)
                    .distinct()
                    .joinToString(" ")
                    .takeIf { it.isNotEmpty() }
                if (fallback != null) return fallback
            }
            val geoAddress = try {
                geocodingRepository.reverseGeocode(coordinates.first, coordinates.second)
            } catch (_: Exception) { null }
            if (!geoAddress.isNullOrBlank()) {
                return geoAddress
            }
            val cache = geocodingRepository.getFromCache(coordinates.first, coordinates.second)
            if (cache != null) {
                return listOfNotNull(cache.city, cache.regionName, cache.countryName)
                    .map(String::trim)
                    .filter(String::isNotEmpty)
                    .distinct()
                    .joinToString(" ")
                    .takeIf { it.isNotEmpty() }
            }
        }
        return null
    }
}
