package com.anezium.rokidbus.plugin.agents

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * The paired path: the phone dials agentd's WebSocket, `wss://` through
 * [pinnedClient] only, presenting [identity] as its client certificate. A
 * pairing without the pin (`fp`) and the steering secret is never dialled:
 * agentd admits nothing less, and there is no plaintext link (U8). Every link
 * agentd accepts steers; anything short of that is a pairing to make again.
 */
class AgentdClient(
    httpClient: OkHttpClient,
    private val store: AgentSessionStore,
    private val scope: CoroutineScope,
    private val versionName: String,
    identity: PhoneTlsIdentity,
    private val pinnedClient: (pin: String) -> OkHttpClient = { pin -> pinnedOkHttpClient(httpClient, pin, identity) },
    /**
     * The saved alternate addresses, read at the start of every round: one learned over a live link is
     * dialled from the next round on without restarting the client. Null reads [AgentdConfig.altHosts].
     */
    private val freshAltHosts: (() -> List<String>?)? = null,
    /** The pinned computer (named by its pin) listed where else it can be reached, over a link past its hello. */
    private val onEndpoint: (fp: String, hosts: List<String>, port: Int?) -> Unit = { _, _, _ -> },
    /** The whole of one address's connection establishment; on expiry the next address is tried. */
    private val connectDeadlineMs: Long = DIAL_DEADLINE_MS,
    /** Test seams, called just before onOpen and the deadline each claim the attempt; they pin an interleaving. */
    private val beforeOpenClaim: () -> Unit = {},
    private val beforeExpiryClaim: () -> Unit = {},
    /** Asked before every dial: false once the pairing went unused past the TTL, which signs it out (U7). */
    private val dialAllowed: () -> Boolean = { true },
    /** The pairing was just used: a secure hello_ack, or a link still up. */
    private val touchUsed: () -> Unit = {},
    /**
     * True while a guided attempt's window is open: a pairing refused (AUTH_FAILED) is then dialled
     * again every [REPAIR_REDIAL_MS], so agentd's own allow-next window can pin this phone on it.
     * Outside an attempt, AUTH_FAILED stays final.
     */
    private val repairRedial: () -> Boolean = { false },
    /**
     * A secure hello_ack bound the link: this connection's key, the pairing's stable id
     * ([GuidedPairing.dialledId]), the name shown, and the host dialled.
     */
    private val onSecureConnected: (key: LinkKey, machineId: String, machineName: String, remoteAddress: String?) -> Unit =
        { _, _, _, _ -> },
    /** That connection ended, however it ended. */
    private val onSecureLinkClosed: (LinkKey) -> Unit = {},
    /** Whether one saved address answers a bare TCP connect; the dial tries the first to answer first. */
    private val reachable: suspend (host: String, port: Int) -> Boolean = ::tcpReachable,
    onEvent: (AgentdEvent) -> Unit = AgentsRuntime::emitEvent,
) {
    private var loopJob: Job? = null
    private val sockets = GenerationSlot<WebSocket>()
    private val connectionIds = java.util.concurrent.atomic.AtomicLong()
    private val dialOrder = DialOrder()

    /** OkHttp only enqueues, so this never blocks the caller's thread. */
    private val wire = AgentdWire { line -> sockets.current()?.send(line) ?: false }
    private val link = AgentdLinkBinding(wire, onEvent)

    /** Whether this transport may carry steering frames right now. */
    val linkSecure: StateFlow<Boolean> get() = wire.secure

    private val _needsRepair = MutableStateFlow(false)

    /**
     * True once this pairing stopped at AUTH_FAILED: refused, distrusted or
     * never dialled. Only a new pairing line connects again; [start] clears it.
     */
    val needsRepair: StateFlow<Boolean> = _needsRepair.asStateFlow()

    /** Survives reconnects: the daemon forgets, the wearer should not. */
    @Volatile private var openSessionId: String? = null

    fun openDetail(sessionId: String): AgentdWire.Result {
        openSessionId = sessionId
        return write(AgentdProtocolCodec.detailOpen(sessionId))
    }

    fun closeDetail(): AgentdWire.Result {
        openSessionId = null
        return write(AgentdProtocolCodec.DETAIL_CLOSE)
    }

    fun decideApproval(requestId: String, decision: ApprovalDecision): AgentdWire.Result =
        write(AgentdProtocolCodec.approvalDecision(requestId, decision))

    fun sendSessionInput(requestId: String, sessionId: String, text: String): AgentdWire.Result =
        write(AgentdProtocolCodec.sessionInput(requestId, sessionId, text))

    fun requestFolders(requestId: String, path: String?): AgentdWire.Result =
        write(AgentdProtocolCodec.fsList(requestId, path))

    fun requestThreadStart(
        requestId: String,
        provider: AgentProvider,
        path: String,
        prompt: String,
    ): AgentdWire.Result = write(AgentdProtocolCodec.threadStart(requestId, provider, path, prompt))

    /** Any prebuilt frame line, v2 or v1; the wire decides whether it may leave. */
    fun write(line: String): AgentdWire.Result = wire.write(line)

    /** An hourly tick while the link is bound secure: a computer that stays connected never expires. */
    fun touchLive() {
        if (wire.secure.value) touchUsed()
    }

    /**
     * A guided attempt began while this pairing sat refused: dial it again now, and keep saying it
     * needs repair until a hello_ack is accepted. A pairing that is not refused, or is already being
     * redialled, is left alone.
     */
    @Synchronized
    fun retryRefused(config: AgentdConfig) {
        if (!_needsRepair.value || loopJob?.isActive == true) return
        begin(config, keepRepair = true)
    }

    @Synchronized
    fun start(config: AgentdConfig) = begin(config, keepRepair = false)

    /**
     * The phone's default network changed (Wi-Fi to mobile data, a tailnet coming up): whatever this client
     * was waiting on, or holding, belonged to the old one. Dial every saved address again now with a fresh
     * backoff. A stopped client, and a pairing refused for good, are left alone.
     */
    @Synchronized
    fun redialNow() {
        val config = running ?: return
        if (loopJob == null || _needsRepair.value) return
        begin(config, keepRepair = false)
    }

    /** The config of the loop [start] began, until [stop]. */
    private var running: AgentdConfig? = null

    private fun begin(config: AgentdConfig, keepRepair: Boolean) {
        running = config
        loopJob?.cancel()
        val advance = sockets.advance()
        if (!keepRepair) _needsRepair.value = false
        // After the advance, so a hello_ack still in flight cannot bind behind us.
        link.downCurrent()
        advance.previous?.cancel()
        val job = scope.launch(start = CoroutineStart.LAZY) {
            runConnectionLoop(config, advance.generation, redialing = keepRepair)
        }
        loopJob = job
        job.start()
    }

    /**
     * Held across every write of this slot's state, store write included: publish, restore and stop's
     * clear land in one order, so a restore never puts back a state that a newer one replaced.
     */
    private val stateLock = Any()

    /** The connection state this slot last put in the store: what it is, whatever another transport wrote since. */
    private var published: ProviderConnectionState? = null

    private fun publish(state: ConnectionState, detail: String? = null) = synchronized(stateLock) {
        published = ProviderConnectionState(state, detail)
        store.setConnection(AgentProvider.CLAUDE, state, detail)
    }

    /**
     * [publish], but only while [generation] is still current, checked under [stateLock] so a concurrent
     * [stop] (which advances the generation, then clears the state under the same lock) cannot be
     * overwritten by a loop that passed its check just before it.
     */
    private fun publishIfCurrent(generation: Long, state: ConnectionState, detail: String? = null): Boolean =
        synchronized(stateLock) {
            if (!sockets.isCurrent(generation)) return false
            publish(state, detail)
            true
        }

    /**
     * Another transport (the inbound listener beside this slot) wrote over the shared connection state and
     * is gone: this slot's own state goes back, refused or not. Nothing is written for a slot with none.
     */
    fun republishState() = synchronized(stateLock) {
        val own = published ?: return
        store.setConnection(AgentProvider.CLAUDE, own.state, own.detail)
    }

    @Synchronized
    fun stop(clearSessions: Boolean) {
        loopJob?.cancel()
        loopJob = null
        running = null
        val advance = sockets.advance()
        _needsRepair.value = false
        link.downCurrent()
        advance.previous?.cancel()
        synchronized(stateLock) {
            store.setConnection(AgentProvider.CLAUDE, ConnectionState.DISCONNECTED)
            // A stopped slot has no state of its own to put back.
            published = null
        }
        store.clearApprovals(AgentProvider.AGENTD_PROVIDERS)
        if (clearSessions) {
            store.clearLinkSessions(AgentProvider.AGENTD_PROVIDERS)
        }
    }

    private suspend fun runConnectionLoop(config: AgentdConfig, generation: Long, redialing: Boolean = false) {
        val pin = when (val parsed = CertPins.parse(config.fp)) {
            is PinParse.Valid -> parsed.fp
            // A stored pin that no longer reads is still a pin: refused, never dialled.
            PinParse.Malformed -> return authFailed(generation, PairingCopy.BAD_FINGERPRINT)
            PinParse.Absent -> return authFailed(generation, PairingCopy.OLDER_AGENTD)
        }
        val steer = config.steer ?: return authFailed(generation, PairingCopy.OLDER_AGENTD)
        val http = pinnedClient(pin)
        val backoff = ReconnectBackoff()
        var redialing = redialing
        // After a failed round the screen keeps saying why while the next one runs, not only between rounds.
        var lastReason: String? = null
        while (scope.isActive && sockets.isCurrent(generation)) {
            // Every dial, redials included: a pairing that went stale since the last one is not dialled.
            if (!dialAllowed()) return authFailed(generation, PairingCopy.SIGNED_OUT)
            // A refused pairing being tried again keeps saying so, rather than flickering to Connecting.
            if (!redialing && !publishIfCurrent(generation, ConnectionState.CONNECTING, lastReason)) return
            redialing = false
            val shown = (listOf(config.host) + (freshAltHosts?.invoke() ?: config.altHosts))
                .distinctBy { it.lowercase() }
            val result = try {
                val order = reachableFirst(dialOrder.order(shown)) { host ->
                    dialTarget(host, config.port)?.let { (name, port) -> reachable(name, port) } ?: false
                }
                dialRound(order, shown) { host ->
                    try {
                        connectOnce(config, host, steer, http, generation, backoff)
                    } finally {
                        sockets.clear(generation)?.cancel()
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Throwable) {
                ConnectionOutcome.Retry
            }
            if (!sockets.isCurrent(generation)) return
            lastReason = (result as? ConnectionOutcome.RetryWithDetail)?.detail?.takeIf(PairingCopy::isUnreachable)
            when (result) {
                // Final: no backoff, no redial, until a new pairing restarts the client.
                is ConnectionOutcome.AuthFailed -> {
                    authFailed(generation, result.detail)
                    // Final, except inside a guided attempt: agentd's pair window pins this phone on a redial.
                    if (!repairRedial()) return
                    delay(REPAIR_REDIAL_MS)
                    if (!repairRedial() || !sockets.isCurrent(generation)) return
                    redialing = true
                    continue
                }
                is ConnectionOutcome.RetryWithDetail -> {
                    publishIfCurrent(generation, ConnectionState.DISCONNECTED, result.detail)
                }
                // dialRound resolves every NotThere into one of the others; this only completes the match.
                ConnectionOutcome.Retry, is ConnectionOutcome.NotThere -> {
                    publishIfCurrent(generation, ConnectionState.DISCONNECTED, "Connection lost")
                }
            }
            delay(backoff.nextDelayMs())
        }
    }

    private fun authFailed(generation: Long, detail: String) {
        synchronized(stateLock) {
            if (!sockets.isCurrent(generation)) return
            _needsRepair.value = true
            publish(ConnectionState.AUTH_FAILED, detail)
        }
    }

    private suspend fun connectOnce(
        config: AgentdConfig,
        host: String,
        steer: String,
        http: OkHttpClient,
        generation: Long,
        backoff: ReconnectBackoff,
    ): ConnectionOutcome = coroutineScope {
        val codec = AgentdProtocolCodec().also(AgentdProtocolCodec::reset)
        val ended = CompletableDeferred<ConnectionOutcome>()
        val connected = AtomicBoolean(false)
        // One attempt has one fate, decided by a single transition: onOpen and the deadline race for it, the
        // winner owns the attempt and the loser does nothing, so an expired attempt never sends the hello and an
        // opened one is never discarded.
        val fate = AtomicInteger(ATTEMPT_NEW)
        val owner = LinkOwner()
        val key = LinkKey(LinkTransport.OUTBOUND, connectionIds.incrementAndGet())
        // The dialled computer is known by its pinned fingerprint: the owner of the sessions it reports.
        val machineId = GuidedPairing.dialledId(config.fp.orEmpty())
        lateinit var deadlines: ConnectionDeadlines

        fun isLive(): Boolean = sockets.isCurrent(generation) && !ended.isCompleted

        // Every end of this connection ends its link at once, by owner: whether
        // or not a hello_ack is binding on another thread right now.
        fun finish(outcome: ConnectionOutcome) {
            ended.complete(outcome)
            link.end(owner)
            if (connected.get()) onSecureLinkClosed(key)
        }

        deadlines = ConnectionDeadlines(this) { detail ->
            if (sockets.isCurrent(generation)) {
                finish(ConnectionOutcome.RetryWithDetail(detail))
            }
        }
        val request = Request.Builder()
            .url(webSocketUrl(host, config.port, secure = true))
            .build()
        // The TLS handshake and the upgrade have no timeout of their own on this client: a host that took the
        // TCP connection and says nothing would otherwise hold the whole round.
        val establishing = launch {
            delay(connectDeadlineMs)
            beforeExpiryClaim()
            if (fate.compareAndSet(ATTEMPT_NEW, ATTEMPT_EXPIRED) && sockets.isCurrent(generation)) {
                finish(ConnectionOutcome.NotThere(ConnectionOutcome.Retry, unreachable = true))
            }
        }
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (!isLive()) {
                    webSocket.cancel()
                    return
                }
                beforeOpenClaim()
                if (!fate.compareAndSet(ATTEMPT_NEW, ATTEMPT_OPENED)) {
                    // The deadline took this attempt first: nothing is sent on it.
                    webSocket.cancel()
                    return
                }
                establishing.cancel()
                // The handshake precedes the binding, so it is written to this
                // socket directly; every later line goes through the wire. OkHttp
                // opens only after the pinned trust manager and hostname check
                // passed on the TLS session itself, so neither the token nor the
                // secret leaves before the pin is verified.
                if (!webSocket.send(codec.hello(config.token, versionName, steer))) {
                    finish(ConnectionOutcome.Retry)
                    return
                }
                deadlines.arm(DEADLINE_HELLO, "Daemon hello timed out")
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (!isLive()) return
                when (val action = codec.parse(text)) {
                    is AgentdAction.HelloAcknowledged -> {
                        // agentd grants steering on every hello it accepts (R169). An ack
                        // without the grant is an agentd from before Plan 4, which would take
                        // this phone as a monitor client: no such link exists any more.
                        if (action.steering != true) {
                            finish(ConnectionOutcome.AuthFailed(REPAIR_TO_STEER))
                            return
                        }
                        if (!connected.compareAndSet(false, true)) return
                        link.up(owner, secure = true, stillLive = ::isLive) ?: return
                        touchUsed()
                        _needsRepair.value = false
                        onSecureConnected(
                            key,
                            machineId,
                            action.machineName?.takeIf(String::isNotBlank) ?: config.name,
                            host,
                        )
                        // A close that ran between the liveness check and the publication found nothing to remove.
                        if (!isLive()) onSecureLinkClosed(key)
                        dialOrder.worked(host)
                        deadlines.clear(DEADLINE_HELLO)
                        deadlines.arm(DEADLINE_SNAPSHOT, "Daemon snapshot timed out")
                        backoff.reset()
                        publish(ConnectionState.CONNECTED, action.machineName)
                    }
                    // The token, the secret or this phone's certificate is not agentd's any more.
                    is AgentdAction.HelloRejected -> finish(ConnectionOutcome.AuthFailed(REPAIR_TO_STEER))
                    is AgentdAction.LinkTrust -> {
                        // A trust that went ends the link now, before agentd's 4403 arrives.
                        if (!connected.get() || action.steering) return
                        finish(ConnectionOutcome.AuthFailed(REPAIR_TO_STEER))
                    }
                    is AgentdAction.Snapshot -> {
                        if (!connected.get()) return
                        deadlines.clear(DEADLINE_SNAPSHOT)
                        store.replaceLinkSessions(
                            AgentProvider.AGENTD_PROVIDERS,
                            action.sessions,
                            machineId,
                        )
                        // A fresh connection knows nothing of the open conversation.
                        openSessionId?.let { write(AgentdProtocolCodec.detailOpen(it)) }
                    }
                    is AgentdAction.Upsert -> {
                        if (connected.get()) store.upsert(action.session, machineId)
                    }
                    is AgentdAction.Removed -> {
                        if (connected.get()) {
                            store.remove(action.provider, action.sessionId, machineId)
                        }
                    }
                    is AgentdAction.Detail -> {
                        if (connected.get()) {
                            store.setConversation(
                                action.provider,
                                action.sessionId,
                                action.messages,
                            )
                        }
                    }
                    is AgentdAction.DetailAppend -> {
                        if (connected.get()) {
                            store.appendConversation(
                                action.provider,
                                action.sessionId,
                                action.message,
                            )
                        }
                    }
                    is AgentdAction.ApprovalRequested -> {
                        if (connected.get()) store.upsertApproval(action.approval)
                    }
                    is AgentdAction.ApprovalResolved -> {
                        if (connected.get()) store.resolveApproval(action.requestId)
                    }
                    is AgentdAction.FolderListing -> {
                        if (connected.get()) store.setFsListing(action.listing)
                    }
                    is AgentdAction.ThreadStarted -> {
                        if (connected.get()) store.setThreadStart(action.result)
                    }
                    is AgentdAction.SessionInputAnswered -> {
                        if (connected.get()) store.setSessionInputResult(action.result)
                    }
                    is AgentdAction.Endpoint -> {
                        // Only past the pinned hello: before it the peer has proved nothing but its certificate.
                        if (connected.get()) onEndpoint(config.fp.orEmpty(), action.hosts, action.port)
                    }
                    is AgentdAction.Send -> {
                        // Nothing but the handshake is written before the link is bound.
                        if (!connected.get()) return
                        if (action.text == AgentdProtocolCodec.REFRESH) {
                            deadlines.arm(DEADLINE_SNAPSHOT, "Daemon refresh timed out")
                        }
                        if (write(action.text) != AgentdWire.Result.Sent) {
                            finish(ConnectionOutcome.Retry)
                        }
                    }
                    is AgentdAction.Alert,
                    is AgentdAction.AlertClosed,
                    is AgentdAction.Ack,
                    is AgentdAction.FollowupClosed,
                    is AgentdAction.ModeReset,
                    is AgentdAction.Models,
                    is AgentdAction.DetailRejected,
                    -> link.deliver(owner, action)
                    // Only the LAN link sees a daemon hello: here we are the client.
                    is AgentdAction.Hello,
                    AgentdAction.Ignore,
                    -> Unit
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                if (!sockets.isCurrent(generation)) return
                finish(refusal(code) ?: ConnectionOutcome.Retry)
                webSocket.close(code, "")
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (!sockets.isCurrent(generation)) return
                finish(
                    refusal(code) ?: if (connected.get()) ConnectionOutcome.Retry
                    else ConnectionOutcome.RetryWithDetail("Connection closed"),
                )
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (sockets.isCurrent(generation)) {
                    val outcome = when {
                        // Final until re-paired: another certificate is another computer, or someone in between.
                        CertPins.isPinMismatch(t) -> ConnectionOutcome.AuthFailed(PairingCopy.CERT_CHANGED)
                        // Retried over wss again, and said so.
                        CertPins.isTlsFailure(t) -> ConnectionOutcome.RetryWithDetail(SECURE_LINK_FAILED)
                        else -> ConnectionOutcome.Retry
                    }
                    // Before the socket opened this address gave us nothing, and the next one may.
                    finish(
                        if (fate.get() == ATTEMPT_OPENED) outcome
                        else ConnectionOutcome.NotThere(outcome, unreachable = outcome == ConnectionOutcome.Retry && response == null),
                    )
                } else {
                    link.end(owner)
                    if (connected.get()) onSecureLinkClosed(key)
                }
            }
        }
        val candidate = http.newWebSocket(request, listener)
        if (!sockets.install(generation, candidate)) {
            candidate.cancel()
            finish(ConnectionOutcome.Retry)
        }
        try {
            ended.await()
        } finally {
            // Unbound before the slot is cleared, so no write outlives this connection's trust.
            establishing.cancel()
            link.end(owner)
            if (connected.get()) onSecureLinkClosed(key)
            deadlines.clearAll()
        }
    }

    companion object {
        /** agentd refused or dropped this phone's pairing: its pin, token or secret is no longer trusted. */
        const val REPAIR_TO_STEER = PairingCopy.REPAIR_TO_STEER

        /** The pause between redials of a refused pairing while a guided attempt's window is open. */
        const val REPAIR_REDIAL_MS = 5_000L
        private const val BAD_TOKEN_CLOSE_CODE = 4401

        /** agentd's close after a `hello_reject`, and after a live link loses its trust. */
        private const val UNTRUSTED_CLOSE_CODE = 4403

        private fun refusal(code: Int): ConnectionOutcome.AuthFailed? = when (code) {
            BAD_TOKEN_CLOSE_CODE -> ConnectionOutcome.AuthFailed("Pairing invalid")
            UNTRUSTED_CLOSE_CODE -> ConnectionOutcome.AuthFailed(REPAIR_TO_STEER)
            else -> null
        }
        private const val SECURE_LINK_FAILED = "Secure link failed"
        private const val ATTEMPT_NEW = 0
        private const val ATTEMPT_OPENED = 1
        private const val ATTEMPT_EXPIRED = 2
        private const val DEADLINE_HELLO = "hello"
        private const val DEADLINE_SNAPSHOT = "snapshot"
    }
}
