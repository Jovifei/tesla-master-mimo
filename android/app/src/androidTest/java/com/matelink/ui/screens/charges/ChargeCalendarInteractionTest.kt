package com.matelink.ui.screens.charges

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.getValue
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.DatePickerDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.click
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Density
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.matelink.R
import com.matelink.data.api.models.ChargeBatteryDetails
import com.matelink.data.api.models.ChargeData
import com.matelink.domain.analytics.ChargeCostSource
import com.matelink.domain.analytics.EffectiveChargeCost
import com.matelink.ui.components.formatTelemetryNumber
import com.matelink.ui.theme.MateLinkTheme
import com.matelink.ui.theme.telemetryPalette
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ChargeCalendarInteractionTest {
    @get:Rule val compose = createComposeRule()

    @OptIn(ExperimentalMaterial3Api::class)
    @Test fun dayFiltersOnlyListAndKeepsDetailAndCancelActionsSeparate() {
        val zone = ZoneId.systemDefault()
        fun charge(id: Int, day: Int, address: String, energy: Double) = ChargeData(
            chargeId = id, startDate = LocalDate.of(2026, 11, day).atTime(10, 0).atZone(zone).toInstant().toString(),
            endDate = LocalDate.of(2026, 11, day).atTime(11, 0).atZone(zone).toInstant().toString(),
            address = address, chargeEnergyAdded = energy, source = "teslamate_archive", qualityState = "observed",
            batteryDetails = ChargeBatteryDetails(startBatteryLevel = 20, endBatteryLevel = 80)
        )
        val first = charge(1, 2, "Fixture A", 4.0)
        val second = charge(2, 3, "Fixture B", 6.0)
        var selected: LocalDate? = null
        var detail: Int? = null
        var writes = 0
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        compose.setContent {
            var day by rememberChargeCalendarDay(1, DateFilter.LAST_30_DAYS, null, null)
            var priceTarget by remember { mutableStateOf<ChargeData?>(null) }
            MateLinkTheme {
                Box(Modifier.width(320.dp)) {
                    ChargesContent(
                        historySyncWarning = null, readError = null, localArchiveLinkPending = false,
                        charges = listOf(second, first), dcChargeIds = emptySet(), processedChargeIds = emptySet(),
                        summary = ChargesSummary(totalCharges = 2, totalEnergyAdded = 10.0, energyCoverage = 2),
                        currencySymbol = "¥", selectedDateFilter = DateFilter.LAST_30_DAYS,
                        selectedChargeTypeFilter = ChargeTypeFilter.ALL, selectedCostFilter = CostFilter.ALL,
                        freeSupercharging = false,
                        effectiveCosts = mapOf(1 to EffectiveChargeCost(3.0, ChargeCostSource.MANUAL)),
                        pendingLegacyAmounts = emptyMap(), pendingBoundAmounts = emptyMap(),
                        otherCurrencyAmounts = emptyMap(), referenceEnergyKwh = emptyMap(), referenceEstimates = emptyMap(),
                        customStartDate = null, customEndDate = null,
                        rangeStartDate = LocalDate.of(2026, 11, 1), rangeEndDate = LocalDate.of(2026, 11, 30),
                        selectedDay = day, onSelectDay = { day = it; selected = it },
                        availableLocations = emptyList(), locationLabels = emptyMap(), selectedLocations = emptySet(),
                        onLocationFilterToggled = {}, onLocationFilterCleared = {},
                        initialScrollPosition = 0, initialScrollOffset = 0, palette = telemetryPalette(),
                        isFilterLoading = false, onDateFilterSelected = {}, onCustomRangeSelected = { _, _ -> },
                        onClearFilters = {}, onChargeTypeFilterSelected = {}, onCostFilterSelected = {},
                        onEditCost = { priceTarget = it }, onChargeClick = { id, _, _ -> detail = id }
                    )
                }
                priceTarget?.let {
                    ChargePriceDialog(currentTotal = 3.0, currencySymbol = "¥", onDismiss = { priceTarget = null },
                        onSave = { writes++; priceTarget = null }, onClear = { writes++; priceTarget = null })
                }
            }
        }
        val cell = compose.onNodeWithTag("charge_calendar_2026-11-02")
        cell.performScrollTo()
        val bounds = cell.getUnclippedBoundsInRoot()
        assertTrue(bounds.bottom - bounds.top in 16.dp..24.dp)
        val nextBounds = compose.onNodeWithTag("charge_calendar_2026-11-03").getUnclippedBoundsInRoot()
        assertTrue(bounds.right <= nextBounds.left)
        val picker = compose.onNodeWithTag("charge_calendar_picker")
        val pickerBounds = picker.getUnclippedBoundsInRoot()
        assertTrue(pickerBounds.right - pickerBounds.left >= 48.dp && pickerBounds.bottom - pickerBounds.top >= 48.dp)
        cell.assertContentDescriptionEquals("2026-11-02 · " + context.getString(
            R.string.charge_calendar_energy_known, formatTelemetryNumber(4.0, 1)) + " · " +
            context.getString(R.string.format_charges_count, 1))
        cell.performClick().assertIsSelected()
        compose.runOnIdle { assertEquals(LocalDate.of(2026, 11, 2), selected) }
        cell.performClick().assertIsSelected()
        compose.runOnIdle { assertEquals(LocalDate.of(2026, 11, 2), selected) }
        compose.onNodeWithTag("charge_calendar_selection").assertTextContains(
            context.getString(R.string.format_charges_count, 1), substring = true)
        compose.onNodeWithTag("charge_calendar_selection").assertTextContains(
            context.getString(R.string.charge_calendar_energy_known, formatTelemetryNumber(4.0, 1)), substring = true)
        val grid = compose.onNodeWithTag("charge_calendar_grid")
        grid.performScrollTo().performTouchInput { click(Offset(width * 1.5f / 7f, height * 1.5f / 6f)) }
        compose.runOnIdle { assertEquals(LocalDate.of(2026, 11, 3), selected) }
        grid.performTouchInput { click(Offset(width * .5f / 7f, height * 2.5f / 6f)) }
        compose.runOnIdle { assertEquals(LocalDate.of(2026, 11, 9), selected) }
        grid.performTouchInput { click(Offset(width * .5f / 7f, height * 1.5f / 6f)) }
        compose.runOnIdle { assertEquals(LocalDate.of(2026, 11, 2), selected) }
        picker.performScrollTo().performClick()
        val thirdMillis = LocalDate.of(2026, 11, 3).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
        val thirdDescription = requireNotNull(DatePickerDefaults.dateFormatter().formatDate(thirdMillis, Locale.getDefault(), true))
        compose.onNode(hasText(thirdDescription, substring = true) and hasAnyAncestor(isDialog())).performClick()
        compose.onNodeWithText(context.getString(android.R.string.ok)).performClick()
        compose.runOnIdle { assertEquals(LocalDate.of(2026, 11, 3), selected) }
        cell.performScrollTo().performClick()
        compose.onNodeWithTag("charge_calendar_2026-11-08").performScrollTo()
            .assertContentDescriptionEquals("2026-11-08 · " + context.getString(R.string.charge_calendar_no_records) +
                " · " + context.getString(R.string.format_charges_count, 0))
        compose.onNodeWithTag("charges_history").performScrollToIndex(0)
        compose.onNodeWithText("10.0", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("charges_history").performScrollToIndex(4)
        compose.onNodeWithText("Fixture A", useUnmergedTree = true).assertExists()
        compose.onNodeWithText("Fixture B", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithText("20% → 80%").performClick()
        compose.runOnIdle { assertEquals(1, detail); assertEquals(0, writes) }
        compose.onNodeWithText("¥3.00").performClick()
        val priceInput = compose.onNode(hasSetTextAction())
        priceInput.performTextClearance()
        priceInput.performTextInput("99")
        compose.onNodeWithText(context.getString(R.string.cancel)).performClick()
        compose.runOnIdle { assertEquals(0, writes); assertEquals(1, detail) }
        compose.onNodeWithText(context.getString(R.string.charge_total_dialog_title)).assertDoesNotExist()
        compose.onNodeWithTag("charges_history").performScrollToIndex(1)
        compose.onNodeWithTag("charge_calendar_2026-11-03").performScrollTo().performClick().assertIsSelected()
        compose.runOnIdle { assertEquals(LocalDate.of(2026, 11, 3), selected) }
        compose.onNodeWithTag("charges_history").performScrollToIndex(4)
        compose.onNodeWithText("Fixture B", useUnmergedTree = true).assertExists()
        compose.onNodeWithText("Fixture A", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithTag("charges_history").performScrollToIndex(1)
        compose.onNodeWithTag("charge_calendar_clear").performScrollTo().performClick()
        compose.runOnIdle { assertNull(selected) }
        compose.onNodeWithTag("charges_history").performScrollToIndex(0)
        compose.onNodeWithText("10.0", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("charges_history").performScrollToIndex(4)
        compose.onNodeWithText("Fixture B", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("charges_history").performScrollToIndex(6)
        compose.onNodeWithText("Fixture A", useUnmergedTree = true).assertExists()
    }

    @Test fun selectedDayRestoresAfterNavigationStateAndResetsForAnotherVehicle() {
        val restoration = StateRestorationTester(compose)
        var carId by mutableStateOf(1)
        restoration.setContent {
            var day by rememberChargeCalendarDay(carId, DateFilter.LAST_30_DAYS, null, null)
            Column {
                Text(day?.toString() ?: "No selected day")
                Button(onClick = { day = LocalDate.of(2026, 11, 25) }) { Text("Select day") }
                Button(onClick = { day = null }) { Text("Clear day") }
            }
        }
        compose.onNodeWithText("Select day").performClick()
        restoration.emulateSavedInstanceStateRestore()
        compose.onNodeWithText("2026-11-25").assertExists()
        compose.runOnIdle { carId = 2 }
        compose.onNodeWithText("No selected day").assertExists()
        compose.onNodeWithText("Select day").performClick()
        compose.onNodeWithText("Clear day").performClick()
        restoration.emulateSavedInstanceStateRestore()
        compose.onNodeWithText("No selected day").assertExists()
    }

    @Test fun savedDayCannotRestoreIntoAnotherScope() {
        val restoration = StateRestorationTester(compose)
        // Deliberately not Compose state: the old scope is saved before the new one is composed.
        var car = 1
        restoration.setContent {
            var day by rememberChargeCalendarDay(car, DateFilter.LAST_30_DAYS, null, null)
            Column {
                Text(day?.toString() ?: "No selected day")
                Button(onClick = { day = LocalDate.of(2026, 11, 25) }) { Text("Select day") }
            }
        }
        compose.onNodeWithText("Select day").performClick()
        car = 2
        restoration.emulateSavedInstanceStateRestore()
        compose.onNodeWithText("No selected day").assertExists()
    }

    @Test fun restoredEarlierDayKeepsItsCalendarMonthVisible() {
        val restoration = StateRestorationTester(compose)
        val start = LocalDate.of(2026, 10, 1)
        val end = LocalDate.of(2026, 11, 27)
        restoration.setContent {
            MateLinkTheme {
                var day by rememberChargeCalendarDay(1, DateFilter.CUSTOM, start, end)
                ChargeCalendarHeatmap(emptyList(), start, end, day, { day = it }, telemetryPalette())
            }
        }
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        compose.onNodeWithContentDescription(context.getString(R.string.charge_calendar_previous_month)).performClick()
        compose.onNodeWithTag("charge_calendar_2026-10-03").performScrollTo().performClick()
        restoration.emulateSavedInstanceStateRestore()
        compose.onNodeWithTag("charge_calendar_2026-10-03").assertIsSelected()
    }

    @Test fun allTimeEarlierSelectionBecomesVisibleWhenHistoryArrives() {
        val selected = LocalDate.now().minusMonths(2).withDayOfMonth(3)
        var records by mutableStateOf(emptyList<ChargeData>())
        compose.setContent {
            MateLinkTheme {
                ChargeCalendarHeatmap(records, null, null, selected, {}, telemetryPalette())
            }
        }
        compose.runOnIdle {
            records = listOf(ChargeData(chargeId = 1,
                startDate = selected.atTime(10, 0).atZone(ZoneId.systemDefault()).toInstant().toString(),
                chargeEnergyAdded = 1.0, source = "teslamate_archive", qualityState = "observed"))
        }
        compose.onNodeWithTag("charge_calendar_$selected").assertIsSelected()
    }

    @Test fun compactCalendarPreservesZeroUnknownAndPartialSemanticsAtLargeFont() {
        val zone = ZoneId.systemDefault()
        fun charge(id: Int, day: Int, energy: Double?) = ChargeData(
            chargeId = id, startDate = LocalDate.of(2026, 11, day).atTime(10, 0).atZone(zone).toInstant().toString(),
            chargeEnergyAdded = energy, source = "teslamate_archive", qualityState = "observed")
        val records = listOf(charge(1, 2, 0.0), charge(2, 3, null), charge(3, 4, 4.0), charge(4, 4, null))
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        compose.setContent {
            MateLinkTheme {
                val density = LocalDensity.current.density
                CompositionLocalProvider(LocalDensity provides Density(density, 1.6f)) {
                    Box(Modifier.width(320.dp)) {
                        ChargeCalendarHeatmap(records, LocalDate.of(2026, 11, 1), LocalDate.of(2026, 11, 30),
                            LocalDate.of(2026, 11, 4), {}, telemetryPalette())
                    }
                }
            }
        }
        fun description(day: Int, status: String, count: Int) =
            "${LocalDate.of(2026, 11, day)} · $status · ${context.getString(R.string.format_charges_count, count)}"
        compose.onNodeWithTag("charge_calendar_2026-11-02").assertContentDescriptionEquals(description(2,
            context.getString(R.string.charge_calendar_energy_known, formatTelemetryNumber(0.0, 1)), 1))
        compose.onNodeWithTag("charge_calendar_2026-11-03").assertContentDescriptionEquals(description(3,
            context.getString(R.string.charge_calendar_energy_unknown), 1))
        val partial = context.getString(R.string.charge_calendar_energy_partial, formatTelemetryNumber(4.0, 1))
        compose.onNodeWithTag("charge_calendar_2026-11-04").assertContentDescriptionEquals(description(4, partial, 2))
        compose.onNodeWithTag("charge_calendar_2026-11-05").assertContentDescriptionEquals(description(5,
            context.getString(R.string.charge_calendar_no_records), 0))
        compose.onNodeWithTag("charge_calendar_selection").assertTextContains(partial, substring = true)
        val current = compose.onNodeWithTag("charge_calendar_2026-11-02").getUnclippedBoundsInRoot()
        val nextWeek = compose.onNodeWithTag("charge_calendar_2026-11-09").getUnclippedBoundsInRoot()
        assertTrue(current.bottom <= nextWeek.top)
    }
}
