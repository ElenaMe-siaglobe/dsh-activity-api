/**
 * Host half: publishes the Harness activity as one tiny HTTP endpoint.
 *
 * `GET /activity` answers on the Web GUI's own origin, so any local program —
 * a desktop lamp, a tray widget, a script in another application — can ask
 * «is the model still writing?» without reading DSH internals.
 *
 * The live Agent registry says whether a turn driver exists. Its `running`
 * status spans the whole driver, including the time it is parked waiting for a
 * human approval or answer. That is not model work: a forgotten approval can
 * otherwise leave a session "running" all night. We therefore require a live
 * running Agent AND no pending approval/question for that Session. Pending
 * approvals are tracked from `approval/asked` until `approval/decided`, seeded
 * from the committed Session log on attach. Pending questions come from the
 * Harness `userQuestions` projection. Harness events refine the exact moment a
 * turn closes; reconcile also covers a plugin mounted mid-turn.
 *
 * The plugin also writes a discovery file (`%LOCALAPPDATA%\dsh-activity\endpoint.json`)
 * because the Web GUI port is assigned per launch; a reader that has no idea of
 * the current port opens that file and gets the exact URL.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Plugin identity used by the loader and the discovery file. */
export const name = '@local/dsh-activity-api'

/** The Web GUI server carries the route; sessions and agents tell the state. */
export const inject = ['webServer', 'sessions', 'agents']

/** Route served on the Web GUI origin. */
const ENDPOINT = '/activity'

/** How long «just finished» stays visible after the last turn closed. */
const RECENT_MS = 60_000

/** Discovery directory for readers that do not know the current port. */
const DISCOVERY_DIR = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'dsh-activity')

/** Discovery file carrying the exact activity URL. */
const DISCOVERY_FILE = path.join(DISCOVERY_DIR, 'endpoint.json')

/**
 * Normalize a Harness status into the two states a reader cares about.
 * @param status - raw `AgentStatus` or session flag.
 * @returns `'running'` while a turn is in flight, otherwise `'idle'`.
 */
function normalizeStatus(status) {
  return status === 'running' ? 'running' : 'idle'
}

/**
 * Read the provider and model selected by a live session.
 * A running session carries its latest request context; the fallback is the
 * last request header for a turn that has not started a model call yet.
 * @param session - live DSH session.
 * @returns `{ provider, model }` or null while the session has no selection.
 */
function channelOf(session) {
  try {
    const context = session?.requestContext?.()
    if (context && (context.provider || context.model)) {
      return {
        provider: typeof context.provider === 'string' ? context.provider : '',
        model: typeof context.model === 'string' ? context.model : '',
      }
    }
  } catch {
    // A session without context contributes no claim.
  }
  try {
    const header = session?.requestHeader?.()
    const config = header?.config
    if (config && (config.provider || config.model)) {
      return {
        provider: typeof config.provider === 'string' ? config.provider : '',
        model: typeof config.model === 'string' ? config.model : '',
      }
    }
  } catch {
    // Fall back to the default model below.
  }
  return null
}

/**
 * Mount the endpoint and the activity tracker.
 * @param ctx - Host cordis context.
 */
export function apply(ctx) {
  /** Live sessions by id: `{ id, status, since, cwd }`. */
  const sessions = new Map()
  /** When the last running session went idle; `0` before any turn. */
  let lastBusyAt = 0
  /** When the tracker last changed. */
  let lastChangeAt = Date.now()
  /** Plugin mount time. */
  const startedAt = Date.now()
  /** Pending human approvals by session id: decided pairs remove one id. */
  const waitingApprovals = new Map()
  /** Sessions whose committed log was already scanned for an already-open approval. */
  const approvalScanned = new Set()

  /** The Web GUI origin, when the carrier already listens. */
  const originOf = () => {
    try {
      return ctx.webServer.getOrigin()
    } catch {
      return undefined
    }
  }

  /**
   * Record one session state change; identical repeats are ignored so `since`
   * stays the moment the state really changed.
   * @param id - session id.
   * @param status - `'running'` or `'idle'`.
   * @param cwd - working directory when the caller knows it.
   */
  const note = (id, status, cwd) => {
    if (typeof id !== 'string' || id === '') return
    const previous = sessions.get(id)
    const nextCwd = cwd !== undefined ? cwd : (previous ? previous.cwd : undefined)
    if (previous && previous.status === status && previous.cwd === nextCwd) return
    const now = Date.now()
    sessions.set(id, {
      id,
      status,
      since: previous && previous.status === status ? previous.since : now,
      cwd: nextCwd,
    })
    lastChangeAt = now
    // «Закончил» — только переход из работы в покой. Сессия, которая просто
    // существовала на момент запуска плагина, не считается закрытым ходом.
    if (status !== 'running' && previous && previous.status === 'running') lastBusyAt = now
  }

  /** Drop one session from the tracker. */
  const forget = id => {
    waitingApprovals.delete(id)
    approvalScanned.delete(id)
    const previous = sessions.get(id)
    if (!previous) return
    if (previous.status === 'running') lastBusyAt = Date.now()
    sessions.delete(id)
    lastChangeAt = Date.now()
  }

  /**
   * Seed pending approvals from committed events once, so a plugin reload in
   * the middle of an already-open approval sees it too. The audit pair is
   * enclosed by a turn, hence turn/end is also a safe reset for crash tails.
   */
  const scanApprovals = session => {
    const id = session?.id
    if (typeof id !== 'string' || id === '' || approvalScanned.has(id)) return
    approvalScanned.add(id)
    const pending = new Set()
    try {
      for (const event of session.snapshotEvents()) {
        if (event?.type === 'approval/asked') {
          if (typeof event.data?.id === 'string') pending.add(event.data.id)
        } else if (event?.type === 'approval/decided') {
          pending.delete(event.data?.id)
        } else if (event?.type === 'turn/end') {
          pending.clear()
        }
      }
    } catch {
      // An unreadable historical log is not proof of a pending approval.
    }
    waitingApprovals.set(id, pending)
  }

  /** Whether a Session is parked on a human decision rather than executing work. */
  const waitingForUser = session => {
    const id = session?.id
    if ((waitingApprovals.get(id)?.size ?? 0) > 0) return true
    try {
      const active = session?.getState?.('userQuestions')?.value?.questions?.active
      return Array.isArray(active) && active.length > 0
    } catch {
      return false
    }
  }

  /**
   * Reconcile every attached Session with the live Agent registry. The Harness
   * session list uses `agents.get(id)?.status === 'running'`, but that coarse
   * driver status stays running while awaiting a human decision. Subtract
   * those waits: only an executing, unblocked Agent proves current work.
   * Persisted `turnBoundaryOf()` alone is not liveness either.
   */
  const reconcile = () => {
    let list
    try {
      list = ctx.sessions.list()
    } catch {
      return []
    }
    const live = new Set()
    for (const session of list) {
      const id = session?.id
      if (typeof id !== 'string' || id === '') continue
      live.add(id)
      scanApprovals(session)
      let running = false
      try {
        running = ctx.agents.get(id)?.status === 'running' && !waitingForUser(session)
      } catch {
        // Without a readable live Agent the session makes no busy claim.
      }
      note(id, running ? 'running' : 'idle', session.header?.cwd)
    }
    for (const id of [...sessions.keys()]) {
      if (!live.has(id)) forget(id)
    }
    return list
  }

  /** Current answer body. */
  const snapshot = () => {
    const live = reconcile()
    const now = Date.now()
    const list = [...sessions.values()]
    const running = list.filter(session => session.status === 'running')
    const busy = running.length > 0
    const candidates = [
      ...live.filter(session => sessions.get(session?.id)?.status === 'running').reverse(),
      ...live.slice().reverse(),
    ]
    let channel = null
    for (const session of candidates) {
      channel = channelOf(session)
      if (channel) break
    }
    return {
      ok: true,
      api: 2,
      /** A turn is in flight somewhere in this Harness. */
      busy,
      /** `working` while a turn runs, `done` just after it, `idle` otherwise. */
      phase: busy ? 'working' : (lastBusyAt !== 0 && now - lastBusyAt < RECENT_MS ? 'done' : 'idle'),
      runningCount: running.length,
      sessionCount: list.length,
      /** When the last turn closed, or null before the first turn. */
      lastBusyAt: lastBusyAt || null,
      /** Milliseconds since the last turn closed; null while working or before any turn. */
      idleForMs: busy || lastBusyAt === 0 ? null : now - lastBusyAt,
      /** Milliseconds since any tracked session changed state. */
      sinceLastChangeMs: now - lastChangeAt,
      startedAt,
      updatedAt: now,
      origin: originOf() ?? null,
      /** Current (or last known) model channel: provider and model ids. */
      provider: channel?.provider || null,
      model: channel?.model || null,
      sessions: list.map(session => ({
        id: session.id,
        status: session.status,
        since: session.since,
        cwd: session.cwd ?? null,
      })),
    }
  }

  /** Write the discovery file so a reader can find the current port. */
  const writeDiscovery = () => {
    try {
      const origin = originOf()
      if (!origin) return false
      fs.mkdirSync(DISCOVERY_DIR, { recursive: true })
      fs.writeFileSync(DISCOVERY_FILE, `${JSON.stringify({
        plugin: name,
        url: origin + ENDPOINT,
        origin,
        pid: process.pid,
        updatedAt: Date.now(),
      }, null, 2)}\n`, 'utf8')
      return true
    } catch {
      // Discovery is a convenience: a write failure never breaks the endpoint.
      return false
    }
  }

  ctx.effect(() => {
    const disposers = [
      // Every live Agent, background sessions included.
      ctx.on('agent/status', ({ agent, status }) => { note(agent?.id, normalizeStatus(status)) }, { global: true }),
      ctx.on('agent/disposed', ({ agent }) => { forget(agent?.id) }, { global: true }),
      // The Web list's own view: fills in sessions an Agent never announced.
      ctx.on('api-session/added', summary => {
        note(summary?.sessionId, summary?.running ? 'running' : 'idle', summary?.cwd)
      }, { global: true }),
      ctx.on('api-session/status', (sessionId, running) => {
        note(sessionId, running ? 'running' : 'idle')
      }, { global: true }),
      ctx.on('api-session/removed', sessionId => { forget(sessionId) }, { global: true }),
      // A closed turn is the exact «finished» moment; the reconcile agrees.
      ctx.on('session/event', (session, event) => {
        const id = session?.id
        if (event?.type === 'approval/asked') {
          if (typeof id === 'string') {
            if (!waitingApprovals.has(id)) waitingApprovals.set(id, new Set())
            if (typeof event.data?.id === 'string') waitingApprovals.get(id).add(event.data.id)
            approvalScanned.add(id)
          }
          note(id, 'idle')
        } else if (event?.type === 'approval/decided') {
          waitingApprovals.get(id)?.delete(event.data?.id)
          const active = ctx.agents.get(id)?.status === 'running' && !waitingForUser(session)
          note(id, active ? 'running' : 'idle')
        } else if (event?.type === 'turn/end') {
          if (typeof id === 'string') {
            waitingApprovals.delete(id)
            approvalScanned.add(id)
          }
          note(id, 'idle')
        } else if (event?.type === 'turn/start') {
          if (typeof id === 'string') {
            waitingApprovals.delete(id)
            approvalScanned.add(id)
          }
          const active = ctx.agents.get(id)?.status === 'running'
          note(id, active ? 'running' : 'idle')
        }
      }, { global: true }),
    ]

    const disposeRoute = ctx.webServer.register({
      kind: 'exact',
      path: ENDPOINT,
      // DSH 0.3.0-rc.3: routes require a live Peer by default. The lamp is a
      // tokenless local reader, so the route is anonymous; the Connection
      // plugin's source fence still admits only loopback Host / same-origin.
      auth: 'anonymous',
      handler: (request, response) => {
        const headers = {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store, no-cache, must-revalidate',
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, HEAD, OPTIONS',
        }
        if (request.method === 'OPTIONS') {
          response.writeHead(204, headers)
          response.end()
          return
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405, { ...headers, allow: 'GET, HEAD, OPTIONS' })
          response.end('{"ok":false,"error":"method not allowed"}')
          return
        }
        const body = JSON.stringify(snapshot())
        response.writeHead(200, headers)
        response.end(request.method === 'HEAD' ? undefined : body)
      },
    })

    writeDiscovery()

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // A listener already released by its own fiber teardown.
        }
      }
      try {
        disposeRoute()
      } catch {
        // The carrier already unregistered the route.
      }
      try {
        fs.rmSync(DISCOVERY_FILE, { force: true })
      } catch {
        // A stale discovery file only names a dead port.
      }
    }
  }, 'dsh-activity-api: endpoint')

  // The carrier may bind its port after the plugin mounts; refresh then.
  const lateWrite = setTimeout(() => { writeDiscovery() }, 2000)
  lateWrite.unref?.()
}
