package com.anezium.rokidbus.plugin.agents

/** One session on the phone's Sessions card. Nothing of the conversation is in it, only what names and places it. */
internal data class SessionRow(
    val key: String,
    val title: String,
    /** Provider, project, status, context use, and whether it waits on the wearer: one quiet line. */
    val detail: String,
    val waiting: Boolean,
    val onGlasses: Boolean,
    /** The session has ended: it cannot be given to the glasses. */
    val ended: Boolean,
    /** The first characters of the id, so two sessions with one title can be told apart. */
    val tag: String,
)

internal fun sessionRows(
    sessions: List<AgentSession>,
    choice: GlassesChoice,
    pendingKeys: Set<String>,
): List<SessionRow> = sessions.map { session ->
    val waiting = session.key in pendingKeys || session.pendingRequest != null
    val parts = listOfNotNull(
        if (waiting) "1 waiting" else null,
        providerName(session.provider),
        session.project?.takeIf(String::isNotBlank),
        statusWord(session.status),
        contextText(session.v2?.contextUsed, session.v2?.contextWindow),
        session.id.take(TAG_CHARS),
    )
    SessionRow(
        key = session.key,
        title = session.displayTitle,
        detail = parts.joinToString(" \u00b7 "),
        waiting = waiting,
        onGlasses = choice.provider != null && choice.runs(session),
        ended = session.status == AgentStatus.DONE,
        tag = session.id.take(TAG_CHARS),
    )
}

/** The line above the list: what the glasses show now. */
internal fun glassesLine(choice: GlassesChoice, rows: List<SessionRow>): String = when {
    choice.provider == null -> "The glasses show every session. Switch one on to give them just that one."
    rows.any { it.onGlasses } -> "On the glasses: ${rows.first { it.onGlasses }.title}"
    else -> "The session you chose is not running. Pick another for the glasses."
}

private const val TAG_CHARS = 4

private fun providerName(provider: AgentProvider) = when (provider) {
    AgentProvider.CLAUDE -> "Claude"
    AgentProvider.CODEX -> "Codex"
}

private fun statusWord(status: AgentStatus) = when (status) {
    AgentStatus.WORKING -> "working"
    AgentStatus.NEEDS_YOU -> "needs you"
    AgentStatus.IDLE -> "idle"
    AgentStatus.DONE -> "ended"
    AgentStatus.ERROR -> "error"
}

/** `139k of 1M, 14%`; null when the computer sent no usable numbers. */
internal fun contextText(used: Long?, window: Long?): String? {
    if (used == null || window == null || window <= 0 || used < 0) return null
    return "${tokens(used)} of ${tokens(window)}, ${(used * 100 / window)}%"
}

private fun tokens(count: Long): String = when {
    count >= 1_000_000 -> "${trim(count / 1_000_000.0)}M"
    count >= 1_000 -> "${count / 1_000}k"
    else -> count.toString()
}

private fun trim(value: Double): String =
    if (value == value.toLong().toDouble()) value.toLong().toString() else "%.1f".format(value)
