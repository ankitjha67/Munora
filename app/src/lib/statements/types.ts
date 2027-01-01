// Shared types for the statement-import pipeline.

import type { DateOrder } from '../csv'

export type SourceKind = 'pdf' | 'csv' | 'text' | 'image'
export type Region = 'US' | 'IN' | 'UK' | 'INTL'

export interface RawInput {
  fileName: string
  kind: SourceKind
  /** Extracted text (PDF/CSV/image) or raw pasted text. */
  text: string
  /** True when OCR was used because the PDF had no embedded text. */
  ocrUsed?: boolean
}

/** A candidate transaction produced by the parser, before categorization. */
export interface ParsedRow {
  /** Unique across every import in a session, so rows from several files can share one table. */
  id: string
  date: string // YYYY-MM-DD
  /**
   * The same date with day and month swapped. Set only when nothing in the file settles
   * which comes first, so the review step can offer to swap every row at once.
   */
  altDate?: string
  description: string
  amount: number // negative = money out
  balanceAfter?: number
  raw: string
  /**
   * The listing a row came from, when one import holds several (a statement attached to
   * one email, the alerts of one sender). Rows of one listing are separate payments;
   * rows of different listings may be the same payment reported twice.
   */
  origin?: string
}

export interface CategorizedRow extends ParsedRow {
  merchant: string
  categoryId?: string
  confidence: 'high' | 'low'
  source: 'rule' | 'history' | 'kb' | 'llm' | 'none'
  transfer?: boolean
  /**
   * Matches a transaction already in the target account, or a row from another listing
   * in the same import. Starts unticked; ticking it imports it anyway.
   */
  duplicate?: boolean
  /** `same`: same day and wording. `near`: same merchant and amount a few days apart, from another source. */
  duplicateKind?: 'same' | 'near'
  /** What it matched, for the review table. */
  duplicateOf?: string
  /** The user changed the merchant or the category in review. Only these rows teach a rule. */
  edited?: boolean
  /** User can flip this off to skip importing the row. */
  include: boolean
}

export interface DetectedFormat {
  bank: string
  region: Region
  dateOrder: DateOrder
  /** Day and month read as a real date either way on every row, so the order is a guess. */
  dateAmbiguous?: boolean
  currency?: string
}

export type StageId = 'ingest' | 'detect' | 'extract' | 'normalize' | 'dedupe' | 'categorize' | 'review' | 'commit'

export interface StageResult {
  id: StageId
  label: string
  detail: string
  ok: boolean
}

export interface PipelineState {
  input: RawInput
  format?: DetectedFormat
  rows: CategorizedRow[]
  stages: StageResult[]
  /** Positive amounts in the file were read as money out, as card exports write them. */
  signsFlipped?: boolean
}
