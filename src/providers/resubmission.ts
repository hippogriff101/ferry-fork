import {
  type AirtableConfig,
  type AirtableRecord,
  airtableFetch,
  type ProjectChange,
} from './airtable'

/**
 * Resubmission: a reviewer sends a submission back for changes, the submitter
 * edits it through an update-record Fillout form, and every edit is recorded
 * in an audit table (`Resubmission Log`) as a before/after pair plus a diff.
 */

/** Field Ferry reads on the submissions table to check ownership. */
const SUBMISSION_USER_FIELD = 'User'

/** Field names on the `Resubmission Log` table. */
const LOG_FIELDS = {
  submission: 'Submission',
  user: 'User',
  status: 'Status',
  before: 'Before',
  after: 'After',
  changes: 'Changes',
  hackatimeChanges: 'Hackatime Changes',
  completedAt: 'Completed At',
} as const

export const LOG_STATUS = {
  started: 'Started',
  completed: 'Completed',
} as const

/** Airtable record ids are `rec` + 14 alphanumerics. */
export function isRecordId(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^rec[A-Za-z0-9]{14}$/.test(value)
}

async function getRecord(
  cfg: AirtableConfig,
  table: string,
  recordId: string
): Promise<AirtableRecord | null> {
  try {
    return await airtableFetch<AirtableRecord>(
      cfg,
      `${encodeURIComponent(table)}/${recordId}`
    )
  } catch (err) {
    if (err instanceof Error && err.message.includes('(404)')) return null
    throw err
  }
}

export const getSubmission = (cfg: AirtableConfig, recordId: string) =>
  getRecord(cfg, cfg.tables.submissions, recordId)

export const getResubmissionLog = (cfg: AirtableConfig, logId: string) =>
  getRecord(cfg, cfg.tables.resubmissionLog, logId)

/** Whether a submission row is linked to the given User row. */
export function submissionBelongsTo(
  submission: AirtableRecord,
  userRecordId: string
): boolean {
  const linked = submission.fields[SUBMISSION_USER_FIELD]
  return Array.isArray(linked) && linked.includes(userRecordId)
}

export type FieldSnapshot = Record<string, unknown>

/**
 * Reduce a field value to something stable to compare and readable to log.
 * Attachment URLs are re-signed on every read, so attachments compare by
 * filename + id, and collaborators by name.
 */
function normalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeValue)
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>
    if (typeof o.filename === 'string') return `${o.filename} (${o.id})`
    if (typeof o.email === 'string') return o.name ?? o.email
    return JSON.stringify(o)
  }
  return value
}

export function snapshotFields(record: AirtableRecord): FieldSnapshot {
  const out: FieldSnapshot = {}
  for (const key of Object.keys(record.fields).sort()) {
    out[key] = normalizeValue(record.fields[key])
  }
  return out
}

function display(value: unknown): string {
  if (value === undefined || value === null || value === '') return '(empty)'
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

/** Human-readable list of changed fields, one line each; empty if none. */
export function diffSnapshots(
  before: FieldSnapshot,
  after: FieldSnapshot
): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
  const lines: string[] = []
  for (const key of keys.sort()) {
    const a = JSON.stringify(before[key] ?? null)
    const b = JSON.stringify(after[key] ?? null)
    if (a !== b) {
      lines.push(`${key}: ${display(before[key])} → ${display(after[key])}`)
    }
  }
  return lines
}

const hours = (seconds: number) => `${(seconds / 3600).toFixed(1)}h`

export function describeProjectChanges(changes: ProjectChange[]): string {
  return changes
    .map((c) =>
      c.before === undefined
        ? `${c.name}: new (${hours(c.after)})`
        : `${c.name}: ${hours(c.before)} → ${hours(c.after)}`
    )
    .join('\n')
}

// Airtable long text caps at 100,000 characters.
const clip = (text: string) =>
  text.length > 100_000 ? `${text.slice(0, 99_999)}…` : text

/** Open an audit row holding the submission as it was before the edit. */
export async function createResubmissionLog(
  cfg: AirtableConfig,
  data: { submissionId: string; userRecordId: string; before: FieldSnapshot }
): Promise<AirtableRecord> {
  const table = encodeURIComponent(cfg.tables.resubmissionLog)
  const res = await airtableFetch<{ records: AirtableRecord[] }>(cfg, table, {
    method: 'POST',
    body: JSON.stringify({
      records: [
        {
          fields: {
            [LOG_FIELDS.submission]: [data.submissionId],
            [LOG_FIELDS.user]: [data.userRecordId],
            [LOG_FIELDS.status]: LOG_STATUS.started,
            [LOG_FIELDS.before]: clip(JSON.stringify(data.before, null, 2)),
          },
        },
      ],
      typecast: true,
    }),
  })
  const record = res.records[0]
  if (!record) throw new Error('airtable returned no resubmission log row')
  return record
}

/** The `Before` snapshot stored on a log row (empty if unreadable). */
export function logBeforeOf(log: AirtableRecord): FieldSnapshot {
  const raw = log.fields[LOG_FIELDS.before]
  if (typeof raw !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as FieldSnapshot) : {}
  } catch {
    return {}
  }
}

export const logStatusOf = (log: AirtableRecord) =>
  log.fields[LOG_FIELDS.status]

export const logSubmissionIdOf = (log: AirtableRecord): string | undefined => {
  const linked = log.fields[LOG_FIELDS.submission]
  return Array.isArray(linked) && typeof linked[0] === 'string'
    ? linked[0]
    : undefined
}

export async function recordHackatimeChanges(
  cfg: AirtableConfig,
  logId: string,
  changes: ProjectChange[]
): Promise<void> {
  if (changes.length === 0) return
  const table = encodeURIComponent(cfg.tables.resubmissionLog)
  await airtableFetch(cfg, `${table}/${logId}`, {
    method: 'PATCH',
    body: JSON.stringify({
      fields: {
        [LOG_FIELDS.hackatimeChanges]: clip(describeProjectChanges(changes)),
      },
      typecast: true,
    }),
  })
}

/** Close an audit row with the after-state and the field-by-field diff. */
export async function completeResubmissionLog(
  cfg: AirtableConfig,
  logId: string,
  data: { after: FieldSnapshot; changes: string[] }
): Promise<void> {
  const table = encodeURIComponent(cfg.tables.resubmissionLog)
  await airtableFetch(cfg, `${table}/${logId}`, {
    method: 'PATCH',
    body: JSON.stringify({
      fields: {
        [LOG_FIELDS.status]: LOG_STATUS.completed,
        [LOG_FIELDS.after]: clip(JSON.stringify(data.after, null, 2)),
        [LOG_FIELDS.changes]: clip(
          data.changes.length > 0 ? data.changes.join('\n') : 'No changes'
        ),
        [LOG_FIELDS.completedAt]: new Date().toISOString(),
      },
      typecast: true,
    }),
  })
}
