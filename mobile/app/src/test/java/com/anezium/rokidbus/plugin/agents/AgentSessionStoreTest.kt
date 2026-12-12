package com.anezium.rokidbus.plugin.agents

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class AgentSessionStoreTest {
    @Test
    fun mergesProvidersAndSortsByMissionControlRules() {
        val store = AgentSessionStore()
        store.replaceProvider(
            AgentProvider.CLAUDE,
            listOf(
                session("idle", AgentProvider.CLAUDE, AgentStatus.IDLE, activity = 90),
                session("working-old", AgentProvider.CLAUDE, AgentStatus.WORKING, activity = 100),
                session(
                    "need-new",
                    AgentProvider.CLAUDE,
                    AgentStatus.NEEDS_YOU,
                    pendingAt = 30,
                ),
            ),
            nowMs = 200,
        )
        store.replaceProvider(
            AgentProvider.CODEX,
            listOf(
                session("error", AgentProvider.CODEX, AgentStatus.ERROR, activity = 200),
                session("working-new", AgentProvider.CODEX, AgentStatus.WORKING, activity = 150),
                session(
                    "need-old",
                    AgentProvider.CODEX,
                    AgentStatus.NEEDS_YOU,
                    pendingAt = 20,
                ),
            ),
            nowMs = 200,
        )

        assertEquals(
            listOf("need-old", "need-new", "error", "working-new", "working-old", "idle"),
            store.sessions.value.map(AgentSession::id),
        )
    }

    @Test
    fun dropsOnlyDoneSessionsOlderThanThirtyMinutes() {
        val now = 2_000_000L
        val store = AgentSessionStore()
        store.replaceProvider(
            AgentProvider.CLAUDE,
            listOf(
                session(
                    "expired",
                    AgentProvider.CLAUDE,
                    AgentStatus.DONE,
                    activity = now - AgentSessionStore.DONE_RETENTION_MS - 1,
                ),
                session(
                    "kept",
                    AgentProvider.CLAUDE,
                    AgentStatus.DONE,
                    activity = now - AgentSessionStore.DONE_RETENTION_MS,
                ),
                session("unknown-time", AgentProvider.CLAUDE, AgentStatus.DONE),
            ),
            now,
        )

        assertFalse(store.sessions.value.any { it.id == "expired" })
        assertEquals(listOf("kept", "unknown-time"), store.sessions.value.map(AgentSession::id))
    }

    @Test
    fun pruneForgetsExpiredSessionsInsteadOfOnlyHidingThem() {
        val now = 2_000_000L
        val store = AgentSessionStore()
        val expired = session(
            "expired",
            AgentProvider.CLAUDE,
            AgentStatus.DONE,
            activity = now - AgentSessionStore.DONE_RETENTION_MS - 1,
        )
        store.replaceProvider(
            AgentProvider.CLAUDE,
            listOf(expired, session("live", AgentProvider.CLAUDE, AgentStatus.WORKING, activity = now)),
            now,
        )

        assertEquals(setOf(expired.key), store.prune(now))
        // Gone for good: pruning again has nothing left to drop.
        assertEquals(emptySet<String>(), store.prune(now))
        assertEquals(listOf("live"), store.sessions.value.map(AgentSession::id))
    }

    @Test
    fun only_a_removal_announces_a_session_end() {
        val store = AgentSessionStore()
        val ended = mutableListOf<String>()
        store.onSessionDeparted { ended += it }
        store.replaceLinkSessions(AgentProvider.AGENTD_PROVIDERS, listOf(session("a", AgentProvider.CLAUDE, AgentStatus.IDLE)), machineId = "A")

        // A board cleared by a stopped or dropped link is not the laptop ending its sessions.
        store.clearLinkSessions(AgentProvider.AGENTD_PROVIDERS)
        assertEquals(emptyList<String>(), ended)

        store.remove(AgentProvider.CLAUDE, "a", machineId = "A")
        assertEquals(listOf("claude:a"), ended)
    }

    @Test
    fun a_departure_nobody_heard_is_announced_on_the_next_snapshot() {
        val store = AgentSessionStore()
        val a = session("a", AgentProvider.CLAUDE, AgentStatus.IDLE)
        store.replaceLinkSessions(AgentProvider.AGENTD_PROVIDERS, listOf(a), machineId = "A")
        // No listener yet (the monitor service is starting): the record stays.
        store.replaceLinkSessions(AgentProvider.AGENTD_PROVIDERS, emptyList(), machineId = "A")

        val ended = mutableListOf<String>()
        store.onSessionDeparted { ended += it }
        store.replaceLinkSessions(AgentProvider.AGENTD_PROVIDERS, emptyList(), machineId = "A")
        assertEquals(listOf("claude:a"), ended)
        // Heard once, it is settled: the next snapshot says nothing more.
        store.replaceLinkSessions(AgentProvider.AGENTD_PROVIDERS, emptyList(), machineId = "A")
        assertEquals(listOf("claude:a"), ended)
    }

    @Test
    fun a_snapshot_marks_its_providers_as_seen() {
        val store = AgentSessionStore()
        assertEquals(emptySet<AgentProvider>(), store.snapshotSeen.value)
        store.replaceLinkSessions(
            setOf(AgentProvider.CLAUDE, AgentProvider.CODEX),
            listOf(session("a", AgentProvider.CLAUDE, AgentStatus.IDLE)),
            machineId = "mac-1",
        )
        assertEquals(setOf(AgentProvider.CLAUDE, AgentProvider.CODEX), store.snapshotSeen.value)
        store.replaceProvider(AgentProvider.CLAUDE, emptyList())
        assertEquals(setOf(AgentProvider.CLAUDE, AgentProvider.CODEX), store.snapshotSeen.value)
    }

    @Test
    fun a_cleared_board_is_not_a_snapshot() {
        val store = AgentSessionStore()
        store.replaceLinkSessions(AgentProvider.AGENTD_PROVIDERS, emptyList(), machineId = "mac-1")
        store.clearLinkSessions(setOf(AgentProvider.CLAUDE))
        assertEquals(setOf(AgentProvider.CODEX), store.snapshotSeen.value)
    }

    private fun session(
        id: String,
        provider: AgentProvider,
        status: AgentStatus,
        activity: Long? = null,
        pendingAt: Long? = null,
    ) = AgentSession(
        id = id,
        provider = provider,
        title = id,
        status = status,
        lastActivityAt = activity,
        pendingRequest = pendingAt?.let {
            AgentPendingRequest(PendingRequestKind.PERMISSION, "Approve", it)
        },
    )
}
