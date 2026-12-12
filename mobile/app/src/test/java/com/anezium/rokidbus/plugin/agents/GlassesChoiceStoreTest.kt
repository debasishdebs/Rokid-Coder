package com.anezium.rokidbus.plugin.agents

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GlassesChoiceStoreTest {
    private val prefs = MemoryPrefs()
    private val store = AgentsConfigStore(prefs, wallClock = { 1_000L }, elapsedRealtime = { 0L })

    @Test
    fun no_saved_choice_is_never() {
        assertEquals(GlassesChoice.NEVER, store.glassesChoice())
    }

    @Test
    fun the_choice_is_saved_and_loaded() {
        val chosen = GlassesChoice(machineId = "mac-1", key = "claude:abc")
        store.saveGlassesChoice(chosen)
        assertEquals(chosen, store.glassesChoice())
        store.saveGlassesChoice(chosen.copy(ended = true))
        assertTrue(store.glassesChoice().ended)
    }

    @Test
    fun saving_never_forgets_the_choice() {
        store.saveGlassesChoice(GlassesChoice(key = "claude:abc"))
        store.saveGlassesChoice(GlassesChoice.NEVER)
        assertFalse(prefs.map.containsKey("glasses.choice"))
        assertEquals(GlassesChoice.NEVER, store.glassesChoice())
    }

    @Test
    fun forgetting_the_computer_clears_the_choice() {
        prefs.map["agentd.host"] = "192.168.68.101"
        prefs.map["agentd.port"] = 8792
        prefs.map["agentd.token"] = "tok"
        store.saveGlassesChoice(GlassesChoice(key = "claude:abc"))
        assertTrue(store.saveAgentd(null, enabled = true))
        assertEquals(GlassesChoice.NEVER, store.glassesChoice())
    }
}
