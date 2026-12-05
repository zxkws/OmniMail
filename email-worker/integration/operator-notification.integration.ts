import { env } from 'cloudflare:workers'
import { applyD1Migrations } from 'cloudflare:test'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { handleOperatorNotification } from '../src/features/notifications/operator-notification'

const owner = 'operator-test'
const operator = { ...env, RESEND_API_KEY: 'test-key', RESEND_FROM: 'alerts@example.com' }

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.prepare(`INSERT INTO users (id, email, display_name, password_hash, role)
    VALUES (?, 'owner@example.com', 'Operator', 'test', 'super_admin')`).bind(owner).run()
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO mailboxes (address, user_id, created_at, category, expires_at)
      VALUES ('expired@example.com', ?, 1, 'temporary', unixepoch())`).bind(owner),
    env.DB.prepare(`INSERT INTO mailboxes (address, user_id, created_at, cleanup_job_id)
      VALUES ('cleanup@example.com', ?, 2, 'test-job')`).bind(owner),
    env.DB.prepare(`INSERT INTO mailboxes (address, user_id, created_at, archive_of)
      VALUES ('archive@example.com', ?, 3, 'original@example.com')`).bind(owner),
    env.DB.prepare(`INSERT INTO mailboxes (address, user_id, created_at, category, expires_at)
      VALUES ('active@example.com', ?, 4, 'temporary', unixepoch() + 3600)`).bind(owner),
  ])
})

afterEach(() => vi.unstubAllGlobals())

function request(host = 'omni-mail.internal') {
  return new Request(`https://${host}/api/internal/operator-notification`, {
    method: 'POST',
    body: JSON.stringify({ subject: 'Test alert', text: 'Test body', idempotencyKey: 'test-alert-1' }),
  })
}

describe('internal operator notification mailbox lifecycle', () => {
  it('skips expired, cleaning and archived mailboxes and preserves the legacy Resend fallback', async () => {
    const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ id: 'test-provider-id' }))
    vi.stubGlobal('fetch', fetcher)
    const response = await handleOperatorNotification(operator, request())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, providerId: 'test-provider-id' })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://api.resend.com/emails')
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({
      from: 'alerts@example.com', reply_to: 'active@example.com', to: ['owner@example.com'],
    })
  })

  it('does not send via Resend when no eligible mailbox remains', async () => {
    await env.DB.prepare("UPDATE mailboxes SET expires_at = unixepoch() WHERE address = 'active@example.com'").run()
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    try {
      const response = await handleOperatorNotification(operator, request())
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'Operator mailbox is unavailable' })
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      await env.DB.prepare("UPDATE mailboxes SET expires_at = unixepoch() + 3600 WHERE address = 'active@example.com'").run()
    }
  })

  it('still rejects a request addressed to the public host', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    expect((await handleOperatorNotification(operator, request('mail.example.com'))).status).toBe(404)
    expect(fetcher).not.toHaveBeenCalled()
  })
})
