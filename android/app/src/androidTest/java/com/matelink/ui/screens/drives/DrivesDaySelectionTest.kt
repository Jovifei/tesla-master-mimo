package com.matelink.ui.screens.drives

import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.click
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.matelink.R
import com.matelink.data.api.models.DriveData
import com.matelink.data.api.models.DriveOdometerDetails
import com.matelink.ui.theme.MateLinkTheme
import com.matelink.ui.theme.telemetryPalette
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Rule
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DrivesDaySelectionTest {
    @get:Rule val compose = createComposeRule()

    @Test fun histogramAndDayCardsSelectSameDayWhileSummaryKeepsPeriodTotal() {
        val today = LocalDate.now()
        val older = today.minusDays(2)
        val newer = today.minusDays(1)
        fun drive(id: Int, date: LocalDate, address: String): DriveData {
            val start = date.atTime(10, 0).atZone(ZoneId.systemDefault()).toInstant()
            return DriveData(
                driveId = id, startDate = start.toString(), endDate = start.plusSeconds(1200).toString(),
                startAddress = address, endAddress = address,
                odometerDetails = DriveOdometerDetails(distance = 10.0), durationMin = 20, speedMax = 50
            )
        }
        val drives = listOf(drive(2, newer, "乙出发地"), drive(1, older, "甲出发地"))
        val chart = (6 downTo 0).map { offset ->
            val date = today.minusDays(offset.toLong())
            val count = if (date == older || date == newer) 1 else 0
            DriveChartData(date.toString(), count, null, null, null, date.toEpochDay())
        }
        compose.setContent {
            MateLinkTheme {
                DrivesContent(
                    historyScopeKey = "synthetic-trip", readError = null,
                    drives = drives, parkedPairs = emptySet(), historySequence = drives,
                    chartData = chart, dailyChartData = chart, chartGranularity = DriveChartGranularity.DAILY,
                    summary = DrivesSummary(totalDrives = 2), selectedDateFilter = DriveDateFilter.LAST_7_DAYS,
                    selectedDistanceFilter = DriveDistanceFilter.ALL, customStartDate = null, customEndDate = null,
                    units = null, palette = telemetryPalette(), listState = rememberLazyListState(),
                    isFilterLoading = false, driveMetrics = emptyMap(), onDateFilterSelected = {},
                    onCustomRangeSelected = { _, _ -> }, onDistanceFilterSelected = {}, onClearFilters = {},
                    onDriveClick = {}, onParkedClick = { _, _, _ -> }
                )
            }
        }
        val periodCount = hasText("2") and hasAnyAncestor(hasTestTag("drives_period_summary"))
        compose.onNode(periodCount, useUnmergedTree = true).assertExists()
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        compose.onNodeWithContentDescription("${context.getString(R.string.chart_time_per_day)} 2/4")
            .performScrollTo().performClick().assertIsSelected()
        compose.onNodeWithContentDescription("${context.getString(R.string.chart_drives_per_day)} 1/4")
            .performClick().assertIsSelected()
        compose.onNodeWithTag("day_stack_rear_1").performScrollTo().assertIsSelected()
        compose.onAllNodesWithText("乙出发地", useUnmergedTree = true).assertCountEquals(2)
        compose.onAllNodesWithText("甲出发地", useUnmergedTree = true).assertCountEquals(0)

        compose.onNodeWithTag("drives_daily_chart").performScrollTo().performTouchInput {
            click(Offset(width * .70f, height * .45f))
        }
        compose.onNodeWithTag("day_stack_rear_2").performScrollTo().assertIsSelected()
        compose.onAllNodesWithText("甲出发地", useUnmergedTree = true).assertCountEquals(2)
        compose.onAllNodesWithText("乙出发地", useUnmergedTree = true).assertCountEquals(0)
        compose.onNodeWithTag("day_stack_newer").performClick()
        compose.onNodeWithTag("day_stack_rear_1").assertIsSelected()
        compose.onNodeWithTag("drives_period_summary").performScrollTo()
        compose.onNode(periodCount, useUnmergedTree = true).assertExists()
    }

    @Test fun missingMetricDoesNotShiftTheTappedDate() {
        val first = LocalDate.of(2026, 11, 1)
        var tapped by mutableStateOf<LocalDate?>(null)
        val chart = listOf(
            DriveChartData("11/1", 1, null, 10, null, first.toEpochDay()),
            DriveChartData("11/2", 1, null, null, null, first.plusDays(1).toEpochDay()),
            DriveChartData("11/3", 1, null, 30, null, first.plusDays(2).toEpochDay())
        )
        compose.setContent {
            MateLinkTheme {
                DrivesChartPage(chart, DriveChartGranularity.DAILY, DrivesChartType.TIME,
                    null, telemetryPalette(), selectedDayKey = tapped?.toString(), onDaySelected = { tapped = it })
            }
        }
        compose.onNodeWithTag("drives_daily_chart").performTouchInput {
            click(Offset(width * .25f, height * .45f))
        }
        compose.runOnIdle { assertEquals(first, tapped) }
        compose.onNodeWithTag("drives_daily_chart").performTouchInput {
            click(Offset(width * .57f, height * .45f))
        }
        compose.runOnIdle { assertEquals(first.plusDays(1), tapped) }
        val unavailable = InstrumentationRegistry.getInstrumentation().targetContext.getString(R.string.not_available)
        compose.onNodeWithText(unavailable, useUnmergedTree = true).assertExists()
    }
}
