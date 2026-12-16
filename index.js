/**
 * Host half: publishes the Harness activity as one tiny HTTP endpoint.
 *
 * `GET /activity` answers on the Web GUI's own origin, so any local program —
 * a desktop lamp, a tray widget, a script in another application — can ask
 * «is the model still writing?» without reading DSH internals.
 *
 * Two sources agree on the answer: the live session log is reconciled on every
 * request (an open turn means the model is working), and the Harness events
 * `agent/status`, `agent/disposed`, `api-session/*` refine the exact moment a
 * turn closes. The reconcile also covers a plugin mounted in the middle of a
 * turn, when no start event was ever seen.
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
    const previous = sessions.get(id)
    if (!previous) return
    if (previous.status === 'running') lastBusyAt = Date.now()
    sessions.delete(id)
    lastChangeAt = Date.now()
  }

  /**
   * Read the live turn boundary of every session. `openTurnStartSeq` is set
   * while a turn started and has not ended, which is exactly «the model is
   * writing», so this also seeds the state of a turn already in flight.
   */
  const reconcile = () => {
    let list
    try {
      list = ctx.sessions.list()
    } catch {
      return
    }
    const live = new Set()
    for (const session of list) {
      const id = session?.id
      if (typeof id !== 'string' || id === '') continue
      live.add(id)
      let running = false
      try {
        const boundary = ctx.agents.turnBoundaryOf(session)
        running = boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined
      } catch {
        // A session without a readable boundary contributes no claim.
        continue
      }
      note(id, running ? 'running' : 'idle', session.header?.cwd)
    }
    for (const id of [...sessions.keys()]) {
      if (!live.has(id)) forget(id)
    }
  }

  /** Current answer body. */
  const snapshot = () => {
    reconcile()
    const now = Date.now()
    const list = [...sessions.values()]
    const running = list.filter(session => session.status === 'running')
    const busy = running.length > 0
    return {
      ok: true,
      api: 1,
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
        if (event?.type === 'turn/end') note(session?.id, 'idle')
        else if (event?.type === 'turn/start') note(session?.id, 'running')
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
