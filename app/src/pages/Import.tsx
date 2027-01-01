import { useMemo, useRef, useState } from 'react'
import { FileUp, Loader2, Check, Mail, Lock, RefreshCw, AlertTriangle } from 'lucide-react'
import { useStore, useStoreCtx } from '../lib/store'
import { fmtDay, fmtMoneyIn } from '../lib/format'
import { runPipeline, buildTransactions, categorizeAndDedupe, recheckDuplicates, swapDayMonth } from '../lib/statements/parse'
import { applyAssignments, learnRules } from '../lib/statements/categorize'
import { PdfPasswordError } from '../lib/statements/pdf'
import { llmCategorize, llmConfigured } from '../lib/statements/llm'
import type { CategorizedRow, PipelineState, StageResult } from '../lib/statements/types'
import { parseEml, base64ToArrayBuffer } from '../lib/email/eml'
import { attachmentNotes, importEmails } from '../lib/email/importEmail'
import type { EmailInput } from '../lib/email/importEmail'
import type { StatementSummary } from '../lib/email/parseEmail'
import { senderSearchDomains } from '../lib/email/senders'
import { Seg, EmptyState } from '../components/ui'
import { CategorySelect } from '../components/TxDrawer'

const ALL_STAGES = ['ingest', 'detect', 'extract', 'normalize', 'dedupe', 'categorize', 'review', 'commit'] as const
const STAGE_LABEL: Record<string, string> = {
  ingest: 'Ingest',
  detect: 'Detect',
  extract: 'Extract',
  normalize: 'Normalize',
  dedupe: 'Dedupe',
  categorize: 'Categorize',
  review: 'Review',
  commit: 'Commit',
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

interface Imported {
  count: number
  account: string
  /** Rows flagged as duplicates and left unticked. */
  left: number
  /** Imported without a category, so flagged for review. */
  review: number
  /** Rules saved from what was edited in review. */
  learned: number
}

export default function ImportPage() {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const fileRef = useRef<HTMLInputElement>(null)
  const emlRef = useRef<HTMLInputElement>(null)
  // Bumped whenever the rows on screen are replaced or cleared, so a model reply that
  // arrives late knows it belongs to an import that is gone.
  const llmRun = useRef(0)

  const [source, setSource] = useState<'file' | 'email'>('file')
  const [pasted, setPasted] = useState('')
  const [emailText, setEmailText] = useState('')
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [state, setState] = useState<PipelineState | null>(null)
  const [rows, setRows] = useState<CategorizedRow[]>([])
  const [summaries, setSummaries] = useState<StatementSummary[]>([])
  const [llmBusy, setLlmBusy] = useState(false)
  const [imported, setImported] = useState<Imported | null>(null)
  const [drag, setDrag] = useState(false)
  const [detectedCurrency, setDetectedCurrency] = useState<string | undefined>(undefined)

  // password prompt for protected statement PDFs
  const [pwFile, setPwFile] = useState<File | null>(null)
  const [pwValue, setPwValue] = useState('')
  const [pwSave, setPwSave] = useState(true)

  // IMAP inbox config
  const [showInbox, setShowInbox] = useState(false)

  // Only accounts that are shown elsewhere can be imported into, and one is always selected.
  const accounts = store.accounts.filter((a) => !a.hidden)
  const [pickedAccountId, setPickedAccountId] = useState(accounts.find((a) => !a.balanceHistory)?.id ?? accounts[0]?.id ?? '')
  const accountId = accounts.some((a) => a.id === pickedAccountId) ? pickedAccountId : (accounts[0]?.id ?? '')
  const account = accounts.find((a) => a.id === accountId)
  const currency = account?.currency
  const savedPasswords = store.settings.statementPasswords ?? []

  // Amounts import in the target account's currency (no conversion at import), so a
  // statement in a different currency would land as wrong numbers in every tab. Detect
  // the statement's currency and warn / offer a matching account before committing.
  const baseCurrency = store.settings.currencyCode
  const targetCurrency = account?.currency ?? baseCurrency
  const currencyMismatch = !!detectedCurrency && !!account && detectedCurrency !== targetCurrency
  const matchAccount = currencyMismatch ? accounts.find((a) => (a.currency ?? baseCurrency) === detectedCurrency) : undefined

  const reset = () => {
    llmRun.current++
    setLlmBusy(false)
    setState(null)
    setRows([])
    setSummaries([])
    setImported(null)
    setError(null)
    setWarnings([])
    setPwFile(null)
    setPwValue('')
    setDetectedCurrency(undefined)
  }

  const showPipeline = (result: PipelineState) => {
    setState(result)
    setRows(result.rows)
    setDetectedCurrency(result.format?.currency)
    if (result.rows.length === 0) setError(`No transactions were found in ${result.input.fileName}. A row is read when it starts with a date and carries an amount.`)
  }

  // ---- statement file / text ----
  const runFile = async (file: File | null, text: string) => {
    reset()
    setRunning(true)
    setProgress('Reading')
    try {
      // Try with no password, then any saved statement passwords.
      let result: PipelineState | null = null
      for (const pw of ['', ...savedPasswords]) {
        try {
          result = await runPipeline(file, text, store, setProgress, pw || undefined, { accountId })
          break
        } catch (e) {
          if (e instanceof PdfPasswordError) continue
          throw e
        }
      }
      // still locked: ask the user
      if (!result) setPwFile(file)
      else showPipeline(result)
    } catch (e) {
      setError(message(e))
    } finally {
      setRunning(false)
      setProgress('')
    }
  }

  const unlock = async () => {
    if (!pwFile || !pwValue) return
    setRunning(true)
    setError(null)
    setProgress('Unlocking')
    try {
      const result = await runPipeline(pwFile, '', store, setProgress, pwValue, { accountId })
      showPipeline(result)
      if (pwSave && pwValue) {
        mutate((d) => {
          const list = d.settings.statementPasswords ?? []
          if (!list.includes(pwValue)) d.settings.statementPasswords = [...list, pwValue]
        })
      }
      setPwFile(null)
      setPwValue('')
    } catch (e) {
      setError(e instanceof PdfPasswordError ? 'That password did not work. Try again.' : message(e))
    } finally {
      setRunning(false)
      setProgress('')
    }
  }

  // ---- email ----
  const processEmails = async (inputs: EmailInput[], scannedNote: string) => {
    reset()
    setRunning(true)
    try {
      const res = await importEmails(inputs, savedPasswords, setProgress, { region: store.settings.region, currency: targetCurrency })
      const cat = categorizeAndDedupe(res.rows, store, accountId)
      // Attachments that were locked or damaged are named, never dropped without a word.
      const notes = attachmentNotes(res)
      if (cat.length === 0 && res.summaries.length === 0) {
        setError(['No transactions or statement details were found in these emails.', ...notes].join(' '))
        return
      }
      const stages: StageResult[] = [
        { id: 'ingest', label: 'Ingest', detail: scannedNote, ok: true },
        { id: 'detect', label: 'Detect', detail: plural(res.summaries.length, 'statement summary', 'statement summaries'), ok: true },
        { id: 'extract', label: 'Extract', detail: plural(res.rows.length, 'transaction'), ok: res.rows.length > 0 },
        { id: 'normalize', label: 'Normalize', detail: plural(cat.length, 'row'), ok: true },
        { id: 'dedupe', label: 'Dedupe', detail: `${cat.filter((r) => r.duplicate).length} already in ${account?.name ?? 'your data'} or reported twice in these emails`, ok: true },
        { id: 'categorize', label: 'Categorize', detail: `${cat.filter((r) => r.categoryId).length} of ${cat.length} auto-categorized`, ok: true },
      ]
      setRows(cat)
      setSummaries(res.summaries)
      setState({ input: { fileName: scannedNote, kind: 'text', text: '' }, rows: cat, stages })
      setDetectedCurrency(res.currency)
      setWarnings(notes)
    } catch (e) {
      setError(message(e))
    } finally {
      setRunning(false)
      setProgress('')
    }
  }

  const onEmlFiles = async (files: File[]) => {
    if (files.length === 0) return
    setError(null)
    setRunning(true)
    setProgress('Reading .eml files')
    try {
      const inputs: EmailInput[] = []
      for (const f of files) inputs.push(await parseEml(await f.arrayBuffer()))
      await processEmails(inputs, plural(inputs.length, '.eml file'))
    } catch (e) {
      setError(message(e))
      setRunning(false)
      setProgress('')
    }
  }

  const scanInbox = async () => {
    const cfg = store.settings.emailInbox
    if (!window.munora?.scanEmail || !cfg?.host || !cfg?.user) {
      setShowInbox(true)
      return
    }
    setError(null)
    setRunning(true)
    setProgress('Connecting to mailbox')
    try {
      const res = await window.munora!.scanEmail!({ ...cfg, domains: senderSearchDomains() })
      if (!res.ok) throw new Error(res.error || 'Mailbox scan failed')
      const inputs: EmailInput[] = []
      for (const m of res.messages) {
        try {
          const parsed = await parseEml(base64ToArrayBuffer(m.source))
          // The message's own Date header when it has one, else what the mail server recorded.
          inputs.push(parsed.date ? parsed : { ...parsed, date: m.date })
        } catch {
          inputs.push({ from: m.from, subject: m.subject, date: m.date })
        }
      }
      await processEmails(inputs, `${plural(inputs.length, 'email')} from ${cfg.user}`)
    } catch (e) {
      setError(message(e))
      setRunning(false)
      setProgress('')
    }
  }

  // ---- review ----
  const runLlm = async () => {
    const run = ++llmRun.current
    setLlmBusy(true)
    setError(null)
    try {
      const res = await llmCategorize(rows, store)
      // Discarded, imported or replaced while the model was thinking: the answer has no home.
      if (run !== llmRun.current) return
      // Merge into the rows as they are now, not as they were when the model was asked.
      setRows((cur) => applyAssignments(cur, res.asked, res.assignments))
      if (res.incomplete) setError(`The model answered ${res.assignments.size} of ${res.asked.length} rows and then stopped. ${res.incomplete}`)
      else if (res.asked.length > 0 && res.assignments.size === 0) setError('The model did not return a category for any of the rows.')
    } catch (e) {
      if (run === llmRun.current) setError(message(e))
    } finally {
      if (run === llmRun.current) setLlmBusy(false)
    }
  }

  const stats = useMemo(() => {
    const included = rows.filter((r) => r.include)
    return { included: included.length, categorized: included.filter((r) => r.categoryId).length, dupes: rows.filter((r) => r.duplicate).length }
  }, [rows])

  const commit = () => {
    if (!account) return
    // Every ticked row is imported. A row flagged as already in the account starts
    // unticked, and ticking it in review is the user's say that it is a separate one.
    const txs = buildTransactions(rows, account.id)
    // Only what was set by hand in review becomes a rule, never an unreviewed guess.
    const taught = rows.filter((r) => r.include && r.edited)
    let learned = 0
    mutate((d) => {
      d.transactions.push(...txs)
      d.transactions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      const before = new Set(d.importRules)
      const rules = learnRules(taught, d.importRules)
      learned = rules.filter((r) => !before.has(r)).length
      d.importRules = rules
    })
    const done: Imported = {
      count: txs.length,
      account: account.name,
      left: rows.filter((r) => r.duplicate && !r.include).length,
      review: txs.filter((t) => t.needsReview).length,
      learned,
    }
    // reset() clears `imported`, so the result is set after it, not before.
    reset()
    setImported(done)
    setPasted('')
    setEmailText('')
  }

  const patch = (id: string, p: Partial<CategorizedRow>) => setRows((cur) => cur.map((r) => (r.id === id ? { ...r, ...p } : r)))

  // A change to an amount, a date or the target account changes which rows are already held.
  const changeAccount = (id: string) => {
    setPickedAccountId(id)
    setRows((cur) => recheckDuplicates(cur, store, id))
  }
  const flipSign = (id?: string) => {
    setRows((cur) => recheckDuplicates(cur.map((r) => (id === undefined || r.id === id ? { ...r, amount: -r.amount } : r)), store, accountId))
    if (id === undefined) setState((s) => (s ? { ...s, signsFlipped: undefined } : s))
  }
  const swapDates = () => setRows((cur) => recheckDuplicates(swapDayMonth(cur), store, accountId))

  const canEmailAuto = !!window.munora?.scanEmail
  const openDate = state?.format?.dateAmbiguous ? rows.find((r) => r.altDate) : undefined

  return (
    <>
      {imported && (
        <div className="card" style={{ borderColor: 'var(--green)' }}>
          <div className="row" style={{ gap: 10 }}>
            <Check size={18} className="green" />
            <div>
              <div style={{ fontWeight: 650 }}>Imported {plural(imported.count, 'transaction')} into {imported.account}</div>
              <div className="small muted">
                {[
                  imported.left > 0 && `${plural(imported.left, 'row flagged as a duplicate was', 'rows flagged as duplicates were')} left out.`,
                  imported.review > 0 && `${imported.review} without a category ${imported.review === 1 ? 'was' : 'were'} flagged for review.`,
                  imported.learned > 0 && 'The merchants and categories you set were saved as rules for next time.',
                ]
                  .filter(Boolean)
                  .join(' ')}
              </div>
            </div>
          </div>
        </div>
      )}

      {!state && !running && !pwFile && (
        <>
          <Seg options={[{ key: 'file', label: 'Statement file' }, { key: 'email', label: 'From email' }]} value={source} onChange={(s) => { setSource(s); setError(null) }} />

          {error && (
            <div className="notice error" role="alert">
              <AlertTriangle size={16} />
              <span>{error}</span>
            </div>
          )}

          {source === 'file' ? (
            <>
              <div
                className={`dropzone${drag ? ' drag' : ''}`}
                onClick={() => fileRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setDrag(true) }}
                onDragLeave={() => setDrag(false)}
                onDrop={(e) => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files?.[0]) runFile(e.dataTransfer.files[0], '') }}
              >
                <FileUp size={26} style={{ color: 'var(--accent)' }} />
                <div style={{ fontWeight: 650, marginTop: 8 }}>Drop a bank or mutual fund statement</div>
                <div className="small muted" style={{ marginTop: 4 }}>PDF, CSV or image. Scanned PDFs are read with OCR, password-protected PDFs will prompt for the password. Nothing leaves your machine.</div>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".pdf,.csv,.tsv,.txt,image/*"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    e.target.value = '' // so choosing the same file again is still a change
                    if (file) runFile(file, '')
                  }}
                />
              </div>
              <div className="card">
                <div className="card-title">Or paste statement text</div>
                <textarea className="control" style={{ width: '100%', minHeight: 110, fontFamily: 'Consolas, monospace', fontSize: 11.5 }} placeholder={'27/09/2026  UPI/SWIGGY/Order  -432.00  12,340.00'} value={pasted} onChange={(e) => setPasted(e.target.value)} />
                <div className="row" style={{ marginTop: 10, justifyContent: 'flex-end' }}>
                  <button className="btn primary" disabled={pasted.trim().length < 10} onClick={() => runFile(null, pasted)}>Process text</button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div
                className={`dropzone${drag ? ' drag' : ''}`}
                onClick={() => emlRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setDrag(true) }}
                onDragLeave={() => setDrag(false)}
                onDrop={(e) => { e.preventDefault(); setDrag(false); onEmlFiles(Array.from(e.dataTransfer.files ?? [])) }}
              >
                <Mail size={26} style={{ color: 'var(--accent)' }} />
                <div style={{ fontWeight: 650, marginTop: 8 }}>Drop bank or card emails (.eml)</div>
                <div className="small muted" style={{ marginTop: 4 }}>Export the email as .eml (or drag it in), or paste its text below. Statement PDFs and transaction alerts are both read. Everything is parsed on your device.</div>
                <input
                  ref={emlRef}
                  type="file"
                  accept=".eml,message/rfc822"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? [])
                    e.target.value = ''
                    onEmlFiles(files)
                  }}
                />
              </div>

              {canEmailAuto && (
                <div className="card">
                  <div className="card-title">
                    Connect an inbox (automatic)
                    <button className="btn small" onClick={() => setShowInbox((s) => !s)}>{showInbox ? 'Hide' : 'Set up'}</button>
                  </div>
                  <p className="card-sub">Scan your mailbox over IMAP for statement and alert emails, direct to your mail server with an app password. Nothing goes through any third party. Gmail/Outlook need an app password (not your login password).</p>
                  {showInbox && <InboxForm />}
                  <div className="row">
                    <button className="btn primary" onClick={scanInbox}>
                      <RefreshCw size={14} /> Scan inbox
                    </button>
                  </div>
                </div>
              )}

              <div className="card">
                <div className="card-title">Or paste an email</div>
                <textarea className="control" style={{ width: '100%', minHeight: 110, fontSize: 12 }} placeholder={'Paste the body of a bank/card email, e.g. "Rs 432.00 spent on your HDFC card at SWIGGY on 27-09-2026..."'} value={emailText} onChange={(e) => setEmailText(e.target.value)} />
                <div className="row" style={{ marginTop: 10, justifyContent: 'flex-end' }}>
                  <button className="btn primary" disabled={emailText.trim().length < 10} onClick={() => processEmails([{ from: '', subject: '', text: emailText }], 'pasted email')}>Read email</button>
                </div>
              </div>
              {!canEmailAuto && <p className="small muted">Automatic inbox scanning runs in the desktop app. On mobile, share or export a statement email as .eml, or paste its text here.</p>}
            </>
          )}

          <p className="small muted">
            Reads statements and alerts from many banks and cards (Chase, Amex, HDFC, ICICI, SBI, Axis, Citi, Barclays, HSBC and more). Transactions are categorized from your rules, your history, and a built-in merchant list; an optional local AI model can fill the rest.
          </p>
        </>
      )}

      {pwFile && !running && (
        <div className="card" style={{ borderColor: 'var(--accent)' }}>
          <div className="card-title">
            <span className="row" style={{ gap: 8 }}><Lock size={15} /> This statement is password protected</span>
          </div>
          <p className="card-sub">{pwFile.name}. Bank statement PDFs are often locked with something like your name and date of birth, PAN, or card digits. Enter it to read the file on your device.</p>
          {error && <div className="small red">{error}</div>}
          <div className="row wrap">
            <input className="control" type="password" style={{ flex: '1 1 180px', minWidth: 0 }} placeholder="Statement password" value={pwValue} onChange={(e) => setPwValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && unlock()} autoFocus />
            <label className="row small muted" style={{ gap: 6 }}>
              <input type="checkbox" className="cb" checked={pwSave} onChange={(e) => setPwSave(e.target.checked)} /> Remember for future statements
            </label>
            <div className="spacer" />
            <button className="btn" onClick={() => { setPwFile(null); setPwValue(''); setError(null) }}>Cancel</button>
            <button className="btn primary" disabled={!pwValue} onClick={unlock}>Unlock</button>
          </div>
        </div>
      )}

      {running && (
        <div className="card">
          <div className="row" style={{ gap: 10 }}>
            <Loader2 size={16} style={{ animation: 'spin 1s linear infinite' }} />
            <span>{progress || 'Processing'}</span>
          </div>
          <style>{'@keyframes spin { to { transform: rotate(360deg) } }'}</style>
        </div>
      )}

      {state && (
        <>
          <div className="card">
            <div className="pipe">
              {ALL_STAGES.map((sid) => {
                const s = state.stages.find((x) => x.id === sid)
                const cls = sid === 'commit' ? '' : sid === 'review' ? 'active' : s ? 'done' : ''
                return (
                  <span key={sid} className={`pipe-step ${cls}`}>
                    <span className="txt">{STAGE_LABEL[sid]}</span>
                  </span>
                )
              })}
            </div>
            <div className="small muted" style={{ marginTop: 8 }}>{state.stages.map((s) => `${s.label}: ${s.detail}`).join('  ·  ')}</div>
          </div>

          {summaries.length > 0 && (
            <div className="grid2">
              {summaries.map((s, i) => (
                <div className="card" key={i}>
                  <div className="card-title">{s.issuer ?? 'Statement'} {s.kind ? `· ${s.kind}` : ''}</div>
                  <table className="plain">
                    <tbody>
                      {s.totalDue !== undefined && <tr><td style={{ textAlign: 'left' }}>Total due</td><td>{fmtMoneyIn(s.currency, s.totalDue)}</td></tr>}
                      {s.minDue !== undefined && <tr><td style={{ textAlign: 'left' }}>Minimum due</td><td>{fmtMoneyIn(s.currency, s.minDue)}</td></tr>}
                      {s.dueDate && <tr><td style={{ textAlign: 'left' }}>Due date</td><td>{s.dueDate}</td></tr>}
                      {s.statementDate && <tr><td style={{ textAlign: 'left' }}>Statement date</td><td>{s.statementDate}</td></tr>}
                      {s.closingBalance !== undefined && <tr><td style={{ textAlign: 'left' }}>Balance</td><td>{fmtMoneyIn(s.currency, s.closingBalance)}</td></tr>}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          )}

          <div className="row wrap" style={{ alignItems: 'flex-end' }}>
            <div className="field mt0">
              <label htmlFor="import-account">Import into account</label>
              <select id="import-account" className="control" value={accountId} onChange={(e) => changeAccount(e.target.value)}>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}{a.currency ? ` (${a.currency})` : ''}</option>
                ))}
              </select>
            </div>
            <div className="spacer" />
            {rows.length > 0 && (
              <button className="btn" onClick={() => flipSign()} title="Switch every row between money in and money out">Flip all signs</button>
            )}
            {llmConfigured(store.settings.llm) && (
              <button className="btn" onClick={runLlm} disabled={llmBusy || rows.length === 0}>{llmBusy ? 'Asking model' : 'Fill blanks with model'}</button>
            )}
            <button className="btn" onClick={reset}>Discard</button>
            <button className="btn primary" disabled={stats.included === 0 || !account} onClick={commit}>Import {plural(stats.included, 'transaction')}</button>
          </div>

          {currencyMismatch && (
            <div className="card" style={{ borderColor: 'var(--amber)', background: 'var(--amber-soft)' }}>
              <div className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
                <AlertTriangle size={18} style={{ color: 'var(--amber)', flexShrink: 0, marginTop: 1 }} />
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 650 }}>This looks like a statement in {detectedCurrency}, but {account?.name} is in {targetCurrency}</div>
                  <div className="small muted" style={{ marginTop: 2 }}>
                    Transactions import in the account's currency, so importing here would record the amounts as {targetCurrency}. Import into an account held in {detectedCurrency} to keep them accurate. Every tab still rolls up to your base currency ({baseCurrency}) using live FX.
                  </div>
                  {matchAccount && (
                    <button className="btn small" style={{ marginTop: 8 }} onClick={() => changeAccount(matchAccount.id)}>Use {matchAccount.name} ({detectedCurrency})</button>
                  )}
                </div>
              </div>
            </div>
          )}

          {state.signsFlipped && (
            <div className="notice warn" role="status">
              <AlertTriangle size={16} />
              <span>Positive amounts in this file were read as money out, the way card statements list charges. If that is wrong, use Flip all signs.</span>
            </div>
          )}

          {openDate && (
            <div className="notice warn" role="status">
              <AlertTriangle size={16} />
              <span>
                Nothing in this file says whether the day or the month comes first. The first such row is read as {fmtDay(openDate.date)}; it could also be {fmtDay(openDate.altDate!)}.
              </span>
              <button className="btn small" onClick={swapDates}>Swap day and month</button>
            </div>
          )}

          {warnings.map((w) => (
            <div className="notice warn" role="status" key={w}>
              <AlertTriangle size={16} />
              <span>{w}</span>
            </div>
          ))}

          {error && (
            <div className="notice error" role="alert">
              <AlertTriangle size={16} />
              <span>{error}</span>
            </div>
          )}

          <div className="tx-summary">
            <b>{plural(rows.length, 'row')}</b>
            <span>·</span>
            <span>{stats.categorized} categorized</span>
            <span>·</span>
            <span>
              {plural(stats.dupes, 'duplicate')}
              {stats.dupes > 0 && ' (unticked, tick a row to import it anyway)'}
            </span>
          </div>

          <div className="card table-scroll" style={{ padding: '6px 10px' }}>
            <table className="plain" style={{ minWidth: 860 }}>
              <thead>
                <tr>
                  <th style={{ width: 34 }} />
                  <th style={{ textAlign: 'left', width: 96 }}>Date</th>
                  <th style={{ textAlign: 'left' }}>Merchant</th>
                  <th style={{ textAlign: 'left' }}>Category</th>
                  <th>Amount</th>
                  <th style={{ width: 70 }} title="Money moved between your own accounts. Left out of income and spending.">Transfer</th>
                  <th style={{ textAlign: 'left', width: 120 }}>Source</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} style={{ opacity: r.include ? 1 : 0.45 }}>
                    <td><input type="checkbox" className="cb" aria-label={`Import ${r.merchant}`} checked={r.include} onChange={(e) => patch(r.id, { include: e.target.checked })} /></td>
                    <td style={{ textAlign: 'left' }}>{r.date}</td>
                    <td style={{ textAlign: 'left' }}>
                      <input className="control" style={{ width: '100%', padding: '4px 8px' }} aria-label="Merchant" value={r.merchant} onChange={(e) => patch(r.id, { merchant: e.target.value, edited: true })} title={r.raw} />
                      {r.duplicate && r.duplicateOf && <div className="small muted" style={{ marginTop: 2 }}>{r.duplicateOf}</div>}
                    </td>
                    <td style={{ textAlign: 'left' }}><CategorySelect store={store} value={r.categoryId ?? ''} onChange={(v) => patch(r.id, { categoryId: v || undefined, edited: true })} /></td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <span className={r.amount >= 0 ? 'green' : ''} style={{ fontWeight: 600 }}>{fmtMoneyIn(currency, r.amount)}</span>
                      <button className="btn small" style={{ marginLeft: 8, padding: '1px 6px' }} title="Switch between money in and money out" aria-label={`Switch ${r.merchant} between money in and money out`} onClick={() => flipSign(r.id)}>+/-</button>
                    </td>
                    <td><input type="checkbox" className="cb" aria-label={`${r.merchant} is a transfer between your own accounts`} checked={!!r.transfer} onChange={(e) => patch(r.id, { transfer: e.target.checked })} /></td>
                    <td style={{ textAlign: 'left' }}>
                      {r.duplicate ? (
                        <span className="badge" title={r.duplicateOf}>{r.duplicateKind === 'near' ? 'Possible duplicate' : 'Duplicate'}</span>
                      ) : (
                        <span className={`conf ${r.edited ? 'high' : r.confidence}`}>{r.edited ? 'edited' : r.source === 'none' ? 'review' : r.source}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {accounts.length === 0 && !state && <EmptyState title="Add an account first" sub="Statements import into an account. Create one on the Accounts page." />}
    </>
  )
}

function InboxForm() {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const cfg = store.settings.emailInbox
  const set = (patch: Partial<NonNullable<typeof cfg>>) =>
    mutate((d) => { d.settings.emailInbox = { host: '', port: 993, secure: true, user: '', ...(d.settings.emailInbox ?? {}), ...patch } })
  return (
    <div className="row wrap" style={{ gap: 12, marginBottom: 10 }}>
      <div className="field mt0"><label>IMAP host</label><input className="control" defaultValue={cfg?.host ?? ''} placeholder="imap.gmail.com" onBlur={(e) => set({ host: e.target.value.trim() })} /></div>
      <div className="field mt0"><label>Port</label><input className="control" style={{ width: 80 }} type="number" defaultValue={cfg?.port ?? 993} onBlur={(e) => set({ port: Number(e.target.value) || 993 })} /></div>
      <div className="field mt0"><label>Email</label><input className="control" defaultValue={cfg?.user ?? ''} placeholder="you@gmail.com" onBlur={(e) => set({ user: e.target.value.trim() })} /></div>
      <div className="field mt0"><label>App password</label><input className="control" type="password" defaultValue={cfg?.password ?? ''} onBlur={(e) => set({ password: e.target.value.trim() || undefined })} /></div>
      <div className="field mt0"><label>Scan last (days)</label><input className="control" style={{ width: 90 }} type="number" defaultValue={cfg?.sinceDays ?? 90} onBlur={(e) => set({ sinceDays: Number(e.target.value) || 90 })} /></div>
    </div>
  )
}
