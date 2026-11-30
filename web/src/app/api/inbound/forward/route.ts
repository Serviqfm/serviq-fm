// Resend `email.received` webhook: forwards mail sent to INBOX on to FORWARD_TO.
// Env: RESEND_API_KEY (full access), RESEND_INBOUND_WEBHOOK_SECRET (whsec_...).
import { createHmac, timingSafeEqual } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'

const INBOX = 'admin@serviqfm.com'
const FORWARD_TO = 'mjunaidi@serviqsolutions.com'

// Svix scheme: HMAC-SHA256 over "id.timestamp.body", 5 minute replay window.
function verified(body: string, headers: Headers, secret: string) {
  const id = headers.get('svix-id')
  const ts = headers.get('svix-timestamp')
  const signatures = headers.get('svix-signature')
  if (!id || !ts || !signatures || !(Math.abs(Date.now() / 1000 - Number(ts)) <= 300)) return false
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
  const expected = Buffer.from(createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64'))
  return signatures.split(' ').some(s => {
    const given = Buffer.from(s.replace(/^v1,/, ''))
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}

// ponytail: plain fetch because the installed resend SDK (3.x) has no receiving API; use receiving.forward() after an upgrade.
async function resend(path: string, init: RequestInit = {}) {
  const res = await fetch(`https://api.resend.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  })
  if (!res.ok) throw new Error(`Resend ${path} -> ${res.status} ${await res.text()}`)
  return res.json()
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')

export async function POST(req: NextRequest) {
  const secret = process.env.RESEND_INBOUND_WEBHOOK_SECRET
  if (!secret) return NextResponse.json({ error: 'Webhook secret not configured' }, { status: 500 })

  const body = await req.text()
  if (!verified(body, req.headers, secret)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  const event = JSON.parse(body)
  if (event.type !== 'email.received') return NextResponse.json({ skipped: 'event type' })

  const { email_id: id, from = '', to = [], cc = [], bcc = [], received_for = [] } = event.data
  const recipients: string[] = [...to, ...cc, ...bcc, ...received_for]
  if (!recipients.some(r => r.toLowerCase().includes(INBOX))) return NextResponse.json({ skipped: 'recipient' })
  // Loop guard: an auto-reply from the destination would otherwise bounce back to it.
  if (from.toLowerCase().includes(FORWARD_TO)) return NextResponse.json({ skipped: 'loop' })

  try {
    const mail = await resend(`/emails/receiving/${encodeURIComponent(id)}`)
    const files = (await resend(`/emails/receiving/${encodeURIComponent(id)}/attachments?limit=100`)).data
    const header = `From: ${mail.from}\nTo: ${mail.to.join(', ')}\nDate: ${mail.created_at}`
    await resend('/emails', {
      method: 'POST',
      headers: { 'Idempotency-Key': `inbound-${id}` }, // webhook retries must not send twice
      body: JSON.stringify({
        from: INBOX,
        to: FORWARD_TO,
        reply_to: mail.from,
        subject: `Fwd: ${mail.subject || '(no subject)'}`,
        text: `${header}\n\n${mail.text || ''}`,
        html: mail.html ? `<p>${escapeHtml(header)}</p><hr>${mail.html}` : undefined,
        attachments: files.map((f: { id: string; filename?: string; download_url: string; content_type: string; content_id?: string }) => ({
          filename: f.filename || f.id,
          path: f.download_url,
          content_type: f.content_type,
          content_id: f.content_id || undefined,
        })),
      }),
    })
  } catch (e) {
    console.error('Inbound forward failed', id, e)
    return NextResponse.json({ error: 'Forward failed' }, { status: 500 }) // non-2xx makes Resend retry
  }
  return NextResponse.json({ forwarded: id })
}
