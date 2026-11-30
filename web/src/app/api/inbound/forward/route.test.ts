import { createHmac } from 'crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from './route'

const key = Buffer.from('test-secret')

function request(data: object, signingKey = key) {
  const body = JSON.stringify({ type: 'email.received', data })
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = createHmac('sha256', signingKey).update(`msg_1.${ts}.${body}`).digest('base64')
  return new NextRequest('http://localhost/api/inbound/forward', {
    method: 'POST',
    body,
    headers: { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` },
  })
}

const mail = { email_id: 'e1', from: 'a@example.com', to: ['admin@serviqfm.com'] }
const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubEnv('RESEND_INBOUND_WEBHOOK_SECRET', `whsec_${key.toString('base64')}`)
  fetchMock.mockReset().mockImplementation(async (url: string) =>
    Response.json(url.includes('/attachments') ? { data: [] } : { from: 'a@example.com', to: mail.to, subject: 'Hi', text: 'body' }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('inbound forward webhook', () => {
  it('rejects a bad signature without calling Resend', async () => {
    expect((await POST(request(mail, Buffer.from('wrong')))).status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('forwards mail for the inbox once per email id', async () => {
    expect((await POST(request(mail))).status).toBe(200)
    const [url, init] = fetchMock.mock.calls[2]
    expect(url).toBe('https://api.resend.com/emails')
    expect(init.headers['Idempotency-Key']).toBe('inbound-e1')
    expect(JSON.parse(init.body)).toMatchObject({ to: 'mjunaidi@serviqsolutions.com', reply_to: 'a@example.com', subject: 'Fwd: Hi' })
  })

  it('skips other recipients and mail from the destination', async () => {
    await POST(request({ ...mail, to: ['other@serviqfm.com'] }))
    await POST(request({ ...mail, from: 'M <mjunaidi@serviqsolutions.com>' }))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns 500 so Resend retries when sending fails', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 500 }))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await POST(request(mail))).status).toBe(500)
  })
})
