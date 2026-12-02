// Supabase Edge Function: DM an invoice PDF to someone on Slack.
//
// Called two ways:
//   - by the database when an invoice is created (trigger notify_invoice_created,
//     authenticated with the shared x-notify-secret header), and
//   - from the app's "Send to Slack" button (the signed-in user's token).
// The DM goes to the Slack user whose email is in Settings → Slack.
//
// Secrets (Edge Functions → Secrets):
//   SLACK_BOT_TOKEN  xoxb-… from the Slack app (scopes: chat:write, files:write,
//                    im:write, users:read, users:read.email)
//   NOTIFY_SECRET    same value as the invoice_notify_secret Vault secret
//   APP_URL          optional, e.g. https://eightlimbsinc.github.io/8limbsInvoicing/
//                    adds an "Open in Invoicing" link to the message
//
// Body: { invoice_id }

import { createClient } from 'npm:@supabase/supabase-js@2'
import { longDate, money, renderInvoicePdf, totals } from './pdf.ts'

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

/** Constant-time comparison for the shared secret. */
function sameSecret(a: string, b: string) {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  if (x.length !== y.length) return false
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

const SLACK_ERRORS: Record<string, string> = {
  invalid_auth: 'the Slack bot token is wrong — check SLACK_BOT_TOKEN',
  not_authed: 'the Slack bot token is missing — check SLACK_BOT_TOKEN',
  account_inactive: 'the Slack app was removed from the workspace — reinstall it',
  users_not_found: 'no one in the Slack workspace has that email — check Settings → Slack',
  missing_scope: 'the Slack app is missing a permission — see the README (Slack notifications)',
}

/**
 * Calls a Slack Web API method. Arguments go form-encoded (objects as JSON
 * strings), the way Slack's own SDKs send them: some methods, notably
 * files.completeUploadExternal, don't read every argument from a JSON body.
 */
async function slack(token: string, method: string, args: Record<string, unknown>) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(Object.entries(args).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])),
  })
  const data = await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))
  if (!data.ok) {
    const code = String(data.error ?? 'unknown_error')
    const extra = code === 'missing_scope' && data.needed ? ` (needs ${data.needed})` : ''
    throw new HttpError(502, `Slack ${method} failed: ${SLACK_ERRORS[code] ?? code}${extra}`)
  }
  return data
}

/** Escapes text for a Slack mrkdwn message. */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors })
  try {
    const token = Deno.env.get('SLACK_BOT_TOKEN')
    if (!token) throw new HttpError(500, 'Slack isn’t set up yet — add SLACK_BOT_TOKEN to the function’s secrets (see the README).')
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })

    const body = await req.json().catch(() => ({}))
    if (typeof body.invoice_id !== 'string') throw new HttpError(400, 'invoice_id is required')

    // Who's asking: the database (shared secret) or a signed-in user of this workspace.
    let workspace: string | null = null
    const notifySecret = Deno.env.get('NOTIFY_SECRET') ?? ''
    const given = req.headers.get('x-notify-secret')
    if (given !== null) {
      if (!notifySecret || !sameSecret(given, notifySecret)) throw new HttpError(401, 'Bad notify secret')
    } else {
      const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer /i, '')
      const { data: userData, error } = await admin.auth.getUser(jwt)
      if (error || !userData.user) throw new HttpError(401, 'Not signed in')
      const { data: member } = await admin.from('workspace_members').select('workspace_id').eq('user_id', userData.user.id).maybeSingle()
      workspace = member?.workspace_id ?? userData.user.id
    }

    let query = admin.from('invoices').select('*').eq('id', body.invoice_id)
    if (workspace) query = query.eq('user_id', workspace)
    const { data: invoice } = await query.maybeSingle()
    if (!invoice) throw new HttpError(404, 'Invoice not found')

    const [{ data: settings }, { data: client }] = await Promise.all([
      admin.from('settings').select('*').eq('user_id', invoice.user_id).maybeSingle(),
      admin.from('clients').select('*').eq('id', invoice.client_id).maybeSingle(),
    ])
    const email = String(settings?.slack_dm_email ?? '').trim()
    if (!email) throw new HttpError(400, 'Add the Slack email to send to in Settings → Slack.')

    const pdf = await renderInvoicePdf(invoice, client, settings)
    const filename = `${invoice.number}.pdf`

    // Find the person, open the DM, upload the PDF into it.
    const { user } = await slack(token, 'users.lookupByEmail', { email })
    const { channel } = await slack(token, 'conversations.open', { users: user.id })
    const upload = await slack(token, 'files.getUploadURLExternal', { filename, length: String(pdf.length) })
    const put = await fetch(upload.upload_url, { method: 'POST', body: pdf })
    if (!put.ok) throw new HttpError(502, `Slack file upload failed (${put.status})`)

    const items = Array.isArray(invoice.items) ? invoice.items : []
    const title = String(invoice.name ?? '').trim() || String(items[0]?.description ?? '').trim()
    const amount = money(totals(items, Number(invoice.discount_rate) || 0).total, invoice.currency || 'USD')
    const status: Record<string, string> = { draft: 'Draft — review and send it', sent: 'Sent', paid: 'Paid', void: 'Void' }
    const appUrl = (Deno.env.get('APP_URL') ?? '').trim()
    const link = /^https?:\/\//.test(appUrl) ? `\n<${appUrl.replace(/\/?(#.*)?$/, '/')}#/invoices/${invoice.id}|Open in Invoicing>` : ''
    const lead = invoice.recurring_id ? 'New recurring invoice' : 'Invoice'
    const comment =
      `*${lead} ${esc(invoice.number)}*${title ? ` — ${esc(title)}` : ''}\n` +
      `${client?.name ? `${esc(client.name)} · ` : ''}${amount} · due ${longDate(invoice.due_date)} · ${status[invoice.status] ?? invoice.status}` +
      link

    await slack(token, 'files.completeUploadExternal', {
      files: [{ id: upload.file_id, title: filename }],
      channel_id: channel.id,
      initial_comment: comment,
    })

    // Who it went to, so the app can show it ("Sent to Raffy …").
    const sentTo = String(user.profile?.real_name || user.real_name || user.name || email)
    return json({ ok: true, sent_to: sentTo, channel: channel.id })
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500
    const message = e instanceof Error ? e.message : String(e)
    console.error('notify-slack:', message)
    return json({ error: message }, status)
  }
})
