import type { ResolvedConfig } from './config'
import { escapeHtml, htmlResponse } from './http/pages'
import { buildAuthorizeUrl, exchangeCode, randomState } from './lib/oauth'
import type { SessionStore } from './lib/session'
import {
  type AirtableConfig,
  hackatimeTokenOf,
  type ProjectChange,
  projectIdsOf,
  requireAirtable,
  seedEventStartDate,
  syncUserProjects,
  updateUserHackatime,
  upsertUser,
} from './providers/airtable'
import {
  fetchHackatimeUser,
  fetchProjects,
  requireHackatimeEndpoints,
} from './providers/hackatime'
import {
  checkEligibility,
  fetchIdentity,
  HCA_VERIFICATION_URL,
  requireHcaEndpoints,
} from './providers/hca'
import {
  completeResubmissionLog,
  createResubmissionLog,
  diffSnapshots,
  getResubmissionLog,
  getSubmission,
  isRecordId,
  LOG_STATUS,
  logBeforeOf,
  logStatusOf,
  recordHackatimeChanges,
  snapshotFields,
  submissionBelongsTo,
} from './providers/resubmission'

export interface RouterDeps {
  config: ResolvedConfig
  session: SessionStore
}

/** A submission being edited, and the audit row opened for the edit. */
interface Resubmit {
  recordId: string
  logId: string
}

/** The path prefix without a trailing slash (empty string when mounted at root). */
function prefix(config: ResolvedConfig): string {
  return config.basePath === '/' ? '' : config.basePath
}

/** Absolute base for building OAuth redirect URIs, e.g. `https://x.com/submit`. */
function redirectBase(url: URL, config: ResolvedConfig): string {
  const origin = (config.baseUrl ?? url.origin).replace(/\/+$/, '')
  return origin + prefix(config)
}

function redirect(location: string, setCookie?: string): Response {
  const headers: Record<string, string> = { location }
  if (setCookie) headers['set-cookie'] = setCookie
  return new Response(null, { status: 302, headers })
}

const sessionExpired = () =>
  htmlResponse(
    400,
    'Session expired',
    '<p>Your session was invalid or expired. Please start again.</p>'
  )

const resubmitDisabled = () =>
  htmlResponse(404, 'Not found', '<p>Resubmission is not enabled.</p>')

/** Route a request already known to live under `basePath`. Always returns a
 * Response (404 for unmatched sub-paths). Never returns null. */
export async function handleFerryRequest(
  request: Request,
  url: URL,
  deps: RouterDeps
): Promise<Response> {
  const bp = prefix(deps.config)
  const path = url.pathname

  // Routes are deliberately flat — one segment under basePath, never nested.
  // That lets a host with only single-segment dynamic routing (a Vercel
  // `api/submit/[path].ts`, say) serve the whole flow from one file.
  if (
    path === deps.config.basePath ||
    path === `${bp}/` ||
    path === `${bp}/start`
  ) {
    return startHcaAuth(url, deps)
  }
  if (path === `${bp}/hca`) {
    return hcaCallback(request, url, deps)
  }
  if (path === `${bp}/hackatime`) {
    return hackatimeCallback(request, url, deps)
  }
  if (path === `${bp}/resubmit`) {
    return startResubmit(url, deps)
  }
  if (path === `${bp}/resubmitted`) {
    return resubmitted(request, deps)
  }

  return htmlResponse(404, 'Not found', '<p>Nothing here.</p>')
}

/** Entry point: kick off the Hack Club Auth authorization-code flow. */
async function startHcaAuth(
  url: URL,
  deps: RouterDeps,
  resubmitRecordId?: string
): Promise<Response> {
  const { config, session } = deps
  seedEventStartDate(config)
  const endpoints = requireHcaEndpoints(config)
  const state = randomState()
  const redirectUri = `${redirectBase(url, config)}/hca`

  const authorizeUrl = buildAuthorizeUrl(endpoints, {
    redirectUri,
    scopes: config.hackClubAuth.scopes,
    state,
  })

  const setCookie = await session.commit({
    state,
    pending: 'hca',
    resubmitRecordId,
  })
  return redirect(authorizeUrl, setCookie)
}

/** `/resubmit?rec=<submission record id>`: the same sign-in + sync flow as a
 * fresh submission, ending at the update form for that submission. */
async function startResubmit(url: URL, deps: RouterDeps): Promise<Response> {
  if (!deps.config.fillout.resubmitFormUrl) return resubmitDisabled()
  const rec = url.searchParams.get('rec')
  if (!isRecordId(rec)) {
    return htmlResponse(
      400,
      'Bad link',
      '<h1>Bad link</h1><p>This resubmission link is missing a valid project id. Please use the link you were sent.</p>'
    )
  }
  return startHcaAuth(url, deps, rec)
}

/** Handle the redirect back from Hack Club Auth. */
async function hcaCallback(
  request: Request,
  url: URL,
  deps: RouterDeps
): Promise<Response> {
  const { config, session } = deps
  const params = url.searchParams

  const authError = params.get('error')
  if (authError) {
    return htmlResponse(
      400,
      'Authorization failed',
      `<h1>Authorization failed</h1><p>Hack Club Auth returned: <code>${escapeHtml(authError)}</code></p>`
    )
  }

  const code = params.get('code')
  const state = params.get('state')
  if (!code || !state) {
    return htmlResponse(
      400,
      'Bad request',
      '<p>Missing <code>code</code> or <code>state</code>.</p>'
    )
  }

  const sess = await session.read(request)
  if (!sess) return sessionExpired()
  if (sess.pending !== 'hca' || sess.state !== state) {
    return sessionExpired()
  }

  const endpoints = requireHcaEndpoints(config)
  const redirectUri = `${redirectBase(url, config)}/hca`
  const token = await exchangeCode(endpoints, { code, redirectUri })
  const identity = await fetchIdentity(token.access_token)

  const eligibility = checkEligibility(identity)
  if (!eligibility.ok) {
    if (eligibility.status === 'needs_verification') {
      // Send the user to Hack Club identity verification; they can re-run
      // /submit afterwards.
      return redirect(HCA_VERIFICATION_URL)
    }
    return htmlResponse(
      403,
      'Not eligible',
      `<h1>Can't submit yet</h1><p>${escapeHtml(eligibility.reason)}</p>`
    )
  }

  if (!identity.slack_id) {
    return htmlResponse(
      400,
      'Slack account required',
      '<h1>Slack account required</h1><p>Your Hack Club account has no linked Slack ID, which this program needs. Please link Slack and try again.</p>'
    )
  }

  // Upsert the User row (keyed on Slack ID). Ferry mints the Auth Token and
  // writes it on creation — no automation, no reread round trip.
  const airtable = requireAirtable(config)
  const { record, authToken } = await upsertUser(airtable, identity)

  let resubmit: Resubmit | undefined
  if (sess.resubmitRecordId) {
    const opened = await openResubmit(
      airtable,
      sess.resubmitRecordId,
      record.id
    )
    if (opened instanceof Response) return opened
    resubmit = opened
  }

  return advanceAfterUser(url, deps, {
    recordId: record.id,
    authToken,
    hackatimeToken: hackatimeTokenOf(record),
    existingProjectIds: projectIdsOf(record),
    resubmit,
  })
}

/** Check the submission belongs to the signed-in user, then snapshot it into
 * a new audit row. Done before the Hackatime sync so the snapshot reflects
 * the submission exactly as the reviewer last saw it. */
async function openResubmit(
  airtable: AirtableConfig,
  submissionId: string,
  userRecordId: string
): Promise<Resubmit | Response> {
  const submission = await getSubmission(airtable, submissionId)
  if (!submission || !submissionBelongsTo(submission, userRecordId)) {
    return htmlResponse(
      403,
      'Not your project',
      "<h1>Can't edit this project</h1><p>This project doesn't exist or isn't linked to the Hack Club account you signed in with. Make sure you're signed in as the person who submitted it.</p>"
    )
  }
  const log = await createResubmissionLog(airtable, {
    submissionId,
    userRecordId,
    before: snapshotFields(submission),
  })
  return { recordId: submissionId, logId: log.id }
}

/** After the user is known in Airtable, decide the Hackatime step and finish. */
async function advanceAfterUser(
  url: URL,
  deps: RouterDeps,
  ctx: {
    recordId: string
    authToken: string
    /** The stored Hackatime token from the User row, if any. */
    hackatimeToken?: string
    /** Existing Hackatime Projects row ids linked to the User row. */
    existingProjectIds: string[]
    resubmit?: Resubmit
  }
): Promise<Response> {
  const { config } = deps

  if (config.hackatime.mode === 'off') {
    return finish(deps, ctx.authToken, ctx.resubmit, [])
  }

  // If we already have a stored Hackatime token for this user, reuse it
  // silently: sync projects and move on without a re-login.
  if (ctx.hackatimeToken) {
    let changes: ProjectChange[] | undefined
    try {
      changes = await syncProjects(
        requireAirtable(config),
        ctx.recordId,
        ctx.hackatimeToken,
        ctx.existingProjectIds,
        config.eventStartDate
      )
    } catch {
      // Stored token no longer works — fall through to re-connect.
    }
    if (changes) return finish(deps, ctx.authToken, ctx.resubmit, changes)
  }

  return startHackatimeAuth(
    url,
    deps,
    ctx.authToken,
    ctx.recordId,
    ctx.resubmit
  )
}

/** Kick off the Hackatime authorization-code flow (no interstitial). */
async function startHackatimeAuth(
  url: URL,
  deps: RouterDeps,
  authToken: string,
  recordId: string,
  resubmit?: Resubmit
): Promise<Response> {
  const { config, session } = deps
  const endpoints = requireHackatimeEndpoints(config)
  const state = randomState()
  const redirectUri = `${redirectBase(url, config)}/hackatime`

  const authorizeUrl = buildAuthorizeUrl(endpoints, {
    redirectUri,
    scopes: config.hackatime.scopes,
    state,
  })

  const setCookie = await session.commit({
    state,
    pending: 'hackatime',
    authToken,
    userRecordId: recordId,
    resubmitRecordId: resubmit?.recordId,
    resubmitLogId: resubmit?.logId,
  })
  return redirect(authorizeUrl, setCookie)
}

/** Handle the redirect back from Hackatime. */
async function hackatimeCallback(
  request: Request,
  url: URL,
  deps: RouterDeps
): Promise<Response> {
  const { config, session } = deps
  const params = url.searchParams

  const authError = params.get('error')
  if (authError) {
    return htmlResponse(
      400,
      'Authorization failed',
      `<h1>Authorization failed</h1><p>Hackatime returned: <code>${escapeHtml(authError)}</code></p>`
    )
  }

  const code = params.get('code')
  const state = params.get('state')
  if (!code || !state) {
    return htmlResponse(
      400,
      'Bad request',
      '<p>Missing <code>code</code> or <code>state</code>.</p>'
    )
  }

  const sess = await session.read(request)
  if (!sess) return sessionExpired()
  if (
    sess.pending !== 'hackatime' ||
    sess.state !== state ||
    !sess.authToken ||
    !sess.userRecordId
  ) {
    return sessionExpired()
  }

  const endpoints = requireHackatimeEndpoints(config)
  const redirectUri = `${redirectBase(url, config)}/hackatime`
  const token = await exchangeCode(endpoints, { code, redirectUri })

  const airtable = requireAirtable(config)
  // The numeric id (`/me`) and the project list are independent Hackatime
  // reads — fetch them together rather than back to back.
  const [htUser, projects] = await Promise.all([
    fetchHackatimeUser(token.access_token),
    fetchProjects(token.access_token, { startDate: config.eventStartDate }),
  ])

  // Store the token as-is: it's a low-scope, per-user Hackatime token, and the
  // Airtable base already holds far more sensitive PII (home addresses) — so an
  // Airtable automation can read it directly to pull coding time at submit. The
  // PATCH response carries the row's current project links, so we can reconcile
  // without a separate read.
  const record = await updateUserHackatime(airtable, sess.userRecordId, {
    token: token.access_token,
    userId: htUser.id,
  })
  const changes = await syncUserProjects(
    airtable,
    sess.userRecordId,
    projectIdsOf(record),
    projects.map((p) => ({ name: p.name, seconds: p.total_seconds }))
  )

  const resubmit =
    sess.resubmitRecordId && sess.resubmitLogId
      ? { recordId: sess.resubmitRecordId, logId: sess.resubmitLogId }
      : undefined
  return finish(deps, sess.authToken, resubmit, changes)
}

/** Fetch the user's Hackatime projects and reconcile them onto the User's
 * project rows (update-in-place, no destructive delete). When `startDate` is
 * set, time is counted only on/after that date. */
async function syncProjects(
  airtable: AirtableConfig,
  recordId: string,
  hackatimeToken: string,
  existingProjectIds: string[],
  startDate?: string
): Promise<ProjectChange[]> {
  const projects = await fetchProjects(hackatimeToken, { startDate })
  return syncUserProjects(
    airtable,
    recordId,
    existingProjectIds,
    projects.map((p) => ({ name: p.name, seconds: p.total_seconds }))
  )
}

/** Final step: the update form for a resubmission, else the submit form. */
async function finish(
  deps: RouterDeps,
  authToken: string,
  resubmit: Resubmit | undefined,
  projectChanges: ProjectChange[]
): Promise<Response> {
  if (!resubmit) return finishToFillout(deps, authToken)

  const { config, session } = deps
  const formUrl = config.fillout.resubmitFormUrl
  if (!formUrl) return resubmitDisabled()

  await recordHackatimeChanges(
    requireAirtable(config),
    resubmit.logId,
    projectChanges
  )

  const setCookie = await session.commit({
    authToken,
    resubmitRecordId: resubmit.recordId,
    resubmitLogId: resubmit.logId,
  })
  const target = new URL(formUrl)
  target.searchParams.set(config.fillout.recordIdParam, resubmit.recordId)
  target.searchParams.set(config.fillout.linkingKeyParam, authToken)
  return redirect(target.toString(), setCookie)
}

/** Final step: redirect to Fillout with the hidden linking key. */
async function finishToFillout(
  deps: RouterDeps,
  authToken: string
): Promise<Response> {
  const { config, session } = deps
  const formUrl = config.fillout.formUrl
  if (!formUrl) {
    return htmlResponse(
      500,
      'Misconfigured',
      '<p>No Fillout form configured.</p>'
    )
  }

  const setCookie = await session.commit({ authToken })
  const target = new URL(formUrl)
  target.searchParams.set(config.fillout.linkingKeyParam, authToken)
  return redirect(target.toString(), setCookie)
}

/** How long to wait for Fillout's Airtable write to land before diffing. */
export const RESUBMIT_SETTLE_DELAYS_MS = [1500, 3000]

const resubmitThanks = (setCookie?: string) =>
  htmlResponse(
    200,
    'Changes sent',
    '<h1>Changes sent!</h1><p>Thanks, your updated project has been sent back for review. You can close this tab.</p>',
    setCookie ? { 'set-cookie': setCookie } : undefined
  )

/**
 * `/resubmitted`: the update form's completion redirect. Diffs the submission
 * against the snapshot taken at `/resubmit` and closes the audit row. Ownership
 * comes from the encrypted session, so the log id is never taken from the URL.
 */
async function resubmitted(
  request: Request,
  deps: RouterDeps
): Promise<Response> {
  const { config, session } = deps
  if (!config.fillout.resubmitFormUrl) return resubmitDisabled()

  const sess = await session.read(request)
  if (!sess?.resubmitLogId || !sess.resubmitRecordId) {
    // Expired cookie, or a reload after completion: the edit itself already
    // went through Fillout; only the diff is missing (its `Before` snapshot is
    // still on the Started log row).
    return resubmitThanks()
  }

  const airtable = requireAirtable(config)
  const log = await getResubmissionLog(airtable, sess.resubmitLogId)
  if (log && logStatusOf(log) !== LOG_STATUS.completed) {
    const before = logBeforeOf(log)
    let after = await readSnapshot(airtable, sess.resubmitRecordId)
    let changes = after ? diffSnapshots(before, after) : []
    // Fillout may redirect a moment before its Airtable write lands.
    for (const delay of RESUBMIT_SETTLE_DELAYS_MS) {
      if (!after || changes.length > 0) break
      await new Promise((r) => setTimeout(r, delay))
      after = await readSnapshot(airtable, sess.resubmitRecordId)
      changes = after ? diffSnapshots(before, after) : []
    }
    if (after) {
      await completeResubmissionLog(airtable, log.id, { after, changes })
    }
  }

  const setCookie = sess.authToken
    ? await session.commit({ authToken: sess.authToken })
    : session.destroy()
  return resubmitThanks(setCookie)
}

async function readSnapshot(airtable: AirtableConfig, submissionId: string) {
  const submission = await getSubmission(airtable, submissionId)
  return submission ? snapshotFields(submission) : null
}
