package com.anezium.rokidbus.plugin.agents

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionRowsTest {
    private fun session(
        id: String,
        title: String? = null,
        provider: AgentProvider = AgentProvider.CLAUDE,
        status: AgentStatus = AgentStatus.WORKING,
        project: String? = "Rokid-Coder",
        pending: Boolean = false,
    ) = AgentSession(
        id = id, provider = provider, title = title, project = project, status = status,
        pendingRequest = if (pending) AgentPendingRequest(PendingRequestKind.PERMISSION, "Approve", 1L) else null,
    )

    @Test
    fun one_row_per_session_with_provider_project_and_status() {
        val rows = sessionRows(listOf(session("abcd1234", title = "Alpha"), session("zz99", provider = AgentProvider.CODEX)), GlassesChoice.NEVER, emptySet())
        assertEquals(2, rows.size)
        assertEquals("Alpha", rows[0].title)
        assertEquals("Claude \u00b7 Rokid-Coder \u00b7 working \u00b7 abcd", rows[0].detail)
        assertTrue(rows[1].detail.startsWith("Codex"))
    }

    @Test
    fun two_sessions_with_one_title_get_different_tags() {
        val rows = sessionRows(listOf(session("aaaa1", title = "Same"), session("bbbb2", title = "Same")), GlassesChoice.NEVER, emptySet())
        assertNotEquals(rows[0].tag, rows[1].tag)
        assertTrue(rows[0].detail.endsWith(rows[0].tag))
    }

    @Test
    fun the_chosen_row_is_on_glasses_and_only_one_is() {
        val a = session("a1"); val b = session("b1")
        val rows = sessionRows(listOf(a, b), GlassesChoice(key = b.key), emptySet())
        assertEquals(listOf(false, true), rows.map { it.onGlasses })
        assertTrue(sessionRows(listOf(a, b), GlassesChoice.NEVER, emptySet()).none { it.onGlasses })
    }

    @Test
    fun an_ended_session_is_marked_and_is_never_on_the_glasses() {
        val gone = session("a1", status = AgentStatus.DONE)
        val row = sessionRows(listOf(gone), GlassesChoice(key = gone.key), emptySet()).single()
        assertTrue(row.ended)
        assertFalse(row.onGlasses)
        assertTrue(row.detail.contains("ended"))
        assertFalse(sessionRows(listOf(session("b1")), GlassesChoice.NEVER, emptySet()).single().ended)
        assertTrue(glassesLine(GlassesChoice(key = gone.key), listOf(row)).contains("not running"))
    }

    @Test
    fun a_pending_request_marks_the_row_waiting() {
        val a = session("a1"); val b = session("b1", pending = true); val c = session("c1")
        val rows = sessionRows(listOf(a, b, c), GlassesChoice.NEVER, pendingKeys = setOf(c.key))
        assertEquals(listOf(false, true, true), rows.map { it.waiting })
        assertTrue(rows[1].detail.startsWith("1 waiting"))
    }

    @Test
    fun no_message_text_reaches_a_row() {
        val chatty = session("a1").copy(lastAssistantText = "SECRET REPLY TEXT", statusDetail = "SECRET DETAIL")
        val row = sessionRows(listOf(chatty), GlassesChoice.NEVER, emptySet()).single()
        assertFalse(row.detail.contains("SECRET"))
        assertFalse(row.title.contains("SECRET"))
    }

    @Test
    fun the_line_says_what_the_glasses_show() {
        val a = session("a1", title = "Alpha")
        assertTrue(glassesLine(GlassesChoice.NEVER, sessionRows(listOf(a), GlassesChoice.NEVER, emptySet())).startsWith("The glasses show every session"))
        val chosen = GlassesChoice(key = a.key)
        assertEquals("On the glasses: Alpha", glassesLine(chosen, sessionRows(listOf(a), chosen, emptySet())))
        assertTrue(glassesLine(chosen, sessionRows(emptyList(), chosen, emptySet())).contains("not running"))
    }

    @Test
    fun context_reads_as_used_of_window_and_percent() {
        assertEquals("139k of 1M, 13%", contextText(139_000, 1_000_000))
        assertEquals("278k of 1M, 27%", contextText(278_000, 1_000_000))
        assertEquals("50k of 200k, 25%", contextText(50_000, 200_000))
        assertNull(contextText(null, 1_000_000))
        assertNull(contextText(5, 0))
    }

    @Test
    fun choosing_pins_the_computer_and_a_bad_key_is_never() {
        val a = session("a1").copy(machineId = "mac-1")
        assertEquals(GlassesChoice(machineId = "mac-1", key = a.key), GlassesChoice.choosing(a.key, listOf(a)))
        assertEquals(GlassesChoice.NEVER, GlassesChoice.choosing(null, listOf(a)))
        assertEquals(GlassesChoice.NEVER, GlassesChoice.choosing("gemini:x", listOf(a)))
    }
}
