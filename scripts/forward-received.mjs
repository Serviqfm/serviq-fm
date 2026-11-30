// One-off: re-send every Resend received email to TO. Dry run unless --send.
// node --env-file=<path to .env.local> scripts/forward-received.mjs [--send]
const TO = 'mjunaidi@serviqsolutions.com'
const FROM = 'admin@serviqfm.com'
const send = process.argv.includes('--send')
const key = process.env.RESEND_API_KEY
if (!key) throw new Error('RESEND_API_KEY is not set')

async function api(path, init = {}) {
  await new Promise(r => setTimeout(r, 600)) // stay under Resend's 2 req/s default
  const res = await fetch(`https://api.resend.com${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...init.headers },
  })
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${await res.text()}`)
  return res.json()
}

const emails = []
for (let after = ''; ; after = `&after=${emails.at(-1).id}`) {
  const page = await api(`/emails/receiving?limit=100${after}`)
  emails.push(...page.data)
  if (!page.has_more) break
}
console.log(`${emails.length} received emails${send ? '' : ' (dry run, add --send)'}`)

let failed = 0
for (const { id } of emails.reverse()) { // oldest first
  try {
    const m = await api(`/emails/receiving/${id}`)
    console.log(`${m.created_at}  ${m.from}  ${m.subject}`)
    if (!send) continue
    const files = (await api(`/emails/receiving/${id}/attachments?limit=100`)).data
    const header = `From: ${m.from}\nTo: ${m.to.join(', ')}\nDate: ${m.created_at}`
    const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')
    await api('/emails', {
      method: 'POST',
      headers: { 'Idempotency-Key': `export2-${id}` }, // re-running within 24h sends no duplicates; bump the prefix to deliberately resend
      body: JSON.stringify({
        from: FROM,
        to: TO,
        reply_to: m.from,
        subject: `Fwd: ${m.subject || '(no subject)'}`,
        text: `${header}\n\n${m.text || ''}`,
        html: m.html ? `<p>${esc(header)}</p><hr>${m.html}` : undefined,
        attachments: files.map(f => ({
          filename: f.filename || f.id,
          path: f.download_url,
          content_type: f.content_type,
          content_id: f.content_id || undefined,
        })),
      }),
    })
  } catch (e) {
    failed++
    console.error(`FAILED ${id}: ${e.message}`)
  }
}
if (failed) { console.error(`${failed} failed`); process.exitCode = 1 }
