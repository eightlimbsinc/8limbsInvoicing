import { useEffect, useRef, useState } from 'react'
import { Button, ErrorBanner, Field } from './ui'
import { invoiceTotals } from '../lib/calc'
import { errorMessage, fmtDate, fmtMoney, shareUrl } from '../lib/format'
import { useInvoicing } from '../lib/store'
import type { Client, Invoice } from '../lib/types'

/** Compose and send an invoice email from the app. */
export function EmailInvoiceDialog({ invoice, client, onClose, onSent }: { invoice: Invoice; client?: Client; onClose: () => void; onSent: (to: string) => void }) {
  const businessName = useInvoicing((s) => s.settings.businessName)
  const emailInvoice = useInvoicing((s) => s.emailInvoice)
  const ref = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [form, setForm] = useState(() => ({
    to: client?.email ?? '',
    cc: '',
    subject: `Invoice ${invoice.number}${businessName ? ` from ${businessName}` : ''}`,
    message:
      `Hi ${client?.name.split(/\s+/)[0] || 'there'},\n\n` +
      `Here is invoice ${invoice.number} for ${fmtMoney(invoiceTotals(invoice).total, invoice.currency)}, due ${fmtDate(invoice.dueDate)}. ` +
      `You can view and pay it online using the button below.\n\n` +
      `Thank you${businessName ? `,\n${businessName}` : ''}`,
  }))

  useEffect(() => {
    ref.current?.showModal()
  }, [])

  const send = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await emailInvoice(invoice.id, { ...form, link: shareUrl(invoice.shareToken) })
      onSent(form.to)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value }) })

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      aria-labelledby="email-dialog-title"
      className="no-print w-[calc(100%-32px)] max-w-lg rounded-lg border-0 p-0 shadow-xl backdrop:bg-slate-900/40"
    >
      <form onSubmit={send} className="p-5 flex flex-col gap-3">
        <h2 id="email-dialog-title" className="text-lg font-semibold m-0">
          Email {invoice.number}
        </h2>
        <ErrorBanner error={error} />
        <Field label="To">
          <input className="input" type="text" inputMode="email" required placeholder="customer@example.com" {...field('to')} />
        </Field>
        <Field label="CC (optional)">
          <input className="input" type="text" inputMode="email" placeholder="Separate several with commas" {...field('cc')} />
        </Field>
        <Field label="Subject">
          <input className="input" required {...field('subject')} />
        </Field>
        <Field label="Message">
          <textarea className="input" rows={7} {...field('message')} />
        </Field>
        <p className="m-0 text-xs text-slate-500">
          The email includes the invoice number, dates, amount due and a “View &amp; pay invoice” button. Replies go to your business email in Settings.
          {invoice.status === 'draft' && ' Sending marks this draft as sent.'}
        </p>
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button onClick={() => ref.current?.close()} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" disabled={busy}>
            {busy ? 'Sending…' : 'Send email'}
          </Button>
        </div>
      </form>
    </dialog>
  )
}
