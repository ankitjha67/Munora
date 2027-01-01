// Reading bank and card emails: alerts, statement mail and attachments.
// Covers audit findings I8, I13, I14 and the attachment part of I18.
import { afterEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { localISO } from './setup'
import { messageDay, parseEmail } from '../src/lib/email/parseEmail'
import type { EmailMessage } from '../src/lib/email/parseEmail'
import { parseEml } from '../src/lib/email/eml'
import { attachmentNotes, importEmails } from '../src/lib/email/importEmail'
import { extractPdfBuffer } from '../src/lib/statements/pdf'
import { categorizeAndDedupe } from '../src/lib/statements/parse'
import { emptyStore } from '../src/lib/types'
import { detectIssuer, emailRegion, senderSearchDomains } from '../src/lib/email/senders'

const hdfc = (text: string, over: Partial<EmailMessage> = {}): EmailMessage => ({ from: 'alerts@hdfcbank.net', subject: 'Transaction alert', text, ...over })
const rowsOf = (msg: EmailMessage) => parseEmail(msg).rows.map((r) => ({ date: r.date, merchant: r.description, amount: r.amount }))

afterEach(() => {
  mock.timers.reset()
})

// ---------- I8: the day of an alert ----------

const NO_DATE = 'Rs 432.00 has been debited from your account XX1234 towards UPI/SWIGGY.'

test('I8 an alert that names no day takes the day the message was sent', () => {
  // 00:30 on the 27th in India is still the 26th in UTC and in California. The bank's
  // own day is the one that counts, in every time zone the mail is read in.
  assert.deepEqual(rowsOf(hdfc(NO_DATE, { date: 'Sun, 27 Sep 2026 00:30:00 +0530' })), [{ date: '2026-09-27', merchant: 'SWIGGY', amount: -432 }])
  assert.deepEqual(rowsOf(hdfc(NO_DATE, { date: 'Sat, 26 Sep 2026 23:30:00 -0700 (PDT)' })), [{ date: '2026-09-26', merchant: 'SWIGGY', amount: -432 }])
})

test('I8 a timestamp in UTC falls on the local day of whoever reads it', () => {
  const sent = '2026-09-27T06:30:00.000Z'
  assert.equal(rowsOf(hdfc(NO_DATE, { date: sent }))[0].date, localISO(new Date(sent)))
  assert.equal(messageDay('Sat, 26 Sep 2026 20:30:00 +0000'), localISO(new Date('2026-09-26T20:30:00Z')))
  assert.equal(messageDay('Sat, 26 Sep 2026 20:30:00 GMT'), localISO(new Date('2026-09-26T20:30:00Z')))
  assert.equal(messageDay('Sun, 27 Sep 2026 00:30:00 +0530'), '2026-09-27')
  assert.equal(messageDay('not a date'), undefined)
  assert.equal(messageDay(undefined), undefined)
  assert.equal(messageDay('  '), undefined)
})

test('I8 with no message date at all the alert falls on the local today, not the UTC one', () => {
  // 20:00 UTC on the 26th is already the 27th in India.
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-09-26T20:00:00Z') })
  assert.equal(rowsOf(hdfc(NO_DATE))[0].date, localISO(new Date()))
})

test('I8 a day written in the alert wins over the day it was sent, and takes its year from it', () => {
  const sent = { date: 'Fri, 02 Jan 2026 09:00:00 +0530' }
  assert.equal(rowsOf(hdfc('Rs 432.00 spent on your card ending 1234 at SWIGGY on 27-09-2025.', sent))[0].date, '2025-09-27')
  // No year written: the latest 31 December on or before the day the mail was sent.
  assert.equal(rowsOf(hdfc('Rs 432.00 spent on your card ending 1234 at SWIGGY on 31 Dec.', sent))[0].date, '2025-12-31')
  assert.equal(rowsOf(hdfc('Rs 432.00 spent on your card ending 1234 at SWIGGY on 01 Jan.', sent))[0].date, '2026-01-01')
})

test('I8 the Date header of an .eml file is kept as the sender wrote it', async () => {
  const raw = ['From: HDFC Bank <alerts@hdfcbank.net>', 'To: someone@example.com', 'Subject: Transaction alert', 'Date: Sun, 27 Sep 2026 00:30:00 +0530', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', NO_DATE, ''].join('\r\n')
  const eml = await parseEml(raw)
  assert.equal(eml.from, 'alerts@hdfcbank.net')
  assert.equal(eml.date, 'Sun, 27 Sep 2026 00:30:00 +0530')
  assert.deepEqual(rowsOf(eml), [{ date: '2026-09-27', merchant: 'SWIGGY', amount: -432 }])
})

test('I8 an alert cut in two by hard line wrapping is read as one sentence', () => {
  const text = [
    'Dear Customer, Rs 2,499.00 has been debited from your account XX1234 on',
    '27-09-2026 towards UPI/P2M/627012345678/AMAZON PAY INDIA. Avl bal is Rs',
    '12,340.55. Not you? Call 18002586161.',
  ].join('\n')
  assert.deepEqual(rowsOf(hdfc(text)), [{ date: '2026-09-27', merchant: 'AMAZON PAY INDIA', amount: -2499 }])

  const wrappedMidAmount = ['Thank you for using your HDFC Bank Credit Card ending 1234 for Rs.', '1,250.00 at BIG BAZAAR on 27-09-2026 14:02:11.'].join('\n')
  assert.deepEqual(rowsOf(hdfc(wrappedMidAmount)), [{ date: '2026-09-27', merchant: 'BIG BAZAAR', amount: -1250 }])
})

test('I8 short lines and table rows are not glued together', () => {
  const text = ['Your statement for September is ready.', '', '27/09/2026 SWIGGY BANGALORE 432.00', '28/09/2026 AMAZON PAY INDIA SERVICES PVT LTD BANGALORE KA 2,499.00', '29/09/2026 UBER INDIA SYSTEMS 310.00'].join('\n')
  assert.deepEqual(rowsOf(hdfc(text)), [
    { date: '2026-09-27', merchant: 'SWIGGY BANGALORE', amount: -432 },
    { date: '2026-09-28', merchant: 'AMAZON PAY INDIA SERVICES PVT LTD BANGALORE KA', amount: -2499 },
    { date: '2026-09-29', merchant: 'UBER INDIA SYSTEMS', amount: -310 },
  ])
})

// ---------- I13: where a global issuer's mail is from ----------

test('I13 American Express mail is not assumed to be Indian', () => {
  const us = parseEmail({ from: 'AmericanExpress@welcome.americanexpress.com', subject: 'Large purchase alert', text: 'A charge of $84.27 was made at TRADER JOES on 09/27/2026 using your card ending 1005.' })
  assert.equal(us.issuer, 'American Express')
  assert.equal(us.region, 'US')
  assert.equal(us.currency, 'USD')
  assert.deepEqual(us.rows.map((r) => [r.date, r.description, r.amount]), [['2026-09-27', 'TRADER JOES', -84.27]])

  const india = parseEmail({ from: 'americanexpress@email.americanexpress.co.in', subject: 'Alert', text: 'A charge of INR 4,321.00 was made at CROMA on 27/09/2026 using your card ending 1005.' })
  assert.equal(india.region, 'IN')
  assert.equal(india.currency, 'INR')
  assert.deepEqual(india.rows.map((r) => [r.date, r.description, r.amount]), [['2026-09-27', 'CROMA', -4321]])

  const uk = parseEmail({ from: 'AmericanExpress@welcome.americanexpress.com', subject: 'Alert', text: 'A charge of £25.00 was made at TESCO STORES on 05/09/2026 using your card ending 1005.' })
  assert.equal(uk.region, 'UK')
  assert.equal(uk.currency, 'GBP')
  // Day first in the UK: 5 September, where the same digits in US mail are May 9.
  assert.equal(uk.rows[0].date, '2026-09-05')
  const usSameDigits = parseEmail({ from: 'AmericanExpress@welcome.americanexpress.com', subject: 'Alert', text: 'A charge of $25.00 was made at SAFEWAY on 05/09/2026 using your card ending 1005.' })
  assert.equal(usSameDigits.rows[0].date, '2026-05-09')
})

test('I13 the region comes from the issuer, then the address, then the currency, then Settings', () => {
  const amex = detectIssuer('AmericanExpress@welcome.americanexpress.com')
  assert.equal(emailRegion(detectIssuer('alerts@hdfcbank.net'), 'alerts@hdfcbank.net', 'You spent $5'), 'IN')
  assert.equal(emailRegion(amex, 'x@americanexpress.co.uk', 'nothing here'), 'UK')
  assert.equal(emailRegion(amex, 'x@americanexpress.com', 'nothing here', 'IN'), 'US')
  assert.equal(emailRegion(undefined, 'me@example.com', 'nothing here', 'UK'), 'UK')
  assert.equal(emailRegion(undefined, 'me@example.com', 'paid EUR 12.00'), 'INTL')
  assert.equal(emailRegion(undefined, 'me@example.com', 'nothing here'), 'US')
  // "numbers 4321" is not a rupee amount, so it says nothing about the region either.
  assert.equal(emailRegion(undefined, 'me@example.com', 'card numbers 4321', 'UK'), 'UK')
})

test('I13 every known sender is searched for, each once', () => {
  const domains = senderSearchDomains()
  assert.equal(new Set(domains).size, domains.length)
  for (const d of ['hdfcbank', 'americanexpress', 'nationwide', 'chase.com', 'sbicard']) assert.ok(domains.includes(d), d)
  assert.equal(detectIssuer('alerts@hdfcbank.net')?.issuer, 'HDFC Bank')
  assert.equal(detectIssuer('me@example.com', 'Fwd: Your Barclays statement')?.issuer, 'Barclays')
  assert.equal(detectIssuer('me@example.com', 'Lunch?'), undefined)
})

// ---------- I14: amounts and rows that are not there ----------

test('I14 the letters rs inside a word are not a rupee sign', () => {
  assert.deepEqual(rowsOf(hdfc('Your card numbers 4321 was used for a purchase of Rs 250.00 at STARBUCKS on 27-09-2026.')), [{ date: '2026-09-27', merchant: 'STARBUCKS', amount: -250 }])
  assert.deepEqual(rowsOf(hdfc('Offers 500 members a discount. Rs.250.00 debited at STARBUCKS on 27-09-2026.')), [{ date: '2026-09-27', merchant: 'STARBUCKS', amount: -250 }])
})

test('I14 what is owed, what is offered and what has not happened yet are not transactions', () => {
  const quiet = [
    'Your total amount due of Rs 12,500.00 is payable by 05-10-2026.',
    'Minimum amount due: Rs 625.00. Please pay on or before 05-10-2026.',
    'Get 10% cashback up to Rs 500 on spends of Rs 5,000 at Amazon this weekend.',
    'You have earned reward points worth Rs 125 on your purchase at Croma.',
    'Rs 2,000.00 will be debited from your account on 05-10-2026 towards your SIP at Zerodha.',
    'Your EMI payment of Rs 2,000.00 will be debited on 05-10-2026 from your account towards HDFC LOAN.',
    'Your refund of Rs 300.00 has not been credited yet by MYNTRA.',
    'Your refund of Rs 300.00 from MYNTRA has been initiated and will be credited in 5-7 working days.',
    'Your available balance is Rs 12,340.55 as on 27-09-2026.',
    'Your transaction of Rs 999.00 at AMAZON on card ending 1234 was declined due to insufficient funds.',
    'Use OTP 482913 to approve a payment of Rs 999.00. Do not share it with anyone.',
    'Dear Customer, 482913 is the OTP for your transaction of Rs 999.00 at AMAZON on your card ending 1234.',
    'Your OTP is 482913. It is valid for a transaction of Rs 999.00 at AMAZON.',
  ]
  for (const text of quiet) assert.deepEqual(rowsOf(hdfc(text)), [], text)
})

test('I14 a finished payment is still read when the same mail warns about passwords or says what comes next', () => {
  assert.deepEqual(rowsOf(hdfc('Rs 999.00 spent at AMAZON on 27-09-2026. Never share your OTP or PIN with anyone.')), [{ date: '2026-09-27', merchant: 'AMAZON', amount: -999 }])
  assert.deepEqual(rowsOf(hdfc('Your a/c XX1234 is debited for Rs 500.00 on 27-09-26 to JOHN DOE and a/c XX5678 will be credited (IMPS Ref no 627012345678).')), [{ date: '2026-09-27', merchant: 'JOHN DOE', amount: -500 }])
  assert.deepEqual(rowsOf(hdfc('Thank you for using your HDFC Bank Credit Card ending 1234 for Rs 1250.00 at BIG BAZAAR on 27-09-2026 14:02:11.')), [{ date: '2026-09-27', merchant: 'BIG BAZAAR', amount: -1250 }])
  assert.deepEqual(rowsOf(hdfc('Your ICICI Bank Credit Card XX1234 has been used for a transaction of INR 1,250.00 on Sep 27, 2026 at 14:02:11. Info: BIG BAZAAR.')), [{ date: '2026-09-27', merchant: 'BIG BAZAAR', amount: -1250 }])
})

test('I14 the amount that moved is the one by the verb, not the balance or the limit', () => {
  assert.deepEqual(rowsOf(hdfc('INR 1,200.00 spent at BIG BAZAAR on 27-09-2026. Avl Lmt INR 48,800.00')), [{ date: '2026-09-27', merchant: 'BIG BAZAAR', amount: -1200 }])
  assert.deepEqual(rowsOf(hdfc('Avl bal Rs 9,500.00 after Rs 500.00 debited at BIG BAZAAR on 27-09-2026')), [{ date: '2026-09-27', merchant: 'BIG BAZAAR', amount: -500 }])
})

test('I14 money in is read as money in, with who it came from', () => {
  assert.deepEqual(rowsOf(hdfc('Rs 5,000.00 credited to your account XX1234 from ACME CORP on 27-09-2026.')), [{ date: '2026-09-27', merchant: 'ACME CORP', amount: 5000 }])
  assert.deepEqual(rowsOf(hdfc('Refund of Rs 300.00 from MYNTRA has been processed to your card on 27-09-2026.')), [{ date: '2026-09-27', merchant: 'MYNTRA', amount: 300 }])
  assert.deepEqual(rowsOf(hdfc('Your a/c XX1234 is debited with INR 432.00 on 27-09-2026; SWIGGY credited. Info: UPI/P2M/627012345678/SWIGGY.')), [{ date: '2026-09-27', merchant: 'SWIGGY', amount: -432 }])
})

test('I14 an alert repeated in the preview line counts once, and one without a payee is left out', () => {
  const twice = ['Rs 432.00 spent at SWIGGY on 27-09-2026.', '', 'Dear Customer,', 'Rs 432.00 spent at SWIGGY on 27-09-2026.'].join('\n')
  assert.equal(rowsOf(hdfc(twice)).length, 1)
  assert.deepEqual(rowsOf(hdfc('Rs 432.00 has been debited from your account XX1234 on 27-09-2026.')), [])
})

test('I14 statement mail gives a summary and its line items, and nothing more', () => {
  const text = [
    'Your HDFC Bank Credit Card statement is ready.',
    'Total Amount Due: Rs 12,500.00',
    'Minimum Amount Due: Rs 625.00',
    'Payment Due Date: 05/10/2026',
    'Statement Date: 28/09/2026',
    'Your last payment of Rs 8,000.00 was received with thanks.',
    '27/09/2026 SWIGGY BANGALORE 432.00',
    '28/09/2026 AMAZON PAY INDIA 2,499.00',
  ].join('\n')
  const res = parseEmail(hdfc(text, { subject: 'Your credit card statement' }))
  assert.equal(res.statement?.totalDue, 12500)
  assert.equal(res.statement?.minDue, 625)
  assert.equal(res.statement?.dueDate, '2026-10-05')
  assert.equal(res.statement?.statementDate, '2026-09-28')
  assert.equal(res.statement?.currency, 'INR')
  // The sentence about last month's payment describes the statement. It is not a new row.
  assert.deepEqual(res.rows.map((r) => [r.date, r.description, r.amount]), [['2026-09-27', 'SWIGGY BANGALORE', -432], ['2026-09-28', 'AMAZON PAY INDIA', -2499]])
})

test('I14 an HTML alert is read the same way as a plain one', () => {
  const html = '<html><head><style>p{color:red}</style></head><body><p>Dear Customer,</p><p>Rs&nbsp;432.00 spent on your card ending 1234 at <b>SWIGGY</b> on 27-09-2026.</p><p>Avl Lmt &#8377;48,800.00</p></body></html>'
  assert.deepEqual(rowsOf({ from: 'alerts@hdfcbank.net', subject: 'Alert', html }), [{ date: '2026-09-27', merchant: 'SWIGGY', amount: -432 }])
})

// ---------- I18: attachments ----------

/** A one-page PDF holding the given lines of text, built by hand so no fixture file is needed. */
function tinyPdf(lines: string[]): ArrayBuffer {
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => '\\' + c)
  const stream = ['BT', '/F1 10 Tf', '40 740 Td', ...lines.flatMap((l, i) => (i === 0 ? [`(${esc(l)}) Tj`] : ['0 -14 Td', `(${esc(l)}) Tj`])), 'ET'].join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out).buffer as ArrayBuffer
}

const STATEMENT_LINES = ['27/09/2026 SWIGGY BANGALORE 432.00', '28/09/2026 AMAZON PAY INDIA 2,499.00']

test('I18 a PDF can be read again after its document was closed', async () => {
  const pdf = tinyPdf(STATEMENT_LINES)
  for (let i = 0; i < 3; i++) {
    const read = await extractPdfBuffer(pdf)
    assert.equal(read.ocrUsed, false)
    assert.deepEqual(read.text.trim().split('\n'), STATEMENT_LINES)
  }
  // The caller's bytes are left intact for a retry with a password.
  assert.equal(pdf.byteLength > 0, true)
})

test('I18 rows from a readable PDF attachment are imported next to the ones that cannot be read', async () => {
  const junk = new TextEncoder().encode('this is not a pdf at all').buffer as ArrayBuffer
  const res = await importEmails(
    [
      {
        from: 'statements@hdfcbank.net',
        subject: 'Your statement',
        text: 'Please find your statement attached to this mail.',
        attachments: [
          { filename: 'sep.pdf', mimeType: 'application/pdf', content: tinyPdf(STATEMENT_LINES) },
          { filename: 'broken.PDF', mimeType: 'application/octet-stream', content: junk },
        ],
      },
    ],
    [],
    undefined,
    { region: 'IN', currency: 'INR' },
  )
  assert.deepEqual(res.rows.map((r) => [r.date, r.description, r.amount]), [['2026-09-27', 'SWIGGY BANGALORE', -432], ['2026-09-28', 'AMAZON PAY INDIA', -2499]])
  assert.deepEqual(res.unreadable, ['broken.PDF'])
  assert.equal(res.locked, 0)
})

test('I18 a PDF attachment that cannot be read is reported by name, not skipped in silence', async () => {
  const junk = new TextEncoder().encode('this is not a pdf at all').buffer as ArrayBuffer
  const res = await importEmails(
    [
      {
        ...hdfc('Rs 432.00 spent at SWIGGY on 27-09-2026.'),
        attachments: [
          { filename: 'statement-sep.pdf', mimeType: 'application/pdf', content: junk },
          { filename: 'logo.png', mimeType: 'image/png', content: junk },
        ],
      },
    ],
    ['secret'],
    undefined,
    { region: 'IN', currency: 'INR' },
  )
  assert.deepEqual(res.unreadable, ['statement-sep.pdf'])
  assert.equal(res.locked, 0)
  assert.equal(res.emails, 1)
  assert.equal(res.currency, 'INR')
  // The alert in the body is still read.
  assert.deepEqual(res.rows.map((r) => [r.date, r.description, r.amount]), [['2026-09-27', 'SWIGGY', -432]])
})

test('I18 the review screen is told which attachments were left out, and why', () => {
  assert.deepEqual(attachmentNotes({ locked: 0, unreadable: [] }), [])
  assert.deepEqual(attachmentNotes({ locked: 0, unreadable: ['sep.pdf'] }), ['1 PDF attachment could not be read and was left out: sep.pdf. The file may be damaged.'])
  const many = attachmentNotes({ locked: 2, unreadable: ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf', 'e.pdf'] })
  assert.equal(many.length, 2)
  assert.match(many[0], /^2 PDF attachments are password protected and could not be opened\./)
  assert.equal(many[1], '5 PDF attachments could not be read and were left out: a.pdf, b.pdf, c.pdf and 2 more. The files may be damaged.')
  assert.match(attachmentNotes({ locked: 1, unreadable: [] })[0], /^1 PDF attachment is password protected/)
})

// ---------- I6 in an email scan: one payment reported by several messages ----------

test('I6 alerts of one sender are separate payments, and another sender or a statement may repeat them', async () => {
  const fare = 'Rs 2.80 spent on your card ending 1234 at TFL TRAVEL on 27-09-2026.'
  const res = await importEmails(
    [
      hdfc(fare, { messageId: '<1@hdfc>' }),
      hdfc(fare, { messageId: '<2@hdfc>' }),
      hdfc('Rs 432.00 has been debited from your account XX1234 towards UPI/SWIGGY on 27-09-2026.', { messageId: '<3@hdfc>' }),
      { from: 'noreply@phonepe.com', subject: 'Payment receipt', messageId: '<1@phonepe>', text: 'You paid Rs 432 to SWIGGY on 27-09-2026 using PhonePe.' },
      {
        from: 'statements@hdfcbank.net',
        subject: 'Your statement',
        messageId: '<4@hdfc>',
        text: 'Your statement for September is attached to this mail.',
        attachments: [{ filename: 'sep.pdf', mimeType: 'application/pdf', content: tinyPdf(['27/09/2026 TFL TRAVEL CHARGE 2.80', '27/09/2026 TFL TRAVEL CHARGE 2.80', '28/09/2026 UPI/SWIGGY/Order 8841 432.00', '29/09/2026 AMAZON PAY INDIA 2,499.00']) }],
      },
      // the first alert again, as a second copy of the same message
      hdfc(fare, { messageId: '<1@hdfc>' }),
    ],
    [],
    undefined,
    { region: 'IN', currency: 'INR' },
  )
  assert.equal(res.emails, 5)
  assert.deepEqual(res.rows.map((r) => r.origin), ['alerts HDFC Bank', 'alerts HDFC Bank', 'alerts HDFC Bank', 'alerts PhonePe', 'mail 5 file 1', 'mail 5 file 1', 'mail 5 file 1', 'mail 5 file 1'])

  const store = emptyStore()
  store.accounts = [{ id: 'acc_1', name: 'Checking', type: 'checking', openingBalance: 0, openingDate: '2026-01-01' }]
  const rows = categorizeAndDedupe(res.rows, store, 'acc_1')
  assert.deepEqual(
    rows.map((r) => [r.date, r.merchant, r.amount, r.duplicate ? r.duplicateKind : 'new']),
    [
      ['2026-09-27', 'Transport for London', -2.8, 'new'],
      ['2026-09-27', 'Transport for London', -2.8, 'new'],
      ['2026-09-27', 'Swiggy', -432, 'new'],
      ['2026-09-27', 'Swiggy', -432, 'same'], // the wallet's receipt for the payment the bank already reported
      ['2026-09-27', 'Transport for London', -2.8, 'same'],
      ['2026-09-27', 'Transport for London', -2.8, 'same'],
      ['2026-09-28', 'Swiggy', -432, 'near'], // posted a day after the alert
      ['2026-09-29', 'Amazon', -2499, 'new'],
    ],
  )
  // Four payments in all: two fares, one meal, one order.
  assert.equal(rows.filter((r) => r.include).length, 4)
})

test('I6 a single statement mail is one listing: its identical lines are all kept', async () => {
  const text = ['Your statement for September is ready.', '', '27/09/2026 TFL TRAVEL CHARGE 2.80', '27/09/2026 TFL TRAVEL CHARGE 2.80', '28/09/2026 COSTA COFFEE 3.40'].join('\n')
  const parsed = parseEmail(hdfc(text))
  assert.equal(parsed.lineItems, true)
  assert.equal(parseEmail(hdfc(NO_DATE)).lineItems, false)

  // Imported, the mail is one listing, and both of its identical fares come in.
  const res = await importEmails([hdfc(text, { messageId: '<s@hdfc>' })], [], undefined, { region: 'IN', currency: 'INR' })
  assert.deepEqual(res.rows.map((r) => r.origin), ['mail 1', 'mail 1', 'mail 1'])
  const store = emptyStore()
  store.accounts = [{ id: 'acc_1', name: 'Checking', type: 'checking', openingBalance: 0, openingDate: '2026-01-01' }]
  const rows = categorizeAndDedupe(res.rows, store, 'acc_1')
  assert.deepEqual(rows.map((r) => [r.date, Math.abs(r.amount), !!r.duplicate, r.include]), [
    ['2026-09-27', 2.8, false, true],
    ['2026-09-27', 2.8, false, true],
    ['2026-09-28', 3.4, false, true],
  ])
})

// ---------- alerts sent as a table of labels ----------

const cells = (rows: [string, string][]) => `<table>${rows.map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join('')}</table>`
const SENT = 'Sun, 27 Dec 2026 20:15:00 +0530'

test('an alert laid out as a table of labels is one payment', () => {
  const html = `<p>Dear Customer, here are the details of your transaction.</p>${cells([
    ['Transaction Amount:', 'INR 432.50'],
    ['Merchant Name:', 'SWIGGY'],
    ['Card No.', 'XX1234'],
    ['Date &amp; Time:', '26-12-26, 20:14:05 IST'],
    ['Available Limit*:', 'INR 119567.50'],
    ['Total Credit Limit*:', 'INR 200000'],
  ])}`
  const res = parseEmail({ from: 'alerts@axisbank.com', subject: 'Transaction alert on your Axis Bank Credit Card', html, date: SENT })
  // The day in the table, not the day the mail was sent, and never the limit.
  assert.deepEqual(res.rows.map((r) => [r.date, r.description, r.amount]), [['2026-12-26', 'SWIGGY', -432.5]])
  assert.equal(res.currency, 'INR')
  assert.equal(res.lineItems, false)
})

test('table cells need no colon, and the same alert as a sentence above its table counts once', () => {
  const table = cells([['Account', 'Freedom Card (...1234)'], ['Date', 'Dec 26, 2026 at 8:14 PM ET'], ['Merchant', 'SHELL OIL 57444212345'], ['Amount', '$45.10']])
  const from = 'no.reply.alerts@chase.com'
  const only = rowsOf({ from, subject: 'Your $45.10 transaction', html: table, date: 'Sun, 27 Dec 2026 01:15:00 -0500' })
  assert.deepEqual(only, [{ date: '2026-12-26', merchant: 'SHELL OIL', amount: -45.1 }])
  const both = rowsOf({ from, subject: 'You made a $45.10 transaction with SHELL OIL', html: `<p>You made a $45.10 transaction with SHELL OIL.</p>${table}`, date: 'Sat, 26 Dec 2026 20:15:00 -0500' })
  assert.deepEqual(both, [{ date: '2026-12-26', merchant: 'SHELL OIL', amount: -45.1 }])
  // The sentence on its own, with no table under it.
  const sentence = rowsOf({ from, subject: 'Transaction alert', text: 'You made a $45.10 transaction with SHELL OIL. If this was not you, call the number on your card.', date: 'Sat, 26 Dec 2026 20:15:00 -0500' })
  assert.deepEqual(sentence, [{ date: '2026-12-26', merchant: 'SHELL OIL', amount: -45.1 }])
})

test('labels in plain text: on one line, with a tab, or on a line above the value', () => {
  const oneLine = ['Dear Customer,', 'Amount Credited: INR 5,000.00', 'From: ACME CORP', 'Date: 30-12-2026', 'Available Balance: INR 25,000.00'].join('\n')
  assert.deepEqual(rowsOf(hdfc(oneLine, { subject: 'Account update', date: SENT })), [{ date: '2026-12-30', merchant: 'ACME CORP', amount: 5000 }])
  const tabbed = ['Merchant\tBLUE DOOR BAKERY', 'Amount\tGBP 12.40', 'Date\t24 Dec 2026'].join('\n')
  assert.deepEqual(rowsOf({ from: 'alerts@monzo.com', subject: 'Card payment', text: `Here is your receipt for today.\n${tabbed}`, date: SENT }), [{ date: '2026-12-24', merchant: 'BLUE DOOR BAKERY', amount: -12.4 }])
  const stacked = ['Your card was used. Details below.', 'Merchant', 'SHELL OIL', 'Amount', '$45.10', 'Date', 'Dec 26, 2026'].join('\n')
  assert.deepEqual(rowsOf({ from: 'alerts@example-bank.com', subject: 'Card alert', text: stacked, date: SENT }), [{ date: '2026-12-26', merchant: 'SHELL OIL', amount: -45.1 }])
})

test('which way a labelled payment went comes from its labels, then the subject', () => {
  const body = (amountLabel: string, extra: string[] = []) => [`${amountLabel}: INR 900.00`, 'Merchant: CITY POWER', ...extra, 'Thank you for banking with us.'].join('\n')
  const amount = (subject: string, text: string) => rowsOf(hdfc(text, { subject, date: SENT }))[0]?.amount
  assert.equal(amount('Transaction alert', body('Amount')), -900)
  assert.equal(amount('Transaction alert', body('Amount Debited')), -900)
  assert.equal(amount('Transaction alert', body('Amount Refunded')), 900)
  assert.equal(amount('Transaction alert', body('Amount', ['Transaction Type: Credit'])), 900)
  assert.equal(amount('Refund processed', body('Amount')), 900)
  // "Credit Card" in a subject says nothing about the direction.
  assert.equal(amount('Alert on your HDFC Bank Credit Card', body('Amount')), -900)
  // With no date field the day is the one the mail was sent.
  assert.equal(rowsOf(hdfc(body('Amount'), { date: SENT }))[0].date, '2026-12-27')
})

test('labels are not read from a bill, a notice of what is to come, a declined payment or a shop receipt', () => {
  const fields = ['Amount: INR 999.00', 'Merchant: NETFLIX', 'Date: 05-01-2027']
  const none = (subject: string, lines: string[]) => assert.deepEqual(rowsOf(hdfc(lines.join('\n'), { subject, date: SENT })), [], subject)
  none('Upcoming payment', ['Your subscription renews soon and the amount below will be debited.', ...fields])
  none('E-mandate reminder', fields)
  none('Transaction declined', ['Your transaction was declined.', ...fields])
  none('Your statement is ready', ['Total Amount Due: INR 12,000.00', 'Minimum Amount Due: INR 600.00', 'Payment Due Date: 05-01-2027', ...fields])
  none('One-time password', ['Your OTP is 482913 for the transaction below.', ...fields])
  // A receipt from a shop names no payee, and an offer is not an amount.
  none('Order confirmed', ['Order total: $45.00', 'Ship to: 12 High Street', 'Amount: 10% off your next order'])
  none('Hello', ['To view your account, sign in.', 'Amount outstanding is shown in the app.'])
  // Either field alone is not a payment.
  none('Transaction alert', ['Amount: INR 999.00'])
  none('Transaction alert', ['Merchant: NETFLIX'])
})

test('a currency outside the usual four is named for the mail', () => {
  const res = parseEmail({ from: 'alerts@example-bank.ae', subject: 'Card alert', text: ['Amount: AED 120.00', 'Merchant: CARREFOUR DUBAI', 'Date: 26/12/2026'].join('\n'), date: SENT })
  assert.deepEqual(res.rows.map((r) => [r.date, r.description, r.amount]), [['2026-12-26', 'CARREFOUR DUBAI', -120]])
  assert.equal(res.currency, 'AED')
})
