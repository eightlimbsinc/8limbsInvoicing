// Supabase Edge Function: email an invoice to the customer.
//
// Sends through Resend (https://resend.com) from the address in EMAIL_FROM,
// with replies going to the business email in Settings. The email carries the
// invoice summary and a "View & pay invoice" button linking to the client page.
// A draft is marked as sent, since the client link only works once sent.
//
// Secrets (Edge Functions → Secrets): RESEND_API_KEY, EMAIL_FROM
//   e.g. EMAIL_FROM = 8 Limbs Inc. <invoices@8limbsinc.net>
//
// Body: { invoice_id, to, cc?, subject, message, link }
//   to / cc: one or more addresses separated by commas
//   link:    the invoice's client link, as the app builds it

import { createClient } from 'npm:@supabase/supabase-js@2'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/

/** "a@x.com, b@y.com" → ['a@x.com', 'b@y.com'], rejecting anything that isn't an address. */
function addresses(value: unknown, field: string, required: boolean): string[] {
  const list = String(value ?? '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (required && list.length === 0) throw new HttpError(400, `Enter an email address in ${field}`)
  const bad = list.find((a) => !EMAIL.test(a))
  if (bad) throw new HttpError(400, `“${bad}” isn't a valid email address`)
  if (list.length > 10) throw new HttpError(400, `Too many addresses in ${field} (10 at most)`)
  return list
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const money = (amount: number, currency: string) => {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount)
  } catch {
    return `${amount.toFixed(2)} ${currency}`
  }
}

const longDate = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })

interface EmailParts {
  businessName: string
  message: string
  number: string
  issueDate: string
  dueDate: string
  amount: string
  link: string
  paymentLink: string
  logo: boolean
}

function renderHtml(p: EmailParts): string {
  const paragraphs = p.message
    .split(/\n{2,}/)
    .map((para) => `<p style="margin:0 0 14px">${esc(para).replace(/\n/g, '<br>')}</p>`)
    .join('')
  const row = (label: string, value: string, strong = false) =>
    `<tr><td style="padding:6px 0;color:#64748b">${label}</td><td style="padding:6px 0;text-align:right;${strong ? 'font-weight:600;color:#0f172a' : ''}">${esc(value)}</td></tr>`
  const button = (href: string, label: string, primary: boolean) =>
    `<a href="${esc(href)}" style="display:inline-block;margin:4px 6px 4px 0;padding:11px 20px;border-radius:6px;text-decoration:none;font-weight:600;font-size:14px;${
      primary ? 'background:#2563eb;color:#ffffff' : 'background:#ffffff;color:#0f172a;border:1px solid #cbd5e1'
    }">${label}</a>`
  return `<!doctype html><html><body style="margin:0;padding:24px 12px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#334155">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:10px;border:1px solid #e2e8f0">
<tr><td style="padding:28px 28px 8px">
${p.logo ? `<img src="cid:logo" alt="${esc(p.businessName)}" height="64" style="display:block;height:64px;width:auto;margin-bottom:16px">` : ''}
<div style="font-size:18px;font-weight:600;color:#0f172a;margin-bottom:18px">${esc(p.businessName)}</div>
${paragraphs}
</td></tr>
<tr><td style="padding:4px 28px 8px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e2e8f0;border-bottom:1px solid #e2e8f0;font-size:14px">
${row('Invoice', p.number)}${row('Issue date', p.issueDate)}${row('Due date', p.dueDate)}${row('Amount due', p.amount, true)}
</table>
</td></tr>
<tr><td style="padding:16px 28px 28px">
${button(p.link, 'View &amp; pay invoice', true)}${p.paymentLink ? button(p.paymentLink, 'Pay now', false) : ''}
<p style="margin:14px 0 0;font-size:12px;color:#94a3b8">Or open this link: <a href="${esc(p.link)}" style="color:#64748b">${esc(p.link)}</a></p>
</td></tr>
</table>
</td></tr></table>
</body></html>`
}

function renderText(p: EmailParts): string {
  return [
    p.message,
    '',
    `Invoice: ${p.number}`,
    `Issue date: ${p.issueDate}`,
    `Due date: ${p.dueDate}`,
    `Amount due: ${p.amount}`,
    '',
    `View & pay invoice: ${p.link}`,
    ...(p.paymentLink ? [`Pay now: ${p.paymentLink}`] : []),
  ].join('\n')
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors })
  try {
    const apiKey = Deno.env.get('RESEND_API_KEY')
    const from = Deno.env.get('EMAIL_FROM')
    if (!apiKey || !from) throw new HttpError(500, 'Email sending isn’t set up yet — add RESEND_API_KEY and EMAIL_FROM to the function’s secrets (see the README).')

    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })

    // Who is calling, and which workspace are they in?
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer /i, '')
    const { data: userData, error: userError } = await admin.auth.getUser(token)
    if (userError || !userData.user) throw new HttpError(401, 'Not signed in')
    const caller = userData.user
    const { data: member } = await admin.from('workspace_members').select('workspace_id').eq('user_id', caller.id).maybeSingle()
    const workspace: string = member?.workspace_id ?? caller.id

    const body = await req.json().catch(() => ({}))
    if (typeof body.invoice_id !== 'string') throw new HttpError(400, 'invoice_id is required')
    const to = addresses(body.to, 'To', true)
    const cc = addresses(body.cc, 'CC', false)
    const subject = String(body.subject ?? '').trim()
    if (!subject) throw new HttpError(400, 'Enter a subject')
    const message = String(body.message ?? '').trim()

    const { data: invoice } = await admin.from('invoices').select('*').eq('id', body.invoice_id).eq('user_id', workspace).maybeSingle()
    if (!invoice) throw new HttpError(404, 'Invoice not found')
    if (invoice.status === 'void') throw new HttpError(400, 'Voided invoices can’t be emailed')

    // The link must be this invoice's client page; nothing else goes in the button.
    const link = String(body.link ?? '')
    if (!/^https?:\/\//.test(link) || !link.endsWith(`#/i/${invoice.share_token}`)) throw new HttpError(400, 'Invalid invoice link')

    const { data: settings } = await admin.from('settings').select('*').eq('user_id', workspace).maybeSingle()
    const businessName = settings?.business_name || 'Invoice'
    const replyTo = settings?.email && EMAIL.test(settings.email) ? settings.email : undefined

    // Inline the logo (stored as a data: URL) so it shows without remote images.
    const logoMatch = /^data:(image\/(?:png|jpeg|gif));base64,(.+)$/.exec(settings?.logo ?? '')
    const parts: EmailParts = {
      businessName,
      message,
      number: invoice.number,
      issueDate: longDate(invoice.issue_date),
      dueDate: longDate(invoice.due_date),
      amount: money(Number(invoice.total), invoice.currency),
      link,
      paymentLink: /^https?:\/\//.test(invoice.payment_link ?? '') ? invoice.payment_link : '',
      logo: !!logoMatch,
    }

    // The client link only opens sent invoices, so a draft becomes "sent" now;
    // it goes back to draft if the email fails.
    const wasDraft = invoice.status === 'draft'
    const setStatus = (status: 'draft' | 'sent') =>
      admin.from('invoices').update({ status, sent_at: status === 'sent' ? new Date().toISOString() : null }).eq('id', invoice.id)
    if (wasDraft) {
      const { error } = await setStatus('sent')
      if (error) throw error
    }

    const email = {
      from,
      to,
      ...(cc.length ? { cc } : {}),
      ...(replyTo ? { reply_to: replyTo } : {}),
      subject,
      html: renderHtml(parts),
      text: renderText(parts),
      ...(logoMatch
        ? { attachments: [{ filename: `logo.${logoMatch[1].split('/')[1]}`, content: logoMatch[2], content_type: logoMatch[1], content_id: 'logo' }] }
        : {}),
    }
    let sent: { id?: string; message?: string; error?: string }
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(email),
      })
      sent = await res.json().catch(() => ({}))
      if (!res.ok) throw new HttpError(502, `The email service refused the message: ${sent.message ?? sent.error ?? res.statusText}`)
    } catch (e) {
      if (wasDraft) await setStatus('draft')
      throw e
    }

    const { error: logError } = await admin.from('invoice_emails').insert({
      user_id: workspace,
      invoice_id: invoice.id,
      sent_to: to.join(', '),
      cc: cc.join(', '),
      subject,
      sent_by_email: caller.email ?? '',
      provider_id: String(sent.id ?? ''),
    })
    if (logError) console.error('Sent, but could not record the email:', logError.message)

    return json({ ok: true })
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500
    return json({ error: e instanceof Error ? e.message : String(e) }, status)
  }
})
