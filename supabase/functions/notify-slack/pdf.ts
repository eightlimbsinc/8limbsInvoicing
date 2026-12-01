// Draws an invoice as a PDF, following the app's invoice template
// (src/components/InvoiceDocument.tsx): header, business block, billed-to and
// dates, pay button, line items, totals, then terms & notes.
//
// Works on database rows (snake_case) so the Edge Function can use them as read.

import { PDFDocument, PDFFont, PDFName, PDFPage, PDFString, StandardFonts, rgb } from 'npm:pdf-lib@1.17.1'

type Row = Record<string, unknown>
interface Item {
  description?: string
  details?: string
  quantity?: number
  unitPrice?: number
  taxRate?: number
}

const PAGE_W = 612 // US Letter
const PAGE_H = 792
const M = 42 // margin
const RIGHT = PAGE_W - M

const INK = rgb(0.133, 0.133, 0.133)
const MUTED = rgb(0.4, 0.4, 0.4)
const FAINT = rgb(0.47, 0.47, 0.47)
const RULE = rgb(0.87, 0.87, 0.87)
const BLUE = rgb(0.24, 0.56, 0.84)
const GREEN = rgb(0.184, 0.659, 0.31)
const RED = rgb(0.86, 0.15, 0.15)

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const num = (v: unknown) => (v == null ? 0 : Number(v) || 0)
const str = (v: unknown) => (v == null ? '' : String(v))
const lineTotal = (it: Item) => round2(num(it.quantity) * num(it.unitPrice))

export function totals(items: Item[], discountRate: number) {
  const subtotal = round2(items.reduce((s, it) => s + lineTotal(it), 0))
  const keep = 1 - (discountRate || 0) / 100
  const discount = round2(subtotal - subtotal * keep)
  const tax = round2(items.reduce((s, it) => s + (lineTotal(it) * num(it.taxRate)) / 100, 0) * keep)
  return { subtotal, discount, tax, total: round2(subtotal - discount + tax) }
}

export function money(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount)
  } catch {
    return `${currency} ${amount.toFixed(2)}`
  }
}

export function longDate(iso: string) {
  if (!iso) return ''
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
}

const daysBetween = (a: string, b: string) => {
  const [ay, am, ad] = a.split('-').map(Number)
  const [by, bm, bd] = b.split('-').map(Number)
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000)
}

/** Splits "**Bank Name:**CIBC" into bold/plain runs, like the app's withBold. */
function boldRuns(text: string): { text: string; bold: boolean }[] {
  const parts = text.split(/(\*\*[^*]+\*\*)/g)
  return parts
    .map((part, j) => {
      if (!(part.startsWith('**') && part.endsWith('**') && part.length > 4)) return { text: part, bold: false }
      const label = part.slice(2, -2)
      const gap = label.endsWith(':') && /^\S/.test(parts[j + 1] ?? '') ? ' ' : ''
      return { text: label + gap, bold: true }
    })
    .filter((r) => r.text)
}

class Writer {
  page!: PDFPage
  y = 0
  private charsets = new Map<PDFFont, Set<number>>()

  constructor(
    private doc: PDFDocument,
    readonly regular: PDFFont,
    readonly bold: PDFFont,
  ) {
    this.newPage()
  }

  newPage() {
    this.page = this.doc.addPage([PAGE_W, PAGE_H])
    this.y = PAGE_H - M
  }

  /** Starts a new page when fewer than `h` points are left. */
  need(h: number) {
    if (this.y - h < M) this.newPage()
  }

  /** The standard PDF fonts only cover Latin-1-ish characters; swap the rest. */
  clean(text: string, font: PDFFont): string {
    let set = this.charsets.get(font)
    if (!set) this.charsets.set(font, (set = new Set(font.getCharacterSet())))
    const swapped = text
      .replace(/[‘’‚′]/g, "'")
      .replace(/[“”„″]/g, '"')
      .replace(/[–—−]/g, '-')
      .replace(/…/g, '...')
      .replace(/[   ]/g, ' ')
      .replace(/\t/g, '    ')
    return [...swapped].map((ch) => (set!.has(ch.codePointAt(0)!) ? ch : '?')).join('')
  }

  width(text: string, font: PDFFont, size: number) {
    return font.widthOfTextAtSize(this.clean(text, font), size)
  }

  text(text: string, x: number, y: number, size: number, opts: { font?: PDFFont; color?: ReturnType<typeof rgb>; align?: 'left' | 'right' | 'center' } = {}) {
    const font = opts.font ?? this.regular
    const t = this.clean(text, font)
    const w = font.widthOfTextAtSize(t, size)
    const dx = opts.align === 'right' ? -w : opts.align === 'center' ? -w / 2 : 0
    this.page.drawText(t, { x: x + dx, y, size, font, color: opts.color ?? INK })
  }

  line(x1: number, y: number, x2: number, thickness: number, color = RULE) {
    this.page.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness, color })
  }

  /** Word-wraps mixed bold/plain text into lines that fit `width`. */
  wrap(text: string, size: number, width: number, baseBold = false) {
    const lines: { text: string; bold: boolean }[][] = []
    for (const para of text.split('\n')) {
      let line: { text: string; bold: boolean }[] = []
      let lineW = 0
      const tokens = boldRuns(para).flatMap((r) => r.text.split(/(\s+)/).filter(Boolean).map((t) => ({ text: t, bold: r.bold || baseBold })))
      for (const tok of tokens) {
        const font = tok.bold ? this.bold : this.regular
        const w = this.width(tok.text, font, size)
        const isSpace = !tok.text.trim()
        if (lineW + w > width && line.length && !isSpace) {
          lines.push(line)
          line = []
          lineW = 0
        }
        if (isSpace && !line.length) continue
        // A single word wider than the column is cut to fit.
        if (w > width) {
          let cut = tok.text
          while (cut.length > 1 && this.width(cut, font, size) > width) cut = cut.slice(0, -1)
          line.push({ ...tok, text: cut })
          lineW += this.width(cut, font, size)
          continue
        }
        line.push(tok)
        lineW += w
      }
      lines.push(line)
    }
    return lines
  }

  /** Draws wrapped text at the current y, moving down; returns the height used. */
  paragraph(text: string, x: number, width: number, size: number, leading: number, color = INK, baseBold = false) {
    const lines = this.wrap(text, size, width, baseBold)
    for (const line of lines) {
      this.need(leading)
      this.y -= leading
      let cx = x
      for (const tok of line) {
        const font = tok.bold ? this.bold : this.regular
        this.page.drawText(this.clean(tok.text, font), { x: cx, y: this.y + (leading - size) / 2, size, font, color })
        cx += this.width(tok.text, font, size)
      }
    }
    return lines.length * leading
  }

  link(url: string, x: number, y: number, w: number, h: number) {
    const annot = this.doc.context.register(
      this.doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [x, y, x + w, y + h],
        Border: [0, 0, 0],
        A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) },
      }),
    )
    const annots = this.page.node.lookup(PDFName.of('Annots'))
    if (annots) (annots as unknown as { push: (r: unknown) => void }).push(annot)
    else this.page.node.set(PDFName.of('Annots'), this.doc.context.obj([annot]))
  }
}

/** A column of short lines (address blocks etc.), drawn downwards from `top`; returns the bottom y. */
function block(w: Writer, lines: { text: string; font?: PDFFont; size: number; color?: ReturnType<typeof rgb> }[], x: number, top: number, align: 'left' | 'right', maxW: number) {
  let y = top
  for (const l of lines) {
    for (const part of l.text.split('\n')) {
      if (!part.trim()) continue
      const font = l.font ?? w.regular
      // Keep long lines inside the column.
      for (const wrapped of w.wrap(part, l.size, maxW)) {
        y -= l.size * 1.35
        const t = wrapped.map((r) => r.text).join('')
        w.text(t, x, y, l.size, { font, color: l.color ?? MUTED, align })
      }
    }
  }
  return y
}

async function embedLogo(doc: PDFDocument, dataUrl: string) {
  const m = /^data:image\/(png|jpe?g);base64,(.+)$/.exec(dataUrl)
  if (!m) return null
  const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0))
  try {
    return m[1] === 'png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes)
  } catch {
    return null
  }
}

export async function renderInvoicePdf(invoice: Row, client: Row | null, settings: Row | null): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.setTitle(str(invoice.number))
  doc.setAuthor(str(settings?.business_name))
  const w = new Writer(doc, await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold))
  const { regular, bold } = w

  const currency = str(invoice.currency) || 'USD'
  const items = (Array.isArray(invoice.items) ? invoice.items : []) as Item[]
  const t = totals(items, num(invoice.discount_rate))
  const fmt = (n: number) => money(n, currency)
  const status = str(invoice.status)
  const paid = status === 'paid'
  const amountDue = paid ? 0 : t.total
  const issue = str(invoice.issue_date)
  const due = str(invoice.due_date)

  // Header: INVOICE, right-aligned over a dark rule.
  w.y -= 34
  if (status === 'void') w.text('VOID', M, w.y, 20, { font: bold, color: RED })
  w.text('INVOICE', RIGHT, w.y, 32, { font: bold, align: 'right' })
  w.y -= 8
  w.line(M, w.y, RIGHT, 0.8, INK)

  // Logo left, business details right.
  const top = w.y - 16
  let logoBottom = top
  const logo = await embedLogo(doc, str(settings?.logo))
  if (logo) {
    const scale = Math.min(100 / logo.height, 170 / logo.width, 1)
    const lw = logo.width * scale
    const lh = logo.height * scale
    w.page.drawImage(logo, { x: M, y: top - lh, width: lw, height: lh })
    logoBottom = top - lh
  }
  const bizBottom = block(
    w,
    [
      { text: str(settings?.business_name), size: 15, color: INK },
      { text: str(settings?.address), size: 10 },
      { text: str(settings?.email), size: 10 },
      { text: str(settings?.phone), size: 10 },
      { text: str(settings?.website), size: 10 },
    ],
    RIGHT,
    top,
    'right',
    280,
  )
  w.y = Math.min(logoBottom, bizBottom) - 16
  w.line(M, w.y, RIGHT, 0.6)

  // Billed to | Invoice No | Issue/Due date | Pay button
  const rowTop = w.y - 18
  const label = (text: string, x: number, y: number) => w.text(text, x, y, 10.5, { font: bold })
  label('Billed to', M, rowTop)
  const billedBottom = block(
    w,
    [
      { text: str(client?.name), size: 10.5 },
      { text: str(client?.email), size: 10.5 },
      { text: str(client?.address), size: 10.5 },
    ],
    M,
    rowTop - 2,
    'left',
    175,
  )
  const colNo = M + 190
  const colDate = M + 268
  label('Invoice No', colNo, rowTop - 6)
  w.text(str(invoice.number), colNo, rowTop - 21, 10.5, { color: MUTED })
  label('Issue Date', colDate, rowTop - 6)
  w.text(longDate(issue), colDate, rowTop - 21, 10.5, { color: MUTED })
  label('Due Date', colDate, rowTop - 44)
  w.text(longDate(due), colDate, rowTop - 59, 10.5, { color: MUTED })

  const btnLeft = colDate + 100
  const btnCenter = (btnLeft + RIGHT) / 2
  const payLink = str(invoice.payment_link)
  if (paid) {
    const pw = w.width('PAID', bold, 13) + 40
    w.page.drawRectangle({ x: btnCenter - pw / 2, y: rowTop - 34, width: pw, height: 28, borderColor: GREEN, borderWidth: 1.6 })
    w.text('PAID', btnCenter, rowTop - 25, 13, { font: bold, color: GREEN, align: 'center' })
  } else if (/^https?:\/\//.test(payLink) && status !== 'void') {
    const label = `Pay Invoice Here ${fmt(amountDue)}`
    const size = w.width(label, bold, 10) + 32 <= RIGHT - btnLeft ? 10 : 8.5
    const bw = Math.min(w.width(label, bold, size) + 32, RIGHT - btnLeft)
    const bx = btnCenter - bw / 2
    w.page.drawRectangle({ x: bx, y: rowTop - 38, width: bw, height: 30, color: GREEN })
    w.text(label, btnCenter, rowTop - 26.5, size, { font: bold, color: rgb(1, 1, 1), align: 'center' })
    w.link(payLink, bx, rowTop - 38, bw, 30)
  }
  w.y = Math.min(billedBottom, rowTop - 64) - 26

  // Line items
  const cPrice = M + 345 // right edge
  const cQty = M + 380 // centre
  const cTax = M + 415 // left edge
  const nameW = cPrice - 75 - M
  const header = () => {
    w.need(30)
    w.y -= 14
    w.text('ITEM NAME', M, w.y, 8.5, { font: bold })
    w.text('PRICE', cPrice, w.y, 8.5, { font: bold, align: 'right' })
    w.text('QTY', cQty, w.y, 8.5, { font: bold, align: 'center' })
    w.text('TAX', cTax, w.y, 8.5, { font: bold })
    w.text('SUBTOTAL', RIGHT, w.y, 8.5, { font: bold, align: 'right' })
    w.y -= 7
    w.line(M, w.y, RIGHT, 1.6, BLUE)
  }
  header()
  for (const it of items) {
    // Keep an item and its details on one page.
    const details = str(it.details).trim()
    const rowH = w.wrap(str(it.description), 10.5, nameW).length * 14 + (details ? w.wrap(details, 9, nameW).length * 13 + 3 : 0) + 17
    w.need(Math.min(rowH, PAGE_H - 2 * M - 40))
    if (w.y > PAGE_H - M - 1) header() // continued on a new page
    w.y -= 8
    const rowY = w.y
    w.text(fmt(num(it.unitPrice)), cPrice, rowY - 11, 10.5, { align: 'right' })
    w.text(String(num(it.quantity)), cQty, rowY - 11, 10.5, { align: 'center' })
    w.text(num(it.taxRate) ? `${num(it.taxRate)}%` : '-', cTax, rowY - 11, 10.5)
    w.text(fmt(lineTotal(it)), RIGHT, rowY - 11, 10.5, { align: 'right' })
    w.y += 2
    w.paragraph(str(it.description), M, nameW, 10.5, 14)
    if (details) {
      w.y -= 3
      w.paragraph(details, M, nameW, 9, 13, FAINT)
    }
    w.y -= 9
    w.line(M, w.y, RIGHT, 0.6)
  }

  // Totals
  const tx = PAGE_W * 0.6
  const totalRow = (labelText: string, value: string) => {
    w.need(24)
    w.y -= 22
    w.text(labelText, tx + 12, w.y, 9.5, { font: bold })
    w.text(value, RIGHT, w.y, 10.5, { color: BLUE, align: 'right' })
  }
  w.y -= 2
  totalRow('Subtotal', fmt(t.subtotal))
  if (t.discount > 0) totalRow(`Discount (${num(invoice.discount_rate)}%)`, `-${fmt(t.discount)}`)
  if (t.tax > 0) totalRow('Tax', fmt(t.tax))
  if (paid) totalRow('Paid', `-${fmt(t.total)}`)
  w.need(34)
  w.y -= 12
  w.line(tx, w.y, RIGHT, 0.6)
  w.y -= 20
  w.text(`Amount Due (${currency})`, tx + 12, w.y, 12)
  w.text(fmt(amountDue), RIGHT, w.y, 11, { font: bold, align: 'right' })

  // Terms & notes, with the same placeholders as the app.
  const notes = str(invoice.notes).trim()
  if (notes) {
    const days = issue && due ? daysBetween(issue, due) : 0
    const vars: Record<string, string> = {
      invoice_number: str(invoice.number),
      due_date: longDate(due),
      issue_date: longDate(issue),
      amount_due: fmt(t.total),
      client_name: str(client?.name),
      terms: days === 0 ? 'Due on receipt' : `Net ${days}`,
      terms_days: String(days),
    }
    const filled = notes.replace(/\{(\w+)\}/g, (m, key: string) => vars[key] ?? m)
    w.y -= 26
    w.need(40)
    w.y -= 12
    w.text('Terms & Notes:', M, w.y, 10.5, { font: bold })
    w.y -= 6
    for (const para of filled.split('\n').filter((l) => l.trim())) {
      w.paragraph(para, M, RIGHT - M, 9.5, 14)
      w.y -= 7
    }
  }

  // Page numbers when it runs over one page.
  const pages = doc.getPages()
  if (pages.length > 1)
    pages.forEach((p, i) => {
      const label = `${str(invoice.number)} - page ${i + 1} of ${pages.length}`
      p.drawText(label, { x: RIGHT - regular.widthOfTextAtSize(label, 8), y: 22, size: 8, font: regular, color: FAINT })
    })

  return await doc.save()
}
