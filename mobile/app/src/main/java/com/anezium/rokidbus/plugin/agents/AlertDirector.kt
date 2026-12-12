package com.anezium.rokidbus.plugin.agents

import com.anezium.rokidbus.client.plugin.NexusNotice
import com.anezium.rokidbus.client.plugin.NexusNoticeCloseReason
import com.anezium.rokidbus.client.plugin.NexusNoticeUpdate
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** The glasses side of the alerts: implemented by the plugin service, which owns the bus client. */
interface AlertGlasses {
    /** True when the hub took the band. */
    fun showBand(notice: NexusNotice): Boolean

    /** True when the band for the current alert took the refresh. */
    fun updateBand(update: NexusNoticeUpdate): Boolean
    fun hideBand()
    fun brief(title: String, body: String)

    /** Several briefs in one band, one per line. */
    fun briefLines(title: String, lines: List<String>) = brief(title, lines.joinToString(" · "))

    /** A fresh alert's band was taken: make its sound, if the phone and the wearer allow it. */
    fun playSound(sound: AlertSound) = Unit

    /** A Done or error band was tapped: open the output reader, summary first. */
    fun openOutput(alert: AgentdAction.Alert)
    fun openDecision(alert: AgentdAction.Alert)
    fun openQuestion(alert: AgentdAction.Alert)

    /** The decision or question card bound to [alertId] answers nothing any more. */
    fun invalidate(alertId: String)
}

/**
 * Owns the one [AlertCoordinator] (R72) and is the only thing that calls it:
 * everything arrives through [post], which runs the work one piece at a time,
 * in order, so the coordinator is never touched from two threads. Its effects
 * are applied to the glasses, and `Send` lines go to agentd through the wire,
 * which classifies each one by its type.
 *
 * Card lifetime: a band stays up for the wearer's "Alert stays on screen" ([dwellMs]), counted from
 * the glasses' own shown report, then this director takes it down ([AlertCoordinator.onDwellElapsed])
 * without telling agentd anything: agentd measures the same dwell from the `alert_shown` it got, keeps
 * the alert pending, and sends it again as a reminder. Before this, nothing on the phone took a band
 * down: the hub's own ttl did (45 s for an approval or question, 12 s for Done and error), whatever the
 * setting said. The ttl stays on the band as the backstop for a phone that cannot run the timer.
 *
 * It keeps what the SDK does not tell it. A notice close carries no identity, so
 * the director remembers which alert's band it put up last and passes that id to
 * the coordinator. It also owns the band slot: a brief message never replaces an
 * alert band that is up.
 */
class AlertDirector(
    private val coordinator: AlertCoordinator,
    private val write: (String) -> AgentdWire.Result,
    private val secure: () -> Boolean,
    private val glasses: () -> AlertGlasses?,
    private val post: (() -> Unit) -> Unit,
    /** Runs [work] after the delay and returns what cancels it; the lost-close fallback of a brief. */
    private val schedule: (Long, () -> Unit) -> (() -> Unit) = { _, _ -> {} },
    /** What the settings screen reads: every alert the glasses showed, and how it ended. */
    private val history: AlertHistory = AlertHistory(System::currentTimeMillis),
    private val historyPolicy: () -> HistoryPolicy = { HistoryPolicy.DEFAULT },
    /** A session's heading for the history; null when the board has none. */
    private val headingOf: (String) -> String? = { null },
    /** The wearer's sound choice for each alert state, read as each band goes up (U19). */
    private val soundPrefs: () -> SoundPrefs = { SoundPrefs() },
    /** The wearer's "Alert stays on screen", read as each band goes up. */
    private val dwellMs: () -> Long = { AlertNotices.DEFAULT_DWELL_MS },
) {
    /** The alert whose band the director put up and has not seen end. Only [post]ed work touches it. */
    private var bandId: String? = null

    /**
     * Counts the bands taken. Read when a report arrives, outside [post], so a
     * report for a band that a queued show has since replaced counts for nothing.
     */
    @Volatile private var bandSerial = 0L

    /** An alert whose band the hub took from us (REPLACED) or timed out: its next frame re-shows it. */
    private var goneId: String? = null

    /** Cancels the dwell timer of the band up now; it starts at the glasses' shown report and ends with the band. */
    private var dwellTimer: (() -> Unit)? = null
    private var dwellFor: String? = null

    /** Cancels the ttl extension of a band whose lifetime exceeds one hub ttl. */
    private var keepAliveTimer: (() -> Unit)? = null

    /**
     * Briefs wait here while an alert band is up or an earlier brief is on screen:
     * a brief never replaces either (R94, R100). They show one at a time, oldest first.
     * [safety] is set by the code path that makes the brief, never read from its
     * text, so agentd's words cannot pass as one (R101). A safety brief that has
     * merged others holds their [lines].
     */
    private class Brief(
        val title: String,
        val body: String,
        val safety: Boolean,
        val lines: List<String> = emptyList(),
    ) {
        val key get() = "$title\u0000$body"
        fun has(text: String) = body == text || text in lines
    }

    private val briefs = ArrayDeque<Brief>()
    private var onScreen: Brief? = null
    private var briefTimer: (() -> Unit)? = null

    private var boardKeys: Set<String> = emptySet()

    /** The alert each written follow-up answered, by its msgId, until agentd's ack. */
    private val followupAlerts = LinkedHashMap<String, String>()

    private val _waiting = MutableStateFlow(0)

    private val _pending = MutableStateFlow<List<AgentdAction.Alert>>(emptyList())

    /**
     * The approvals and questions still pending whose card left the glasses. The board marks their sessions
     * and the session's control menu offers to bring the card back ([reopen]).
     */
    val pending: StateFlow<List<AgentdAction.Alert>> = _pending.asStateFlow()

    /** The wearer picked "Answer" on a session's menu: the hidden card of [alertId] comes back like a reminder. */
    fun reopen(alertId: String) = post { apply(coordinator.reopen(alertId)) }

    /** The current alert's `+N waiting`, for the board's own row; it follows the coordinator after every change. */
    val waiting: StateFlow<Int> = _waiting.asStateFlow()

    fun onEvent(event: AgentdEvent) = post {
        when (event) {
            is AgentdEvent.LinkUp -> {
                goneId = null
                apply(coordinator.onLinkUp())
            }
            is AgentdEvent.LinkDown -> apply(coordinator.onLinkDown())
            is AgentdEvent.Action -> when (val action = event.action) {
                is AgentdAction.Alert -> apply(coordinator.onAlert(reshowIfGone(action)))
                is AgentdAction.AlertClosed -> apply(coordinator.onAlertClosed(action.id, action.reason))
                is AgentdAction.FollowupClosed -> apply(coordinator.invalidateSession(action.sessionKey))
                is AgentdAction.Ack -> {
                    onFollowupAck(action)
                    apply(coordinator.onAck(action))
                }
                else -> Unit
            }
        }
    }

    /** The sessions on the board now; one that left takes its bound cards with it. */
    /** The wearer chose another session for the glasses; see [AlertCoordinator.onGlassesChoiceChanged]. */
    fun onGlassesChoiceChanged() = post { apply(coordinator.onGlassesChoiceChanged()) }

    fun onBoard(keys: Set<String>) = post {
        val gone = boardKeys - keys
        boardKeys = keys
        // Only the cards go: an empty board is also what a stopped monitor or a dropped link leaves, and
        // says nothing of the laptop's sessions. The history waits for [onSessionEnded].
        gone.forEach { apply(coordinator.invalidateSession(it)) }
    }

    /**
     * [sessionKey] left for good: agentd reported it removed over a live link, or its own machine's
     * snapshot omitted it. What it still waited on is gone with it.
     */
    fun onSessionEnded(sessionKey: String) = post {
        history.onSessionGone(sessionKey)
        apply(coordinator.invalidateSession(sessionKey))
    }

    /**
     * A `followup` for [sessionKey] was written to agentd: the wearer replied to its Done or error.
     * Called only for a frame the wire reported Sent. [msgId] stays bound to that alert's entry, so a
     * refusal of the follow-up can say so there.
     */
    fun onFollowupWritten(sessionKey: String, msgId: String) = post {
        val alertId = history.onReplied(sessionKey) ?: return@post
        followupAlerts[msgId] = alertId
        while (followupAlerts.size > MAX_FOLLOWUPS) followupAlerts.remove(followupAlerts.keys.first())
    }

    private fun onFollowupAck(ack: AgentdAction.Ack) {
        val alertId = followupAlerts.remove(ack.msgId) ?: return
        if (ack.result != "rejected") return
        val why = ControlMenu.followupHint(ack.error)
            ?: ack.error?.singleLine(ERROR_CHARS)?.takeIf(String::isNotBlank)
            ?: "refused"
        history.onActionRejected(alertId, why)
    }

    /**
     * A press on the band's action row. Between LinkDown and LinkUp the link is not secure, so nothing steers.
     * A band this director never put up (the monitor service restarted under it) answers nothing, and says so.
     */
    fun onBandAction(action: String) = post {
        val id = bandId ?: return@post orphanedBand()
        // The wearer is working with this band: it is theirs until they or the hub's ttl end it.
        cancelDwell()
        apply(coordinator.onAction(id, action, secure()))
    }

    /** The single confirm of an interactive band: display evidence, and for Done or error the reader. */
    fun onBandInput() = post {
        val id = bandId ?: return@post orphanedBand()
        val alert = coordinator.current?.takeIf { it.id == id } ?: return@post
        cancelDwell()
        apply(coordinator.onShownEvidence(id))
        if (alert.kind == AlertKind.DONE || alert.kind == AlertKind.ERROR) {
            history.onDismissed(id, read = true)
            glasses()?.openOutput(alert)
        }
    }

    /** Onboarding's test alert, through the coordinator and onto the band like any other (never to agentd). */
    fun raiseLocalTestAlert(provider: AgentProvider) = post { apply(coordinator.raiseLocalTestAlert(provider)) }

    /**
     * The hub's `/notice/shown` for the band up now: display evidence (R33). It
     * counts for the band that was up when it arrived, never for one that has
     * replaced it since. Without the hub's ack, input, actions and the wearer's
     * close stay the only evidence.
     */
    fun onBandShown() {
        val serial = bandSerial
        post {
            val id = bandId ?: return@post
            if (serial != bandSerial || coordinator.current?.id != id) return@post
            apply(coordinator.onShownEvidence(id))
            startDwell(id)
        }
    }

    fun onBandClosed(reason: NexusNoticeCloseReason) = post {
        val id = bandId ?: return@post
        // This plugin's own hide: the coordinator already moved on.
        if (reason == NexusNoticeCloseReason.OWNER) return@post
        bandId = null
        cancelTimers()
        // Another plugin took the band, or it ran out unseen: either way no band of ours is
        // up, and the next frame for this alert must show it again (R93). A band that ran out
        // after the glasses reported it shown has had its dwell: agentd's reminder is the way back.
        val seenOnGlasses = coordinator.hasEvidence(id)
        goneId = id.takeIf {
            reason == NexusNoticeCloseReason.REPLACED || (reason == NexusNoticeCloseReason.TIMEOUT && !seenOnGlasses)
        }
        apply(coordinator.onBandClosed(id, reason))
    }

    /**
     * A message for the wearer that is not an alert. It waits while an alert band
     * is up or an earlier brief is showing, in a queue of [MAX_BRIEFS] that holds
     * the same text once (also against the brief on screen). A full queue drops
     * its oldest ordinary brief. A [safety] brief is never dropped for an ordinary
     * one; if only safety briefs fill the queue they merge into one band that keeps
     * the newest [MERGED_LINES] lines. What matters lasts on the board and the
     * menu; a brief is an extra.
     */
    fun onBrief(title: String, body: String, safety: Boolean = false) = post {
        enqueue(Brief(title, body, safety))
        settle()
    }

    /**
     * The band a brief was on is gone: the next one may show. Another plugin
     * taking it is not a close we can wait on, so that slot is held until the
     * brief's own timer says it is over.
     */
    fun onBriefClosed(reason: NexusNoticeCloseReason = NexusNoticeCloseReason.TIMEOUT) = post {
        if (reason == NexusNoticeCloseReason.REPLACED) return@post
        briefDone()
        settle()
    }

    /** A confirm from a decision or question card bound to [alertId]. */
    fun onCardConfirm(alertId: String, action: String) = post {
        apply(coordinator.onCardConfirm(alertId, action, secure()))
    }

    /** The answers from the question card bound to [alertId]; the coordinator builds the frame and gates it. */
    fun onQuestionConfirm(alertId: String, answers: Map<String, Any>) = post {
        apply(coordinator.onQuestionConfirm(alertId, answers, secure()))
    }

    private fun orphanedBand() {
        enqueue(Brief(AlertCoordinator.NO_LONGER_WAITING, AlertCoordinator.NO_LONGER_WAITING_BODY, safety = true))
        settle()
    }

    private fun apply(effects: List<AlertCoordinator.Effect>) {
        applyEffects(effects)
        history.pruneNow(historyPolicy())
        _waiting.value = coordinator.current?.waiting ?: 0
        _pending.value = coordinator.hiddenAlerts()
        settle()
    }

    /** Shows the next brief when the slot is free. */
    private fun settle() {
        if (bandId == null && onScreen == null) {
            val next = briefs.removeFirstOrNull()
            val g = glasses()
            if (next != null && g != null) {
                if (next.lines.size > 1) g.briefLines(next.title, next.lines) else g.brief(next.title, next.body)
                onScreen = next
                // A brief's own ttl is 8 s; past this a close that never came is assumed lost.
                briefTimer = schedule(BRIEF_STALE_MS) { post { briefDone(); settle() } }
            }
        }
    }

    private fun briefDone() {
        briefTimer?.invoke()
        briefTimer = null
        onScreen = null
    }

    private fun enqueue(brief: Brief) {
        if ((briefs.asSequence() + listOfNotNull(onScreen)).any { same(it, brief) }) return
        if (briefs.size >= MAX_BRIEFS) {
            val ordinary = briefs.indexOfFirst { !it.safety }
            if (ordinary >= 0) {
                briefs.removeAt(ordinary)
            } else {
                // Every slot holds a safety brief: one band carries the newest of them.
                val lines = briefs.flatMap { it.lines.ifEmpty { listOf(line(it)) } }.takeLast(MERGED_LINES)
                val merged = Brief(briefs.last().title, lines.last(), safety = true, lines = lines)
                briefs.clear()
                briefs.addLast(merged)
            }
        }
        briefs.addLast(brief)
    }

    /** The text of one brief inside a merged band: its body, or its title when it has none. */
    private fun line(brief: Brief): String = brief.body.ifBlank { brief.title }
    /** The same message: identical text, or a safety line already inside a merged band. */
    private fun same(shown: Brief, brief: Brief): Boolean =
        shown.key == brief.key || (brief.safety && shown.safety && shown.has(brief.body))


    private fun applyEffects(effects: List<AlertCoordinator.Effect>) {
        for (effect in effects) {
            when (effect) {
                is AlertCoordinator.Effect.Show -> showBand(effect.alert, effect.wake, effect.sound)
                is AlertCoordinator.Effect.Update -> updateBand(effect.alert)
                AlertCoordinator.Effect.Hide -> {
                    cancelTimers()
                    bandId = null
                    goneId = null
                    glasses()?.hideBand()
                }
                is AlertCoordinator.Effect.Send -> {
                    val result = write(effect.line)
                    // Only a frame the wire wrote counts as the wearer's answer (a refusal is told by its brief).
                    effect.attempt?.takeIf { result == AgentdWire.Result.Sent }
                        ?.let { history.onActionAttempted(it.alertId, it.label) }
                }
                is AlertCoordinator.Effect.Dismissed -> history.onDismissed(effect.alertId)
                is AlertCoordinator.Effect.Rejected -> history.onActionRejected(effect.alertId, effect.error)
                is AlertCoordinator.Effect.Closed -> history.onClosed(effect.alertId, effect.reason)
                // The coordinator's refusal briefs are Not sent; that title is ours, never agentd's.
                is AlertCoordinator.Effect.Brief -> onBrief(
                    effect.title,
                    effect.body,
                    safety = effect.title == AlertCoordinator.NOT_SENT,
                )
                is AlertCoordinator.Effect.Invalidate -> glasses()?.invalidate(effect.alertId)
                is AlertCoordinator.Effect.OpenDecision -> glasses()?.openDecision(effect.alert)
                is AlertCoordinator.Effect.OpenQuestion -> glasses()?.openQuestion(effect.alert)
            }
        }
    }

    private fun showBand(alert: AgentdAction.Alert, wake: Boolean, sound: Boolean = false) {
        cancelTimers()
        val dwell = dwellMs()
        val taken = glasses()?.showBand(AlertNotices.build(alert, wake = wake, dwellMs = dwell)) == true
        if (!taken) {
            // No band is up for this alert, so the coordinator must not refresh one;
            // agentd's next retry shows it again.
            bandId = null
            apply(coordinator.onBandClosed(alert.id, NexusNoticeCloseReason.DISCONNECT))
            return
        }
        bandId = alert.id
        armKeepAlive(alert.id, dwell)
        history.onShown(alert, headingOf(alert.sessionKey) ?: alert.sessionKey.substringAfter(':'))
        bandSerial++
        goneId = null
        // The alert took the slot from whatever brief was on it.
        briefDone()
        // The coordinator marks only a NEW band as a sound, never a retry. A reminder is asked
        // too: the policy keeps it silent unless the wearer chose a sound for reminders.
        if (sound || alert.reason == AlertReason.REMINDER) {
            val provider = AgentProvider.fromWire(alert.sessionKey.substringBefore(':'))
            val heard = provider?.let { AlertSoundPolicy.sound(alert.kind, it, alert.reason, soundPrefs()) }
            if (heard != null && heard != AlertSound.None) glasses()?.playSound(heard)
        }
    }

    /** The glasses reported [id]'s band shown: from now it stays for the wearer's dwell, then leaves. */
    private fun startDwell(id: String) {
        if (dwellFor == id || bandId != id) return
        cancelDwell()
        dwellFor = id
        val dwell = dwellMs().coerceIn(MIN_DWELL_MS, AlertNotices.MAX_DWELL_MS)
        dwellTimer = schedule(dwell) {
            post {
                if (dwellFor != id) return@post
                dwellTimer = null
                dwellFor = null
                if (bandId == id) apply(coordinator.onDwellElapsed(id))
            }
        }
    }

    private fun cancelDwell() {
        dwellTimer?.invoke()
        dwellTimer = null
        dwellFor = null
    }

    /** One hub ttl is shorter than a long dwell: stretch it once, before it runs out. */
    private fun armKeepAlive(id: String, dwell: Long) {
        if (AlertNotices.lifetimeMs(dwell) <= AlertNotices.MAX_TTL_MS) return
        keepAliveTimer = schedule(AlertNotices.KEEP_ALIVE_AT_MS) {
            post {
                keepAliveTimer = null
                if (bandId == id) glasses()?.updateBand(AlertNotices.keepAlive(dwell))
            }
        }
    }

    private fun cancelTimers() {
        cancelDwell()
        keepAliveTimer?.invoke()
        keepAliveTimer = null
    }

    /**
     * A frame for an alert whose band was taken or timed out is a retry of it,
     * whatever agentd called it: the coordinator ignores an update for a band that
     * is not up, and the wearer would never see the alert again.
     */
    private fun reshowIfGone(alert: AgentdAction.Alert): AgentdAction.Alert =
        if (alert.id == goneId && alert.reason == AlertReason.UPDATE) {
            alert.copy(reason = AlertReason.RETRY)
        } else {
            alert
        }

    private fun updateBand(alert: AgentdAction.Alert) {
        val refreshed = bandId == alert.id &&
            glasses()?.updateBand(AlertNotices.update(alert)) == true
        // A band that is gone or overwritten is shown again, without waking anyone.
        if (!refreshed) showBand(alert, wake = false)
    }

    private companion object {
        const val MAX_BRIEFS = 4
        const val MAX_FOLLOWUPS = 32
        const val MIN_DWELL_MS = 1_000L
        const val ERROR_CHARS = 120

        const val MERGED_LINES = 6

        /** A brief's own ttl is 8 s; past this a missing close is assumed lost. */
        const val BRIEF_STALE_MS = 10_000L
    }
}

/**
 * Where a notice close goes. A v2 band's own close clears the service's flag
 * BEFORE the director hears of it: the director's work can run inline, and the
 * attention it triggers on a free slot must see the band as gone.
 */
internal fun routeNoticeClose(
    reason: NexusNoticeCloseReason,
    v2BandUp: Boolean,
    clearV2: () -> Unit,
    band: (NexusNoticeCloseReason) -> Unit,
    brief: (NexusNoticeCloseReason) -> Unit,
) {
    if (!v2BandUp) {
        brief(reason)
        return
    }
    // Our own hide already cleared it; any other close means no band of ours is up.
    if (reason != NexusNoticeCloseReason.OWNER) clearV2()
    band(reason)
}
