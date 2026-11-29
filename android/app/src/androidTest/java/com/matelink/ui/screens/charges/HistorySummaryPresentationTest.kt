package com.matelink.ui.screens.charges

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.matelink.R
import com.matelink.data.api.models.Units
import com.matelink.ui.screens.drives.DriveDateFilter
import com.matelink.ui.screens.drives.DriveDistanceFilter
import com.matelink.ui.screens.drives.DrivesSummary
import com.matelink.ui.screens.drives.SummaryCard as DriveSummaryCard
import com.matelink.ui.theme.MateLinkTheme
import com.matelink.ui.theme.telemetryPalette
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class HistorySummaryPresentationTest {
    @get:Rule val compose = createComposeRule()

    @Test fun chargeSummaryKeepsFourValuesSeparatedAt384Dp() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val summary = ChargesSummary(totalCharges = 14, totalEnergyAdded = 228.8,
            totalCost = 266.3, avgCostPerCharge = 19.02, energyCoverage = 13, costCoverage = 13)
        val labels = listOf(R.string.summary_sessions_compact, R.string.energy,
            R.string.cost, R.string.summary_avg_charge_compact).map(context::getString)
        val values = listOf("14", "≈${"%.1f".format(228.8)}", "≈${"%.1f".format(266.3)}",
            "≈${"%.2f".format(19.02)}")
        val units = listOf(context.getString(R.string.charge_sessions_unit), "度", "¥", "¥")
        compose.setContent {
            val screenDensity = LocalDensity.current.density
            CompositionLocalProvider(LocalDensity provides Density(screenDensity, 1f)) {
                MateLinkTheme {
                    // The history list adds 12 dp padding at each screen edge.
                    Box(Modifier.width(384.dp).padding(horizontal = 12.dp)) {
                        SummaryCard(summary, "¥", telemetryPalette(), DateFilter.LAST_30_DAYS,
                            null, null, {}, { _, _ -> })
                    }
                }
            }
        }
        val row = compose.onNodeWithTag("history-metric-row")
        val rowBounds = row.getUnclippedBoundsInRoot()
        assertEquals(336f, (rowBounds.right - rowBounds.left).value, 0.5f)
        assertEquals(0f, row.fetchSemanticsNode().config[SemanticsProperties.HorizontalScrollAxisRange]
            .maxValue(), 0f)
        val glyphBounds = values.indices.map { index ->
            val description = "${labels[index]}: ${values[index]} ${units[index]}"
            compose.onNodeWithContentDescription(description).assertIsDisplayed()
            val value = compose.onNodeWithTag("history-metric-value-$index", useUnmergedTree = true)
            val unit = compose.onNode(hasText(units[index]) and
                hasAnyAncestor(hasContentDescription(description)), useUnmergedTree = true)
            listOf(value, unit).forEach { node ->
                node.assertIsDisplayed()
                val bounds = node.getUnclippedBoundsInRoot()
                assertTrue("metric $index is outside the viewport", bounds.left >= rowBounds.left &&
                    bounds.right <= rowBounds.right && bounds.top >= rowBounds.top && bounds.bottom <= rowBounds.bottom)
                val layouts = mutableListOf<TextLayoutResult>()
                node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
                assertTrue("metric $index has no text layout", layouts.isNotEmpty())
                layouts.forEach { assertFalse("metric $index is clipped", it.hasVisualOverflow) }
            }
            val layouts = mutableListOf<TextLayoutResult>()
            value.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
            val layout = layouts.single()
            assertEquals(values[index], layout.layoutInput.text.text)
            val origin = value.fetchSemanticsNode().positionInRoot.x
            val boxes = values[index].indices.map(layout::getBoundingBox)
            origin + boxes.minOf { it.left } to origin + boxes.maxOf { it.right }
        }
        val minimumGap = with(compose.density) { 28.dp.toPx() }
        glyphBounds.zipWithNext().forEach { (left, right) ->
            assertTrue("summary numbers are too close", right.first - left.second >= minimumGap)
        }
    }

    @Test fun chargeSummaryKeepsNumbersAndApproximationWithoutCoverageText() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val summary = mutableStateOf(ChargesSummary(totalCharges = 2, totalEnergyAdded = 10.0,
            totalCost = 5.0, avgCostPerCharge = 2.5, energyCoverage = 1, costCoverage = 1))
        compose.setContent {
            MateLinkTheme {
                SummaryCard(summary.value, "¥", telemetryPalette(), DateFilter.LAST_30_DAYS,
                    null, null, {}, { _, _ -> })
            }
        }
        compose.onNodeWithText("2", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("≈10.0", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("度", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("≈5.00", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("≈2.50", useUnmergedTree = true).assertIsDisplayed()
        compose.onAllNodesWithText("¥", useUnmergedTree = true).assertCountEquals(2)
        compose.onAllNodesWithText(context.getString(R.string.stats_analysis_cost_coverage),
            substring = true, useUnmergedTree = true).assertCountEquals(0)
        compose.onAllNodesWithText(context.getString(R.string.energy_coverage),
            substring = true, useUnmergedTree = true).assertCountEquals(0)

        compose.runOnIdle { summary.value = summary.value.copy(energyCoverage = 2, costCoverage = 2) }
        compose.onNodeWithText("10.0", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("5.00", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("2.50", useUnmergedTree = true).assertIsDisplayed()

        compose.runOnIdle { summary.value = summary.value.copy(partialEnergyCount = 1, estimatedCostCount = 1) }
        compose.onNodeWithText("≈10.0", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("≈5.00", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("≈2.50", useUnmergedTree = true).assertIsDisplayed()

        compose.runOnIdle { summary.value = summary.value.copy(totalEnergyAdded = null, totalCost = null,
            avgCostPerCharge = null, energyCoverage = 0, costCoverage = 0) }
        compose.onAllNodesWithContentDescription(context.getString(R.string.not_available), substring = true)
            .assertCountEquals(3)
    }

    @Test fun driveSummaryMarksIncompleteValuesWithoutCoverageText() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val summary = mutableStateOf(DrivesSummary(totalDrives = 3, totalDistanceKm = 12.5,
            totalDurationMin = 40, distanceSampleCount = 2, durationSampleCount = 2))
        compose.setContent {
            MateLinkTheme {
                DriveSummaryCard(summary.value, Units(unitOfLength = "km"), telemetryPalette(),
                    DriveDateFilter.LAST_7_DAYS, null, null, DriveDistanceFilter.ALL, {}, { _, _ -> }, {})
            }
        }
        compose.onNodeWithText("3", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("≈12.5", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("≈40", useUnmergedTree = true).assertIsDisplayed()
        compose.onAllNodesWithText(context.getString(R.string.stats_analysis_data_coverage),
            substring = true, useUnmergedTree = true).assertCountEquals(0)

        compose.runOnIdle { summary.value = summary.value.copy(distanceSampleCount = 3, durationSampleCount = 3) }
        compose.onNodeWithText("12.5", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("40", useUnmergedTree = true).assertIsDisplayed()

        compose.runOnIdle { summary.value = summary.value.copy(totalDistanceKm = null, totalDurationMin = null,
            distanceSampleCount = 0, durationSampleCount = 0) }
        compose.onAllNodesWithContentDescription(context.getString(R.string.not_available), substring = true)
            .assertCountEquals(3) // Distance, duration and maximum speed.
    }
}
