package com.matelink.ui.components

import android.animation.ValueAnimator
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.matelink.R
import com.matelink.ui.theme.LocalAppearance

/**
 * Seven calendar days in a bounded diagonal fan. The fan is presentation only:
 * the selected day keeps its real items, empty days stay explicit, and every
 * exposed card edge is tappable for accessibility as well as pointer input.
 */
@Composable
fun <T> VerticalDayStack(
    groups: List<HistoryDateGroup<T>>, scopeKey: String, modifier: Modifier = Modifier,
    selectedDateKey: String? = null,
    onSelectedDateKeyChange: ((String) -> Unit)? = null,
    content: @Composable (HistoryDateGroup<T>) -> Unit
) {
    if (groups.isEmpty()) return
    var selectedKey by rememberSaveable(scopeKey) { mutableStateOf<String?>(null) }
    val activeKey = if (onSelectedDateKeyChange == null) selectedKey else selectedDateKey
    val index = groups.indexOfFirst { it.dateKey == activeKey }.takeIf { it >= 0 }
        ?: groups.indexOfFirst { it.items.isNotEmpty() }.takeIf { it >= 0 } ?: 0
    val current = groups[index]
    LaunchedEffect(scopeKey, groups.map { it.dateKey }) {
        if (onSelectedDateKeyChange == null && selectedKey != null && groups.none { it.dateKey == selectedKey }) selectedKey = null
    }
    val reduce = LocalAppearance.current.reducedMotion || !ValueAnimator.areAnimatorsEnabled()
    val reveal = remember { Animatable(0f) }
    val threshold = with(LocalDensity.current) { 48.dp.toPx() }
    val travel = with(LocalDensity.current) { 28.dp.toPx() }
    var drag by remember { mutableFloatStateOf(0f) }
    var direction by remember { mutableIntStateOf(1) }
    LaunchedEffect(scopeKey) { drag = 0f }
    fun select(target: Int) {
        val bounded = target.coerceIn(0, groups.lastIndex)
        if (bounded != index) {
            direction = if (bounded > index) -1 else 1
            if (onSelectedDateKeyChange == null) selectedKey = groups[bounded].dateKey
            else onSelectedDateKeyChange(groups[bounded].dateKey)
        }
    }
    fun toggle(target: Int) { select(if (onSelectedDateKeyChange == null && target == index) 0 else target) }
    LaunchedEffect(current.dateKey, reduce) {
        reveal.snapTo(if (reduce) 0f else direction * travel)
        if (!reduce) reveal.animateTo(0f, tween(260))
    }
    val newer = stringResource(R.string.ui_day_newer)
    val older = stringResource(R.string.ui_day_older)
    val swipeHint = stringResource(R.string.ui_day_swipe_horizontal)
    val pageStart = (index / 7) * 7
    val pageEnd = minOf(pageStart + 7, groups.size)
    val page = (pageStart until pageEnd).map { groups[it] }
    val slotCount = 7
    val shape = RoundedCornerShape(16.dp)
    val weekdayFormatter = java.time.format.DateTimeFormatter.ofPattern("EEE", java.util.Locale.getDefault())

    Column(modifier.fillMaxWidth().testTag("vertical_day_stack")) {
        BoxWithConstraints(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 72.dp)
                .testTag("day_stack_gesture")
                .pointerInput(scopeKey, current.dateKey, pageStart, page.size) {
                    detectTapGestures { position ->
                        val pageIndex = (position.x / (size.width.toFloat() / slotCount)).toInt()
                        if (pageIndex in page.indices) toggle(pageStart + pageIndex)
                    }
                }
                .pointerInput(scopeKey, current.dateKey, groups.map { it.dateKey }) {
                    detectHorizontalDragGestures(
                        onDragStart = { drag = 0f },
                        onDragCancel = { drag = 0f },
                        onHorizontalDrag = { change, amount -> change.consume(); drag += amount },
                        onDragEnd = {
                            select(dayStackTarget(index, groups.size, drag, threshold))
                            drag = 0f
                        }
                    )
                }
                .semantics {
                    contentDescription = swipeHint
                    customActions = listOf(
                        CustomAccessibilityAction(newer) { if (index < groups.lastIndex) { select(index + 1); true } else false },
                        CustomAccessibilityAction(older) { if (index > 0) { select(index - 1); true } else false }
                    )
                }
        ) {
            val measurer = rememberTextMeasurer()
            val density = LocalDensity.current
            val textWidth = maxWidth / slotCount - 6.dp
            val titleStyle = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp, lineHeight = 12.sp)
            val numberStyle = MaterialTheme.typography.labelMedium.copy(
                fontSize = 14.sp, lineHeight = 16.sp, fontWeight = FontWeight.Bold)
            val countStyle = MaterialTheme.typography.labelSmall.copy(fontSize = 9.sp, lineHeight = 11.sp)
            fun fits(value: String, style: TextStyle): Boolean = with(density) {
                measurer.measure(value, style, maxLines = 1, softWrap = false).size.width.toDp() <= textWidth
            }
            fun fittedStyle(value: String, style: TextStyle): TextStyle {
                val measured = with(density) {
                    measurer.measure(value, style, maxLines = 1, softWrap = false).size.width.toDp()
                }
                if (measured <= textWidth || measured <= 0.dp) return style
                val scale = (textWidth / measured).coerceIn(.1f, 1f)
                return style.copy(fontSize = style.fontSize * scale, lineHeight = style.lineHeight * scale)
            }
            Row(Modifier.fillMaxWidth().heightIn(min = 72.dp)) {
                page.forEachIndexed { pageIndex, group ->
                    val target = pageStart + pageIndex
                    val isSelected = target == index
                    val date = group.date
                    val title = when {
                        date == null -> stringResource(R.string.ui_day_unknown)
                        date == java.time.LocalDate.now() -> stringResource(R.string.ui_day_today)
                        date == java.time.LocalDate.now().minusDays(1) -> stringResource(R.string.ui_day_yesterday)
                        date == java.time.LocalDate.now().minusDays(2) -> stringResource(R.string.ui_day_before_yesterday)
                        else -> date.format(weekdayFormatter)
                    }
                    val countText = if (group.items.isEmpty()) stringResource(R.string.ui_day_no_activity_short)
                        else stringResource(R.string.ui_day_items_count, group.items.size)
                    val spokenCount = if (group.items.isEmpty()) stringResource(R.string.ui_day_no_returned_records)
                        else countText
                    val description = "${date?.toString() ?: title} · $spokenCount"
                    val weekday = date?.format(weekdayFormatter)
                    val narrowWeekday = date?.dayOfWeek?.getDisplayName(
                        java.time.format.TextStyle.NARROW, java.util.Locale.getDefault())
                    val shownTitle = listOfNotNull(title, weekday, narrowWeekday, "—")
                        .firstOrNull { fits(it, titleStyle) } ?: "—"
                    val shownCount = if (fits(countText, countStyle)) countText
                        else if (group.items.isEmpty()) "—" else group.items.size.toString()
                    val shownNumber = date?.dayOfMonth?.toString() ?: "—"
                    Box(Modifier.weight(1f).heightIn(min = 72.dp).clipToBounds().testTag("day_stack_rear_$target")
                        .semantics(mergeDescendants = true) {
                            contentDescription = description
                            this.selected = isSelected
                            role = Role.Button
                            onClick { toggle(target); true }
                        }, contentAlignment = Alignment.Center) {
                        val color = if (isSelected) MaterialTheme.colorScheme.onPrimaryContainer
                            else MaterialTheme.colorScheme.onSurface
                        val stagger = (pageIndex % 3).dp
                        Surface(
                            modifier = Modifier.matchParentSize().padding(
                                start = .5.dp, end = .5.dp, top = stagger, bottom = 2.dp - stagger)
                                .testTag("day_stack_background_$target"),
                            shape = RoundedCornerShape(10.dp),
                            color = if (isSelected) MaterialTheme.colorScheme.primaryContainer
                                else MaterialTheme.colorScheme.surfaceContainer,
                            border = BorderStroke(if (isSelected) 1.5.dp else .5.dp,
                                if (isSelected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant),
                            shadowElevation = if (isSelected) 3.dp else 1.dp
                        ) {}
                        Column(Modifier.fillMaxWidth().clipToBounds().padding(horizontal = 2.dp, vertical = 4.dp),
                            horizontalAlignment = Alignment.CenterHorizontally) {
                            Text(shownTitle, Modifier.fillMaxWidth().testTag("day_stack_title_$target"),
                                style = titleStyle, textAlign = TextAlign.Center,
                                color = color, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                            Text(shownNumber, fontWeight = FontWeight.Bold,
                                modifier = Modifier.fillMaxWidth().testTag("day_stack_number_$target"),
                                style = fittedStyle(shownNumber, numberStyle), textAlign = TextAlign.Center,
                                color = color, maxLines = 1)
                            Text(shownCount, Modifier.fillMaxWidth().testTag("day_stack_count_$target"),
                                style = fittedStyle(shownCount, countStyle), textAlign = TextAlign.Center,
                                color = color, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
                repeat(slotCount - page.size) { Spacer(Modifier.weight(1f)) }
            }
        }

        Surface(
            modifier = Modifier
                .fillMaxWidth()
                .graphicsLayer {
                    translationX = reveal.value + if (reduce) 0f else (drag * .08f).coerceIn(-8f, 8f)
                },
            color = MaterialTheme.colorScheme.surface,
            shape = shape,
            border = BorderStroke(.5.dp, MaterialTheme.colorScheme.outlineVariant)
        ) {
            Column {
                Row(
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        dayStackDateLabel(current.date),
                        modifier = Modifier.weight(1f).testTag("day_stack_active_date")
                            .semantics { liveRegion = LiveRegionMode.Polite },
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold
                    )
                    IconButton(
                        onClick = { select(index - 1) },
                        enabled = index > 0,
                        modifier = Modifier.testTag("day_stack_newer")
                    ) { Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, newer) }
                    IconButton(
                        onClick = { select(index + 1) },
                        enabled = index < groups.lastIndex,
                        modifier = Modifier.testTag("day_stack_older")
                    ) { Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, older) }
                }
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                key(scopeKey, current.dateKey) {
                    if (current.items.isEmpty()) {
                        Text(
                            stringResource(R.string.ui_day_no_returned_records),
                            Modifier.padding(20.dp),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    } else content(current)
                }
                if (index != 0) {
                    TextButton(onClick = { select(0) }, modifier = Modifier.fillMaxWidth().testTag("day_stack_close")) {
                        Text(stringResource(R.string.ui_day_collapse, dayStackDateLabel(groups[0].date)))
                    }
                }
            }
        }
    }
}

@Composable
private fun dayStackDateLabel(date: java.time.LocalDate?): String {
    if (date == null) return stringResource(R.string.ui_day_unknown)
    val today = java.time.LocalDate.now()
    val relative = when (date) {
        today -> stringResource(R.string.ui_day_today)
        today.minusDays(1) -> stringResource(R.string.ui_day_yesterday)
        today.minusDays(2) -> stringResource(R.string.ui_day_before_yesterday)
        else -> ""
    }
    return listOf(relative, date.toString()).filter { it.isNotBlank() }.joinToString(" · ")
}
