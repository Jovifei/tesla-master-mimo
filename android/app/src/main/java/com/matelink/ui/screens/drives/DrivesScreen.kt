package com.matelink.ui.screens.drives

import com.matelink.ui.components.EmptyHistoryVisual
import com.matelink.ui.components.historyReadWarningMessageRes
import com.matelink.ui.components.historyReadErrorMessageRes
import com.matelink.ui.components.showHistoryReadFailure
import androidx.compose.foundation.background
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.DirectionsCar
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Eco
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.LocalParking
import com.matelink.ui.icons.CustomIcons
import androidx.compose.material.icons.filled.Speed
import androidx.compose.material.icons.filled.Timer
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.derivedStateOf
import com.matelink.ui.components.HistoryForegroundRefreshEffect
import com.matelink.ui.components.HistoryArchiveNotice
import androidx.compose.runtime.LaunchedEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.IconButton
import com.matelink.ui.components.VerticalDayStack
import com.matelink.ui.components.AppleDateGroupHeader
import com.matelink.ui.components.HistoryDateGroup
import com.matelink.ui.components.calendarHistoryGroups
import com.matelink.ui.theme.AppleTokens
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import androidx.hilt.navigation.compose.hiltViewModel
import com.matelink.R
import com.matelink.data.api.models.DriveData
import com.matelink.data.api.models.Units
import com.matelink.data.repository.HISTORY_IDENTITY_UNAVAILABLE
import com.matelink.domain.model.UnitFormatter
import com.matelink.data.api.models.drivePresentationUnits
import com.matelink.ui.components.BarChartData
import com.matelink.ui.components.DateRangePickerDialog
import com.matelink.ui.components.HistoryDateFilterMenu
import com.matelink.ui.components.CompactHistoryMetricStrip
import com.matelink.ui.components.InteractiveBarChart
import com.matelink.ui.components.MateLinkLoadingPlaceholder
import com.matelink.ui.components.MateLinkLoadingMark
import com.matelink.ui.components.MetricPanelKind
import com.matelink.ui.components.MetricStatusPanel
import com.matelink.ui.components.MonthScrollIndicator
import com.matelink.ui.components.RouteIndicator
import com.matelink.ui.components.TelemetryMetricSpec
import com.matelink.ui.components.TelemetryMetricStrip
import com.matelink.ui.components.TelemetryPanel
import com.matelink.ui.components.rememberDebouncedLoading
import com.matelink.ui.components.formatEditorialDate
import com.matelink.ui.components.formatShortDate
import com.matelink.ui.components.parseListItemDate
import com.matelink.util.formatDuration
import com.matelink.util.formatParkedAddress
import com.matelink.util.formatRouteAddresses
import com.matelink.util.parseIsoInstant
import com.matelink.util.toChineseDisplayAddress
import com.matelink.ui.theme.CarColorPalette
import com.matelink.ui.theme.telemetryPalette
import java.time.Duration
import java.time.LocalDate
import java.time.OffsetDateTime
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DrivesScreen(
    carId: Int,
    exteriorColor: String? = null,
    onNavigateToDriveDetail: (driveId: Int) -> Unit,
    onNavigateToParkedDetail: (olderDriveId: Int, newerDriveId: Int, location: String?) -> Unit = { _, _, _ -> },
    viewModel: DrivesViewModel = hiltViewModel()
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }
    val feedbackContext = LocalContext.current
    val palette = telemetryPalette()
    val scope = rememberCoroutineScope()

    // Remember scroll state and restore from ViewModel
    val listState = rememberLazyListState(
        initialFirstVisibleItemIndex = uiState.scrollPosition,
        initialFirstVisibleItemScrollOffset = uiState.scrollOffset
    )

    // Initialize ViewModel with carId (only loads data on first call)
    HistoryForegroundRefreshEffect { viewModel.refreshForForeground() }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner, viewModel) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) viewModel.pauseEnrichment()
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            viewModel.pauseEnrichment()
        }
    }
    LaunchedEffect(carId) {
        viewModel.setCarId(carId)
    }

    // Save scroll position when it changes
    LaunchedEffect(listState.firstVisibleItemIndex, listState.firstVisibleItemScrollOffset) {
        viewModel.saveScrollPosition(
            listState.firstVisibleItemIndex,
            listState.firstVisibleItemScrollOffset
        )
    }

    LaunchedEffect(uiState.error) {
        uiState.error?.let { error ->
            val hasContent = uiState.drives.isNotEmpty()
            val retried = snackbarHostState.showHistoryReadFailure(feedbackContext, error, hasContent) {
                viewModel.clearError()
                viewModel.refresh()
            }
            if (!retried && hasContent) viewModel.clearError()
        }
    }

    HistoryArchiveNotice(uiState.localArchiveLinkPending, uiState.historyNoticeLocalCarId)
    LaunchedEffect(uiState.historySyncWarning, uiState.localArchiveLinkPending, uiState.historyNoticeLocalCarId) {
        val messages = listOfNotNull(
            R.string.history_archive_link_pending.takeIf {
                uiState.localArchiveLinkPending && uiState.historyNoticeLocalCarId?.let { it < 0 } != true
            },
            uiState.historySyncWarning?.let(::historyReadWarningMessageRes)
        ).map(feedbackContext::getString)
        if (messages.isNotEmpty()) snackbarHostState.showSnackbar(messages.joinToString("\n"))
    }

    Scaffold(
        snackbarHost = { SnackbarHost(snackbarHostState) }
    ) { padding ->
        PullToRefreshBox(
            isRefreshing = uiState.isRefreshing,
            onRefresh = { viewModel.refresh() },
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
        ) {
            DrivesContent(
                historyScopeKey = "${carId}:${uiState.historyNoticeLocalCarId}:${uiState.dateFilter}:${uiState.distanceFilter}:${uiState.customStartDate}:${uiState.customEndDate}",
                isLoading = uiState.isLoading,
                isRefreshing = uiState.isRefreshing,
                isLoadingMore = uiState.isLoadingMore,
                canLoadMore = uiState.canLoadMore,
                onLoadMore = { viewModel.loadMore() },
                readError = uiState.error,
                drives = uiState.drives,
                parkedPairs = uiState.parkedPairs,
                historySequence = uiState.historySequence,
                chartData = uiState.chartData,
                dailyChartData = uiState.dailyChartData,
                chartGranularity = uiState.chartGranularity,
                summary = uiState.summary,
                selectedDateFilter = uiState.dateFilter,
                selectedDistanceFilter = uiState.distanceFilter,
                customStartDate = uiState.customStartDate,
                customEndDate = uiState.customEndDate,
                units = uiState.units,
                palette = palette,
                listState = listState,
                isFilterLoading = uiState.isFilterLoading,
                driveMetrics = uiState.driveMetrics,
                onDateFilterSelected = { filter ->
                    viewModel.setDateFilter(filter)
                    scope.launch { listState.scrollToItem(0) }
                },
                onCustomRangeSelected = { start, end ->
                    viewModel.setCustomDateRange(start, end)
                    scope.launch { listState.scrollToItem(0) }
                },
                onDistanceFilterSelected = { filter ->
                    viewModel.setDistanceFilter(filter)
                    scope.launch { listState.scrollToItem(0) }
                },
                onClearFilters = { viewModel.clearFilters() },
                onDriveClick = onNavigateToDriveDetail,
                onParkedClick = onNavigateToParkedDetail
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DrivesContent(
    historyScopeKey: String,
    isLoading: Boolean = false,
    isRefreshing: Boolean = false,
    isLoadingMore: Boolean = false,
    canLoadMore: Boolean = false,
    onLoadMore: () -> Unit = {},
    readError: String?,
    drives: List<DriveData>,
    parkedPairs: Set<Pair<Int, Int>>,
    historySequence: List<DriveData>,
    chartData: List<DriveChartData>,
    dailyChartData: List<DriveChartData>,
    chartGranularity: DriveChartGranularity,
    summary: DrivesSummary,
    selectedDateFilter: DriveDateFilter,
    selectedDistanceFilter: DriveDistanceFilter,
    customStartDate: LocalDate?,
    customEndDate: LocalDate?,
    units: Units?,
    palette: CarColorPalette,
    listState: androidx.compose.foundation.lazy.LazyListState,
    isFilterLoading: Boolean,
    driveMetrics: Map<Int, DriveHistoryMetrics>,
    onDateFilterSelected: (DriveDateFilter) -> Unit,
    onCustomRangeSelected: (LocalDate, LocalDate) -> Unit,
    onDistanceFilterSelected: (DriveDistanceFilter) -> Unit,
    onClearFilters: () -> Unit,
    onDriveClick: (driveId: Int) -> Unit,
    onParkedClick: (olderDriveId: Int, newerDriveId: Int, location: String?) -> Unit
) {
    val historyItems = remember(historySequence, drives, parkedPairs) {
        selectVisibleDriveHistoryItems(historySequence, drives, parkedPairs)
    }
    val groupedDriveHistory = remember(historyItems) {
        val groups = mutableListOf<HistoryDateGroup<DriveHistoryItem>>()
        var currentDate: LocalDate? = null
        var currentGroupItems = mutableListOf<DriveHistoryItem>()

        for (item in historyItems) {
            val itemDate = item.dateForIndicator.parseListItemDate()
            if (currentGroupItems.isEmpty()) {
                currentDate = itemDate
                currentGroupItems.add(item)
            } else if (itemDate == currentDate) {
                currentGroupItems.add(item)
            } else {
                val key = currentDate?.toString() ?: "unknown_${groups.size}"
                groups.add(HistoryDateGroup(currentDate, key, currentGroupItems))
                currentDate = itemDate
                currentGroupItems = mutableListOf(item)
            }
        }
        if (currentGroupItems.isNotEmpty()) {
            val key = currentDate?.toString() ?: "unknown_${groups.size}"
            groups.add(HistoryDateGroup(currentDate, key, currentGroupItems))
        }
        groups
    }
    var selectedDayKey by rememberSaveable(historyScopeKey) { mutableStateOf<String?>(null) }
    val calendarGroups = remember(groupedDriveHistory, selectedDateFilter, customStartDate, customEndDate, selectedDayKey, dailyChartData) {
        val selectedDate = selectedDayKey?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
        val groups = if (selectedDate != null && groupedDriveHistory.none { it.date == selectedDate } &&
            dailyChartData.any { it.sortKey == selectedDate.toEpochDay() }) {
            (groupedDriveHistory + HistoryDateGroup(selectedDate, selectedDate.toString(), emptyList()))
                .sortedWith(compareByDescending<HistoryDateGroup<DriveHistoryItem>> { it.date })
        } else groupedDriveHistory
        calendarHistoryGroups(
            groups,
            if (selectedDateFilter == DriveDateFilter.CUSTOM) customStartDate
            else selectedDateFilter.days?.let { LocalDate.now().minusDays((it - 1).coerceAtLeast(0)) },
            if (selectedDateFilter == DriveDateFilter.CUSTOM) customEndDate
            else selectedDateFilter.days?.let { LocalDate.now() }
        )
    }
    val activeDayKey = selectedDriveHistoryDay(calendarGroups, selectedDayKey)
    LaunchedEffect(historyScopeKey, calendarGroups.map { it.dateKey }) {
        if (selectedDayKey != null && calendarGroups.none { it.dateKey == selectedDayKey }) selectedDayKey = null
    }
    Box(modifier = Modifier.fillMaxSize()) {
    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {

        item {
            SummaryCard(
                summary = summary, units = units, palette = palette,
                selectedDateFilter = selectedDateFilter,
                customStartDate = customStartDate, customEndDate = customEndDate,
                selectedDistanceFilter = selectedDistanceFilter,
                onDateFilterSelected = onDateFilterSelected,
                onCustomRangeSelected = onCustomRangeSelected,
                onDistanceFilterSelected = onDistanceFilterSelected
            )
        }

        // The period chart and summary stay unchanged when selecting one day.
        if (dailyChartData.isNotEmpty()) {
            item {
                DrivesChartsPager(
                    chartData = chartData,
                    granularity = chartGranularity,
                    dailyChartData = dailyChartData,
                    units = units,
                    palette = palette,
                    selectedDayKey = activeDayKey,
                    onDaySelected = { selectedDayKey = it.toString() }
                )
            }
        }

        if (drives.isNotEmpty()) {
            item(key = "history_day_stack") {
                VerticalDayStack(
                    groups = calendarGroups,
                    scopeKey = historyScopeKey,
                    selectedDateKey = activeDayKey,
                    onSelectedDateKeyChange = { selectedDayKey = it }
                ) { group ->
                    Column(Modifier.fillMaxWidth()) {
                        group.items.forEachIndexed { index, item ->
                            if (index > 0) HorizontalDivider(Modifier.padding(horizontal = AppleTokens.rowHorizontal),
                                thickness = AppleTokens.hairline, color = MaterialTheme.colorScheme.outlineVariant)
                            when (item) {
                                is DriveHistoryItem.Drive -> DriveRowItem(item.drive, driveMetrics[item.drive.id], units, palette) {
                                    onDriveClick(item.drive.id)
                                }
                                is DriveHistoryItem.Parked -> ParkedRowItem(item, palette) {
                                    onParkedClick(item.olderDrive.id, item.newerDrive.id, item.location)
                                }
                            }
                        }
                    }
                }
            }
            if (canLoadMore && !isLoadingMore) {
                item(key = "day_stack_load_older") {
                    TextButton(onClick = onLoadMore, modifier = Modifier.fillMaxWidth()) {
                        Text(stringResource(R.string.ui_load_older_days))
                    }
                }
            }
        }

        if (drives.isEmpty()) {
            item {
                val hasFilters = selectedDateFilter != DriveDateFilter.ALL_TIME ||
                    selectedDistanceFilter != DriveDistanceFilter.ALL
                if (readError == null && hasFilters) {
                    MetricStatusPanel(
                        kind = MetricPanelKind.EMPTY,
                        title = stringResource(R.string.metric_state_filter_empty_title),
                        body = stringResource(R.string.metric_state_filter_empty_body),
                        actionLabel = stringResource(R.string.history_clear_filters),
                        onAction = onClearFilters
                    )
                } else {
                    Card(
                        modifier = Modifier.fillMaxWidth(),
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant)
                    ) {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(32.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            EmptyHistoryVisual(charging = false, failed = readError != null)
                            Text(
                                text = stringResource(readError?.let(::historyReadErrorMessageRes) ?: R.string.no_drives_found),
                                style = MaterialTheme.typography.bodyLarge,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }
                }
            }
        }

        if (isLoadingMore) {
            item(key = "loading_more_indicator") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 16.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(20.dp),
                        strokeWidth = 2.dp,
                        color = palette.accent
                    )
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(
                        text = stringResource(R.string.loading_more_history),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        }

    }

    // Sub-100ms loads never see a spinner — only sustained ones cross the
    // perceptual threshold worth giving feedback for.
    val showSpinner = rememberDebouncedLoading((isFilterLoading || (isLoading && !isRefreshing)) && drives.isEmpty())
    if (showSpinner) {
        Box(
            modifier = Modifier
                .matchParentSize()
                .zIndex(10f)
                .background(Color.Black.copy(alpha = 0.20f)),
            contentAlignment = Alignment.Center,
        ) {
            MateLinkLoadingMark(size = 150.dp)
        }
    }
    }
}

/** Preserve an explicit choice, otherwise show the latest day with a drive. */
internal fun selectedDriveHistoryDay(
    groups: List<HistoryDateGroup<DriveHistoryItem>>,
    selectedKey: String?
): String? = groups.firstOrNull { it.dateKey == selectedKey }?.dateKey
    ?: groups.filter { group -> group.date != null && group.items.any { it is DriveHistoryItem.Drive } }
        .maxByOrNull { it.date!! }?.dateKey
    ?: groups.firstOrNull { group -> group.items.any { it is DriveHistoryItem.Drive } }?.dateKey
    ?: groups.firstOrNull()?.dateKey

internal sealed interface DriveHistoryItem {
    val key: String
    val dateForIndicator: String?

    data class Drive(val drive: DriveData) : DriveHistoryItem {
        override val key: String = "drive-${drive.id}"
        override val dateForIndicator: String? = drive.startDate
    }

    data class Parked(
        val olderDrive: DriveData,
        val newerDrive: DriveData,
        val startDate: String,
        val endDate: String,
        val durationMin: Long,
        val location: String?
    ) : DriveHistoryItem {
        override val key: String = "parked-${olderDrive.id}-${newerDrive.id}"
        override val dateForIndicator: String = endDate
    }
}

/** A short, hidden, unknown-distance, or quarantined drive still breaks adjacency. */
internal fun verifiedParkedPairs(fullHistory: List<DriveData>): Set<Pair<Int, Int>> {
    // One malformed row must not erase every verified parking segment. Rows
    // without ordered timestamps are skipped locally; the remaining adjacent
    // pairs are still proven by their own windows and shared source.
    val sorted = fullHistory.filter {
        parseIsoInstant(it.startDate) != null && parseIsoInstant(it.endDate) != null
    }.sortedWith(compareByDescending<DriveData> { parseIsoInstant(it.startDate) }
        .thenByDescending { it.driveId })
    return sorted.zipWithNext().mapNotNull { (newer, older) ->
        val bothRoutes = listOf(newer, older).all { drive ->
            drive.distanceKm?.let { it.isFinite() && it >= 0.5 } == true &&
                drive.qualityState !in setOf("quarantined", "unknown")
        }
        if (bothRoutes) createParkedSegment(older, newer)?.let { older.driveId to newer.driveId } else null
    }.toSet()
}

internal fun buildDriveHistoryItems(
    drives: List<DriveData>,
    parkedPairs: Set<Pair<Int, Int>> = verifiedParkedPairs(drives)
): List<DriveHistoryItem> {
    if (drives.isEmpty()) return emptyList()
    // A filtered-out middle drive must not become invisible to the parking proof.
    val parkedAfterIndex = drives.indices.zipWithNext().mapNotNull { (newerIndex, olderIndex) ->
        val older = drives[olderIndex]
        val newer = drives[newerIndex]
        if ((older.driveId to newer.driveId) !in parkedPairs) null
        else createParkedSegment(older, newer)?.let { newerIndex to it }
    }.toMap()

    val items = mutableListOf<DriveHistoryItem>()
    drives.forEachIndexed { index, drive ->
        items += DriveHistoryItem.Drive(drive)
        parkedAfterIndex[index]?.let { items += it }
    }
    return items
}

/** Preserve original parking adjacency while filtering the route cards. */
internal fun selectVisibleDriveHistoryItems(
    historySequence: List<DriveData>, visibleDrives: List<DriveData>,
    parkedPairs: Set<Pair<Int, Int>> = verifiedParkedPairs(historySequence)
): List<DriveHistoryItem> {
    val visible = visibleDrives.toSet()
    return buildDriveHistoryItems(historySequence, parkedPairs).filter { item ->
        when (item) {
            is DriveHistoryItem.Drive -> item.drive in visible
            is DriveHistoryItem.Parked -> item.olderDrive in visible && item.newerDrive in visible
        }
    }
}

private fun createParkedSegment(
    olderDrive: DriveData,
    newerDrive: DriveData
): DriveHistoryItem.Parked? {
    if (sharedParkedSource(olderDrive, newerDrive) == null) return null
    val startDate = olderDrive.endDate ?: return null
    val endDate = newerDrive.startDate ?: return null
    val start = parseOffsetDateTime(startDate) ?: return null
    val end = parseOffsetDateTime(endDate) ?: return null
    val durationMin = Duration.between(start, end).toMinutes()
    if (durationMin < MIN_PARKED_SEGMENT_MINUTES) return null
    return DriveHistoryItem.Parked(
        olderDrive = olderDrive,
        newerDrive = newerDrive,
        startDate = startDate,
        endDate = endDate,
        durationMin = durationMin,
        location = parkedAddressLabel(olderDrive.endAddress, newerDrive.startAddress)
    )
}

private const val MIN_PARKED_SEGMENT_MINUTES = 30L

private fun parseOffsetDateTime(value: String): OffsetDateTime? =
    runCatching { OffsetDateTime.parse(value) }.getOrNull()

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DateFilterDropdown(
    selectedFilter: DriveDateFilter,
    customStartDate: LocalDate?,
    customEndDate: LocalDate?,
    onFilterSelected: (DriveDateFilter) -> Unit,
    onCustomRangeSelected: (LocalDate, LocalDate) -> Unit
) {
    var showDatePicker by remember { mutableStateOf(false) }
    val filters = listOf(DriveDateFilter.LAST_7_DAYS, DriveDateFilter.LAST_30_DAYS,
        DriveDateFilter.LAST_90_DAYS, DriveDateFilter.LAST_YEAR,
        DriveDateFilter.ALL_TIME, DriveDateFilter.TODAY)
    val labels = listOf(stringResource(R.string.history_last_week),
        stringResource(R.string.history_last_month), stringResource(R.string.history_last_three_months),
        stringResource(R.string.history_last_year), stringResource(R.string.filter_all_time),
        stringResource(R.string.filter_today))
    val index = filters.indexOf(selectedFilter)
    val label = if (selectedFilter == DriveDateFilter.CUSTOM && customStartDate != null && customEndDate != null)
        "${formatShortDate(customStartDate)} – ${formatShortDate(customEndDate)}"
    else labels.getOrNull(index) ?: stringResource(R.string.history_choose_date)
    HistoryDateFilterMenu(label, labels, index, "drive_date_filters",
        onSelect = { onFilterSelected(filters[it]) }, onChooseDates = { showDatePicker = true })

    if (showDatePicker) {
        DateRangePickerDialog(
            onDismiss = { showDatePicker = false },
            onRangeSelected = { start, end ->
                showDatePicker = false
                onCustomRangeSelected(start, end)
            },
            initialStart = customStartDate,
            initialEnd = customEndDate
        )
    }
}

@Composable
private fun getDistanceFilterLabel(filter: DriveDistanceFilter, units: Units?): String {
    val isImperial = units?.isImperial == true
    return when (filter) {
        DriveDistanceFilter.ALL -> stringResource(R.string.filter_all)
        DriveDistanceFilter.COMMUTE -> stringResource(if (isImperial) R.string.filter_commute_mi else R.string.filter_commute_km)
        DriveDistanceFilter.DAY_TRIP -> stringResource(if (isImperial) R.string.filter_day_trip_mi else R.string.filter_day_trip_km)
        DriveDistanceFilter.ROAD_TRIP -> stringResource(if (isImperial) R.string.filter_road_trip_mi else R.string.filter_road_trip_km)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DistanceFilterDropdown(
    selectedFilter: DriveDistanceFilter,
    units: Units?,
    palette: CarColorPalette,
    onFilterSelected: (DriveDistanceFilter) -> Unit
) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        TextButton(onClick = { expanded = true }, modifier = Modifier.testTag("drive_distance_filters"),
            contentPadding = PaddingValues(horizontal = 8.dp)) {
            Text(if (selectedFilter == DriveDistanceFilter.ALL) stringResource(R.string.history_drive_type)
                else getDistanceFilterLabel(selectedFilter, units), color = palette.onSurfaceVariant)
            Icon(Icons.Default.ArrowDropDown, contentDescription = null, tint = palette.onSurfaceVariant)
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            DriveDistanceFilter.entries.forEach { filter ->
                DropdownMenuItem(text = { Text(getDistanceFilterLabel(filter, units)) }, onClick = {
                    expanded = false
                    onFilterSelected(filter)
                })
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SummaryCard(
    summary: DrivesSummary, units: Units?, palette: CarColorPalette,
    selectedDateFilter: DriveDateFilter, customStartDate: LocalDate?, customEndDate: LocalDate?,
    selectedDistanceFilter: DriveDistanceFilter, onDateFilterSelected: (DriveDateFilter) -> Unit,
    onCustomRangeSelected: (LocalDate, LocalDate) -> Unit,
    onDistanceFilterSelected: (DriveDistanceFilter) -> Unit
) {
    val hasSummary = summary.totalDrives > 0
    val unavailable = stringResource(R.string.not_available)
    Card(
        modifier = Modifier.fillMaxWidth().testTag("drives_period_summary"),
        colors = CardDefaults.cardColors(
            containerColor = palette.surface
        )
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp)
        ) {
            FlowRow(modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween) {
                Text(text = stringResource(R.string.summary), style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.Normal, color = palette.onSurface)
                DistanceFilterDropdown(selectedDistanceFilter, units, palette, onDistanceFilterSelected)
                DateFilterDropdown(selectedDateFilter, customStartDate, customEndDate,
                    onDateFilterSelected, onCustomRangeSelected)
            }

            Surface(
                color = MaterialTheme.colorScheme.surfaceContainerHigh,
                shape = MaterialTheme.shapes.medium
            ) {
                CompactHistoryMetricStrip(
                    metrics = listOf(
                        TelemetryMetricSpec(
                            Icons.Default.DirectionsCar,
                            stringResource(R.string.total_trips),
                            if (hasSummary) "%,d".format(summary.totalDrives) else unavailable,
                            Color(0xFF0284C7),
                            unit = stringResource(R.string.visual_trip_count_unit),
                            valueFontSize = 16.sp
                        ),
                        TelemetryMetricSpec(
                            CustomIcons.SteeringWheel,
                            stringResource(R.string.total_distance),
                            summary.totalDistanceKm?.let {
                                (if (summary.distanceSampleCount < summary.totalDrives) "≈" else "") +
                                    visualTripNumber(UnitFormatter.distanceKmDisplayValue(it, units))
                            } ?: unavailable,
                            Color(0xFF059669),
                            unit = UnitFormatter.getDistanceUnit(units),
                            valueFontSize = 16.sp
                        ),
                        TelemetryMetricSpec(
                            Icons.Default.Timer,
                            stringResource(R.string.total_time),
                            summary.totalDurationMin?.let {
                                (if (summary.durationSampleCount < summary.totalDrives) "≈" else "") + "%,d".format(it)
                            } ?: unavailable,
                            Color(0xFFD97706),
                            unit = stringResource(R.string.visual_trip_duration_unit),
                            valueFontSize = 16.sp
                        ),
                        TelemetryMetricSpec(
                            Icons.Default.Speed,
                            stringResource(R.string.max_speed),
                            summary.maxSpeedKmh?.takeIf { it >= 0 }?.let { visualTripNumber(UnitFormatter.speedKmhDisplayValue(it.toDouble(), units), 0) } ?: unavailable,
                            Color(0xFF6366F1),
                            unit = UnitFormatter.getSpeedUnit(units),
                            valueFontSize = 16.sp
                        )
                    ),
                    modifier = Modifier.padding(vertical = 4.dp),
                    numberFontSize = 16.sp
                )
            }
        }
    }
}

/** Keep list rows to a place name, not a full province/city/street sentence. */
@Composable
private fun DriveRowItem(
    drive: DriveData,
    metrics: DriveHistoryMetrics?,
    units: Units?,
    palette: CarColorPalette,
    onClick: () -> Unit
) {
    val receiptUnits = drivePresentationUnits(drive.lengthUnit, units)
    val unknown = stringResource(R.string.unknown)
    val (rawStart, rawEnd) = formatRouteAddresses(drive.startAddress, drive.endAddress, unknown)
    val startCity = rawStart.takeUnless { it == unknown } ?: stringResource(R.string.drive_point_a)
    val endCity = rawEnd.takeUnless { it == unknown } ?: stringResource(R.string.drive_point_b)

    val energyPres = drive.historyEnergy(metrics)
    val unavailable = stringResource(R.string.not_available)

    val effText = driveHistoryEfficiencyText(energyPres) ?: unavailable
    val sampledEnergy = if (energyPres.energyKwh == null) drive.historySampledEnergyKwh(metrics) else null
    val distText = drive.distance
        ?.takeIf { it.isFinite() && it >= 0.0 }
        ?.let { visualTripNumber(it) } ?: unavailable
    val durText = drive.durationMin?.takeIf { it >= 0 }?.let { "%,d".format(it) } ?: unavailable
    val speedText = drive.speedMax?.takeIf { drive.hasKnownLengthUnit && it >= 0 }
        ?.let { "%,d".format(it) } ?: unavailable

    val startSoc = drive.startBatteryLevel
    val endSoc = drive.endBatteryLevel
    val socRange = UnitFormatter.formatSocRange(startSoc, endSoc, "")

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = AppleTokens.rowHorizontal, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        // ── Top row: left (icon + route + time) and right (distance + SOC change + chevron) ─
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Surface(
                color = palette.accent.copy(alpha = 0.12f),
                shape = CircleShape,
                modifier = Modifier.size(32.dp)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = CustomIcons.SteeringWheel,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(16.dp)
                    )
                }
            }

            Spacer(modifier = Modifier.width(10.dp))

            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp)
            ) {
                RouteIndicator(
                    start = startCity,
                    end = endCity,
                    accent = palette.accent
                )
                Text(
                    text = formatEditorialDate(drive.startDate,
                        android.text.format.DateFormat.is24HourFormat(LocalContext.current)),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }

            Spacer(modifier = Modifier.width(10.dp))

            // Right side: Distance + Battery SOC change (matching Parked style)
            Column(
                horizontalAlignment = Alignment.End,
                verticalArrangement = Arrangement.spacedBy(2.dp)
            ) {
                Text(
                    text = if (distText != unavailable) "$distText ${UnitFormatter.getDistanceUnit(receiptUnits)}" else distText,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold
                )
                if (socRange.isNotBlank()) {
                    Text(
                        text = socRange,
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.accent
                    )
                }
            }

            Spacer(modifier = Modifier.width(4.dp))
            Icon(
                imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
                modifier = Modifier.size(16.dp)
            )
        }

        CompactHistoryMetricStrip(
            metrics = listOf(
                TelemetryMetricSpec(
                    icon = Icons.Default.Eco,
                    label = stringResource(R.string.efficiency),
                    value = effText,
                    tint = Color(0xFF10B981),
                    unit = DRIVE_EFFICIENCY_UNIT
                ),
                TelemetryMetricSpec(
                    icon = CustomIcons.SteeringWheel,
                    label = stringResource(R.string.distance),
                    value = distText,
                    tint = Color(0xFF0284C7),
                    unit = UnitFormatter.getDistanceUnit(receiptUnits).takeIf { distText != unavailable }
                ),
                TelemetryMetricSpec(
                    icon = Icons.Default.Timer,
                    label = stringResource(R.string.duration),
                    value = durText,
                    tint = Color(0xFFD97706),
                    unit = stringResource(R.string.visual_trip_duration_unit).takeIf { durText != unavailable }
                ),
                TelemetryMetricSpec(
                    icon = Icons.Default.Speed,
                    label = stringResource(R.string.max_speed),
                    value = speedText,
                    tint = Color(0xFF6366F1),
                    unit = UnitFormatter.getSpeedUnit(receiptUnits).takeIf { speedText != unavailable }
                )
            ),
            numberFontSize = 16.sp
        )
        if (sampledEnergy != null) {
            Text(
                text = stringResource(R.string.drive_sampled_electric_energy, visualTripNumber(sampledEnergy, 3)),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
    }
}

@Composable
private fun DriveItem(
    drive: DriveData,
    metrics: DriveHistoryMetrics?,
    units: Units?,
    palette: CarColorPalette,
    onClick: () -> Unit
) {
    DriveRowItem(drive, metrics, units, palette, onClick)
}

@Composable
private fun ParkedRowItem(
    item: DriveHistoryItem.Parked,
    palette: CarColorPalette,
    onClick: () -> Unit
) {
    val context = LocalContext.current
    val unknown = stringResource(R.string.unknown)
    val durationText = formatDuration(
        context.resources,
        item.durationMin.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
    )
    val batteryStart = item.olderDrive.endBatteryLevel
    val batteryEnd = item.newerDrive.startBatteryLevel

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp, vertical = 4.dp),
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(onClick = onClick)
                .padding(horizontal = 12.dp, vertical = 11.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Surface(
                color = MaterialTheme.colorScheme.primary.copy(alpha = 0.12f),
                shape = CircleShape,
                modifier = Modifier.size(32.dp)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Default.LocalParking,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(18.dp)
                    )
                }
            }

            Spacer(modifier = Modifier.width(12.dp))

            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp)
            ) {
                Text(
                    text = stringResource(R.string.drive_history_parked_at, formatParkedAddress(item.location, unknown)),
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    text = formatEditorialDate(item.startDate,
                        android.text.format.DateFormat.is24HourFormat(LocalContext.current)),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }

            Spacer(modifier = Modifier.width(10.dp))

            Column(
                horizontalAlignment = Alignment.End,
                verticalArrangement = Arrangement.spacedBy(2.dp)
            ) {
                Text(
                    text = durationText,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold
                )
                if (batteryStart != null && batteryEnd != null) {
                    Text(
                        text = UnitFormatter.formatSocRange(batteryStart, batteryEnd, ""),
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.accent
                    )
                }
            }

            Spacer(modifier = Modifier.width(4.dp))

            Icon(
                imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
                modifier = Modifier.size(16.dp)
            )
        }
    }
}

@Composable
private fun ParkedItem(
    item: DriveHistoryItem.Parked,
    palette: CarColorPalette,
    onClick: () -> Unit
) {
    ParkedRowItem(item, palette, onClick)
}

/**
 * Chart type enum for the swipeable pager
 */
internal enum class DrivesChartType {
    COUNT, TIME, DISTANCE, TOP_SPEED
}

/**
 * Swipeable pager containing Count, Time, and Distance charts with page indicator dots
 */
@Composable
private fun DrivesChartsPager(
    chartData: List<DriveChartData>,
    granularity: DriveChartGranularity,
    dailyChartData: List<DriveChartData>,
    units: Units?,
    palette: CarColorPalette,
    selectedDayKey: String?,
    onDaySelected: (LocalDate) -> Unit
) {
    val typeCount = DrivesChartType.entries.size
    val pageCount = if (granularity == DriveChartGranularity.DAILY) typeCount else typeCount * 2
    val pagerState = rememberPagerState(pageCount = { pageCount })
    val pagerScope = rememberCoroutineScope()
    val dailyTitles = listOf(
        stringResource(R.string.chart_drives_per_day), stringResource(R.string.chart_time_per_day),
        stringResource(R.string.chart_distance_per_day), stringResource(R.string.chart_speed_per_day)
    )
    val periodTitles = when (granularity) {
        DriveChartGranularity.DAILY -> dailyTitles
        DriveChartGranularity.WEEKLY -> listOf(
            stringResource(R.string.chart_drives_per_week), stringResource(R.string.chart_time_per_week),
            stringResource(R.string.chart_distance_per_week), stringResource(R.string.chart_speed_per_week)
        )
        DriveChartGranularity.MONTHLY -> listOf(
            stringResource(R.string.chart_drives_per_month), stringResource(R.string.chart_time_per_month),
            stringResource(R.string.chart_distance_per_month), stringResource(R.string.chart_speed_per_month)
        )
    }

    Column {
        Card(
            modifier = Modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(
                containerColor = palette.surface
            )
        ) {
            Column(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
            ) {
                HorizontalPager(
                    state = pagerState,
                    modifier = Modifier.fillMaxWidth()
                ) { page ->
                    val daily = page < typeCount
                    val chartType = DrivesChartType.entries[page % typeCount]
                    DrivesChartPage(
                        chartData = if (daily) dailyChartData else chartData,
                        granularity = if (daily) DriveChartGranularity.DAILY else granularity,
                        chartType = chartType,
                        units = units,
                        palette = palette,
                        selectedDayKey = if (daily) selectedDayKey else null,
                        onDaySelected = if (daily) onDaySelected else null
                    )
                }
            }
        }

        // Page indicator dots
        Spacer(modifier = Modifier.height(2.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.Center
        ) {
            repeat(pageCount) { index ->
                val isSelected = pagerState.currentPage == index
                val title = if (index < typeCount) dailyTitles[index] else periodTitles[index - typeCount]
                val pageDescription = "$title ${index + 1}/$pageCount"
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clickable(role = Role.Tab) { pagerScope.launch { pagerState.animateScrollToPage(index) } }
                        .semantics { contentDescription = pageDescription; selected = isSelected },
                    contentAlignment = Alignment.Center
                ) {
                    Box(Modifier.size(8.dp).clip(CircleShape).background(
                        if (isSelected) palette.accent else palette.onSurfaceVariant.copy(alpha = 0.3f)
                    ))
                }
            }
        }
    }
}

internal fun drivesChartRows(
    chartData: List<DriveChartData>,
    chartType: DrivesChartType,
    units: Units?,
    countUnit: String,
    durationUnit: String,
    unavailable: String,
    includeMissing: Boolean
): List<Pair<DriveChartData, BarChartData>> {
    val distanceUnit = if (units?.isImperial == true) "mi" else "km"
    val speedUnit = if (units?.isImperial == true) "mph" else "km/h"
    return chartData.mapNotNull { data ->
        val value = when (chartType) {
            DrivesChartType.COUNT -> data.count.toDouble()
            DrivesChartType.TIME -> data.totalDurationMin?.toDouble()
            DrivesChartType.DISTANCE -> data.totalDistance?.let { UnitFormatter.distanceKmDisplayValue(it, units) }
            DrivesChartType.TOP_SPEED -> data.maxSpeed?.let { UnitFormatter.speedKmhDisplayValue(it.toDouble(), units) }
        }
        if (value == null && !includeMissing) return@mapNotNull null
        val label = if (value == null) unavailable else when (chartType) {
            DrivesChartType.COUNT -> "${data.count} $countUnit"
            DrivesChartType.TIME -> "${value.toInt()} $durationUnit"
            DrivesChartType.DISTANCE -> "${visualTripNumber(value)} $distanceUnit"
            DrivesChartType.TOP_SPEED -> "${visualTripNumber(value, 0)} $speedUnit"
        }
        data to BarChartData(data.label, value ?: 0.0, label, hasValue = value != null)
    }
}

/**
 * Individual chart page showing Count, Time, or Distance data
 */
@Composable
internal fun DrivesChartPage(
    chartData: List<DriveChartData>,
    granularity: DriveChartGranularity,
    chartType: DrivesChartType,
    units: Units?,
    palette: CarColorPalette,
    selectedDayKey: String? = null,
    onDaySelected: ((LocalDate) -> Unit)? = null
) {
    val isImperial = units?.isImperial == true
    val distanceUnit = if (isImperial) "mi" else "km"
    val speedUnit = if (isImperial) "mph" else "km/h"
    val durationUnit = stringResource(R.string.visual_trip_duration_unit)
    val countUnit = stringResource(R.string.visual_trip_count_unit)

    val (title, icon) = when (chartType) {
        DrivesChartType.COUNT -> when (granularity) {
            DriveChartGranularity.DAILY -> stringResource(R.string.chart_drives_per_day)
            DriveChartGranularity.WEEKLY -> stringResource(R.string.chart_drives_per_week)
            DriveChartGranularity.MONTHLY -> stringResource(R.string.chart_drives_per_month)
        } to Icons.Default.DirectionsCar
        DrivesChartType.TIME -> when (granularity) {
            DriveChartGranularity.DAILY -> stringResource(R.string.chart_time_per_day)
            DriveChartGranularity.WEEKLY -> stringResource(R.string.chart_time_per_week)
            DriveChartGranularity.MONTHLY -> stringResource(R.string.chart_time_per_month)
        } to Icons.Default.Timer
        DrivesChartType.DISTANCE -> when (granularity) {
            DriveChartGranularity.DAILY -> stringResource(R.string.chart_distance_per_day)
            DriveChartGranularity.WEEKLY -> stringResource(R.string.chart_distance_per_week)
            DriveChartGranularity.MONTHLY -> stringResource(R.string.chart_distance_per_month)
        } to CustomIcons.SteeringWheel
        DrivesChartType.TOP_SPEED -> when (granularity) {
            DriveChartGranularity.DAILY -> stringResource(R.string.chart_speed_per_day)
            DriveChartGranularity.WEEKLY -> stringResource(R.string.chart_speed_per_week)
            DriveChartGranularity.MONTHLY -> stringResource(R.string.chart_speed_per_month)
        } to Icons.Default.Speed
    }

    Column {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                modifier = Modifier.size(20.dp),
                tint = palette.accent
            )
            Spacer(modifier = Modifier.width(8.dp))
            Text(
                text = title,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.Normal,
                color = palette.onSurface
            )
        }

        Spacer(modifier = Modifier.height(2.dp))

        val chartRows = drivesChartRows(chartData, chartType, units, countUnit, durationUnit,
            stringResource(R.string.not_available), includeMissing = onDaySelected != null)
        val selectedDay = selectedDayKey?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
        val selectedGlobalIndex = selectedDay?.let { day ->
            chartRows.indexOfFirst { it.first.sortKey == day.toEpochDay() }.takeIf { it >= 0 }
        }
        val pageSize = 31
        var dailyPage by remember(chartData, chartType) {
            mutableStateOf((selectedGlobalIndex ?: 0) / pageSize)
        }
        LaunchedEffect(selectedGlobalIndex, chartData) {
            if (selectedGlobalIndex != null) dailyPage = selectedGlobalIndex / pageSize
        }
        val lastDailyPage = ((chartRows.size - 1).coerceAtLeast(0)) / pageSize
        val pageStart = if (onDaySelected == null) 0 else dailyPage.coerceIn(0, lastDailyPage) * pageSize
        val visibleRows = if (onDaySelected == null) chartRows else
            chartRows.subList(pageStart, minOf(pageStart + pageSize, chartRows.size))
        val barData = visibleRows.map { it.second }
        val selectedIndex = selectedGlobalIndex?.minus(pageStart)?.takeIf { it in barData.indices }

        val valueFormatter: (Double) -> String = when (chartType) {
            DrivesChartType.COUNT -> { v -> "${v.toInt()} $countUnit" }
            DrivesChartType.TIME -> { v -> "${v.toInt()} $durationUnit" }
            DrivesChartType.DISTANCE -> { v -> "${visualTripNumber(v)} $distanceUnit" }
            DrivesChartType.TOP_SPEED -> { v -> "${v.toInt()} $speedUnit" }
        }

        // Set number of labels to display
        val labelInterval = when {
            barData.size <= 7 -> 1  // Show all for Today and last 7 days
            barData.size <= 30 -> 3 // Show 1 label every 3 bars for lsat 30 days
            else -> ((barData.size + 5) / 6).coerceAtLeast(1)
        }
        val yAxisFormatter: (Double) -> String = when (chartType) {
            DrivesChartType.TIME -> { v -> "%,d".format(v.toInt()) }
            else -> { v -> if (v >= 1000) "%.0fk".format(v / 1000) else "%.0f".format(v) }
        }

        val axisUnit = when (chartType) {
            DrivesChartType.COUNT -> countUnit
            DrivesChartType.TIME -> durationUnit
            DrivesChartType.DISTANCE -> distanceUnit
            DrivesChartType.TOP_SPEED -> speedUnit
        }
        val missingData = when (chartType) {
            DrivesChartType.TIME -> chartData.any { it.durationSampleCount < it.count }
            DrivesChartType.DISTANCE -> chartData.any { it.distanceSampleCount < it.count }
            else -> false
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(24.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = stringResource(R.string.visual_trip_chart_unit, axisUnit) +
                    if (missingData) " · ${stringResource(R.string.history_chart_partial_data)}" else "",
                style = MaterialTheme.typography.labelMedium,
                color = palette.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
        if (barData.none { it.hasValue }) {
            Text(
                text = stringResource(R.string.not_available),
                style = MaterialTheme.typography.bodyMedium,
                color = palette.onSurfaceVariant
            )
        }

        if (onDaySelected == null) {
            InteractiveBarChart(
                data = barData, modifier = Modifier.fillMaxWidth(), barColor = palette.accent,
                labelColor = palette.onSurfaceVariant, showEveryNthLabel = labelInterval,
                valueFormatter = valueFormatter, yAxisFormatter = yAxisFormatter, chartHeight = 90.dp
            )
        } else {
            if (lastDailyPage > 0) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = { dailyPage-- }, enabled = dailyPage > 0) {
                        Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, stringResource(R.string.ui_day_older))
                    }
                    Text("${barData.first().label} – ${barData.last().label}", style = MaterialTheme.typography.labelSmall)
                    IconButton(onClick = { dailyPage++ }, enabled = dailyPage < lastDailyPage) {
                        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, stringResource(R.string.ui_day_newer))
                    }
                }
            }
            val chartScroll = rememberScrollState()
            LaunchedEffect(selectedIndex, chartScroll.maxValue) {
                if (selectedIndex != null && barData.size > 1 && chartScroll.maxValue > 0) {
                    chartScroll.scrollTo((chartScroll.maxValue.toLong() * selectedIndex / barData.lastIndex).toInt())
                }
            }
            BoxWithConstraints(Modifier.fillMaxWidth()) {
                val chartWidth = maxOf(maxWidth, 32.dp * barData.size)
                Box(Modifier.fillMaxWidth().horizontalScroll(chartScroll)) {
                    InteractiveBarChart(
                        data = barData, modifier = Modifier.width(chartWidth).testTag("drives_daily_chart"),
                        barColor = palette.accent, labelColor = palette.onSurfaceVariant,
                        showEveryNthLabel = labelInterval, valueFormatter = valueFormatter,
                        yAxisFormatter = yAxisFormatter, selectedIndex = selectedIndex, chartHeight = 90.dp,
                        onBarSelected = { index -> onDaySelected(LocalDate.ofEpochDay(visibleRows[index].first.sortKey)) }
                    )
                }
            }
        }
    }
}

/** Display-only precision: a nonzero observation must not look like a true zero. */
internal fun driveHistoryEfficiencyText(energy: DriveDetailEnergyPresentation): String? =
    energy.efficiencyWhKm?.takeIf { energy.energyKwh?.isFinite() == true && it.isFinite() }?.let {
        val value = visualTripNumber(it / 10.0)
        if (energy.isEstimated) "≈$value" else value
    }

internal const val DRIVE_EFFICIENCY_UNIT = "kWh/100 km"

internal fun visualTripNumber(value: Double, decimals: Int = 1): String {
    return com.matelink.ui.components.formatTelemetryNumber(value, decimals)
}
