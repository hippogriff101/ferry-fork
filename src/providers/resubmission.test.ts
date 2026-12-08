import { describe, expect, it } from 'vitest'
import {
  describeProjectChanges,
  diffSnapshots,
  isRecordId,
  snapshotFields,
  submissionBelongsTo,
} from './resubmission'

describe('isRecordId()', () => {
  it('accepts Airtable record ids only', () => {
    expect(isRecordId('recAbCdEfGh123456')).toBe(true)
    expect(isRecordId('recShort')).toBe(false)
    expect(isRecordId('appAbCdEfGh123456')).toBe(false)
    expect(isRecordId("recAbCdEfGh12345'")).toBe(false)
    expect(isRecordId(null)).toBe(false)
  })
})

describe('submissionBelongsTo()', () => {
  it('checks the User link', () => {
    const rec = { id: 'recS', fields: { User: ['recMe'] } }
    expect(submissionBelongsTo(rec, 'recMe')).toBe(true)
    expect(submissionBelongsTo(rec, 'recOther')).toBe(false)
    expect(submissionBelongsTo({ id: 'recS', fields: {} }, 'recMe')).toBe(false)
  })
})

describe('snapshot + diff', () => {
  it('ignores re-signed attachment URLs but catches real changes', () => {
    const before = snapshotFields({
      id: 'recS',
      fields: {
        'Project Name': 'Old name',
        Description: 'same',
        Screenshot: [
          { id: 'att1', filename: 'shot.png', url: 'https://a/1?sig=x' },
        ],
      },
    })
    const after = snapshotFields({
      id: 'recS',
      fields: {
        'Project Name': 'New name',
        Description: 'same',
        Screenshot: [
          { id: 'att1', filename: 'shot.png', url: 'https://a/1?sig=y' },
        ],
        'Playable URL': 'https://play.example.com',
      },
    })
    expect(diffSnapshots(before, after)).toEqual([
      'Playable URL: (empty) → https://play.example.com',
      'Project Name: Old name → New name',
    ])
  })

  it('reports a swapped attachment', () => {
    const lines = diffSnapshots(
      { Screenshot: ['a.png (att1)'] },
      { Screenshot: ['b.png (att2)'] }
    )
    expect(lines).toEqual(['Screenshot: ["a.png (att1)"] → ["b.png (att2)"]'])
  })

  it('is empty when nothing changed', () => {
    expect(diffSnapshots({ a: 1 }, { a: 1 })).toEqual([])
  })
})

describe('describeProjectChanges()', () => {
  it('formats new and updated projects in hours', () => {
    expect(
      describeProjectChanges([
        { name: 'ferry', before: 3600, after: 9000 },
        { name: 'new-thing', after: 1800 },
      ])
    ).toBe('ferry: 1.0h → 2.5h\nnew-thing: new (0.5h)')
  })
})
