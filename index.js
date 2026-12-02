/**
 * Host half of the session-purge bundle.
 *
 * The shipped Harness only exposes archive/unarchive for a Session: the log
 * directory (`$DSH_HOME/sessions/<project>/<session-id>/`), the projection
 * cache document and the workspace accounting entry all survive an archive.
 * This plugin owns the missing "delete for real" operation and exposes it to
 * its own Client half over one loopback-only HTTP route, because a plain-JS
 * local bundle has no typert schema and therefore no `@Remote` namespace.
 *
 * Deletion is permanent — it never archives. The steps run disk first, then
 * accounting, so a failure leaves the row and the accounting whole:
 *   1. refuse while the Session still reports activity on the official
 *      `workspace/session-activity` seam — a running turn, a live job, or a
 *      Host task;
 *   2. remove the log directory and the projection cache from disk;
 *   3. detach the id from every workspace record — that domain write emits a
 *      change frame, which is what makes the sidebar row disappear live — and
 *      clear any archive/pin residue so the id leaves both global sets;
 *   4. forget the id in the registry's in-memory header index and reconcile the
 *      disposable search index, so later existence checks and `listSessions`
 *      agree with the disk.
 *
 * One case cannot be finished from a plugin: a Session still live in this
 * process is merged into `listSessions` with live precedence, and the detach
 * disposer that would drop it belongs to the agent lifecycle, which exposes no
 * "remove" entry point. Such a delete still removes every durable trace and
 * reports a warning that a restart is needed for the row to leave the list.
 *
 * Being merely loaded is not activity: opening a Session in the sidebar
 * publishes a live Session and resumes its Agent, but the log writer opens,
 * appends and closes one handle per batch, so an idle Session has no open
 * handle to fight over.
 *
 * @module @local/dsh-session-purge
 */
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { readdir, realpath, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

/** Loader row name; matches the package name's last segment. */
export const name = 'session-purge'

/** Both services are mandatory: without them the operation cannot be complete. */
export const inject = ['webServer', 'workspaceRegistry']

/** One exact route, namespaced so it cannot collide with a shipped path. */
const ROUTE = '/dsh-session-purge/api'

/** A Session id is a path segment; anything else never reaches the filesystem. */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,191}$/

const MAX_BODY_BYTES = 64 * 1024

/** Resolve the Harness home the same way the shipped home-paths package does. */
function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
  return join(homedir(), '.dsh')
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Loopback clients are always accepted: the desktop shell may present an
 * `app://` or `null` Origin while still being the local page.
 */
function requestAllowed(req) {
  const remote = req.socket && req.socket.remoteAddress ? String(req.socket.remoteAddress) : ''
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (loopback) return true
  const host = typeof req.headers.host === 'string' ? req.headers.host : ''
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/** Locate the on-disk log directory of one Session, if it was ever materialized. */
async function locateSessionDir(home, sessionId) {
  const sessionsRoot = join(home, 'sessions')
  let projects = []
  try {
    projects = await readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of projects) {
    if (!entry.isDirectory()) continue
    const dir = join(sessionsRoot, entry.name, sessionId)
    try {
      const info = await stat(dir)
      if (info.isDirectory()) return dir
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Resolve the working directory a Session currently uses.
 *
 * The `workingDirectory` service owns the effective directory of a live Session
 * and reflects a directory the user switched to mid-Session, which the immutable
 * header no longer carries. For a Session that is not loaded, the header is the
 * only authority: the workspace registry keeps a header index and the search
 * index projects every persisted header.
 */
async function resolveSessionCwd(ctx, sessionId) {
  const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
  const live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined

  const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
  if (live !== undefined && workingDirectory && typeof workingDirectory.get === 'function') {
    try {
      const current = workingDirectory.get(live)
      if (typeof current === 'string' && current.length > 0) return current
    } catch {
      /* fall through to the header */
    }
  }

  const liveCwd = live && live.header ? live.header.cwd : undefined
  if (typeof liveCwd === 'string' && liveCwd.length > 0) return liveCwd

  const registry = ctx.workspaceRegistry
  const indexed = registry && registry.headers && typeof registry.headers.get === 'function'
    ? registry.headers.get(sessionId)
    : undefined
  const indexedCwd = indexed ? indexed.cwd : undefined
  if (typeof indexedCwd === 'string' && indexedCwd.length > 0) return indexedCwd

  const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
  if (query && typeof query.listSessions === 'function') {
    try {
      const records = await query.listSessions()
      for (const record of records) {
        if (!record || !record.header || record.header.id !== sessionId) continue
        const cwd = record.header.cwd
        if (typeof cwd === 'string' && cwd.length > 0) return cwd
      }
    } catch {
      /* fall through to "unknown" */
    }
  }
  return undefined
}

/** Tools whose successful call names the file they produced. */
const PRODUCING_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])

/** Slash-separated form of a native path, matching `workspaceChanges` spellings. */
function toPosix(path) {
  return path.split(sep).join('/')
}

/** Whether `path` is `root` or lies under it. */
function isInside(root, path) {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Absolute form of a recorded file path, or `undefined` when it is unusable. */
function pathOf(recorded, cwd) {
  const trimmed = typeof recorded === 'string' ? recorded.trim() : ''
  if (trimmed.length === 0) return undefined
  return isAbsolute(trimmed) ? trimmed : join(cwd, trimmed.replace(/\//g, sep))
}

/** Parse a `tool/call` argument payload without throwing. */
function parseArgs(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  try {
    const value = JSON.parse(raw)
    return typeof value === 'object' && value !== null ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Collect the file paths a Session produced, plus when the Session started.
 *
 * Three sources, unioned because each covers a different case:
 *   - `workspaceChanges.summary()` for a live Session, which is the recorder's
 *     own normalized view (relative POSIX paths inside the cwd);
 *   - `deliverables/presented` records, which survive the recorder;
 *   - `tool/call` arguments for the file-writing tools, which are the only
 *     durable trace on a cold Session after a restart.
 *
 * The paths are returned as recorded (absolute or cwd-relative); deciding which
 * of them belongs to this Session's own directory happens in
 * {@link pickSessionDir}, which needs the whole set to weigh them.
 *
 * @returns `{ paths, createdAt }` where `createdAt` is the Session start in ms.
 */
async function collectProducedPaths(ctx, sessionId, cwd) {
  const paths = []
  const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
  let events = []
  let createdAt
  if (query && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId)
      events = Array.isArray(snapshot && snapshot.events) ? snapshot.events : []
      const started = snapshot && snapshot.session ? snapshot.session.createdAt : undefined
      if (typeof started === 'number' && started > 0) createdAt = started
    } catch {
      /* an unreadable log simply yields no paths */
    }
  }

  const changes = typeof ctx.get === 'function' ? ctx.get('workspaceChanges') : undefined

  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue
    const seq = typeof event.seq === 'number' ? event.seq : 0
    const data = event.data

    if (event.type === 'workspace/changes') {
      if (changes && typeof changes.summary === 'function') {
        try {
          const summary = changes.summary(sessionId, seq)
          for (const file of summary && Array.isArray(summary.files) ? summary.files : []) {
            const path = pathOf(file.path, cwd)
            if (path !== undefined) paths.push({ path, seq, source: 'changes' })
          }
        } catch {
          /* a summary that is gone contributes nothing */
        }
      }
      continue
    }

    if (event.type === 'deliverables/presented') {
      for (const file of data && Array.isArray(data.files) ? data.files : []) {
        const path = pathOf(file.path, cwd)
        if (path !== undefined) paths.push({ path, seq, source: 'log' })
      }
      continue
    }

    if (event.type === 'tool/call' && PRODUCING_TOOLS.has(data && data.name)) {
      const args = parseArgs(data.arguments)
      const recorded = args ? (args.file_path ?? args.path) : undefined
      const path = pathOf(recorded, cwd)
      if (path !== undefined) paths.push({ path, seq, source: 'log' })
    }
  }

  return { paths, createdAt }
}

/**
 * Pick the directory this Session built and mostly works in.
 *
 * Counting beats recency here. A Session's last few edits are often a small
 * touch-up somewhere else, so "most recent write" points at the wrong folder: in
 * one measured Session 71 files went into `dsh-session-purge` and 3 into
 * `tools`, yet recency chose `tools`. Weighting by how many files a Session put
 * in each top-level directory follows ownership instead of chronology.
 *
 * Only the first path segment is bucketed: `wechat-decrypt/tools/x.py` belongs
 * to the `wechat-decrypt` project root, not to its `tools` subdirectory.
 */
function pickSessionDir(paths, cwd, sessionStart) {
  const buckets = new Map()
  const comparePrefix = `${normalizeForCompare(cwd)}${sep}`
  const compareCwd = normalizeForCompare(cwd)

  for (const entry of paths) {
    const normalized = normalizeForCompare(entry.path)
    if (normalized === compareCwd) continue
    if (!normalized.startsWith(comparePrefix)) continue
    // Slice the ORIGINAL spelling so the resulting directory keeps its case.
    const rel = entry.path.length > comparePrefix.length
      ? entry.path.slice(comparePrefix.length)
      : entry.path.slice(compareCwd.length + 1)
    const segment = rel.split(sep)[0]
    if (segment === undefined || segment.length === 0) continue

    const dir = join(cwd, segment)
    const bucket = buckets.get(dir) ?? { dir, count: 0, lastSeq: 0, sources: new Set() }
    bucket.count += 1
    bucket.lastSeq = Math.max(bucket.lastSeq, entry.seq)
    bucket.sources.add(entry.source)
    buckets.set(dir, bucket)
  }

  if (buckets.size === 0) return undefined

  const ranked = [...buckets.values()].sort((left, right) =>
    right.count - left.count || right.lastSeq - left.lastSeq)
  const top = ranked[0]

  // Among directories carrying at least half the top count, prefer one that did
  // not exist when the Session started: that is the folder this Session created,
  // which is what the user means by "the directory for this session".
  if (typeof sessionStart === 'number' && sessionStart > 0) {
    const threshold = top.count * 0.5
    for (const candidate of ranked) {
      if (candidate.count < threshold) break
      if (createdDuringSession(candidate.dir, sessionStart)) {
        return { ...candidate, createdDuringSession: true, ranked }
      }
    }
  }

  return { ...top, createdDuringSession: false, ranked }
}

/** Whether `dir` was created at or after `sessionStart` (with a small grace). */
function createdDuringSession(dir, sessionStart) {
  try {
    const info = statSync(dir)
    const born = info.birthtimeMs
    if (typeof born !== 'number' || born <= 0) return false
    return born >= sessionStart - 60_000
  } catch {
    return false
  }
}

/** Path form used only for prefix comparisons; case-insensitive on Windows. */
function normalizeForCompare(path) {
  const trimmed = path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** Walk up from `path` until a directory exists, bounded by `stopAt`. */
async function firstExistingDir(path, stopAt) {
  let current = path
  while (true) {
    try {
      if ((await stat(current)).isDirectory()) return current
    } catch {
      /* keep walking up */
    }
    if (current === stopAt) return undefined
    const parent = dirname(current)
    if (parent === current) return undefined
    if (!isInside(stopAt, parent) && parent !== stopAt) return undefined
    current = parent
  }
}

/**
 * Resolve the folder a Session's row should open.
 *
 * A Session that produced files opens the top-level directory it put most of
 * them in — the folder this Session owns. A Session that produced nothing opens
 * its cwd, which is exactly the previous behaviour.
 *
 * @returns the target directory, why it was chosen, and the cwd it was resolved
 *   against.
 */
async function resolveSessionTargetDir(ctx, sessionId) {
  const cwd = await resolveSessionCwd(ctx, sessionId)
  if (cwd === undefined) return undefined

  let canonical = cwd
  try {
    canonical = await realpath(cwd)
  } catch {
    /* a cwd that no longer resolves still names a directory for display */
  }

  const collected = await collectProducedPaths(ctx, sessionId, canonical)
  const picked = pickSessionDir(collected.paths, canonical, collected.createdAt)
  if (picked === undefined) {
    return { path: cwd, cwd, display: '.', source: 'cwd', files: 0, created: false }
  }

  // A vanished directory falls through to the next-best candidate, so one
  // deleted project does not send the row back to the root. Only the exact
  // candidate directory counts as a hit here: walking up from it would always
  // succeed at the cwd and mask every later candidate.
  const order = [picked, ...picked.ranked.filter((entry) => entry.dir !== picked.dir)]
  for (const candidate of order) {
    const exists = await isDirectory(candidate.dir)
    if (!exists) continue
    const rel = relative(canonical, candidate.dir)
    return {
      path: candidate.dir,
      cwd,
      display: rel.length > 0 ? toPosix(rel) : '.',
      source: [...candidate.sources][0] ?? 'log',
      files: candidate.count,
      created: candidate.createdDuringSession === true,
    }
  }

  return { path: cwd, cwd, display: '.', source: 'cwd', files: 0, created: false }
}

/** Whether `path` exists and is a directory. */
async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** Hand one directory to the platform file manager; resolves once it launched. */
function revealDirectory(dir) {
  const [command, args] = process.platform === 'win32'
    ? ['explorer.exe', [dir]]
    : process.platform === 'darwin'
      ? ['open', [dir]]
      : ['xdg-open', [dir]]
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

/** Remove the log directory of one Session across every project bucket. */
async function removeSessionLog(home, sessionId, report) {
  const sessionsRoot = join(home, 'sessions')
  let projects = []
  try {
    projects = await readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    report.warnings.push(`no sessions directory at ${sessionsRoot}`)
  }
  for (const entry of projects) {
    if (!entry.isDirectory()) continue
    const dir = join(sessionsRoot, entry.name, sessionId)
    let info
    try {
      info = await stat(dir)
    } catch {
      continue
    }
    if (!info.isDirectory()) continue
    try {
      await rm(dir, { recursive: true, force: true })
      report.removed.push(dir)
    } catch (error) {
      report.errors.push(`remove ${dir}: ${error && error.message ? error.message : String(error)}`)
    }
  }
}

/** Remove the projection cache document of one Session. */
async function removeProjectionCache(home, sessionId, report) {
  const cache = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  try {
    await stat(cache)
  } catch {
    return
  }
  try {
    await rm(cache, { force: true })
    report.removed.push(cache)
  } catch (error) {
    report.errors.push(`remove ${cache}: ${error && error.message ? error.message : String(error)}`)
  }
}

/**
 * Detach the id from every workspace record. `WorkspaceEntity.detachSession`
 * is the registry's own single write path, so the domain change frame that the
 * Client follows is produced by the shipped machinery rather than by us.
 *
 * This only removes the Workspace accounting. The archive flag set earlier by
 * `archiveForRemoval` is what keeps the row out of the default sidebar view, so
 * it must be preserved here — never unarchive.
 */
async function detachFromWorkspaces(registry, sessionId, report) {
  const entities = registry && registry.entities
  if (entities && typeof entities.values === 'function') {
    for (const entity of [...entities.values()]) {
      const ids = entity && entity.record ? entity.record.sessionIds : undefined
      if (!Array.isArray(ids) || !ids.includes(sessionId)) continue
      try {
        await entity.detachSession(sessionId)
        report.workspaces.push(String(entity.id))
      } catch (error) {
        report.errors.push(`detach from workspace ${String(entity.id)}: ${error && error.message ? error.message : String(error)}`)
      }
    }
  } else {
    report.warnings.push('workspace registry exposes no entity map')
  }

  // Permanent deletion also drops any archive/pin residue so the id never
  // lingers in either registry-global set.
  try {
    const archived = registry && registry.archivedSessionIds
    if (Array.isArray(archived) && archived.includes(sessionId)) await registry.unarchiveSession(sessionId)
  } catch (error) {
    report.errors.push(`unarchive: ${error && error.message ? error.message : String(error)}`)
  }
  try {
    const pinned = registry && registry.pinnedSessionIds
    if (Array.isArray(pinned) && pinned.includes(sessionId)) await registry.unpinSession(sessionId)
  } catch (error) {
    report.errors.push(`unpin: ${error && error.message ? error.message : String(error)}`)
  }
}

/**
 * Evict a Session that is still resident in this process.
 *
 * `sessionQuery.listSessions()` merges `sessions.list()` over the persisted
 * records with live precedence, so a Session whose log was just deleted still
 * shows up — and therefore lands in Ungrouped once its Workspace accounting is
 * gone. Both registries keep their entries in a plain `Map`, so removing the id
 * here is what makes the row disappear immediately while leaving nothing behind
 * for the next start.
 *
 * The Agent is cancelled first so an idle driver cannot keep appending to a log
 * that no longer exists.
 */
function evictResident(ctx, sessionId, report) {
  const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
  try {
    const entry = agents && agents.store && typeof agents.store.get === 'function'
      ? agents.store.get(sessionId)
      : undefined
    const agent = entry ? entry.agent : undefined
    if (agent && typeof agent.cancel === 'function') agent.cancel({ kind: 'disposed' }, { keepInbox: true })
  } catch (error) {
    report.warnings.push(`cancel: ${error && error.message ? error.message : String(error)}`)
  }

  try {
    if (agents && agents.store && typeof agents.store.delete === 'function' && agents.store.delete(sessionId)) {
      report.evicted.push('agent')
    }
  } catch (error) {
    report.warnings.push(`evict agent: ${error && error.message ? error.message : String(error)}`)
  }

  const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
  try {
    if (sessions && sessions.store && typeof sessions.store.delete === 'function' && sessions.store.delete(sessionId)) {
      report.evicted.push('session')
    }
  } catch (error) {
    report.warnings.push(`evict session: ${error && error.message ? error.message : String(error)}`)
  }
}

/**
 * Drop the id from the registry's in-memory header index. Without this, a later
 * `sessionKnown()` still answers true for a Session whose log is gone.
 */
function forgetHeaderIndex(registry, sessionId) {
  for (const key of ['headers', 'sessionPaths', 'missingSessionPaths', 'invalidSessionPaths']) {
    try {
      const index = registry ? registry[key] : undefined
      if (index && typeof index.delete === 'function') index.delete(sessionId)
    } catch {
      /* a private field of another package: never fatal */
    }
  }
}

/** Human wording for the activity families the shipped seams report. */
const ACTIVITY_LABELS = {
  turn: '正在执行回合',
  job: '有后台任务在跑',
  schedule: '有定时任务',
}

/**
 * Ask the official archive-admission seam whether the Session is doing work.
 * A missing seam answers with an empty list (nothing is running), while a
 * throwing seam is reported as unknown instead of being read as "idle".
 */
async function readActivity(ctx, sessionId) {
  try {
    const entries = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    return { entries: Array.isArray(entries) ? entries : [] }
  } catch (error) {
    return { failure: error && error.message ? error.message : String(error) }
  }
}

async function deleteSession(ctx, sessionId) {
  const report = { removed: [], workspaces: [], errors: [], warnings: [], evicted: [] }
  if (!SAFE_SESSION_ID.test(sessionId)) {
    return { ok: false, error: `会话 id 不合法: ${sessionId}` }
  }

  const activity = await readActivity(ctx, sessionId)
  if (activity.failure !== undefined) {
    return { ok: false, error: `无法确认该会话是否在运行（${activity.failure}），已取消删除。` }
  }
  if (activity.entries.length > 0) {
    const kinds = [...new Set(activity.entries.map((entry) => String(entry && entry.kind ? entry.kind : 'activity')))]
    const labels = kinds.map((kind) => ACTIVITY_LABELS[kind] || kind)
    return {
      ok: false,
      activity: kinds,
      error: `该会话仍在运行（${labels.join('、')}），先在会话里停止它，或切换到别的会话后再删除。`,
    }
  }

  const home = dshHome()
  const dir = await locateSessionDir(home, sessionId)

  // Permanent deletion — no archive step. Disk files go first: a failure here
  // leaves the accounting whole, so nothing ends up half-deleted.
  if (dir !== undefined) {
    await removeSessionLog(home, sessionId, report)
    await removeProjectionCache(home, sessionId, report)
    if (report.errors.length > 0) {
      return { ok: false, error: `删除会话文件失败：${report.errors.join('; ')}`, report }
    }
  }

  // Accounting: drop the id from every Workspace, clear archive/pin residue, and
  // forget the header index so later existence checks agree with the disk.
  await detachFromWorkspaces(ctx.workspaceRegistry, sessionId, report)
  forgetHeaderIndex(ctx.workspaceRegistry, sessionId)
  if (report.errors.length > 0) {
    return { ok: false, error: `会话文件已删除，但侧栏条目更新失败：${report.errors.join('; ')}`, report }
  }

  // Evict the resident entries. `listSessions` prefers live records, so the row
  // would otherwise survive the deleted log and reappear under Ungrouped once its
  // Workspace accounting is gone. Evicting leaves nothing for the next start.
  evictResident(ctx, sessionId, report)

  // Reconcile the disposable search index so a deleted persisted Session drops
  // out of `listSessions` on the next read instead of lingering as a cold row.
  try {
    const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
    if (query && typeof query.listSessions === 'function') await query.listSessions()
  } catch {
    /* the index reconciles on its own next read */
  }

  return { ok: true, report }
}

/**
 * Hide every Session in the sidebar's Ungrouped bucket.
 *
 * Ungrouped is not a stored place: it is what the sidebar shows for a Session no
 * Workspace accounts for. Two repairs are possible, and re-homing is preferred
 * because it keeps the Session usable and reachable:
 *
 *   1. **re-home** — a Workspace whose canonical path equals the Session's cwd
 *      already owns that directory, so `attachSession` puts the row back where
 *      it belongs. This covers the common case of a row that lost its
 *      accounting entry.
 *   2. **archive** — a Session with no matching Workspace (or none whose cwd can
 *      be validated) is put in the registry's archive set, which filters it out
 *      of every grouping surface without touching its log.
 *
 * Archiving needs the id to exist, so a Session that has vanished from both the
 * store and persistence is skipped with a warning instead of failing the batch.
 */
async function hideUngrouped(ctx) {
  const registry = ctx.workspaceRegistry
  const strays = await collectStrays(ctx)
  const result = { ok: true, rehomed: [], archived: [], skipped: [], errors: [] }

  const entities = registry && registry.entities ? [...registry.entities.values()] : []
  const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined

  for (const stray of strays) {
    const sessionId = stray.sessionId
    const cwd = await resolveSessionCwd(ctx, sessionId)

    let target
    if (typeof cwd === 'string' && cwd.length > 0) {
      const canonical = await canonicalDir(cwd)
      if (canonical !== undefined) {
        target = entities.find((entity) => entity && entity.record && entity.record.path === canonical)
      }
    }

    if (target !== undefined) {
      try {
        await target.attachSession(sessionId)
        result.rehomed.push({ sessionId, workspaceId: String(target.id) })
        continue
      } catch (error) {
        result.errors.push(`re-home ${sessionId}: ${error && error.message ? error.message : String(error)}`)
      }
    }

    const live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) !== undefined : false
    const onDisk = (await locateSessionDir(dshHome(), sessionId)) !== undefined
    if (!live && !onDisk) {
      result.skipped.push({ sessionId, reason: '会话已不存在于内存与磁盘，无法归档' })
      continue
    }

    try {
      if (!registry.archivedSessionIds.includes(sessionId)) {
        await registry.archiveSession(sessionId, { stopActivity: true })
      }
      result.archived.push(sessionId)
    } catch (error) {
      result.errors.push(`archive ${sessionId}: ${error && error.message ? error.message : String(error)}`)
    }
  }

  result.remaining = (await collectStrays(ctx)).map((entry) => entry.sessionId)
  result.ok = result.errors.length === 0
  return result
}

/** Canonical directory for `path`, or `undefined` when it is not a directory. */
async function canonicalDir(path) {
  try {
    const info = await stat(path)
    if (!info.isDirectory()) return undefined
  } catch {
    return undefined
  }
  try {
    // The registry stamps its records with an `fs.realpath` canon, so a match
    // must compare the same spelling.
    return await realpath(path)
  } catch {
    return undefined
  }
}

/** Sessions the sidebar shows under Ungrouped: unaccounted for and not archived. */
async function collectStrays(ctx) {
  const registry = ctx.workspaceRegistry
  const accounted = new Set()
  const entities = registry && registry.entities
  if (entities && typeof entities.values === 'function') {
    for (const entity of entities.values()) {
      for (const id of entity.record ? entity.record.sessionIds : []) accounted.add(id)
    }
  }
  const archived = new Set(registry && Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [])
  const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
  let records = []
  if (query && typeof query.listSessions === 'function') records = await query.listSessions()
  const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
  const home = dshHome()
  const strays = []
  for (const record of records) {
    const sessionId = record && record.header ? record.header.id : record && record.sessionId
    if (typeof sessionId !== 'string' || accounted.has(sessionId) || archived.has(sessionId)) continue
    strays.push({
      sessionId,
      live: sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) !== undefined : false,
      onDisk: (await locateSessionDir(home, sessionId)) !== undefined,
      cwd: record && record.header ? record.header.cwd : undefined,
      createdAt: record && record.header ? record.header.createdAt : undefined,
    })
  }
  return strays
}

/**
 * Report the Sessions a user can actually see in the sidebar's Ungrouped bucket:
 * no Workspace accounts for them and they are not archived. Each entry carries
 * the facts that decide whether a delete can be seen — on disk, live in this
 * Host, and the cwd the row would open.
 */
async function listStrays(ctx) {
  const registry = ctx.workspaceRegistry
  const strays = await collectStrays(ctx)
  const archival = Array.isArray(registry && registry.archivedSessionIds) ? registry.archivedSessionIds.length : 0
  const accounted = new Set()
  const entities = registry && registry.entities
  if (entities && typeof entities.values === 'function') {
    for (const entity of entities.values()) {
      for (const id of entity.record ? entity.record.sessionIds : []) accounted.add(id)
    }
  }
  return {
    ok: true,
    accounted: accounted.size,
    archivedHidden: archival,
    strays,
  }
}

/**
 * Host plugin entry: claim one exact route for the Client half.
 * @param ctx - plugin context carrying `webServer` and `workspaceRegistry`.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'POST only' })
        return
      }
      if (!requestAllowed(req)) {
        sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' })
        return
      }
      let request
      try {
        const raw = await readBody(req)
        request = raw.trim().length > 0 ? JSON.parse(raw) : {}
      } catch (error) {
        sendJson(res, 400, { ok: false, error: `bad request body: ${error && error.message ? error.message : String(error)}` })
        return
      }
      try {
        if (request.op === 'ping') {
          sendJson(res, 200, { ok: true, home: dshHome() })
          return
        }
        if (request.op === 'strays') {
          sendJson(res, 200, await listStrays(ctx))
          return
        }
        if (request.op === 'hide-ungrouped') {
          const result = await hideUngrouped(ctx)
          sendJson(res, result.ok ? 200 : 500, result)
          return
        }
        if (request.op === 'reveal') {
          const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : ''
          if (sessionId.length === 0) {
            sendJson(res, 400, { ok: false, error: 'sessionId is required' })
            return
          }
          if (!SAFE_SESSION_ID.test(sessionId)) {
            sendJson(res, 409, { ok: false, error: `会话 id 不合法: ${sessionId}` })
            return
          }
          // Target the folder the Session actually produced files in; a Session
          // with no file activity still opens its cwd, as before.
          const resolved = await resolveSessionTargetDir(ctx, sessionId)
          if (resolved === undefined) {
            sendJson(res, 404, { ok: false, error: '该会话没有记录工作目录。' })
            return
          }
          let target = resolved.path
          let info
          try {
            info = await stat(target)
          } catch {
            info = undefined
          }
          if (info === undefined || !info.isDirectory()) {
            // The produced folder is gone: fall back to the cwd, then to its
            // nearest existing ancestor, so the row still opens something.
            try {
              const canonical = await realpath(resolved.cwd)
              const fallback = (await firstExistingDir(resolved.cwd, canonical)) ?? resolved.cwd
              target = fallback
              info = await stat(target)
            } catch {
              sendJson(res, 404, { ok: false, error: `文件夹已不存在：${resolved.path}` })
              return
            }
          }
          if (!info.isDirectory()) {
            sendJson(res, 409, { ok: false, error: `不是文件夹：${target}` })
            return
          }
          await revealDirectory(target)
          sendJson(res, 200, {
            ok: true,
            path: target,
            display: target === resolved.path ? resolved.display : '.',
            kind: 'session-dir',
            source: target === resolved.path ? resolved.source : 'cwd',
            cwd: resolved.cwd,
            files: target === resolved.path ? resolved.files : 0,
            created: target === resolved.path && resolved.created === true,
          })
          return
        }
        if (request.op === 'delete') {
          const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : ''
          if (sessionId.length === 0) {
            sendJson(res, 400, { ok: false, error: 'sessionId is required' })
            return
          }
          const result = await deleteSession(ctx, sessionId)
          sendJson(res, result.ok ? 200 : 409, result)
          return
        }
        sendJson(res, 400, { ok: false, error: `unknown op: ${String(request.op)}` })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error && error.message ? error.message : String(error) })
      }
    },
  }), 'session-purge: route')
}
