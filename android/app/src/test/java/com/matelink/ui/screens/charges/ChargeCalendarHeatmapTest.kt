package com.matelink.ui.screens.charges

import com.matelink.data.api.models.ChargeData
import com.matelink.data.api.models.EnergyContract
import com.matelink.data.api.models.EnergyMetric
import java.time.Instant
import java.time.LocalDate
import java.time.YearMonth
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChargeCalendarHeatmapTest {
    private val zone = ZoneId.of("Asia/Shanghai")

    private fun charge(id: Int, start: String, energy: Double?) = ChargeData(
        chargeId = id, startDate = start,
        endDate = Instant.parse(start).plusSeconds(3600).toString(),
        chargeEnergyAdded = energy, source = "teslamate_archive", qualityState = "observed"
    )

    @Test fun monthGridUsesSevenMondayFirstColumnsIncludingLeapDay() {
        val weeks = chargeCalendarWeeks(YearMonth.of(2024, 2))
        assertTrue(weeks.all { it.size == 7 })
        assertEquals(listOf(null, null, null, LocalDate.of(2024, 2, 1)), weeks.first().take(4))
        assertEquals(LocalDate.of(2024, 2, 29), weeks.flatten().filterNotNull().last())
        assertEquals(29, weeks.flatten().filterNotNull().size)
    }

    @Test fun groupsByLocalStartDayAndDistinguishesZeroUnknownAndNoRecords() {
        val records = listOf(
            charge(1, "2026-02-28T16:30:00Z", 0.0),
            charge(2, "2026-03-01T16:30:00Z", null),
            charge(3, "2026-03-02T16:30:00Z", 12.5),
            charge(4, "2026-03-02T17:00:00Z", null),
            ChargeData(chargeId = 5, startDate = null, chargeEnergyAdded = 8.0),
            charge(6, "2026-03-03T16:30:00Z", 99.0).copy(qualityState = "incomplete")
        )
        val days = chargeCalendarDays(records, zone)
        assertEquals(ChargeCalendarDay(0.0, false, 1), days[LocalDate.of(2026, 3, 1)])
        assertEquals(ChargeCalendarDay(null, true, 1), days[LocalDate.of(2026, 3, 2)])
        assertEquals(ChargeCalendarDay(12.5, true, 2), days[LocalDate.of(2026, 3, 3)])
        assertEquals(ChargeCalendarDay(null, true, 1), days[LocalDate.of(2026, 3, 4)])
        assertNull(days[LocalDate.of(2026, 3, 5)])
        assertEquals(listOf(1), chargesOnCalendarDay(records, LocalDate.of(2026, 3, 1), zone).map { it.chargeId })
        assertEquals(records, chargesOnCalendarDay(records, null, zone))
        assertEquals(listOf(1), chargesOnCalendarDay(records, LocalDate.of(2026, 2, 28), ZoneId.of("UTC")).map { it.chargeId })
    }

    @Test fun partialCounterIsMarkedEvenWhenEverySessionHasAValue() {
        val start = "2026-03-03T00:00:00Z"
        val end = "2026-03-03T01:00:00Z"
        val partial = ChargeData(chargeId = 1, startDate = start, endDate = end,
            source = "telemetry_mqtt", qualityState = "incomplete",
            qualityReason = "partial_or_missing_charge_counter",
            energyContract = EnergyContract(batteryInput = EnergyMetric(
                method = "session_counter_delta", measurementPoint = "battery_input",
                source = "telemetry_mqtt", sourceField = "DCChargingEnergyIn", quality = "unknown",
                reason = "partial_counter_window", startDate = start, endDate = end,
                observedStartAt = "2026-03-03T00:05:00Z", observedEndAt = "2026-03-03T00:55:00Z",
                timeBasis = "collector_received_at", coverageKind = "endpoints",
                coverageRatio = 5.0 / 6.0, coveredEnergyKwh = 10.0)))
        val day = chargeCalendarDays(listOf(partial), zone).getValue(LocalDate.of(2026, 3, 3))
        assertEquals(10.0, day.energyKwh!!, 0.0)
        assertTrue(day.partial)
        assertFalse(chargeCalendarDays(listOf(charge(2, start, 10.0)), zone)
            .getValue(LocalDate.of(2026, 3, 3)).partial)
    }
}
