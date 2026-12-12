package com.anezium.rokidbus.plugin.agents

import android.view.KeyEvent
import com.anezium.rokidbus.client.plugin.NexusCard
import com.anezium.rokidbus.client.plugin.NexusNotice
import com.anezium.rokidbus.client.plugin.NexusNoticeUpdate
import com.anezium.rokidbus.client.plugin.NexusSdkResult
import com.anezium.rokidbus.client.plugin.NexusSpeechStopReason
import com.anezium.rokidbus.plugin.agents.service.CoderRuntime
import com.anezium.rokidbus.plugin.agents.service.FakeLinkCore
import com.anezium.rokidbus.plugin.agents.service.GlassesLinkHealer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import java.util.concurrent.TimeUnit
import com.anezium.rokidbus.phone.GlassesDeviceInfo
import com.anezium.rokidbus.shared.LinkStateBits
import com.anezium.rokidbus.shared.plugin.NexusInputEvent
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLooper

/** The Agents code on the glasses, through [com.anezium.rokidbus.phone.GlassesSurface] and nothing else. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class AgentsCoreTest {
    private val glasses = FakeGlassesSurface()
    private lateinit var core: AgentsCore

    @Before
    fun setUp() {
        // The service's healer, with the link up, so a tap reuses it and the speech starts as it always did.
        attachHealer()
        core = AgentsCore(glasses, RuntimeEnvironment.getApplication())
        core.start()
        idle()
    }

    @After
    fun tearDown() {
        CoderRuntime.attachHealer(null)
        healerScope.cancel()
        core.close()
        idle()
        AgentsRuntime.hudOpen = false
        // The store and the saved choice are process-wide: leave them as a fresh app has them.
        AgentsRuntime.store.closeConversation()
        AgentsRuntime.store.clearLinkSessions(AgentProvider.AGENTD_PROVIDERS)
        AgentsRuntime.store.setConnection(AgentProvider.CLAUDE, ConnectionState.DISCONNECTED)
        AgentsConfigStore(RuntimeEnvironment.getApplication()).saveGlassesChoice(GlassesChoice.NEVER)
    }

    private fun idle() = ShadowLooper.idleMainLooper()

    private fun key(code: Int) = NexusInputEvent("agents", code, KeyEvent.ACTION_DOWN)

    private fun text(card: NexusCard): String =
        (listOfNotNull(card.title, card.subtitle, card.footer) + card.lines +
            card.richLines.orEmpty().flatMap { listOfNotNull(it.text, it.sub) }).joinToString("\n")

    private fun lastCard(): NexusCard = when (val call = glasses.calls.last {
        it is FakeGlassesSurface.Call.ShowCard || it is FakeGlassesSurface.Call.UpdateCard
    }) {
        is FakeGlassesSurface.Call.ShowCard -> call.card
        is FakeGlassesSurface.Call.UpdateCard -> call.card
        else -> error("not a card")
    }

    @Test
    fun start_attaches_to_the_surface_and_close_detaches() {
        assertEquals(1, glasses.attaches)
        assertSame(core, glasses.listener)
        assertNotNull(glasses.notices)
        assertSame(core, AgentsRuntime.alertGlasses)

        core.close()

        assertNull(glasses.listener)
        assertNull(glasses.notices)
        assertNull(AgentsRuntime.alertGlasses)
    }

    @Test
    fun an_open_shows_the_board_and_a_close_stops_drawing() {
        glasses.open()

        assertEquals(1, glasses.callsOf<FakeGlassesSurface.Call.ShowCard>().size)
        assertTrue(AgentsRuntime.hudOpen)

        glasses.close()
        glasses.calls.clear()
        core.brief("Computer linked", "its sessions appear here")

        assertFalse(AgentsRuntime.hudOpen)
        assertTrue(glasses.calls.none { it is FakeGlassesSurface.Call.ShowCard || it is FakeGlassesSurface.Call.UpdateCard })
    }

    @Test
    fun back_on_the_board_hides_the_surface() {
        glasses.open()
        glasses.calls.clear()

        glasses.listener!!.onInput(key(KeyEvent.KEYCODE_BACK))

        assertEquals(listOf(FakeGlassesSurface.Call.Hide), glasses.calls)
    }

    @Test
    fun a_band_tap_while_closed_adopts_the_hud() {
        core.brief("Computer linked", "its sessions appear here")
        glasses.calls.clear()

        glasses.notices!!.onInput(key(KeyEvent.KEYCODE_ENTER))

        // A show while closed is the adoption: the hub answers it with an open.
        assertEquals(1, glasses.callsOf<FakeGlassesSurface.Call.ShowCard>().size)
        glasses.open("adopted")
        assertEquals(2, glasses.callsOf<FakeGlassesSurface.Call.ShowCard>().size)
    }

    @Test
    fun an_alert_band_goes_through_the_surface_notice() {
        val notice = NexusNotice(title = "Claude needs approval", body = "Bash")

        assertTrue(core.showBand(notice))
        assertTrue(core.updateBand(NexusNoticeUpdate(title = "Claude needs approval", body = "Edit")))
        core.hideBand()

        assertEquals(
            listOf(
                FakeGlassesSurface.Call.ShowNotice(notice),
                FakeGlassesSurface.Call.UpdateNotice(NexusNoticeUpdate(title = "Claude needs approval", body = "Edit")),
                FakeGlassesSurface.Call.HideNotice,
            ),
            glasses.calls,
        )
    }

    @Test
    fun no_band_is_raised_where_the_glasses_have_no_notice_surface() {
        glasses.state = glasses.state.copy(noticeSupported = false)

        assertFalse(core.showBand(NexusNotice(title = "Claude needs approval")))
        core.brief("Computer linked", "its sessions appear here")

        assertTrue(glasses.calls.isEmpty())
    }

    @Test
    fun a_spoken_cue_speaks_on_the_glasses_with_a_fresh_utterance_each_time() {
        glasses.listener!!.onStateChanged(glasses.state.copy(linkState = LinkStateBits.GLASSES_WORN))
        glasses.listener!!.onDeviceInfo(GlassesDeviceInfo("Rokid", 80, 7, 5, "1.0", false, "on"))

        core.playSound(AlertSound.Speak("Claude is done"))
        core.playSound(AlertSound.Speak("Claude is done"))

        val spoken = glasses.callsOf<FakeGlassesSurface.Call.Speak>()
        assertEquals(listOf("Claude is done", "Claude is done"), spoken.map { it.text })
        assertNotEquals(spoken[0].utteranceId, spoken[1].utteranceId)
    }

    @Test
    fun muted_glasses_hear_no_cue() {
        glasses.listener!!.onDeviceInfo(GlassesDeviceInfo("Rokid", 80, 0, 5, "1.0", false, "on"))

        core.playSound(AlertSound.Speak("Claude is done"))

        assertTrue(glasses.callsOf<FakeGlassesSurface.Call.Speak>().isEmpty())
    }

    @Test
    fun voice_runs_on_the_glasses_speech_and_stops_through_its_handle() {
        glasses.open()

        core.startVoice(VoiceTarget.Approval("a1"))
        val run = glasses.speech.single()
        assertEquals(FakeGlassesSurface.Call.StartSpeech("auto"), glasses.calls.last { it is FakeGlassesSurface.Call.StartSpeech })
        run.listener.onStarted(true)
        core.invalidate("a1")

        assertEquals(1, run.stops)
    }

    // ------------------------------------------------------- every voice tap makes sure of the glasses link first

    private val bonded = LinkStateBits.GLASSES_BT_BONDED_OR_PHONE_CONNECTED
    private val linkCore = FakeLinkCore().apply { state = bonded or LinkStateBits.CXR_CONTROL_UP }
    private val healerScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var monitoring = true

    /** The service's healer on [linkCore], which starts with the link up: a tap then reuses it. */
    // ----------------------------------------------------------- the session the glasses follow

    private val alpha = AgentSession(id = "a", provider = AgentProvider.CLAUDE, title = "Alpha", status = AgentStatus.WORKING)
    private val beta = AgentSession(id = "b", provider = AgentProvider.CLAUDE, title = "Beta", status = AgentStatus.IDLE)

    private fun choose(session: AgentSession) =
        AgentsConfigStore(RuntimeEnvironment.getApplication()).saveGlassesChoice(GlassesChoice(key = session.key))

    private fun report(vararg sessions: AgentSession) {
        AgentsRuntime.store.setConnection(AgentProvider.CLAUDE, ConnectionState.CONNECTED)
        AgentsRuntime.store.replaceLinkSessions(AgentProvider.AGENTD_PROVIDERS, sessions.toList(), machineId = null)
        // The board redraws after a short settle, so let that time pass.
        ShadowLooper.idleMainLooper(1, TimeUnit.SECONDS)
    }

    @Test
    fun with_a_chosen_session_the_board_lists_only_it() {
        report(alpha, beta)
        choose(alpha)
        glasses.open()
        idle()

        val board = text(lastCard())
        assertTrue(board, board.contains("Alpha"))
        assertFalse(board, board.contains("Beta"))
    }

    @Test
    fun navigation_and_enter_cannot_reach_another_session() {
        report(alpha, beta)
        choose(alpha)
        glasses.open()
        repeat(6) {
            core.onInput(key(KeyEvent.KEYCODE_DPAD_DOWN))
            idle()
            assertFalse(text(lastCard()).contains("Beta"))
        }
        core.onInput(key(KeyEvent.KEYCODE_ENTER))
        idle()
        assertFalse(text(lastCard()).contains("Beta"))
    }

    @Test
    fun never_chosen_keeps_todays_board() {
        report(alpha, beta)
        glasses.open()
        idle()

        val board = text(lastCard())
        assertTrue(board, board.contains("Alpha") && board.contains("Beta"))
    }

    @Test
    fun waiting_and_ended_show_their_card_not_the_board() {
        choose(alpha)
        glasses.open()
        idle()
        assertTrue(text(lastCard()), text(lastCard()).contains(BoardModel.WAITING_COMPUTER))

        report(beta)
        assertTrue(text(lastCard()), text(lastCard()).contains(BoardModel.PICK_ON_PHONE))
        assertFalse(text(lastCard()), text(lastCard()).contains("Beta"))

        report(alpha, beta)
        assertTrue(text(lastCard()), text(lastCard()).contains("Alpha"))
    }

    @Test
    fun a_switch_closes_what_was_open_on_the_old_session_and_shows_only_the_new_one() {
        report(alpha, beta)
        glasses.open()
        idle()
        core.onInput(key(KeyEvent.KEYCODE_ENTER))
        idle()
        assertNotNull(AgentsRuntime.store.conversation.value)

        core.chooseGlassesSession(beta.key)
        ShadowLooper.idleMainLooper(1, TimeUnit.SECONDS)

        assertNull(AgentsRuntime.store.conversation.value)
        val board = text(lastCard())
        assertTrue(board, board.contains("Beta") && !board.contains("Alpha"))
        assertEquals(beta.key, AgentsConfigStore(RuntimeEnvironment.getApplication()).glassesChoice().key)
    }

    @Test
    fun a_to_b_to_a_in_quick_succession_ends_clean_on_a() {
        report(alpha, beta)
        glasses.open()
        idle()
        core.chooseGlassesSession(alpha.key)
        core.chooseGlassesSession(beta.key)
        core.chooseGlassesSession(alpha.key)
        ShadowLooper.idleMainLooper(5, TimeUnit.SECONDS)

        val board = text(lastCard())
        assertTrue(board, board.contains("Alpha") && !board.contains("Beta"))
        assertNull(AgentsRuntime.store.conversation.value)
    }

    @Test
    fun choosing_null_returns_to_the_board_of_every_session() {
        report(alpha, beta)
        glasses.open()
        core.chooseGlassesSession(alpha.key)
        ShadowLooper.idleMainLooper(1, TimeUnit.SECONDS)
        core.chooseGlassesSession(null)
        ShadowLooper.idleMainLooper(1, TimeUnit.SECONDS)

        val board = text(lastCard())
        assertTrue(board, board.contains("Alpha") && board.contains("Beta"))
        assertEquals(GlassesChoice.NEVER, AgentsConfigStore(RuntimeEnvironment.getApplication()).glassesChoice())
    }

    @Test
    fun a_switch_with_the_hud_open_closes_it_and_opens_it_again_on_the_new_session() {
        report(alpha, beta)
        glasses.open()
        idle()
        glasses.calls.clear()

        core.chooseGlassesSession(beta.key)
        ShadowLooper.idleMainLooper(5, TimeUnit.SECONDS)

        val hide = glasses.calls.indexOfFirst { it is FakeGlassesSurface.Call.Hide }
        val show = glasses.calls.indexOfFirst { it is FakeGlassesSurface.Call.ShowCard }
        assertTrue(glasses.calls.toString(), hide >= 0 && show > hide)
        val reopened = (glasses.calls[show] as FakeGlassesSurface.Call.ShowCard).card
        assertTrue(text(reopened), text(reopened).contains("Beta") && !text(reopened).contains("Alpha"))
    }

    @Test
    fun a_switch_with_the_hud_closed_only_saves_the_choice() {
        report(alpha, beta)
        glasses.calls.clear()

        core.chooseGlassesSession(beta.key)
        ShadowLooper.idleMainLooper(5, TimeUnit.SECONDS)

        assertTrue(glasses.calls.toString(), glasses.calls.none {
            it is FakeGlassesSurface.Call.Hide || it is FakeGlassesSurface.Call.ShowCard
        })
        assertEquals(beta.key, AgentsConfigStore(RuntimeEnvironment.getApplication()).glassesChoice().key)
    }

    @Test
    fun a_second_switch_during_a_restart_ends_on_the_last_choice_with_one_reopen() {
        report(alpha, beta)
        glasses.open()
        idle()
        glasses.calls.clear()

        core.chooseGlassesSession(beta.key)
        core.chooseGlassesSession(alpha.key)
        ShadowLooper.idleMainLooper(5, TimeUnit.SECONDS)

        val shows = glasses.callsOf<FakeGlassesSurface.Call.ShowCard>()
        assertEquals(glasses.calls.toString(), 1, shows.size)
        assertTrue(text(shows.single().card), text(shows.single().card).contains("Alpha"))
    }

    @Test
    fun the_hubs_close_report_ends_the_wait_early() {
        report(alpha, beta)
        glasses.open()
        idle()
        glasses.calls.clear()

        core.chooseGlassesSession(beta.key)
        // The hub says the HUD closed: no need to wait out the timeout.
        glasses.listener!!.onClose()
        ShadowLooper.idleMainLooper(700, TimeUnit.MILLISECONDS)

        assertEquals(glasses.calls.toString(), 1, glasses.callsOf<FakeGlassesSurface.Call.ShowCard>().size)
    }

    @Test
    fun a_chosen_codex_session_shows_when_the_link_reports_under_claude() {
        val codex = AgentSession(id = "x1", provider = AgentProvider.CODEX, title = "Gamma", status = AgentStatus.IDLE)
        report(alpha, codex)
        choose(codex)
        glasses.open()
        idle()

        val board = text(lastCard())
        assertTrue(board, board.contains("Gamma") && !board.contains("Alpha"))
    }

    @Test
    fun the_start_row_does_not_open_other_sessions_while_one_is_chosen() {
        report(alpha, beta)
        choose(alpha)
        glasses.open()
        idle()
        repeat(2) {
            core.onInput(key(KeyEvent.KEYCODE_DPAD_DOWN))
            idle()
        }
        core.onInput(key(KeyEvent.KEYCODE_ENTER))
        ShadowLooper.idleMainLooper(1, TimeUnit.SECONDS)

        val board = text(lastCard())
        assertFalse(board, board.contains("Beta"))
        assertFalse(board, board.contains("No computer linked") || board.contains("Computers"))
    }

    @Test
    fun a_second_switch_after_the_hud_closed_but_before_the_reopen_still_reopens() {
        report(alpha, beta)
        glasses.open()
        idle()
        glasses.calls.clear()

        core.chooseGlassesSession(beta.key)
        glasses.listener!!.onClose()
        ShadowLooper.idleMainLooper(100, TimeUnit.MILLISECONDS)
        core.chooseGlassesSession(alpha.key)
        ShadowLooper.idleMainLooper(5, TimeUnit.SECONDS)

        val shows = glasses.callsOf<FakeGlassesSurface.Call.ShowCard>()
        assertEquals(glasses.calls.toString(), 1, shows.size)
        assertTrue(text(shows.single().card).contains("Alpha"))
    }

    @Test
    fun input_that_arrives_while_the_screen_restarts_acts_on_nothing() {
        report(alpha, beta)
        glasses.open()
        idle()

        core.chooseGlassesSession(beta.key)
        core.onInput(key(KeyEvent.KEYCODE_DPAD_DOWN))
        core.onInput(key(KeyEvent.KEYCODE_ENTER))
        idle()

        assertNull(AgentsRuntime.store.conversation.value)
    }

    @Test
    fun a_wearer_reopening_during_the_restart_gap_can_use_the_board_at_once() {
        report(alpha, beta)
        glasses.open()
        idle()

        core.chooseGlassesSession(beta.key)
        glasses.listener!!.onClose()
        ShadowLooper.idleMainLooper(100, TimeUnit.MILLISECONDS)
        // The wearer opens the app before the phone does.
        glasses.open()
        idle()
        core.onInput(key(KeyEvent.KEYCODE_ENTER))
        idle()

        assertNotNull(AgentsRuntime.store.conversation.value)
    }

    @Test
    fun the_chosen_session_ending_with_its_menu_open_closes_it_and_shows_the_pick_a_session_state() {
        report(alpha, beta)
        choose(alpha)
        glasses.open()
        idle()
        core.onInput(key(KeyEvent.KEYCODE_ENTER))
        idle()
        assertNotNull(AgentsRuntime.store.conversation.value)

        // The terminal was exited: agentd keeps the row, marked done.
        report(alpha.copy(status = AgentStatus.DONE), beta)

        assertNull(AgentsRuntime.store.conversation.value)
        val board = text(lastCard())
        assertTrue(board, board.contains(BoardModel.PICK_ON_PHONE))
        assertFalse(board, board.contains("Alpha"))
    }

    private fun attachHealer(): GlassesLinkHealer =
        GlassesLinkHealer(healerScope, linkCore, enabled = { monitoring }).also {
            linkCore.onLinkState = it::onLinkState
            CoderRuntime.attachHealer(it)
        }

    private fun linkDown() {
        linkCore.state = bonded
    }

    private fun linkUp(@Suppress("UNUSED_PARAMETER") healer: GlassesLinkHealer) {
        linkCore.bringUp()
        idle()
    }

    @Test
    fun a_tap_with_the_link_up_reuses_it_and_binds_nothing() {
        glasses.open()

        core.startVoice(VoiceTarget.Approval("a1"))

        assertEquals("the speech started at once", 1, glasses.speech.size)
        assertEquals(0, linkCore.binds)
        assertEquals(0, linkCore.reconnects)
    }

    @Test
    fun a_tap_with_the_link_down_binds_once_and_listens_only_when_it_is_up() {
        glasses.open()
        linkDown()
        val healer = attachHealer()

        core.startVoice(VoiceTarget.Approval("a1"))
        idle()

        assertEquals(1, linkCore.binds)
        assertEquals("nothing listens before the link is there", 0, glasses.speech.size)
        assertFalse(text(lastCard()).contains(VoiceCapture.LINK_LOST))
        assertTrue("the card says it is connecting", text(lastCard()).contains(VoiceCard.CONNECTING_LINE))

        linkUp(healer)

        assertEquals(1, glasses.speech.size)
        assertEquals(1, linkCore.binds)
        assertFalse(text(lastCard()).contains(VoiceCard.CONNECTING_LINE))
    }

    @Test
    fun the_first_wait_running_out_shows_the_connecting_card_not_an_error_and_the_second_bind_wins() {
        glasses.open()
        linkDown()
        val healer = attachHealer()

        core.startVoice(VoiceTarget.Approval("a1"))
        idle()
        ShadowLooper.idleMainLooper(GlassesLinkHealer.FIRST_WAIT_MS + 500, TimeUnit.MILLISECONDS)

        assertEquals("one more bind, quietly", 2, linkCore.binds)
        assertTrue(text(lastCard()).contains(VoiceCard.CONNECTING_LINE))
        assertFalse(text(lastCard()).contains(VoiceCapture.NOT_REACHED))
        assertFalse(text(lastCard()).contains(VoiceCapture.LINK_LOST))

        linkUp(healer)

        assertEquals("the voice starts, with no error card between", 1, glasses.speech.size)
        assertFalse(text(lastCard()).contains(VoiceCapture.NOT_REACHED))
    }

    @Test
    fun a_tap_over_a_session_hi_rokid_closed_takes_the_link_back_and_the_closure_clears_when_it_is_up() {
        glasses.open()
        linkDown()
        linkCore.closedByServer = true
        val healer = attachHealer()

        core.startVoice(VoiceTarget.Approval("a1"))
        idle()
        assertEquals(1, linkCore.binds)
        assertTrue("the closure stands until the link is seen up", linkCore.closedByServer)
        assertEquals("the background reconnect was never used", 0, linkCore.reconnects)

        linkUp(healer)
        assertFalse(linkCore.closedByServer)
        assertEquals(1, glasses.speech.size)
    }

    @Test
    fun a_failed_tap_leaves_the_background_refusing_after_the_card_has_said_so() {
        glasses.open()
        linkDown()
        linkCore.closedByServer = true
        attachHealer()

        core.startVoice(VoiceTarget.Approval("a1"))
        idle()
        ShadowLooper.idleMainLooper(GlassesLinkHealer.TOTAL_WAIT_MS + 500, TimeUnit.MILLISECONDS)
        assertTrue(text(lastCard()).contains(VoiceCapture.NOT_REACHED))

        ShadowLooper.idleMainLooper(30, TimeUnit.MINUTES)

        assertEquals("no background reconnect after the failed tap", 0, linkCore.reconnects)
    }

    @Test
    fun a_link_that_does_not_come_up_says_so_specifically_and_each_tap_tries_again() {
        glasses.open()
        linkDown()
        attachHealer()

        core.startVoice(VoiceTarget.Approval("a1"))
        idle()
        ShadowLooper.idleMainLooper(GlassesLinkHealer.TOTAL_WAIT_MS + 500, TimeUnit.MILLISECONDS)

        assertEquals(0, glasses.speech.size)
        assertTrue("the error shows once, after both binds", text(lastCard()).contains(VoiceCapture.NOT_REACHED))
        assertFalse(text(lastCard()).contains(VoiceCapture.LINK_LOST))
        assertEquals(2, linkCore.binds)

        // Hi Rokid closes it again; "Speak again" is another tap, and another bind: no sticky refusal.
        linkCore.closedByServer = true
        core.startVoice(VoiceTarget.Approval("a1"))
        idle()
        assertEquals(3, linkCore.binds)
    }

    @Test
    fun two_quick_taps_make_one_bind_and_one_listening_session() {
        glasses.open()
        linkDown()
        val healer = attachHealer()

        core.startVoice(VoiceTarget.Approval("a1"))
        core.startVoice(VoiceTarget.Approval("a1"))
        idle()
        assertEquals("one bind, not two", 1, linkCore.binds)

        linkUp(healer)
        assertEquals("only the second tap's card listens", 1, glasses.speech.size)
    }

    @Test
    fun a_missing_token_monitoring_off_or_no_service_each_say_something_of_their_own() {
        glasses.open()
        linkDown()
        attachHealer()
        linkCore.ensureResult = com.anezium.rokidbus.phone.CxrEnsureResult.NO_TOKEN
        core.startVoice(VoiceTarget.Approval("a1"))
        idle()
        assertTrue(text(lastCard()).contains(VoiceCapture.GLASSES_NOT_SET_UP))

        monitoring = false
        core.startVoice(VoiceTarget.Approval("a1"))
        idle()
        assertTrue(text(lastCard()).contains(VoiceCapture.MONITORING_OFF))

        CoderRuntime.attachHealer(null)
        core.startVoice(VoiceTarget.Approval("a1"))
        idle()
        assertTrue(text(lastCard()).contains(VoiceCapture.NOT_REACHED))
        assertEquals("none of them started listening", 0, glasses.speech.size)
    }

    @Test
    fun a_denial_after_the_link_was_made_sure_of_is_shown_not_retried() {
        glasses.open()
        core.startVoice(VoiceTarget.Approval("a1"))

        glasses.speech.single().listener.onStopped(NexusSpeechStopReason.DENIED_NO_LINK, null)
        idle()
        ShadowLooper.idleMainLooper(10, TimeUnit.SECONDS)

        assertTrue(text(lastCard()).contains(VoiceCapture.LINK_LOST))
        assertEquals(1, glasses.speech.size)
        assertEquals(0, linkCore.binds)
    }

    @Test
    fun other_denials_are_shown_as_they_are() {
        glasses.open()
        core.startVoice(VoiceTarget.Approval("a1"))

        glasses.speech.single().listener.onStopped(NexusSpeechStopReason.DENIED_BUSY, null)
        idle()

        assertEquals(0, linkCore.binds)
        assertTrue(text(lastCard()).contains(VoiceCapture.MIC_BUSY))
    }

    @Test
    fun a_refused_speech_start_is_drawn_as_the_mic_being_busy() {
        glasses.open()
        glasses.speechResult = NexusSdkResult.CAPABILITY_NOT_AVAILABLE

        core.startVoice(VoiceTarget.Approval("a1"))

        assertTrue(text(lastCard()).contains(VoiceCapture.MIC_BUSY))
    }
}
