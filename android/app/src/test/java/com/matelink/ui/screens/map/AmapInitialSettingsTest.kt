package com.matelink.ui.screens.map

import com.matelink.domain.map.AmapSetupState
import org.junit.Assert.assertEquals
import org.junit.Test

class AmapInitialSettingsTest {
    @Test fun newMapStatesWaitForStoredSettingsInsteadOfReportingMissingKey() {
        assertEquals(AmapSetupState.LOADING, AmapEmbeddedMapUiState().setupState)
        assertEquals(AmapSetupState.LOADING, AmapMapUiState().setupState)
    }

    @Test fun loadingNeverWeakensConfirmedKeyOrPrivacyRequirements() {
        assertEquals(AmapSetupState.LOADING, AmapSetupUiState(settingsLoaded = false).state)
        assertEquals(AmapSetupState.UNCONFIGURED, AmapSetupUiState().state)
        assertEquals(AmapSetupState.PRIVACY_NOT_AGREED, AmapSetupUiState(hasKey = true).state)
        assertEquals(AmapSetupState.VERIFICATION_REQUIRED, AmapSetupUiState(hasKey = true, privacyAgreed = true).state)
        assertEquals(AmapSetupState.READY_TO_PREVIEW, AmapSetupUiState(hasKey = true, privacyAgreed = true, mapLoaded = true).state)
    }
}
