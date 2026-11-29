package com.matelink.ui.screens.charges

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CalendarMonth
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SelectableDates
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.matelink.R
import com.matelink.data.api.models.ChargeData
import com.matelink.ui.components.chargeEnergyShade
import com.matelink.ui.components.formatTelemetryNumber
import com.matelink.ui.theme.CarColorPalette
import com.matelink.util.parseIsoInstant
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.Instant
import java.time.YearMonth
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import java.util.Locale

internal data class ChargeCalendarDay(val energyKwh: Double?, val partial: Boolean, val count: Int)

internal fun chargeCalendarDays(charges: List<ChargeData>, zone: ZoneId): Map<LocalDate, ChargeCalendarDay> =
    charges.mapNotNull { charge ->
        parseIsoInstant(charge.startDate)?.atZone(zone)?.toLocalDate()?.let { it to charge }
    }.groupBy({ it.first }, { it.second }).mapValues { (_, sessions) ->
        val values = sessions.mapNotNull { charge ->
            if (chargeEligibleForSummary(charge)) chargeDisplayEnergy(charge) else null
        }
        val sum = values.takeIf { it.isNotEmpty() }?.sum()?.takeIf { it.isFinite() }
        ChargeCalendarDay(sum, values.size != sessions.size || sessions.any {
            it.batteryInputKwh == null && it.partialBatteryInputKwh != null
        }, sessions.size)
    }

internal fun chargesOnCalendarDay(charges: List<ChargeData>, day: LocalDate?, zone: ZoneId): List<ChargeData> =
    if (day == null) charges else charges.filter {
        parseIsoInstant(it.startDate)?.atZone(zone)?.toLocalDate() == day
    }

internal fun chargeCalendarWeeks(month: YearMonth): List<List<LocalDate?>> {
    val first = month.atDay(1)
    val slots = MutableList<LocalDate?>(first.dayOfWeek.value - 1) { null }
    slots.addAll((1..month.lengthOfMonth()).map { month.atDay(it) })
    while (slots.size % 7 != 0) slots.add(null)
    return slots.chunked(7)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChargeCalendarHeatmap(
    charges: List<ChargeData>,
    startDate: LocalDate?,
    endDate: LocalDate?,
    selectedDay: LocalDate?,
    onSelectDay: (LocalDate?) -> Unit,
    palette: CarColorPalette,
    modifier: Modifier = Modifier
) {
    val zone = ZoneId.systemDefault()
    val days = remember(charges, zone) { chargeCalendarDays(charges, zone) }
    val today = LocalDate.now(zone)
    val last = endDate ?: maxOf(today, days.keys.maxOrNull() ?: today)
    val first = minOf(startDate ?: days.keys.minOrNull() ?: last, last)
    val firstMonth = YearMonth.from(first)
    val lastMonth = YearMonth.from(last)
    var month by remember(startDate, endDate) {
        mutableStateOf(selectedDay?.let(YearMonth::from) ?: lastMonth)
    }
    val shownMonth = month.coerceIn(firstMonth, lastMonth)
    val locale = Locale.getDefault()
    val lightGreen = Color(0xFFE7F4E9)
    val darkGreen = Color(0xFF16A34A)
    val previousLabel = stringResource(R.string.charge_calendar_previous_month)
    val nextLabel = stringResource(R.string.charge_calendar_next_month)
    val pickerLabel = stringResource(R.string.history_choose_date)
    val clearLabel = stringResource(R.string.charge_calendar_clear_day)
    val weeks = remember(shownMonth) { chargeCalendarWeeks(shownMonth) }
    var showPicker by remember { mutableStateOf(false) }

    Card(modifier = modifier.fillMaxWidth().testTag("charge_calendar"),
        colors = CardDefaults.cardColors(containerColor = palette.surface)) {
        Column(Modifier.padding(horizontal = 8.dp, vertical = 4.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { month = shownMonth.minusMonths(1) }, enabled = shownMonth > firstMonth,
                    modifier = Modifier.semantics { contentDescription = previousLabel }) {
                    Text("‹", style = MaterialTheme.typography.titleLarge)
                }
                Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(stringResource(R.string.chart_energy_per_day),
                        style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp, lineHeight = 12.sp),
                        color = palette.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(shownMonth.format(DateTimeFormatter.ofPattern("LLLL yyyy", locale)),
                        textAlign = TextAlign.Center, style = MaterialTheme.typography.labelSmall,
                        color = palette.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                IconButton(onClick = { month = shownMonth.plusMonths(1) }, enabled = shownMonth < lastMonth,
                    modifier = Modifier.semantics { contentDescription = nextLabel }) {
                    Text("›", style = MaterialTheme.typography.titleLarge)
                }
                IconButton(onClick = { showPicker = true }, modifier = Modifier.testTag("charge_calendar_picker")) {
                    Icon(Icons.Default.CalendarMonth, contentDescription = pickerLabel)
                }
                if (selectedDay != null) {
                    IconButton(onClick = { onSelectDay(null) }, modifier = Modifier.testTag("charge_calendar_clear")) {
                        Icon(Icons.Default.Clear, contentDescription = clearLabel)
                    }
                }
            }
            Row(Modifier.fillMaxWidth().heightIn(min = 16.dp)) {
                DayOfWeek.entries.forEach { day ->
                    Text(day.getDisplayName(TextStyle.NARROW, locale), modifier = Modifier.weight(1f),
                        textAlign = TextAlign.Center, style = MaterialTheme.typography.labelSmall.copy(
                            fontSize = 10.sp, lineHeight = 12.sp), color = palette.onSurfaceVariant)
                }
            }
            Column(Modifier.fillMaxWidth().testTag("charge_calendar_grid")
                .pointerInput(weeks, first, last, onSelectDay) {
                    detectTapGestures { position ->
                        val row = (position.y / (size.height.toFloat() / weeks.size)).toInt()
                        val column = (position.x / (size.width.toFloat() / 7f)).toInt()
                        weeks.getOrNull(row)?.getOrNull(column)?.let { date ->
                            if (!date.isBefore(first) && !date.isAfter(last)) onSelectDay(date)
                        }
                    }
                }) {
                weeks.forEach { week ->
                    Row(Modifier.fillMaxWidth()) {
                        week.forEach { date ->
                            if (date == null) {
                                Spacer(Modifier.weight(1f).height(16.dp))
                            } else {
                                val inRange = !date.isBefore(first) && !date.isAfter(last)
                                val data = days[date]
                                val number = data?.energyKwh?.let { formatTelemetryNumber(it, 1) }
                                val status = when {
                                    data == null -> stringResource(R.string.charge_calendar_no_records)
                                    number == null -> stringResource(R.string.charge_calendar_energy_unknown)
                                    data.partial -> stringResource(R.string.charge_calendar_energy_partial, number)
                                    else -> stringResource(R.string.charge_calendar_energy_known, number)
                                }
                                val count = stringResource(R.string.format_charges_count, data?.count ?: 0)
                                val description = "$date · $status · $count"
                                val background = if (data?.energyKwh == null) MaterialTheme.colorScheme.surfaceVariant
                                    else lerp(lightGreen, darkGreen, chargeEnergyShade(data.energyKwh))
                                Box(Modifier.weight(1f).heightIn(min = 16.dp)
                                    .padding(horizontal = 1.dp)
                                    .clip(RoundedCornerShape(3.dp))
                                    .background(if (inRange) background else Color.Transparent)
                                    .border(if (date == selectedDay) 1.dp else 0.dp,
                                        if (date == selectedDay) darkGreen else Color.Transparent, RoundedCornerShape(3.dp))
                                    .testTag("charge_calendar_$date")
                                    .semantics(mergeDescendants = true) {
                                        contentDescription = description
                                        selected = date == selectedDay
                                        role = Role.Button
                                        if (inRange) onClick { onSelectDay(date); true } else disabled()
                                    }, contentAlignment = Alignment.Center) {
                                    val textColor = if (!inRange) palette.onSurfaceVariant.copy(alpha = .45f)
                                        else if (data?.energyKwh == null) palette.onSurfaceVariant else Color(0xFF12361D)
                                    Text(date.dayOfMonth.toString(), style = MaterialTheme.typography.labelSmall.copy(
                                        fontSize = 10.sp, lineHeight = 12.sp), color = textColor, maxLines = 1)
                                }
                            }
                        }
                    }
                }
            }
            if (selectedDay != null) {
                val data = days[selectedDay]
                val number = data?.energyKwh?.let { formatTelemetryNumber(it, 1) }
                val status = when {
                    data == null -> stringResource(R.string.charge_calendar_no_records)
                    number == null -> stringResource(R.string.charge_calendar_energy_unknown)
                    data.partial -> stringResource(R.string.charge_calendar_energy_partial, number)
                    else -> stringResource(R.string.charge_calendar_energy_known, number)
                }
                val count = stringResource(R.string.format_charges_count, data?.count ?: 0)
                Text("$selectedDay · $status · $count", modifier = Modifier.testTag("charge_calendar_selection"),
                    style = MaterialTheme.typography.labelSmall, color = palette.onSurfaceVariant,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
            } else {
                Row(Modifier.fillMaxWidth().heightIn(min = 16.dp), horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically) {
                    Text("0", style = MaterialTheme.typography.labelSmall, color = palette.onSurfaceVariant)
                    listOf(0f, .33f, .67f, 1f).forEach { level ->
                        Spacer(Modifier.padding(start = 3.dp).size(9.dp)
                            .background(lerp(lightGreen, darkGreen, level), RoundedCornerShape(2.dp)))
                    }
                    Text(" 60+ kWh", style = MaterialTheme.typography.labelSmall, color = palette.onSurfaceVariant)
                }
            }
        }
    }

    if (showPicker) {
        val selectable = remember(first, last) {
            object : SelectableDates {
                override fun isSelectableDate(utcTimeMillis: Long): Boolean {
                    val date = Instant.ofEpochMilli(utcTimeMillis).atZone(ZoneOffset.UTC).toLocalDate()
                    return !date.isBefore(first) && !date.isAfter(last)
                }
            }
        }
        val pickerState = rememberDatePickerState(
            initialSelectedDateMillis = selectedDay?.takeIf { !it.isBefore(first) && !it.isAfter(last) }
                ?.atStartOfDay(ZoneOffset.UTC)?.toInstant()?.toEpochMilli(),
            initialDisplayedMonthMillis = shownMonth.atDay(1).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(),
            yearRange = first.year..last.year,
            selectableDates = selectable
        )
        DatePickerDialog(onDismissRequest = { showPicker = false }, confirmButton = {
            TextButton(onClick = {
                pickerState.selectedDateMillis?.let { millis ->
                    val date = Instant.ofEpochMilli(millis).atZone(ZoneOffset.UTC).toLocalDate()
                    month = YearMonth.from(date)
                    onSelectDay(date)
                    showPicker = false
                }
            }, enabled = pickerState.selectedDateMillis != null) { Text(stringResource(android.R.string.ok)) }
        }, dismissButton = {
            TextButton(onClick = { showPicker = false }) { Text(stringResource(android.R.string.cancel)) }
        }) {
            DatePicker(state = pickerState, title = { Text(pickerLabel, Modifier.padding(start = 24.dp, top = 16.dp)) })
        }
    }
}
