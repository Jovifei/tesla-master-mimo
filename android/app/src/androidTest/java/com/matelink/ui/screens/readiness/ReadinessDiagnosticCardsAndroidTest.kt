package com.matelink.ui.screens.readiness

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import com.matelink.R
import com.matelink.data.api.models.DataReadiness
import com.matelink.data.api.models.DataReadinessItem
import com.matelink.ui.theme.MateLinkTheme
import org.junit.Rule
import org.junit.Test
import androidx.test.platform.app.InstrumentationRegistry

class ReadinessDiagnosticCardsAndroidTest {
    @get:Rule val compose = createComposeRule()

    @Test fun sixIndependentCardsRemainReachableAtNarrowWidthAndLargeFont() {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.6f)) {
                MateLinkTheme {
                    Box(Modifier.width(320.dp).verticalScroll(rememberScrollState())) {
                        ReadinessDiagnosticCards(unknownDiagnosticFacts())
                    }
                }
            }
        }
        compose.waitForIdle()
        capture("diagnostic-56-top.png")
        DiagnosticStep.entries.forEach { step ->
            compose.onNodeWithTag("diagnostic_$step").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("diagnostic_$step").onChildren().filter(hasClickAction()).onFirst().performClick()
        }
        compose.waitForIdle()
        capture("diagnostic-56-details.png")
    }

    @Test fun receiveCardIdentifiesTheNewestEvidenceWithoutCallingTpmsLiveVehicleStatus() {
        val now = java.time.Instant.parse("2026-11-28T12:00:00Z")
        val apiAt = now.minusSeconds(120)
        val data = DataReadiness(1, "synthetic-car", listOf(
            DataReadinessItem("live_status", "available", "fleet_api", apiAt.toString())))
        fun facts(tpmsAt: java.time.Instant) = resolveReadinessDiagnostics(data, true, true,
            ReadinessLocalEvidence(latestVerifiedTpms = tpmsAt.toEpochMilli(), readAt = now.toEpochMilli()))
            .filter { it.step == DiagnosticStep.RECEIVE }
        val shown = mutableStateOf(facts(now.minusSeconds(180)))
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        compose.setContent { MateLinkTheme { ReadinessDiagnosticCards(shown.value) } }
        compose.onNodeWithTag("diagnostic_${DiagnosticStep.RECEIVE}").onChildren()
            .filter(hasClickAction()).onFirst().performClick()
        compose.onNodeWithText(context.getString(R.string.diagnostic_source_fleet_api), substring = true).assertExists()
        compose.onNodeWithText(context.getString(R.string.data_readiness_last_observed, apiAt.toString())).assertExists()

        val tpmsAt = now.minusSeconds(60)
        compose.runOnUiThread { shown.value = facts(tpmsAt) }
        compose.onNodeWithText(context.getString(R.string.diagnostic_source_room), substring = true).assertExists()
        compose.onNodeWithText(context.getString(R.string.diagnostic_receive_tpms_detail)).assertExists()
        compose.onNodeWithText(context.getString(R.string.data_readiness_last_observed, tpmsAt.toString())).assertExists()
    }

    private fun capture(name: String) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        try {
            java.io.File(instrumentation.targetContext.getExternalFilesDir(null), name).outputStream().use {
                check(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
            }
        } finally { bitmap.recycle() }
    }
}
