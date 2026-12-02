package com.matelink.ui.components

import android.graphics.Bitmap
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.matelink.R
import com.matelink.ui.theme.MateLinkTheme
import java.io.File
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class VehicleShowroomTest {
    @get:Rule val composeRule = createComposeRule()

    @Test fun selectsGenerationAndDisplaysSourceCredits() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        var selected: String? = null
        composeRule.setContent {
            var variant by remember { mutableStateOf<String?>("my") }
            MateLinkTheme {
                VehicleHeroImage(
                    model = "Y",
                    showroomVariant = variant,
                    canSelectShowroom = true,
                    onShowroomVariantSelected = { variant = it; selected = it }
                )
            }
        }
        composeRule.onNodeWithText(context.getString(R.string.showroom_sample_label)).assertExists()
        Thread.sleep(2000)
        saveScreenshot("classic-y.png")

        composeRule.onNodeWithContentDescription(context.getString(R.string.edit_vehicle_photo)).performClick()
        composeRule.onNodeWithText(context.getString(R.string.showroom_select_model)).performClick()
        composeRule.onNodeWithText(context.getString(R.string.showroom_m3h)).performClick()
        composeRule.waitForIdle()
        assertEquals("m3h", selected)
        composeRule.onNodeWithText(context.getString(R.string.showroom_m3h)).assertExists()
        Thread.sleep(2000)
        saveScreenshot("refresh-3.png")

        composeRule.onNodeWithContentDescription(context.getString(R.string.edit_vehicle_photo)).performClick()
        composeRule.onNodeWithText(context.getString(R.string.showroom_view_reference)).performClick()
        composeRule.onNodeWithText(context.getString(R.string.showroom_reference_label)).assertExists()
        composeRule.onNodeWithText(context.getString(R.string.showroom_m3h)).assertExists()
        composeRule.onNodeWithContentDescription(context.getString(R.string.edit_vehicle_photo)).performClick()
        composeRule.onNodeWithText(context.getString(R.string.showroom_back_to_render)).performClick()
        composeRule.onNodeWithText(context.getString(R.string.showroom_sample_label)).assertExists()

        composeRule.onNodeWithContentDescription(context.getString(R.string.edit_vehicle_photo)).performClick()
        composeRule.onNodeWithText(context.getString(R.string.showroom_credits_title)).performClick()
        val credits = context.assets.open("showroom-credits.json").bufferedReader().use { JSONArray(it.readText()) }
        val m3h = (0 until credits.length()).map { credits.getJSONObject(it) }
            .first { it.getString("key") == "m3h" }
        composeRule.onNodeWithText(m3h.getString("name")).assertExists()
        composeRule.onAllNodesWithText(context.getString(R.string.showroom_credit_photo)).onFirst().assertExists()
    }

    private fun saveScreenshot(name: String) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = File(context.getExternalFilesDir(null), "showroom-verification").apply { mkdirs() }
        File(directory, name).outputStream().use {
            composeRule.onRoot().captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }
}
