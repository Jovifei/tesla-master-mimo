package com.matelink.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.matelink.R
import com.matelink.ui.theme.MateLinkTheme
import java.time.LocalDate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class VerticalDayStackCompactTest {
    @get:Rule val compose = createComposeRule()
    private val groups = (0..6).map { offset ->
        val date = LocalDate.now().minusDays(offset.toLong())
        val count = listOf(1, 4, 2, 6, 0, 99, 1234)[offset]
        HistoryDateGroup(date, date.toString(), List(count) { "item-$offset-$it" })
    }

    @Test fun compactFanHasDisjointTargetsAndEachPointerSelectsItsDate() {
        var selected by mutableStateOf(groups[0].dateKey)
        compose.setContent {
            MateLinkTheme {
                val density = LocalDensity.current.density
                CompositionLocalProvider(LocalDensity provides Density(density, 1f)) {
                    Box(Modifier.width(320.dp)) {
                        VerticalDayStack(groups, "compact", selectedDateKey = selected,
                            onSelectedDateKeyChange = { selected = it }) { group ->
                            Text(group.dateKey)
                        }
                    }
                }
            }
        }
        val fan = compose.onNodeWithTag("day_stack_gesture")
        val fanBounds = fan.getUnclippedBoundsInRoot()
        assertTrue(fanBounds.bottom - fanBounds.top in 72.dp..76.dp)
        val bounds = (0..6).map { compose.onNodeWithTag("day_stack_rear_$it").getUnclippedBoundsInRoot() }
        bounds.zipWithNext().forEach { (left, right) -> assertTrue(left.right <= right.left) }
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        compose.onNodeWithTag("day_stack_rear_0").assertContentDescriptionEquals(
            "${groups[0].date} · " + context.getString(R.string.ui_day_items_count, 1))
        compose.onNodeWithTag("day_stack_rear_4").assertContentDescriptionEquals(
            "${groups[4].date} · " + context.getString(R.string.ui_day_no_returned_records))
        for (i in groups.indices) {
            fan.performTouchInput { click(Offset(width * (i + .5f) / groups.size, height / 2f)) }
            compose.runOnIdle { assertEquals(groups[i].dateKey, selected) }
            compose.onNodeWithTag("day_stack_rear_$i").assertIsSelected()
        }
        compose.onNodeWithTag("day_stack_rear_2").performClick()
        fan.performTouchInput { swipeLeft() }
        compose.runOnIdle { assertEquals(groups[3].dateKey, selected) }
        fan.performTouchInput { swipeRight() }
        compose.runOnIdle { assertEquals(groups[2].dateKey, selected) }
    }

    @Test fun eachDateCountAndBackgroundStayInsideTheirSlotWithoutTextOverflow() {
        val width = mutableStateOf(320.dp)
        val fontScale = mutableStateOf(1f)
        compose.setContent {
            MateLinkTheme {
                val density = LocalDensity.current.density
                CompositionLocalProvider(LocalDensity provides Density(density, fontScale.value)) {
                    Box(Modifier.requiredWidth(width.value)) {
                        VerticalDayStack(groups, "contained") { group -> Text(group.dateKey) }
                    }
                }
            }
        }
        for (w in listOf(320.dp, 360.dp, 412.dp)) for (scale in listOf(1f, 1.6f)) {
            compose.runOnIdle { width.value = w; fontScale.value = scale }
            val slots = groups.indices.map {
                compose.onNodeWithTag("day_stack_rear_$it", useUnmergedTree = true).getUnclippedBoundsInRoot()
            }
            slots.zipWithNext().forEach { (left, right) ->
                assertTrue("date slots at $w/$scale overlap", left.right <= right.left)
            }
            for (i in groups.indices) {
                val slot = slots[i]
                val background = compose.onNodeWithTag("day_stack_background_$i", useUnmergedTree = true)
                    .getUnclippedBoundsInRoot()
                assertTrue("background $i at $w/$scale escaped its slot", background.left >= slot.left &&
                    background.right <= slot.right && background.top >= slot.top && background.bottom <= slot.bottom)
                val lines = listOf("title", "number", "count").map { line ->
                    val node = compose.onNodeWithTag("day_stack_${line}_$i", useUnmergedTree = true)
                    val bounds = node.getUnclippedBoundsInRoot()
                    assertTrue("$line $i at $w/$scale escaped its slot", bounds.left >= slot.left &&
                        bounds.right <= slot.right && bounds.top >= slot.top && bounds.bottom <= slot.bottom)
                    assertTrue("$line $i at $w/$scale escaped its background", bounds.left >= background.left &&
                        bounds.right <= background.right && bounds.top >= background.top && bounds.bottom <= background.bottom)
                    val layouts = mutableListOf<TextLayoutResult>()
                    node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
                    assertTrue("$line $i at $w/$scale has no layout", layouts.isNotEmpty())
                    layouts.forEach { assertFalse("$line $i at $w/$scale is clipped", it.hasVisualOverflow) }
                    if (line == "count" && groups[i].items.isNotEmpty()) {
                        node.assertTextContains(groups[i].items.size.toString(), substring = true)
                    }
                    bounds
                }
                lines.zipWithNext().forEach { (above, below) ->
                    assertTrue("date text $i at $w/$scale overlaps", above.bottom <= below.top)
                }
            }
        }
    }

    @Test fun sparsePageKeepsSevenPartitionsAndBlankTapsDoNothing() {
        val shortPage = groups.take(3)
        var selected by mutableStateOf(shortPage[0].dateKey)
        compose.setContent {
            MateLinkTheme {
                Box(Modifier.width(320.dp)) {
                    VerticalDayStack(shortPage, "short", selectedDateKey = selected,
                        onSelectedDateKeyChange = { selected = it }) { group -> Text(group.dateKey) }
                }
            }
        }
        val fan = compose.onNodeWithTag("day_stack_gesture")
        val fanBounds = fan.getUnclippedBoundsInRoot()
        val first = compose.onNodeWithTag("day_stack_rear_0").getUnclippedBoundsInRoot()
        assertEquals((fanBounds.right - fanBounds.left).value / 7f, (first.right - first.left).value, 1f)
        fan.performTouchInput { click(Offset(width * 5.5f / 7f, height / 2f)) }
        compose.runOnIdle { assertEquals(shortPage[0].dateKey, selected) }
        fan.performTouchInput { click(Offset(width * 2.5f / 7f, height / 2f)) }
        compose.runOnIdle { assertEquals(shortPage[2].dateKey, selected) }
    }

    @Test fun enlargedTextRetainsAccessibleDaySelection() {
        var selected by mutableStateOf(groups[0].dateKey)
        compose.setContent {
            MateLinkTheme {
                val density = LocalDensity.current.density
                CompositionLocalProvider(LocalDensity provides Density(density, 1.6f)) {
                    Box(Modifier.width(320.dp)) {
                        VerticalDayStack(groups, "large", selectedDateKey = selected,
                            onSelectedDateKeyChange = { selected = it }) { group -> Text(group.dateKey) }
                    }
                }
            }
        }
        compose.onNodeWithTag("day_stack_rear_6").performClick().assertIsSelected()
        compose.runOnIdle { assertEquals(groups[6].dateKey, selected) }
    }
}
