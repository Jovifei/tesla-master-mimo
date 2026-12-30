package com.matelink.ui.screens.drives

import androidx.annotation.StringRes
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.matelink.data.api.models.DriveData
import com.matelink.data.api.models.EnergyMetric
import com.matelink.data.api.models.EnergyContract
import com.matelink.data.api.models.forDriveEnergyResolution
import com.matelink.data.api.models.driveEnergySource
import com.matelink.data.api.models.legacyScalarEnergyAllowed
import com.matelink.data.api.models.verifiedCoveredNetEnergy
import com.matelink.domain.analytics.DriveEnergyResolver
import com.matelink.domain.analytics.DriveEnergySource
import com.matelink.domain.analytics.toAnalysisDriveData
import com.matelink.domain.analytics.toRawAnalysisDriveData
import com.matelink.domain.analytics.HistorySummaryEvidenceCodec
import com.matelink.domain.history.isAnalysisEligible
import com.matelink.data.api.models.Units
import com.matelink.data.local.SettingsDataStore
import com.matelink.data.local.StatsDatabase
import com.matelink.data.local.VehicleContextRepository
import com.matelink.data.local.dao.DriveSummaryDao
import com.matelink.data.local.entity.DriveSummary
import com.matelink.data.repository.ApiResult
import com.matelink.data.repository.DriveAddressKey
import com.matelink.data.repository.DriveAddressTarget
import com.matelink.data.repository.DriveEnergyAttemptKey
import com.matelink.data.repository.DriveEnergyRequestBudget
import com.matelink.data.repository.GeocodingRepository
import com.matelink.data.repository.HistoryDetailRepository
import com.matelink.data.repository.TeslamateRepository
import com.matelink.data.repository.UnifiedHistoryRepository
import com.matelink.data.repository.VerifiedHistoryReadContext
import com.matelink.data.repository.canEnrichPower
import com.matelink.data.repository.driveAddressTargets
import com.matelink.data.repository.driveAddressReceiptDigest
import com.matelink.data.repository.displayAddressIdentity
import com.matelink.data.repository.enrichDriveAddressesIncrementally
import com.matelink.data.repository.needsDriveAddressLabel
import com.matelink.data.repository.validDriveCoordinates
import com.matelink.domain.map.driveBoundaryCoordinates
import com.matelink.data.repository.resetCompletedDriveAddressAttempts
import com.matelink.data.repository.enrichDriveHistoryEnergy
import com.matelink.data.repository.matchesHistoryIdentity
import com.matelink.data.repository.verifiedDetailIdentity
import com.matelink.domain.LocalDayBoundaries
import com.matelink.R
import android.content.Context
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Clock
import com.matelink.domain.history.LatestHistoryLoad
import com.matelink.domain.history.historyTimeoutMessage
import com.matelink.domain.history.refreshedHistoryWindow
import java.time.LocalDate
import java.time.ZoneId
import java.time.YearMonth
import com.matelink.util.formatMonthYear
import com.matelink.util.formatShortNoYear
import com.matelink.util.formatWeekLabel
import java.util.Locale
import java.time.temporal.ChronoUnit
import java.time.temporal.WeekFields
import com.matelink.util.parseIsoInstant
import javax.inject.Inject

enum class DriveChartGranularity {
    DAILY, WEEKLY, MONTHLY
}

enum class DriveDistanceFilter(
    val maxDistanceKm: Double?,
    val minDistanceKm: Double?
) {
    ALL(null, null),
    COMMUTE(10.0, null),           // < 10 km / 6 mi
    DAY_TRIP(100.0, 10.0),         // 10-100 km / 6-60 mi
    ROAD_TRIP(null, 100.0);        // > 100 km / 60 mi

    fun getLabel(units: Units?): String {
        val isImperial = units?.isImperial == true
        return when (this) {
            ALL -> "All"
            COMMUTE -> if (isImperial) "Commute (< 6 mi)" else "Commute (< 10 km)"
            DAY_TRIP -> if (isImperial) "Day trip (6-60 mi)" else "Day trip (10-100 km)"
            ROAD_TRIP -> if (isImperial) "Road trip (> 60 mi)" else "Road trip (> 100 km)"
        }
    }
}

internal fun DriveData.matchesDistanceFilter(filter: DriveDistanceFilter): Boolean {
    if (filter == DriveDistanceFilter.ALL) return true
    val value = distanceKm ?: return false
    return (filter.minDistanceKm?.let { value >= it } ?: true) &&
        (filter.maxDistanceKm?.let { value < it } ?: true)
}

/** A selected local calendar window is inclusive at the start, exclusive after its last day. */
internal fun driveInHistoryWindow(value: String?, start: LocalDate?, end: LocalDate?, zone: ZoneId): Boolean {
    if (start == null && end == null) return true
    val instant = parseIsoInstant(value) ?: return false
    return (start == null || !instant.isBefore(start.atStartOfDay(zone).toInstant())) &&
        (end == null || instant.isBefore(end.plusDays(1).atStartOfDay(zone).toInstant()))
}

data class DriveChartData(
    val label: String,
    val count: Int,
    val totalDistance: Double?,
    val totalDurationMin: Int?,
    val maxSpeed: Int?,
    val sortKey: Long,
    val distanceSampleCount: Int = 0,
    val durationSampleCount: Int = 0
)

enum class DriveDateFilter(@get:StringRes val labelRes: Int, val days: Long?) {
    ALL_TIME(R.string.filter_all_time, null),
    TODAY(R.string.filter_today, 0),
    LAST_7_DAYS(R.string.filter_last_7_days, 7),
    LAST_30_DAYS(R.string.filter_last_30_days, 30),
    LAST_90_DAYS(R.string.filter_last_90_days, 90),
    LAST_YEAR(R.string.filter_last_year, 365),
    CUSTOM(R.string.filter_custom, -1)
}

data class DrivesUiState(
    val isLoading: Boolean = false,
    val isRefreshing: Boolean = false,
    val isFilterLoading: Boolean = false,
    val isLoadingMore: Boolean = false,
    val canLoadMore: Boolean = true,
    val drives: List<DriveData> = emptyList(),
    /** Qualified pairs from the full, unfiltered history. A hidden drive still blocks parking. */
    val parkedPairs: Set<Pair<Int, Int>> = emptySet(),
    val historySequence: List<DriveData> = emptyList(),
    val chartData: List<DriveChartData> = emptyList(),
    val dailyChartData: List<DriveChartData> = emptyList(),
    val chartGranularity: DriveChartGranularity = DriveChartGranularity.MONTHLY,
    val error: String? = null,
    val historySyncWarning: String? = null,
    val localArchiveLinkPending: Boolean = false,
    val historyNoticeLocalCarId: Int? = null,
    val startDate: LocalDate? = null,
    val endDate: LocalDate? = null,
    val summary: DrivesSummary = DrivesSummary(),
    val units: Units? = null,
    val distanceFilter: DriveDistanceFilter = DriveDistanceFilter.ALL,
    val dateFilter: DriveDateFilter = DriveDateFilter.LAST_7_DAYS,
    val customStartDate: LocalDate? = null,
    val customEndDate: LocalDate? = null,
    val scrollPosition: Int = 0,
    val scrollOffset: Int = 0,
    val driveMetrics: Map<Int, DriveHistoryMetrics> = emptyMap()
)

data class DriveHistoryMetrics(
    val energyKwh: Double?,
    val efficiencyWhKm: Double?,
    val source: String?,
    val coverageRatio: Double,
    val evidence: EnergyMetric? = null,
    val historySource: String? = null,
    val startDate: String? = null,
    val endDate: String? = null,
    val energyContract: EnergyContract? = null,
    val sampledEnergyKwh: Double? = null
)

/** Same qualified projection used by the actual history list card.
 * Raw precontract Room scalars are archival evidence, not UI measurements.
 */
internal fun DriveSummary.toQualifiedHistoryMetrics(): DriveHistoryMetrics {
    val qualified = toAnalysisDriveData()
    return DriveHistoryMetrics(
        energyKwh = qualified.netEnergyKwh,
        efficiencyWhKm = qualified.efficiencyWhKm,
        source = qualified.netEnergyKwh?.let { qualified.energyContract?.netEnergy.driveEnergySource() },
        coverageRatio = energyCoverageRatio,
        evidence = qualified.energyContract?.netEnergy,
        historySource = qualified.source, startDate = qualified.startDate, endDate = qualified.endDate,
        energyContract = qualified.energyContract,
        sampledEnergyKwh = qualified.verifiedCoveredNetEnergy()?.valueKwh
    )
}

private fun DriveHistoryMetrics.matchesHistoryWindow(drive: DriveData): Boolean {
    val start = parseIsoInstant(drive.startDate) ?: return false
    val end = parseIsoInstant(drive.endDate) ?: return false
    return historySource == drive.source && end.isAfter(start) &&
        parseIsoInstant(startDate) == start && parseIsoInstant(endDate) == end
}

internal fun DriveData.historySampledEnergyKwh(metrics: DriveHistoryMetrics?): Double? =
    // Require the current Room receipt even when a visible fallback row still exists.
    metrics?.takeIf { it.matchesHistoryWindow(this) }?.sampledEnergyKwh
        ?.takeIf { it == verifiedCoveredNetEnergy()?.valueKwh }

/** The actual card uses the same qualified evidence as detail and persisted history. */
@JvmOverloads
internal fun DriveData.historyEnergy(
    metrics: DriveHistoryMetrics? = null,
    batteryCapacityKwh: Double? = null,
    model: String? = null,
    trimBadging: String? = null
): DriveDetailEnergyPresentation {
    if (sourceRecordIdentity.conflicted) return presentDriveDetailEnergy(null, null, null, null, null, null)
    val matching = metrics?.takeIf { it.matchesHistoryWindow(this) }
    val evidence = if (matching != null) matching.evidence else energyContract?.netEnergy
    if (metrics != null && matching == null) return presentDriveDetailEnergy(null, null, null, null, null, evidence)
    val energy = if (matching != null) matching.energyKwh else netEnergyKwh
    if (energy != null) {
        return presentDriveDetailEnergy(energy, if (matching != null) matching.efficiencyWhKm else efficiencyWhKm,
            evidence.driveEnergySource(), evidence?.coverageSeconds?.toLong(),
            evidence?.coverageRatio, evidence, startDate, endDate)
    }
    val fallbackContract = if (matching != null) matching.energyContract else energyContract
    val isUnmeasuredServerDrive = fallbackContract != null &&
        fallbackContract.forDriveEnergyResolution(source, startDate, endDate) == null &&
        energyContract.forDriveEnergyResolution(source, startDate, endDate) == null
    // Rejected scoped proof and explicit unknown (other than unmeasured fleet telemetry) are not permission to invent SOC energy.
    if ((fallbackContract != null || energyContract != null || evidence != null) && !isUnmeasuredServerDrive) {
        return presentDriveDetailEnergy(null, null, null, null, null, evidence)
    }
    val resolved = DriveEnergyResolver.resolve(
        apiEnergyKwh = energyConsumedNet?.takeIf { it.isFinite() && legacyScalarEnergyAllowed(source) },
        distanceKm = distanceKm,
        samples = emptyList(),
        durationSeconds = durationMin?.toLong()?.times(60),
        startDate = startDate,
        endDate = endDate,
        startSoc = startBatteryLevel,
        endSoc = endBatteryLevel,
        batteryCapacityKwh = batteryCapacityKwh,
        model = model,
        trimBadging = trimBadging,
        startRatedRangeKm = startRatedRangeKm,
        endRatedRangeKm = endRatedRangeKm
    )
    if (resolved.energyKwh != null) {
        return DriveDetailEnergyPresentation(
            energyKwh = resolved.energyKwh.takeIf(Double::isFinite),
            efficiencyWhKm = resolved.efficiencyWhKm?.takeIf(Double::isFinite),
            source = when (resolved.source) {
                DriveEnergySource.SOC_CAPACITY_ESTIMATE -> DriveDetailEnergySource.SOC_CAPACITY_ESTIMATE
                DriveEnergySource.ENERGY_REMAINING_DELTA -> DriveDetailEnergySource.ENERGY_REMAINING_DELTA
                else -> DriveDetailEnergySource.API
            },
            coverageSeconds = null,
            coverageRatio = resolved.coverageRatio
        )
    }
    return presentDriveDetailEnergy(null, null, null, null, null, null)
}

/** Delayed Room emissions are fenced by the original account/origin/vehicle generation. */
internal suspend fun observeScopedDriveRows(
    rows: Flow<List<DriveSummary>>,
    isContextCurrent: suspend () -> Boolean,
    onContextChanged: () -> Unit = {},
    publish: (List<DriveSummary>) -> Unit
) {
    rows.takeWhile {
        val current = isContextCurrent()
        currentCoroutineContext().ensureActive()
        if (!current) onContextChanged()
        current
    }.collect { publish(it) }
}

internal fun DriveSummary.matchesHistoryWindow(previous: DriveSummary): Boolean {
    if (carId != previous.carId || driveId != previous.driveId) return false
    val raw = toRawAnalysisDriveData()
    val old = previous.toRawAnalysisDriveData()
    return raw.matchesHistoryIdentity(old) &&
        parseIsoInstant(startDate) == parseIsoInstant(previous.startDate) &&
        parseIsoInstant(endDate) == parseIsoInstant(previous.endDate)
}

/** New live IDs require a genuine receipt for this scoped row, including nullable legacy source. */
private fun DriveSummary.hasMatchingHistoryReceipt(historyCarId: Int): Boolean {
    if (carId != historyCarId) return false
    val raw = apiEvidence?.let(HistorySummaryEvidenceCodec::decodeDrive) ?: return false
    val start = parseIsoInstant(startDate) ?: return false
    val end = parseIsoInstant(endDate) ?: return false
    return raw.driveId == driveId && !raw.sourceRecordIdentity.conflicted && !end.isBefore(start) &&
        parseIsoInstant(raw.startDate) == start && parseIsoInstant(raw.endDate) == end
}

private fun admitLiveDriveRows(
    rows: List<DriveSummary>, historyCarId: Int, baselines: MutableMap<Int, DriveSummary>
): List<DriveSummary> = rows.filter { row ->
    val baseline = baselines[row.driveId]
    if (baseline != null) row.matchesHistoryWindow(baseline)
    else if (row.hasMatchingHistoryReceipt(historyCarId)) {
        baselines[row.driveId] = row
        true
    } else false
}

data class DrivesSummary(
    val totalDrives: Int = 0,
    val totalDistanceKm: Double? = null,
    val totalDurationMin: Int? = null,
    val avgDistancePerDrive: Double? = null,
    val avgDurationPerDrive: Int? = null,
    val maxSpeedKmh: Int? = null,
    val distanceSampleCount: Int = 0,
    val durationSampleCount: Int = 0
)

@HiltViewModel
class DrivesViewModel @Inject constructor(
    @ApplicationContext private val appContext: Context,
    private val repository: TeslamateRepository,
    private val historyRepository: UnifiedHistoryRepository,
    private val geocodingRepository: GeocodingRepository,
    private val settingsDataStore: SettingsDataStore,
    private val driveSummaryDao: DriveSummaryDao,
    private val vehicleContextRepository: VehicleContextRepository,
    private val clock: Clock,
    private val savedStateHandle: SavedStateHandle,
    private val statsDatabase: StatsDatabase? = null,
    private val historyDetailStore: HistoryDetailRepository? = null
) : ViewModel() {
    /**
     * Display-only address backfill must not be counted against the automatic
     * energy snapshot's request budget. Energy tests turn this off; production
     * keeps it on.
     */
    internal var displayAddressBackfillEnabled: Boolean = true

    private val _uiState = MutableStateFlow(restoreInitialState(savedStateHandle))
    val uiState: StateFlow<DrivesUiState> = _uiState.asStateFlow()

    @Volatile private var carId: Int? = null
    private var showShortDrivesCharges: Boolean = false
    private var allDrives: List<DriveData> = emptyList()
    private var hasUnverifiedHistoryRows = false
    private var isInitialized: Boolean = false
    private val latestLoad = LatestHistoryLoad()
    private var metricsObservation: Job? = null
    @Volatile private var observationGeneration = 0L
    @Volatile private var energyBudget = 0L to DriveEnergyRequestBudget()
    private var activeHistoryProof: VerifiedHistoryReadContext? = null
    private var energyEnrichment: Job? = null
    private var addressEnrichment: Job? = null
    private var filterEnrichment: Job? = null
    private val attemptedEnergy = mutableMapOf<DriveEnergyAttemptKey, Any>()
    private val attemptedAddresses = mutableMapOf<DriveAddressKey, Any>()
    private val resolvedAddresses = mutableMapOf<DriveAddressKey, String>()
    private val endpointCoordinates =
        mutableMapOf<Triple<Int, String?, String?>, Pair<Pair<Double, Double>?, Pair<Double, Double>?>>()
    private val displayedAddressReceipts = mutableMapOf<Int, String>()
    private val drivePublicationLock = Any()
    @Volatile private var screenActive = true

    companion object {
        private const val MIN_DURATION_MINUTES = 1
        private const val MIN_ROUTE_DISTANCE_KM = 0.2
        private const val MAX_ENERGY_CANDIDATES = 100
        // The list endpoint may omit endpoints; the newest few details supply them.
        private const val MAX_ENDPOINT_DETAIL_LOOKUPS = 8
        private const val MAX_ENDPOINT_CACHE_LOOKUPS = 12
        private const val CACHED_DETAIL_TIMEOUT_MS = 2_500L
        private const val REMOTE_DETAIL_TIMEOUT_MS = 6_000L

        // Weak networks can leave the cloud history request hanging for minutes;
        // 20s is slower than any healthy request but earlier than a user gives up.
        private const val HISTORY_LOAD_TIMEOUT_MS = 20_000L

        internal fun isVisibleHistoryDrive(drive: DriveData, showShort: Boolean): Boolean {
            if (showShort || !isAnalysisEligible(drive.qualityState, drive.qualityReason)) return true
            val duration = drive.durationMin ?: return true
            val distance = drive.distanceKm ?: return true
            return duration >= MIN_DURATION_MINUTES && distance >= MIN_ROUTE_DISTANCE_KM
        }

        private const val KEY_DATE_FILTER = "filter_date"
        private const val KEY_DISTANCE_FILTER = "filter_distance"
        private const val KEY_CUSTOM_START = "filter_custom_start"
        private const val KEY_CUSTOM_END = "filter_custom_end"

        private fun restoreInitialState(handle: SavedStateHandle): DrivesUiState {
            val dateFilter = handle.get<String>(KEY_DATE_FILTER)
                ?.let { runCatching { DriveDateFilter.valueOf(it) }.getOrNull() }
                ?: DriveDateFilter.LAST_7_DAYS
            val distanceFilter = handle.get<String>(KEY_DISTANCE_FILTER)
                ?.let { runCatching { DriveDistanceFilter.valueOf(it) }.getOrNull() }
                ?: DriveDistanceFilter.ALL
            val customStart = handle.get<String>(KEY_CUSTOM_START)
                ?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
            val customEnd = handle.get<String>(KEY_CUSTOM_END)
                ?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
            return DrivesUiState(
                dateFilter = dateFilter,
                distanceFilter = distanceFilter,
                customStartDate = customStart,
                customEndDate = customEnd
            )
        }
    }

    init {
        viewModelScope.launch {
            historyRepository.scopeChanges?.collect { scope ->
                val id = carId ?: return@collect
                val proof = activeHistoryProof
                if (proof != null && proof.scope == scope) return@collect
                if (proof == null && allDrives.isEmpty()) return@collect
                latestLoad.invalidate()
                energyEnrichment?.cancel()
                addressEnrichment?.cancel()
                filterEnrichment?.cancel()
                resetCompletedDriveAddressAttempts(attemptedAddresses)
                resolvedAddresses.clear()
                endpointCoordinates.clear()
                displayedAddressReceipts.clear()
                metricsObservation?.cancel()
                observationGeneration++
                activeHistoryProof = null
                allDrives = emptyList()
                _uiState.update { state -> state.copy(
                    drives = emptyList(), parkedPairs = emptySet(), historySequence = emptyList(), units = null, driveMetrics = emptyMap(),
                    chartData = emptyList(), dailyChartData = emptyList(), summary = DrivesSummary(),
                    error = "history_identity_unavailable", isLoading = true,
                    historySyncWarning = null, localArchiveLinkPending = false, historyNoticeLocalCarId = null) }
                val state = _uiState.value
                loadDrives(state.startDate, state.endDate)
                loadUnits(id)
            }
        }
    }

    fun setCarId(id: Int) {
        screenActive = true
        if (carId == id && isInitialized) {
            refreshForForeground()
            return
        }
        carId = id
        activeHistoryProof = null
        latestLoad.invalidate()
        energyEnrichment?.cancel()
        addressEnrichment?.cancel()
        filterEnrichment?.cancel()
        resetCompletedDriveAddressAttempts(attemptedAddresses)
        resolvedAddresses.clear()
        endpointCoordinates.clear()
        displayedAddressReceipts.clear()
        metricsObservation?.cancel()
        observationGeneration++
        loadUnits(id)

        // A reused VM must not keep the previous vehicle's history.
        allDrives = emptyList()
        _uiState.update { it.copy(drives = emptyList(), parkedPairs = emptySet(), historySequence = emptyList(), units = null, driveMetrics = emptyMap(), chartData = emptyList(), dailyChartData = emptyList(), summary = DrivesSummary(), error = null, historySyncWarning = null, localArchiveLinkPending = false, historyNoticeLocalCarId = null) }
        isInitialized = true
        val state = _uiState.value
        val customStart = state.customStartDate
        val customEnd = state.customEndDate
        if (state.dateFilter == DriveDateFilter.CUSTOM && customStart != null && customEnd != null) {
            setCustomDateRange(customStart, customEnd)
        } else {
            setDateFilter(state.dateFilter)
        }
    }

    fun setDateFilter(filter: DriveDateFilter) {
        if (filter == DriveDateFilter.CUSTOM) return
        val endDate = LocalDate.now(clock)
        val startDate = filter.days?.let { days ->
            if (days > 0) endDate.minusDays(days - 1) else endDate
        }
        _uiState.update { it.copy(
            dateFilter = filter,
            startDate = startDate,
            endDate = if (filter.days != null) endDate else null,
            customStartDate = null,
            customEndDate = null,
            canLoadMore = filter != DriveDateFilter.ALL_TIME
        )}
        savedStateHandle[KEY_DATE_FILTER] = filter.name
        savedStateHandle[KEY_CUSTOM_START] = null
        savedStateHandle[KEY_CUSTOM_END] = null
        loadDrives(startDate, if (filter.days != null) endDate else null)
    }

    fun loadMore() {
        val state = _uiState.value
        if (state.isLoadingMore || state.isLoading || state.isFilterLoading || !state.canLoadMore) return
        val currentStart = state.startDate ?: return
        val endDate = state.endDate ?: LocalDate.now(clock)
        val stepDays = 7L
        val newStart = currentStart.minusDays(stepDays)
        _uiState.update {
            it.copy(
                dateFilter = DriveDateFilter.CUSTOM,
                startDate = newStart,
                endDate = endDate,
                customStartDate = newStart,
                customEndDate = endDate,
                isLoadingMore = true
            )
        }
        savedStateHandle[KEY_DATE_FILTER] = DriveDateFilter.CUSTOM.name
        savedStateHandle[KEY_CUSTOM_START] = newStart.toString()
        savedStateHandle[KEY_CUSTOM_END] = endDate.toString()
        loadDrives(newStart, endDate, isLoadMore = true)
    }

    fun setCustomDateRange(start: LocalDate, end: LocalDate) {
        require(!start.isAfter(end))
        _uiState.update { it.copy(
            dateFilter = DriveDateFilter.CUSTOM,
            startDate = start,
            endDate = end,
            customStartDate = start,
            customEndDate = end,
            canLoadMore = true
        )}
        savedStateHandle[KEY_DATE_FILTER] = DriveDateFilter.CUSTOM.name
        savedStateHandle[KEY_CUSTOM_START] = start.toString()
        savedStateHandle[KEY_CUSTOM_END] = end.toString()
        loadDrives(start, end)
    }

    fun saveScrollPosition(index: Int, offset: Int) {
        _uiState.update { it.copy(scrollPosition = index, scrollOffset = offset) }
    }

    fun setDistanceFilter(filter: DriveDistanceFilter) {
        _uiState.update { it.copy(distanceFilter = filter) }
        savedStateHandle[KEY_DISTANCE_FILTER] = filter.name
        applyFiltersAndUpdateState()
        energyEnrichment?.cancel()
        addressEnrichment?.cancel()
        filterEnrichment?.cancel()
        val proof = activeHistoryProof ?: return
        val generation = observationGeneration
        filterEnrichment = viewModelScope.launch {
            val rows = try { driveSummaryDao.getAllChronologicalForAdjacency(proof.context.localHistoryCarId) }
                catch (e: CancellationException) { throw e } catch (_: Exception) { return@launch }
            currentCoroutineContext().ensureActive()
            if (generation == observationGeneration && historyRepository.isContextCurrent(proof)) {
                requestDriveAddresses(proof, generation, rows)
                requestDriveEnergy(proof, generation, rows)
            }
        }
    }

    fun clearFilters() {
        savedStateHandle[KEY_DATE_FILTER] = DriveDateFilter.ALL_TIME.name
        savedStateHandle[KEY_DISTANCE_FILTER] = DriveDistanceFilter.ALL.name
        savedStateHandle[KEY_CUSTOM_START] = null
        savedStateHandle[KEY_CUSTOM_END] = null
        _uiState.update {
            it.copy(
                dateFilter = DriveDateFilter.ALL_TIME,
                startDate = null,
                endDate = null,
                customStartDate = null,
                customEndDate = null,
                distanceFilter = DriveDistanceFilter.ALL,
                canLoadMore = false
            )
        }
        loadDrives(null, null)
    }

    fun refresh() {
        _uiState.update { it.copy(isRefreshing = true) }
        synchronized(attemptedEnergy) { attemptedEnergy.clear() }
        resetCompletedDriveAddressAttempts(attemptedAddresses)
        refreshForForeground()
    }

    fun refreshForForeground() {
        screenActive = true
        carId?.let {
            val state = _uiState.value
            val window = refreshedHistoryWindow(state.dateFilter.days, state.dateFilter == DriveDateFilter.CUSTOM,
                state.startDate, state.endDate, clock)
            _uiState.update { it.copy(startDate = window.start, endDate = window.end) }
            loadDrives(window.start, window.end)
        }
    }

    fun pauseEnrichment() {
        screenActive = false
        energyEnrichment?.cancel()
        addressEnrichment?.cancel()
        filterEnrichment?.cancel()
    }

    fun clearError() {
        _uiState.update { it.copy(error = null) }
    }

    private fun loadUnits(carId: Int) {
        viewModelScope.launch {
            val proof = when (val context = historyRepository.resolveContext(carId)) {
                is ApiResult.Success -> context.data
                is ApiResult.Error -> return@launch
            }
            if (this@DrivesViewModel.carId != carId ||
                !historyRepository.isContextCurrent(proof)) return@launch
            when (val result = repository.getCarStatus(carId)) {
                is ApiResult.Success -> {
                    if (this@DrivesViewModel.carId != carId ||
                        !historyRepository.isContextCurrent(proof)) return@launch
                    _uiState.update { it.copy(units = result.data.units) }
                }
                is ApiResult.Error -> Unit
            }
        }
    }

    private fun loadDrives(
        startDate: LocalDate? = null,
        endDate: LocalDate? = null,
        isLoadMore: Boolean = false
    ) {
        val id = carId ?: return
        hasUnverifiedHistoryRows = false
        energyEnrichment?.cancel()
        addressEnrichment?.cancel()
        filterEnrichment?.cancel()
        metricsObservation?.cancel()
        val generation = ++observationGeneration
        energyBudget = generation to DriveEnergyRequestBudget()

        val requestZone = clock.zone
        latestLoad.launch(viewModelScope) {
            val state = _uiState.value
            // Every window change reads its own verified Room rows first. A previous
            // in-memory seven-day result cannot stand in for an older offline day.
            var cachedProof: VerifiedHistoryReadContext? = null
            val localRows = try {
                val scope = vehicleContextRepository.captureReadScope()
                val context = vehicleContextRepository.cachedContextForRemote(id, scope)
                val rows = context?.let { driveSummaryDao.getAllChronologicalForAdjacency(it.localHistoryCarId) }
                    ?: emptyList()
                if (context != null && !vehicleContextRepository.isHistoryContextCurrentNow(scope, context))
                    throw CancellationException("Drive history identity changed")
                if (context != null) cachedProof = VerifiedHistoryReadContext(scope, context, false, null, false)
                rows
            } catch (e: CancellationException) { throw e } catch (e: Exception) { emptyList() }
            ensureCurrent()
            activeHistoryProof = cachedProof
            val baselineRows = localRows.associateBy { it.driveId }.toMutableMap()
            val windowRows = localRows.filter {
                driveInHistoryWindow(it.startDate, startDate, endDate, requestZone)
            }
            synchronized(drivePublicationLock) {
                displayedAddressReceipts.clear()
                windowRows.forEach { row -> driveAddressReceiptDigest(row)?.let { displayedAddressReceipts[row.driveId] = it } }
                allDrives = windowRows.map { it.toAnalysisDriveData() }
                _uiState.update { it.copy(
                    chartGranularity = determineGranularity(startDate, endDate),
                    driveMetrics = windowRows.associate { row -> row.driveId to row.toQualifiedHistoryMetrics() }
                ) }
                applyFiltersAndUpdateState()
            }

            val hasData = _uiState.value.drives.isNotEmpty()
            if (!isLoadMore) {
                _uiState.update {
                    it.copy(
                        isLoading = !hasData && !state.isRefreshing,
                        isFilterLoading = hasData && !state.isRefreshing,
                    )
                }
            } else {
                _uiState.update { it.copy(isLoadingMore = true) }
            }

            // Load the display setting
            val showShort = settingsDataStore.showShortDrivesCharges.first()
            ensureCurrent()
            showShortDrivesCharges = showShort

            // Local-day RFC3339 boundaries (see LocalDayBoundaries for why not UTC).
            val startDateStr = startDate?.let { LocalDayBoundaries.startOfDay(it, requestZone) }
            val endDateStr = endDate?.let { LocalDayBoundaries.endOfDay(it, requestZone) }

            // Drive persistence can finish while another history endpoint is still waiting.
            // Keep the verified local subscription alive even if that network stage times out.
            cachedProof?.let {
                observeDriveHistory(id, generation, it, baselineRows)
                requestDriveAddresses(it, generation, windowRows)
                requestDriveEnergy(it, generation, windowRows)
            }

            val result = withTimeoutOrNull(HISTORY_LOAD_TIMEOUT_MS) {
                historyRepository.loadDrives(id, startDateStr, endDateStr) { proof ->
                    ensureCurrent()
                    if (generation != observationGeneration || this@DrivesViewModel.carId != id ||
                        !historyRepository.isContextCurrent(proof))
                        throw CancellationException("Drive history account/source changed")
                    ensureCurrent()
                    adoptDriveHistoryProof(proof, baselineRows)
                    observeDriveHistory(id, generation, proof, baselineRows, initialEnergy = proof.remoteAuthorized)
                }
            }
            ensureCurrent()
            if (result == null) {
                val contextCurrent = activeHistoryProof?.let { historyRepository.isContextCurrent(it) } ?: true
                ensureCurrent()
                if (!contextCurrent) {
                    metricsObservation?.cancel()
                    activeHistoryProof = null
                    allDrives = emptyList()
                    baselineRows.clear()
                    hasUnverifiedHistoryRows = false
                    _uiState.update { it.copy(drives = emptyList(), parkedPairs = emptySet(), historySequence = emptyList(),
                        units = null, driveMetrics = emptyMap(), chartData = emptyList(), dailyChartData = emptyList(), summary = DrivesSummary(),
                        isLoading = false, isRefreshing = false, isFilterLoading = false, isLoadingMore = false,
                        localArchiveLinkPending = false, historyNoticeLocalCarId = null, historySyncWarning = null,
                        error = com.matelink.data.repository.HISTORY_IDENTITY_UNAVAILABLE) }
                    return@launch
                }
                // Sync timed out: keep the already-rendered cache visible and surface
                // a stale-data warning; only an empty cache escalates to a blocking error.
                val placement = historyTimeoutMessage(
                    hasCache = _uiState.value.drives.isNotEmpty(),
                    timeoutText = "history_sync_timeout",
                    currentWarning = _uiState.value.historySyncWarning
                )
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        isRefreshing = false,
                        isFilterLoading = false,
                        isLoadingMore = false,
                        error = placement.error,
                        historySyncWarning = placement.historySyncWarning
                    )
                }
                return@launch
            }
            when (result) {
                is ApiResult.Success -> {
                    val proof = result.data.verifiedReadContext ?: throw CancellationException("Drive scope missing")
                    suspend fun checkProof() {
                        ensureCurrent()
                        if (this@DrivesViewModel.carId != id ||
                            !historyRepository.isContextCurrent(proof))
                            throw CancellationException("Drive history account/source changed")
                    }
                    checkProof()
                    val remoteDrives = result.data.drives
                    val localRows = driveSummaryDao.getAllChronologicalForAdjacency(result.data.context.localHistoryCarId)
                    checkProof()
                    adoptDriveHistoryProof(proof, baselineRows)
                    val acceptedRows = synchronized(drivePublicationLock) {
                        admitLiveDriveRows(localRows, result.data.context.localHistoryCarId, baselineRows)
                    }
                    val localMetrics = acceptedRows.associate { summary ->
                        summary.driveId to summary.toQualifiedHistoryMetrics()
                    }
                    val granularity = determineGranularity(startDate, endDate)
                    synchronized(drivePublicationLock) {
                        hasUnverifiedHistoryRows = acceptedRows.size != localRows.size
                        val previous = allDrives.associateBy { it.driveId }
                        val currentRows = acceptedRows.associateBy { it.driveId }
                        val acceptedRemote = remoteDrives.map { drive ->
                            val baseline = baselineRows[drive.driveId]
                            if (baseline != null && !drive.matchesHistoryIdentity(baseline.toRawAnalysisDriveData())) {
                                hasUnverifiedHistoryRows = true
                                previous[drive.driveId] ?: baseline.toAnalysisDriveData()
                            } else currentRows[drive.driveId]?.toAnalysisDriveData() ?: drive
                        }
                        // Do not drop live IDs admitted while the network was still using its older snapshot.
                        allDrives = (acceptedRemote + allDrives + acceptedRows.map { it.toAnalysisDriveData() })
                            .distinctBy { it.driveId }
                        displayedAddressReceipts.clear()
                        acceptedRows.forEach { row -> driveAddressReceiptDigest(row)?.let { displayedAddressReceipts[row.driveId] = it } }
                        _uiState.update {
                            it.copy(
                                chartGranularity = granularity,
                                error = null,
                                historySyncWarning = result.data.drivesSyncError,
                                localArchiveLinkPending = result.data.localArchiveLinkPending,
                                historyNoticeLocalCarId = result.data.context.localHistoryCarId,
                                driveMetrics = localMetrics,
                                canLoadMore = state.dateFilter != DriveDateFilter.ALL_TIME,
                                isLoading = false,
                                isRefreshing = false,
                                isFilterLoading = false,
                                isLoadingMore = false
                            )
                        }
                        applyFiltersAndUpdateState()
                    }

                    observeDriveHistory(id, generation, proof, baselineRows, initialEnergy = proof.remoteAuthorized)
                    requestDriveAddresses(proof, generation, acceptedRows)
                }
                is ApiResult.Error -> {
                    if (result.message == com.matelink.data.repository.HISTORY_IDENTITY_UNAVAILABLE) {
                        metricsObservation?.cancel()
                        activeHistoryProof = null
                        allDrives = emptyList()
                        _uiState.update { it.copy(drives = emptyList(), parkedPairs = emptySet(), historySequence = emptyList(), units = null, driveMetrics = emptyMap(), chartData = emptyList(), dailyChartData = emptyList(), summary = DrivesSummary(), localArchiveLinkPending = false, historyNoticeLocalCarId = null, historySyncWarning = null) }
                    }
                    _uiState.update {
                        it.copy(
                            isLoading = false,
                            isRefreshing = false,
                            isFilterLoading = false,
                            isLoadingMore = false,
                            error = if (_uiState.value.drives.isEmpty()) result.message else null
                        )
                    }
                }
            }
        }
    }

    private fun requestDriveEnergy(proof: VerifiedHistoryReadContext, generation: Long, rows: List<DriveSummary>) {
        if (!screenActive) return
        val budget = energyBudget.takeIf { it.first == generation }?.second ?: return
        val database = statsDatabase ?: return
        val points = historyDetailStore ?: return
        energyEnrichment?.cancel()
        val state = _uiState.value
        val candidates = rows.asSequence().filter { row ->
            driveInHistoryWindow(row.startDate, state.startDate, state.endDate, clock.zone) &&
                row.canEnrichPower(proof) && row.toAnalysisDriveData().matchesDistanceFilter(state.distanceFilter)
        }.sortedByDescending { parseIsoInstant(it.startDate) }.take(MAX_ENERGY_CANDIDATES).toList()
        energyEnrichment = viewModelScope.launch {
            try {
                enrichDriveHistoryEnergy(proof, candidates, repository, database, points, attemptedEnergy, budget) {
                    currentCoroutineContext().ensureActive()
                    if (!screenActive || generation != observationGeneration || carId != proof.context.remoteApiCarId ||
                        !historyRepository.isContextCurrent(proof) ||
                        !vehicleContextRepository.isHistoryContextCurrentNow(proof.scope, proof.context) ||
                        !screenActive || generation != observationGeneration || carId != proof.context.remoteApiCarId)
                        throw CancellationException("Drive history identity changed")
                    currentCoroutineContext().ensureActive()
                }
            } catch (e: CancellationException) { throw e } catch (_: Exception) { }
        }
    }

    private fun requestDriveAddresses(proof: VerifiedHistoryReadContext, generation: Long, rows: List<DriveSummary>) {
        if (!screenActive) return
        val previous = addressEnrichment
        previous?.cancel()
        val state = _uiState.value
        val candidates = synchronized(drivePublicationLock) {
            allDrives.asSequence().filter {
                driveInHistoryWindow(it.startDate, state.startDate, state.endDate, clock.zone) &&
                    it.matchesDistanceFilter(state.distanceFilter)
            }.sortedByDescending { parseIsoInstant(it.startDate) }.toList()
        }
        addressEnrichment = viewModelScope.launch {
            withTimeoutOrNull(250L) { previous?.join() }
            suspend fun checkScope() {
                currentCoroutineContext().ensureActive()
                if (!screenActive || generation != observationGeneration || carId != proof.context.remoteApiCarId ||
                    !historyRepository.isContextCurrent(proof) ||
                    !vehicleContextRepository.isHistoryContextCurrentNow(proof.scope, proof.context) ||
                    !screenActive || generation != observationGeneration || carId != proof.context.remoteApiCarId)
                    throw CancellationException("Drive history identity changed")
            }
            // TeslaMate's list receipt can omit start/end coordinates even though the
            // detail carries them. Backfill the newest missing endpoints from the
            // cached detail first, then a bounded number of live detail requests.
            val withCoordinates = backfillEndpointCoordinates(
                candidates, rows.associateBy { it.driveId }, proof, ::checkScope)
            if (withCoordinates !== candidates) {
                synchronized(drivePublicationLock) {
                    if (screenActive && generation == observationGeneration &&
                        carId == proof.context.remoteApiCarId) {
                        val byId = withCoordinates.associateBy { it.driveId }
                        var changed = false
                        allDrives = allDrives.map { existing ->
                            val next = byId[existing.driveId] ?: return@map existing
                            if (!existing.matchesHistoryIdentity(next)) return@map existing
                            val updated = existing.copy(
                                startLatitude = existing.startLatitude ?: next.startLatitude,
                                startLongitude = existing.startLongitude ?: next.startLongitude,
                                endLatitude = existing.endLatitude ?: next.endLatitude,
                                endLongitude = existing.endLongitude ?: next.endLongitude)
                            if (updated != existing) changed = true
                            updated
                        }
                        if (changed) applyFiltersAndUpdateState()
                    }
                }
            }
            val targets = driveAddressTargets(withCoordinates, rows, proof.context)
            suspend fun current(target: DriveAddressTarget): Boolean {
                checkScope()
                val row = driveSummaryDao.get(proof.context.localHistoryCarId, target.drive.driveId)
                checkScope()
                if (row == null || driveAddressReceiptDigest(row) != target.key.receiptDigest) return false
                val verified = row.verifiedDetailIdentity(proof.context)?.identityKey
                return verified == target.key.identity ||
                    (verified == null && displayAddressIdentity(row, proof.context) == target.key.identity)
            }
            val cached = mutableMapOf<String, MutableList<DriveAddressTarget>>()
            for (target in targets) {
                val address = synchronized(drivePublicationLock) { resolvedAddresses[target.key] } ?: continue
                if (!current(target)) continue
                cached.getOrPut(address) { mutableListOf() }.add(target)
            }
            synchronized(drivePublicationLock) {
                if (screenActive && generation == observationGeneration && carId == proof.context.remoteApiCarId &&
                    vehicleContextRepository.isHistoryContextCurrentNow(proof.scope, proof.context)) {
                    var restored = false
                    for ((address, matching) in cached) {
                        val valid = matching.filter { displayedAddressReceipts[it.drive.driveId] == it.key.receiptDigest }
                        if (valid.isNotEmpty()) {
                            allDrives = applyDriveAddressResult(allDrives, valid, address)
                            restored = true
                        }
                    }
                    if (restored) applyFiltersAndUpdateState()
                }
            }
            val pending = synchronized(drivePublicationLock) { targets.filter { it.key !in resolvedAddresses } }
            enrichDriveAddressesIncrementally(pending, attemptedAddresses,
                ensureCurrent = ::checkScope, reverseGeocode = { latitude, longitude ->
                geocodingRepository.reverseGeocode(latitude, longitude)
            }) { matching, address ->
                val verified = mutableListOf<DriveAddressTarget>()
                for (target in matching) {
                    if (current(target)) verified += target
                }
                synchronized(drivePublicationLock) {
                    if (screenActive && generation == observationGeneration && carId == proof.context.remoteApiCarId &&
                        vehicleContextRepository.isHistoryContextCurrentNow(proof.scope, proof.context)) {
                        val valid = verified.filter { displayedAddressReceipts[it.drive.driveId] == it.key.receiptDigest }
                        if (valid.isNotEmpty()) {
                            valid.forEach { resolvedAddresses[it.key] = address }
                            allDrives = applyDriveAddressResult(allDrives, valid, address)
                            applyFiltersAndUpdateState()
                        }
                    }
                }
            }
        }
    }

    /**
     * The list receipt is the authority for addresses, but it does not always carry
     * endpoint coordinates. Fill only the missing ones, from the same drive's cached
     * detail first and then from a bounded number of live detail reads. Coordinates
     * are used for label lookup only; they are never written back as evidence.
     */
    private suspend fun backfillEndpointCoordinates(
        drives: List<DriveData>,
        rowsById: Map<Int, DriveSummary>,
        proof: VerifiedHistoryReadContext,
        ensureCurrent: suspend () -> Unit
    ): List<DriveData> {
        if (!displayAddressBackfillEnabled) return drives
        val store = historyDetailStore ?: return drives
        var cacheLookups = MAX_ENDPOINT_CACHE_LOOKUPS
        var remoteLookups = MAX_ENDPOINT_DETAIL_LOOKUPS
        var changed = false
        val result = drives.map { drive ->
            val needStart = drive.startAddress.needsDriveAddressLabel() &&
                !validDriveCoordinates(drive.startLatitude, drive.startLongitude)
            val needEnd = drive.endAddress.needsDriveAddressLabel() &&
                !validDriveCoordinates(drive.endLatitude, drive.endLongitude)
            if (!needStart && !needEnd) return@map drive
            val cacheKey = Triple(drive.driveId, drive.startDate, drive.endDate)
            val cached = endpointCoordinates[cacheKey]
            var startCoordinate = if (needStart) cached?.first else null
            var endCoordinate = if (needEnd) cached?.second else null
            if ((needStart && startCoordinate == null) || (needEnd && endCoordinate == null)) {
                ensureCurrent()
                val identity = rowsById[drive.driveId]?.verifiedDetailIdentity(proof.context)
                if (identity != null && cacheLookups > 0) {
                    cacheLookups--
                    val detail = withTimeoutOrNull(CACHED_DETAIL_TIMEOUT_MS) {
                        store.readDrive(identity)
                    }?.detail
                    if (detail != null) {
                        startCoordinate = startCoordinate ?: driveBoundaryCoordinates(detail, true)
                        endCoordinate = endCoordinate ?: driveBoundaryCoordinates(detail, false)
                    }
                }
                if (((needStart && startCoordinate == null) || (needEnd && endCoordinate == null)) &&
                    remoteLookups > 0 && proof.remoteAuthorized) {
                    remoteLookups--
                    val remote = withTimeoutOrNull(REMOTE_DETAIL_TIMEOUT_MS) {
                        repository.getDriveDetail(proof.context.remoteApiCarId, drive.driveId)
                    }
                    val detail = (remote as? ApiResult.Success)?.data
                    if (detail != null) {
                        startCoordinate = startCoordinate ?: driveBoundaryCoordinates(detail, true)
                        endCoordinate = endCoordinate ?: driveBoundaryCoordinates(detail, false)
                    }
                }
                if (startCoordinate != null || endCoordinate != null) {
                    endpointCoordinates[cacheKey] = startCoordinate to endCoordinate
                }
            }
            val updated = drive.copy(
                startLatitude = drive.startLatitude ?: startCoordinate?.first,
                startLongitude = drive.startLongitude ?: startCoordinate?.second,
                endLatitude = drive.endLatitude ?: endCoordinate?.first,
                endLongitude = drive.endLongitude ?: endCoordinate?.second)
            if (updated != drive) changed = true
            updated
        }
        return if (changed) result else drives
    }

    private fun adoptDriveHistoryProof(proof: VerifiedHistoryReadContext, baselines: MutableMap<Int, DriveSummary>) {
        val previous = activeHistoryProof
        val changed = previous != null && (previous.scope != proof.scope ||
                previous.context.remoteApiCarId != proof.context.remoteApiCarId ||
                previous.context.localHistoryCarId != proof.context.localHistoryCarId)
        if (changed) {
            metricsObservation?.cancel()
            resetCompletedDriveAddressAttempts(attemptedAddresses)
            resolvedAddresses.clear()
            endpointCoordinates.clear()
            displayedAddressReceipts.clear()
            allDrives = emptyList()
            baselines.clear()
            hasUnverifiedHistoryRows = false
        }
        activeHistoryProof = proof
        _uiState.update { state ->
            val current = if (changed) state.copy(drives = emptyList(), parkedPairs = emptySet(), historySequence = emptyList(),
                driveMetrics = emptyMap(), summary = DrivesSummary(), chartData = emptyList(), dailyChartData = emptyList(),
                error = null, historySyncWarning = null) else state
            current.copy(localArchiveLinkPending = proof.localArchiveLinkPending,
                historyNoticeLocalCarId = proof.context.localHistoryCarId)
        }
    }

    private fun observeDriveHistory(
        id: Int, generation: Long, proof: VerifiedHistoryReadContext, baselines: MutableMap<Int, DriveSummary>,
        initialEnergy: Boolean = false
    ) {
        metricsObservation?.cancel()
        metricsObservation = viewModelScope.launch {
            val observed = synchronized(drivePublicationLock) {
                baselines.mapNotNull { (id, row) -> driveAddressReceiptDigest(row)?.let { id to it } }.toMap().toMutableMap()
            }
            val energySignals = Channel<List<DriveSummary>>(Channel.CONFLATED)
            var firstEnergySnapshot = initialEnergy
            launch {
                for (snapshot in energySignals) {
                    energyEnrichment?.join()
                    if (generation != observationGeneration || this@DrivesViewModel.carId != id ||
                        !historyRepository.isContextCurrent(proof)) break
                    requestDriveEnergy(proof, generation, snapshot)
                }
            }
            try {
                observeScopedDriveRows(driveSummaryDao.observeAllForAdjacency(proof.context.localHistoryCarId),
                    { generation == observationGeneration && this@DrivesViewModel.carId == id &&
                        historyRepository.isContextCurrent(proof) },
                    onContextChanged = {
                        if (generation == observationGeneration) {
                            allDrives = emptyList()
                            _uiState.update { it.copy(drives = emptyList(), parkedPairs = emptySet(), historySequence = emptyList(), driveMetrics = emptyMap(),
                                summary = DrivesSummary(), chartData = emptyList(), dailyChartData = emptyList(), error = "history_identity_unavailable",
                                localArchiveLinkPending = false, historyNoticeLocalCarId = null) }
                        }
                    }) { rows ->
                    var changed = false
                    val compatibleRows = synchronized(drivePublicationLock) {
                        val compatible = admitLiveDriveRows(rows, proof.context.localHistoryCarId, baselines)
                        val cached = compatible.associateBy { it.driveId }
                        val nextAddressReceipts = compatible.mapNotNull { row ->
                            driveAddressReceiptDigest(row)?.let { row.driveId to it }
                        }.toMap()
                        changed = nextAddressReceipts.any { (driveId, digest) -> observed[driveId] != digest }
                        observed.putAll(nextAddressReceipts)
                        val replacedIds = rows.map { it.driveId }.toSet() - cached.keys
                        // An unaccepted row cannot disappear from the absence-of-intervening-drive proof.
                        hasUnverifiedHistoryRows = replacedIds.isNotEmpty()
                        val existingIds = allDrives.map { it.driveId }.toSet()
                        allDrives = allDrives.map { drive ->
                            val next = cached[drive.driveId]?.toAnalysisDriveData()
                            if (drive.driveId in replacedIds) drive.copy(energyConsumedNet = null, consumptionNet = null,
                                coveredNetEnergy = null,
                                energyContract = EnergyContract(netEnergy = EnergyMetric(reason = "history_source_window_changed")))
                            else if (next == null || next.source != drive.source) drive else {
                                val sameReceipt = displayedAddressReceipts[drive.driveId] != null &&
                                    displayedAddressReceipts[drive.driveId] == nextAddressReceipts[drive.driveId]
                                next.copy(
                                    startAddress = next.startAddress?.takeUnless { it.needsDriveAddressLabel() } ?: drive.startAddress?.takeIf {
                                        sameReceipt && !it.needsDriveAddressLabel() &&
                                            drive.startLatitude == next.startLatitude && drive.startLongitude == next.startLongitude
                                    } ?: next.startAddress,
                                    endAddress = next.endAddress?.takeUnless { it.needsDriveAddressLabel() } ?: drive.endAddress?.takeIf {
                                        sameReceipt && !it.needsDriveAddressLabel() &&
                                            drive.endLatitude == next.endLatitude && drive.endLongitude == next.endLongitude
                                    } ?: next.endAddress)
                            }
                        } + compatible.filter { it.driveId !in existingIds }.map { it.toAnalysisDriveData() }
                        displayedAddressReceipts.clear()
                        displayedAddressReceipts.putAll(nextAddressReceipts)
                        _uiState.update { it.copy(driveMetrics = compatible.associate { row -> row.driveId to row.toQualifiedHistoryMetrics() }) }
                        applyFiltersAndUpdateState()
                        compatible
                    }
                    if (changed || firstEnergySnapshot) {
                        energySignals.trySend(compatibleRows)
                        firstEnergySnapshot = false
                    }
                    if (changed) {
                        requestDriveAddresses(proof, generation, compatibleRows)
                    }
                }
            } finally { energySignals.close() }
        }
    }

    private fun applyFiltersAndUpdateState() {
        val state = _uiState.value
        val distanceFilter = state.distanceFilter
        val granularity = state.chartGranularity

        // First apply short drives filter
        // Tiny repositioning movements are part of the surrounding parking
        // interval, not a user-visible route.
        val visibleDrives = allDrives.filter { drive ->
            drive.qualityState != "quarantined" &&
                driveInHistoryWindow(drive.startDate, state.startDate, state.endDate, clock.zone)
        }
        val routeDrives = visibleDrives.filter { drive ->
            isVisibleHistoryDrive(drive, showShortDrivesCharges)
        }
        // Keep hidden short/quarantined records in the chronology so they still
        // break parking adjacency; only visible route cards survive the UI filter.
        val historySequence = allDrives.filter { drive ->
            driveInHistoryWindow(drive.startDate, state.startDate, state.endDate, clock.zone)
        }.sortedByDescending { parseIsoInstant(it.startDate) }

        // Apply distance filter for list display, sorted newest first
        val displayDrives = routeDrives.filter { drive ->
            drive.matchesDistanceFilter(distanceFilter)
        }.sortedByDescending { it.startDate }

        // The summary and charts describe the same visible, qualified routes.
        val drivesForStats = routeDrives.filter { drive ->
            isAnalysisEligible(drive.qualityState, drive.qualityReason) && drive.matchesDistanceFilter(distanceFilter)
        }

        // Calculate summary and chart data from filtered drives
        val summary = calculateDrivesSummary(drivesForStats)
        val chartData = calculateChartData(drivesForStats, granularity, state.startDate, state.endDate)
        val dailyChartData = if (granularity == DriveChartGranularity.DAILY) chartData
            else calculateChartData(drivesForStats, DriveChartGranularity.DAILY, state.startDate, state.endDate)

        _uiState.update {
            it.copy(
                drives = displayDrives,
                parkedPairs = if (hasUnverifiedHistoryRows) emptySet() else verifiedParkedPairs(allDrives),
                historySequence = historySequence,
                summary = summary,
                chartData = chartData,
                dailyChartData = dailyChartData
            )
        }
    }

    private fun determineGranularity(startDate: LocalDate?, endDate: LocalDate?): DriveChartGranularity {
        if (startDate == null || endDate == null) return DriveChartGranularity.MONTHLY
        val days = ChronoUnit.DAYS.between(startDate, endDate)
        return when {
            days <= 30 -> DriveChartGranularity.DAILY
            days <= 90 -> DriveChartGranularity.WEEKLY
            else -> DriveChartGranularity.MONTHLY
        }
    }

    private fun calculateChartData(drives: List<DriveData>, granularity: DriveChartGranularity,
        startDate: LocalDate?, endDate: LocalDate?): List<DriveChartData> {
        if (drives.isEmpty()) return emptyList()

        val weekFields = WeekFields.of(Locale.getDefault())

        // Group the drives by day
        val drivesByDay = drives.mapNotNull { drive ->
            drive.startDate?.let { parseIsoInstant(it)?.atZone(clock.zone)?.toLocalDate()?.toEpochDay()?.let { day -> day to drive } }
        }.groupBy({ it.first }, { it.second })

        return when (granularity) {
            DriveChartGranularity.DAILY -> {
                // DAILY ranges (today, last 7 and last 30 days)
                // If not startDate (All Time), get the first trip, or today
                val start = startDate ?: (drivesByDay.keys.minOrNull()?.let { LocalDate.ofEpochDay(it) } ?: LocalDate.now(clock))
                val end = endDate ?: LocalDate.now(clock)
                val result = mutableListOf<DriveChartData>()
                var current = start
                while (!current.isAfter(end)) {
                    val key = current.toEpochDay()
                    val drivesInDay = drivesByDay[key] ?: emptyList()
                    result.add(
                        createChartPoint(
                            label = current.formatShortNoYear(Locale.getDefault()),
                            sortKey = key,
                            drives = drivesInDay
                        )
                    )
                    current = current.plusDays(1)
                }
                result
            }

            DriveChartGranularity.WEEKLY -> {
                // WEEKLY range (last 90 days = ~13 weeks)
                val start = startDate ?: (drivesByDay.keys.minOrNull()?.let { LocalDate.ofEpochDay(it) } ?: LocalDate.now(clock))
                val end = endDate ?: LocalDate.now(clock)

                // Get first day of the week for start date
                val weekStart = start.with(weekFields.dayOfWeek(), 1)
                // Group drives by week
                val drivesByWeek = drives.mapNotNull { drive ->
                    drive.startDate?.let { dateStr ->
                        parseIsoInstant(dateStr)?.atZone(clock.zone)?.toLocalDate()?.let { date ->
                            val firstDayOfWeek = date.with(weekFields.dayOfWeek(), 1)
                            firstDayOfWeek.toEpochDay() to drive
                        }
                    }
                }.groupBy({ it.first }, { it.second })

                // Generate all weeks in range
                val result = mutableListOf<DriveChartData>()
                var currentWeek = weekStart
                while (!currentWeek.isAfter(end)) {
                    val key = currentWeek.toEpochDay()
                    val drivesInWeek = drivesByWeek[key] ?: emptyList()
                    val weekOfYear = currentWeek.get(weekFields.weekOfYear())
                    result.add(
                        createChartPoint(
                            label = formatWeekLabel(appContext.resources, weekOfYear),
                            sortKey = key,
                            drives = drivesInWeek
                        )
                    )
                    currentWeek = currentWeek.plusWeeks(1)
                }
                result
            }

            DriveChartGranularity.MONTHLY -> {
                // MONTHLY range (last year = 12 months)
                val start = startDate ?: (drivesByDay.keys.minOrNull()?.let { LocalDate.ofEpochDay(it) } ?: LocalDate.now(clock))
                val end = endDate ?: LocalDate.now(clock)

                // Get first day of month for start date
                val monthStart = YearMonth.from(start).atDay(1)
                val monthEnd = YearMonth.from(end)

                // Group drives by month
                val drivesByMonth = drives.mapNotNull { drive ->
                    drive.startDate?.let { dateStr ->
                        parseIsoInstant(dateStr)?.atZone(clock.zone)?.toLocalDate()?.let { date ->
                            val firstDayOfMonth = YearMonth.from(date).atDay(1)
                            firstDayOfMonth.toEpochDay() to drive
                        }
                    }
                }.groupBy({ it.first }, { it.second })

                // Generate all months in range
                val result = mutableListOf<DriveChartData>()
                var currentMonth = YearMonth.from(monthStart)
                while (!currentMonth.isAfter(monthEnd)) {
                    val firstDay = currentMonth.atDay(1)
                    val key = firstDay.toEpochDay()
                    val drivesInMonth = drivesByMonth[key] ?: emptyList()
                    result.add(
                        createChartPoint(
                            label = firstDay.formatMonthYear(Locale.getDefault(), includeYear = start.year != end.year),
                            sortKey = key,
                            drives = drivesInMonth
                        )
                    )
                    currentMonth = currentMonth.plusMonths(1)
                }
                result
            }
        }
    }

}

internal fun calculateDrivesSummary(drives: List<DriveData>): DrivesSummary {
    if (drives.isEmpty()) return DrivesSummary()

    val distances = drives.mapNotNull { it.distanceKm?.takeIf { value -> value.isFinite() && value >= 0.0 } }
    val durations = drives.mapNotNull { it.durationMin?.takeIf { value -> value >= 0 } }
    val totalDistance = distances.takeIf { it.isNotEmpty() }?.sum()?.takeIf(Double::isFinite)
    val totalDuration = durations.takeIf { it.isNotEmpty() }?.sumOf { it.toLong() }
        ?.takeIf { it <= Int.MAX_VALUE }?.toInt()
    val maxSpeed = drives.mapNotNull { it.speedMaxKmh?.takeIf { speed -> speed <= Int.MAX_VALUE }?.toInt() }.maxOrNull()
    val count = drives.size

    return DrivesSummary(
        totalDrives = count,
        totalDistanceKm = totalDistance,
        totalDurationMin = totalDuration,
        avgDistancePerDrive = totalDistance?.div(distances.size),
        avgDurationPerDrive = totalDuration?.div(durations.size),
        maxSpeedKmh = maxSpeed,
        distanceSampleCount = distances.size,
        durationSampleCount = durations.size
    )
}

/** Chart buckets use the same qualification as the summary; no records is not a measured zero. */
internal fun createChartPoint(label: String, sortKey: Long, drives: List<DriveData>): DriveChartData {
    val summary = calculateDrivesSummary(drives)
    return DriveChartData(
        label = label,
        count = summary.totalDrives,
        totalDistance = summary.totalDistanceKm,
        totalDurationMin = summary.totalDurationMin,
        maxSpeed = summary.maxSpeedKmh,
        sortKey = sortKey,
        distanceSampleCount = summary.distanceSampleCount,
        durationSampleCount = summary.durationSampleCount
    )
}
