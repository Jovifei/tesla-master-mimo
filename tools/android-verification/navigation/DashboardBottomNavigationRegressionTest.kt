package com.matelink.ui.navigation

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import com.matelink.R
import com.matelink.ui.theme.MateLinkTheme
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Real bottom-bar UI and NavController; scoped probe stands in for the home VM. */
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [28], qualifiers = "zh-rCN-w400dp-h900dp")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class DashboardBottomNavigationRegressionTest {
    @get:Rule val compose = createEmptyComposeRule()
    class HomeProbe : ViewModel()
    private val homes = mutableSetOf<HomeProbe>()
    private lateinit var currentHome: HomeProbe
    private lateinit var nav: NavHostController
    private lateinit var host: ComponentActivity
    private var activity: ActivityController<ComponentActivity>? = null

    @After fun close() { activity?.pause()?.stop()?.destroy() }

    private fun launch(start: Screen) {
        host = Robolectric.buildActivity(ComponentActivity::class.java).setup().also { activity = it }.get()
        host.setContent {
            MateLinkTheme {
                val controller = rememberNavController()
                nav = controller
                Column {
                    NavHost(controller, startDestination = start, modifier = Modifier.weight(1f)) {
                        composable<Screen.TeslaLogin> { Text("Login") }
                        composable<Screen.Dashboard> {
                            val probe: HomeProbe = viewModel()
                            homes.add(probe)
                            currentHome = probe
                            Text("Home")
                        }
                        composable<Screen.More> {
                            var count by rememberSaveable { mutableIntStateOf(0) }
                            Button(onClick = { count++ }) { Text("Marker=$count") }
                        }
                        composable<Screen.Drives> { Text("Drives") }
                        composable<Screen.Charges> { Text("Charges") }
                    }
                    MateLinkBottomBar(controller, 1)
                }
            }
        }
        compose.waitForIdle()
    }

    private fun select(label: Int) {
        compose.onNodeWithText(host.getString(label)).performClick()
        compose.waitForIdle()
    }

    @Test fun loginHandoffThenSwitchTabsKeepsOneHomeEntry() {
        launch(Screen.TeslaLogin)
        compose.runOnIdle { nav.navigateToDashboardAfterTeslaAuth() }
        compose.waitForIdle()
        val first = currentHome
        select(R.string.nav_more)
        select(R.string.nav_dashboard)
        compose.runOnIdle {
            assertSame("returning to Home must retain the original entry-scoped VM", first, currentHome)
            assertEquals("must not create a second Home VM", 1, homes.size)
        }
        select(R.string.nav_more)
        compose.runOnIdle { assertTrue("back from More should reach Home", nav.popBackStack()) }
        compose.waitForIdle()
        compose.runOnIdle {
            assertSame(first, currentHome)
            assertFalse("back from the only Home must not reveal an older tab", nav.popBackStack())
        }
    }

    @Test fun dashboardStartRestoresOtherTabStateAndBackReturnsHome() {
        launch(Screen.Dashboard)
        val first = currentHome
        select(R.string.nav_more)
        compose.onNodeWithText("Marker=0").performClick()
        select(R.string.nav_dashboard)
        select(R.string.nav_more)
        compose.onNodeWithText("Marker=1").assertExists()
        compose.runOnIdle { assertTrue(nav.popBackStack()) }
        compose.waitForIdle()
        compose.runOnIdle {
            assertSame(first, currentHome)
            assertEquals(1, homes.size)
        }
    }
}