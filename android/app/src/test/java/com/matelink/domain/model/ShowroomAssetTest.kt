package com.matelink.domain.model

import org.junit.Assert.assertEquals
import org.junit.Test

class ShowroomAssetTest {
    @Test
    fun automaticAndManualVariantsResolveWithoutChangingTheSourceConfiguration() {
        assertEquals("showroom/my.webp",
            CarImageResolver.getShowroomAssetPath("Y", "white", "Gemini19", null, null))
        assertEquals("showroom/m3h.webp",
            CarImageResolver.getShowroomAssetPath("3", "white", "Photon18", null, null))
        assertEquals("showroom/m3h.webp",
            CarImageResolver.getShowroomAssetPath("3", "white", null, null, "m3h"))
        assertEquals("showroom/my.webp",
            CarImageResolver.getShowroomAssetPath("Y", "Quicksilver", "Gemini19", null, null))
    }

    @Test
    fun specialVariantsAndUnknownModelsHaveExplicitPaths() {
        assertEquals("showroom/myl.webp", CarImageResolver.getShowroomAssetPath("Y", null, null, null, "myl"))
        assertEquals("", CarImageResolver.getShowroomAssetPath("3", null, null, null, null))
        assertEquals("", CarImageResolver.getShowroomAssetPath("Y", "white", null, "74D", null))
        assertEquals("", CarImageResolver.getShowroomAssetPath("Y", "Quicksilver", null, null, null))
        assertEquals("showroom/myjs.webp", CarImageResolver.getShowroomAssetPath("Y", null, null, "50", null))
        assertEquals("showroom/m3hp.webp", CarImageResolver.getShowroomAssetPath("3", null, "W30P", null, null))
        assertEquals("showroom/myjp.webp", CarImageResolver.getShowroomAssetPath("Y", null, "WY21A", null, null))
        assertEquals("", CarImageResolver.getShowroomAssetPath("S", null, null, null, null))
        assertEquals("", CarImageResolver.getShowroomAssetPath("X", null, null, null, null))
        assertEquals("showroom/msr.webp", CarImageResolver.getShowroomAssetPath("S", null, null, null, "msr"))
        assertEquals("showroom/mxr.webp", CarImageResolver.getShowroomAssetPath("X", null, null, null, "mxr"))
        assertEquals("showroom/ct.webp", CarImageResolver.getShowroomAssetPath("Cybertruck", null, null, null, null))
        assertEquals("showroom/myl.webp", CarImageResolver.getShowroomAssetPath("Model Y L", null, null, null, null))
        assertEquals("showroom/myl.webp", CarImageResolver.getShowroomAssetPath("YL", null, null, null, null))
        assertEquals("showroom/my.webp", CarImageResolver.getShowroomAssetPath("Model Y", "white", "Gemini19", null, null))
        assertEquals("showroom/m3h.webp", CarImageResolver.getShowroomAssetPath("Model 3", "white", "Photon18", null, null))
        assertEquals("", CarImageResolver.getShowroomAssetPath(null, null, null, null, null))
        assertEquals("", CarImageResolver.getShowroomAssetPath("Y", "white", null, null, "original"))
        assertEquals("", CarImageResolver.getShowroomAssetPath("Y", null, null, null, "../../unsafe"))
    }
}
