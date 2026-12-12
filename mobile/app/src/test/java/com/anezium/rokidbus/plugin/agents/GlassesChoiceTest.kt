package com.anezium.rokidbus.plugin.agents

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GlassesChoiceTest {
    private fun session(
        id: String,
        provider: AgentProvider = AgentProvider.CLAUDE,
        machineId: String? = null,
        status: AgentStatus = AgentStatus.WORKING,
    ) = AgentSession(id = id, provider = provider, machineId = machineId, status = status)

    private val a = session("a")
    private val b = session("b")
    private val both = setOf(AgentProvider.CLAUDE, AgentProvider.CODEX)

    private fun choice(session: AgentSession) = GlassesChoice(machineId = session.machineId, key = session.key)

    @Test
    fun never_chosen_shows_all_sessions() {
        val seen = GlassesChoice.NEVER.resolve(listOf(a, b), seen = emptySet(), linkUp = false)
        assertEquals(GlassesView.ALL, seen.view)
        assertEquals(listOf(a, b), seen.sessions)
    }

    @Test
    fun chosen_and_live_shows_only_that_session() {
        val shown = choice(b).resolve(listOf(a, b), both, linkUp = true)
        assertEquals(GlassesView.SESSION, shown.view)
        assertEquals(listOf(b), shown.sessions)
    }

    @Test
    fun chosen_before_any_snapshot_waits_and_never_shows_the_board() {
        val shown = choice(a).resolve(listOf(a, b), seen = emptySet(), linkUp = true)
        assertEquals(GlassesView.WAITING, shown.view)
        assertTrue(shown.sessions.isEmpty())
    }

    @Test
    fun chosen_with_the_link_down_waits() {
        val shown = choice(a).resolve(emptyList(), both, linkUp = false)
        assertEquals(GlassesView.WAITING, shown.view)
        assertTrue(shown.sessions.isEmpty())
    }

    @Test
    fun a_snapshot_of_another_provider_does_not_end_a_choice() {
        val shown = choice(a).resolve(emptyList(), seen = setOf(AgentProvider.CODEX), linkUp = true)
        assertEquals(GlassesView.WAITING, shown.view)
        assertFalse(choice(a).reconcile(emptyList(), seen = setOf(AgentProvider.CODEX)).ended)
    }

    @Test
    fun a_snapshot_without_the_session_ends_it_and_shows_the_pick_a_session_state() {
        val shown = choice(a).resolve(listOf(b), both, linkUp = true)
        assertEquals(GlassesView.ENDED, shown.view)
        assertTrue(shown.sessions.isEmpty())
        assertTrue(choice(a).reconcile(listOf(b), both).ended)
    }

    @Test
    fun a_done_row_means_the_session_ended() {
        // agentd marks a Claude session done when it exits or is cleared, and keeps the row for half an hour.
        val done = session("a", status = AgentStatus.DONE)
        val shown = choice(a).resolve(listOf(done, b), both, linkUp = true)
        assertEquals(GlassesView.ENDED, shown.view)
        assertTrue(shown.sessions.isEmpty())
        assertTrue(choice(a).reconcile(listOf(done, b), both).ended)
    }

    @Test
    fun a_done_row_that_runs_again_shows_the_session_again() {
        val done = session("a", status = AgentStatus.DONE)
        val ended = choice(a).reconcile(listOf(done), both)
        assertTrue(ended.ended)
        val resumed = session("a", status = AgentStatus.IDLE)
        assertEquals(GlassesView.SESSION, ended.resolve(listOf(resumed), both, linkUp = true).view)
        assertFalse(ended.reconcile(listOf(resumed), both).ended)
    }

    @Test
    fun an_ended_choice_whose_key_returns_shows_it_again() {
        val ended = choice(a).reconcile(listOf(b), both)
        assertTrue(ended.ended)
        assertEquals(GlassesView.SESSION, ended.resolve(listOf(a, b), both, linkUp = true).view)
        assertFalse(ended.reconcile(listOf(a, b), both).ended)
    }

    @Test
    fun a_session_of_another_computer_with_the_same_key_is_not_the_chosen_one() {
        val mine = session("a", machineId = "mac-1")
        val other = session("a", machineId = "mac-2")
        assertEquals(listOf(mine), choice(mine).resolve(listOf(other, mine), both, linkUp = true).sessions)
        assertEquals(GlassesView.ENDED, choice(mine).resolve(listOf(other), both, linkUp = true).view)
    }

    @Test
    fun a_codex_session_can_be_chosen_too() {
        val codex = session("x", AgentProvider.CODEX)
        assertEquals(listOf(codex), choice(codex).resolve(listOf(a, codex), both, linkUp = true).sessions)
    }

    @Test
    fun a_key_with_no_known_provider_reads_as_never() {
        val odd = GlassesChoice(key = "gemini:z")
        assertEquals(GlassesView.ALL, odd.resolve(listOf(a), both, linkUp = true).view)
        assertEquals(GlassesChoice.NEVER, GlassesChoice.fromJson(odd.toJson()))
    }

    @Test
    fun alerts_show_on_the_glasses_only_for_the_chosen_session() {
        assertTrue(GlassesChoice.NEVER.showsOnGlasses("claude:a"))
        assertTrue(choice(a).showsOnGlasses("claude:a"))
        assertFalse(choice(a).showsOnGlasses("claude:b"))
        // Once the chosen session ended, nothing of it reaches the glasses either.
        assertFalse(choice(a).copy(ended = true).showsOnGlasses("claude:a"))
    }

    @Test
    fun garbage_json_reads_as_never() {
        assertEquals(GlassesChoice.NEVER, GlassesChoice.fromJson(null))
        assertEquals(GlassesChoice.NEVER, GlassesChoice.fromJson("{"))
        assertEquals(GlassesChoice.NEVER, GlassesChoice.fromJson("""{"key":7}"""))
    }

    @Test
    fun a_choice_round_trips_through_json() {
        val chosen = GlassesChoice(machineId = "mac-1", key = "claude:a", ended = true)
        assertEquals(chosen, GlassesChoice.fromJson(chosen.toJson()))
        assertEquals(GlassesChoice.NEVER, GlassesChoice.fromJson(GlassesChoice.NEVER.toJson()))
    }
}
