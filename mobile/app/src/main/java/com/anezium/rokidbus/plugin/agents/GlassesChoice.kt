package com.anezium.rokidbus.plugin.agents

import org.json.JSONObject

/**
 * The one session the glasses follow, as the wearer chose it on the phone. [key] is an
 * [AgentSession.key] (`provider:id`); [machineId] pins it to the computer that reported it, when that
 * is known. [ended] says a snapshot of the session's provider no longer listed it; it is kept so the
 * phone can say so, and cleared when the same key reports again (a `--resume` of the same id).
 *
 * A choice whose key names no known provider is not a choice: it reads as [NEVER].
 */
internal data class GlassesChoice(
    val machineId: String? = null,
    val key: String? = null,
    val ended: Boolean = false,
) {
    val provider: AgentProvider?
        get() = key?.substringBefore(':', "")?.let(AgentProvider::fromWire)

    fun toJson(): String = JSONObject().apply {
        if (provider != null) {
            put("key", key)
            machineId?.let { put("machineId", it) }
            if (ended) put("ended", true)
        }
    }.toString()

    /** Whether the glasses may show an alert or notice of [sessionKey]: always when nothing was chosen, never once the chosen one ended. */
    fun showsOnGlasses(sessionKey: String): Boolean = provider == null || (key == sessionKey && !ended)

    fun matches(session: AgentSession): Boolean =
        key != null && session.key == key &&
            (machineId == null || session.machineId == null || session.machineId == machineId)

    /**
     * [session] is the chosen one and still running. agentd marks a Claude session `done` when it ends (an
     * exit or a `/clear`) and keeps the row for half an hour, so a done row is a session that is gone.
     */
    fun runs(session: AgentSession): Boolean = matches(session) && session.status != AgentStatus.DONE

    companion object {
        val NEVER = GlassesChoice()

        /** The choice for [key] among [sessions] (to pin its computer); null, or a key of no known provider, is [NEVER]. */
        fun choosing(key: String?, sessions: List<AgentSession>): GlassesChoice {
            val chosen = key ?: return NEVER
            val machineId = sessions.firstOrNull { it.key == chosen }?.machineId
            return GlassesChoice(machineId = machineId, key = chosen).takeIf { it.provider != null } ?: NEVER
        }

        fun fromJson(raw: String?): GlassesChoice {
            val json = raw?.let { runCatching { JSONObject(it) }.getOrNull() } ?: return NEVER
            val key = json.opt("key") as? String ?: return NEVER
            val read = GlassesChoice(
                machineId = (json.opt("machineId") as? String)?.takeIf(String::isNotBlank),
                key = key,
                ended = json.optBoolean("ended", false),
            )
            return if (read.provider == null) NEVER else read
        }
    }
}

/** What the glasses may show; see the design's choice-states table. */
internal enum class GlassesView {
    /** Never chosen: today's board, every session. */
    ALL,

    /** Chosen and listed: that session only. */
    SESSION,

    /** Chosen, but the computer has not reported since the app started, or the link is down. */
    WAITING,

    /** Chosen, the computer reported, and the session is not in its list. */
    ENDED,
}

internal data class GlassesVisibility(val view: GlassesView, val sessions: List<AgentSession>)

/**
 * [seen] is the providers a snapshot has arrived for since the app started. A snapshot of one provider
 * says nothing about another's sessions, and a link that is down says nothing about any: those wait,
 * they never end the choice and never fall back to the all-session board.
 */
internal fun GlassesChoice.resolve(
    sessions: List<AgentSession>,
    seen: Set<AgentProvider>,
    linkUp: Boolean,
): GlassesVisibility {
    val chosen = provider ?: return GlassesVisibility(GlassesView.ALL, sessions)
    if (!linkUp || chosen !in seen) return GlassesVisibility(GlassesView.WAITING, emptyList())
    val match = sessions.firstOrNull(::runs)
    return if (match != null) {
        GlassesVisibility(GlassesView.SESSION, listOf(match))
    } else {
        GlassesVisibility(GlassesView.ENDED, emptyList())
    }
}

/** The choice with [GlassesChoice.ended] brought up to date with what the computer last reported. */
internal fun GlassesChoice.reconcile(sessions: List<AgentSession>, seen: Set<AgentProvider>): GlassesChoice {
    val chosen = provider ?: return this
    if (chosen !in seen) return this
    val ended = sessions.none(::runs)
    return if (ended == this.ended) this else copy(ended = ended)
}
