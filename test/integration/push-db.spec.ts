import { createDotEnvConfigComponent } from '@well-known-components/env-config-provider'
import { createLogComponent } from '@well-known-components/logger'
import { createMetricsComponent } from '@well-known-components/metrics'
import { IPgComponent } from '@well-known-components/pg-component'
import { metricDeclarations } from '../../src/metrics'
import { startPgWithMigrations } from '../utils/pg'
import { AudienceEntry, createPushDbComponent, IPushDbComponent } from '../../src/adapters/push-db'
import { IPushSender, PushMessage, SendResult } from '../../src/adapters/push-sender'
import { createPushDispatcherComponent, withAttribution } from '../../src/adapters/push-dispatcher'

// These tests require a real PostgreSQL database and are designed to run in CI
// Skip locally if PostgreSQL is not available
const runDbTests = process.env.CI === 'true' || process.env.RUN_DB_TESTS === 'true'

describe('push attribution links', () => {
  // The client reads these back as `Push Opened`; getting the separator wrong silently
  // produces a link that routes but cannot be attributed.
  it('appends tracking params whether or not the link already has a query', () => {
    expect(withAttribution('decentraland://open?position=0,0', 'spring', 'push_1')).toBe(
      'decentraland://open?position=0,0&push_campaign_id=spring&push_id=push_1&source=push'
    )
    expect(withAttribution('decentraland://open', 'spring', 'push_1')).toBe(
      'decentraland://open?push_campaign_id=spring&push_id=push_1&source=push'
    )
  })
})

;(runDbTests ? describe : describe.skip)('push-db integration tests', () => {
  const CREATOR = '0x1111111111111111111111111111111111111111'
  const APPROVER = '0x2222222222222222222222222222222222222222'

  let pg: IPgComponent
  let pushDb: IPushDbComponent
  let sent: PushMessage[]
  let sentIos: PushMessage[]
  let respond: (message: PushMessage) => SendResult
  // What the places catalogue answers for a delivery that names one. Null is the usual case
  // here: these campaigns are hand-uploaded and carry no place.
  let placeImage: string | null = null

  // Stand in for FCM and APNs so the dispatcher's decisions are observable without a network.
  const fcm: IPushSender = {
    async send(message: PushMessage): Promise<SendResult> {
      sent.push(message)
      return respond(message)
    }
  }
  const apns: IPushSender = {
    async send(message: PushMessage): Promise<SendResult> {
      sentIos.push(message)
      return respond(message)
    }
  }

  async function makeDispatcher() {
    const config = await createDotEnvConfigComponent({ path: ['.env.default', '.env'] })
    const metrics = await createMetricsComponent(metricDeclarations, { config })
    const logs = await createLogComponent({ metrics })
    const placeThumbnails = { get: async () => placeImage } as any
    return createPushDispatcherComponent({ config, logs, pushDb, fcm, apns, placeThumbnails })
  }

  beforeAll(async () => {
    // Force test database to avoid messing with local dev data
    process.env.PG_COMPONENT_PSQL_DATABASE = 'mobile_test'

    const config = await createDotEnvConfigComponent({ path: ['.env.default', '.env'] })
    const metrics = await createMetricsComponent(metricDeclarations, { config })
    const logs = await createLogComponent({ metrics })

    pg = await startPgWithMigrations({ logs, config, metrics })
    pushDb = await createPushDbComponent({ pg })
  })

  afterAll(async () => {
    if (pg) {
      await pg.stop()
    }
  })

  beforeEach(async () => {
    // push_deliveries goes with the campaigns via ON DELETE CASCADE.
    await pg.query('DELETE FROM push_campaigns')
    await pg.query('DELETE FROM push_dead_tokens')
    sent = []
    sentIos = []
    placeImage = null
    respond = () => ({ status: 'sent', providerMsgId: 'projects/test/messages/1' })
  })


  function newCampaign(key: string, isRecurring = false) {
    return {
      campaignKey: key,
      title: 'Come back',
      body: 'Something is happening in Genesis Plaza',
      deepLink: 'decentraland://open?position=0,0',
      imageUrl: null,
      ttlSeconds: 86400,
      scheduledAt: null,
      isRecurring,
      triggerKey: null,
      destinationKind: null,
      createdBy: CREATOR
    }
  }

  // One scenario covering the whole life of a campaign rather than a test per method:
  // the states only mean anything in sequence, and each step's precondition is the
  // previous step's effect.
  it('takes a campaign from draft to sent, and every gate holds on the way', async () => {
    const campaign = await pushDb.createCampaign(newCampaign('spring-event'))
    expect(campaign.status).toBe('draft')
    expect(campaign.ttlSeconds).toBe(86400)

    // A token FCM already rejected must not be paid for again.
    await pushDb.markTokensDead([{ token: 'dead-token', errorCode: 'UNREGISTERED' }])

    const report = await pushDb.replaceAudience(campaign.id, [
      { userId: 'user-a', token: 'token-a', platform: 'android' },
      { userId: 'user-b', token: 'token-b', platform: 'android' },
      // Same user twice: the second wins, and it counts as a duplicate rather than two sends.
      { userId: 'user-b', token: 'token-b-newer', platform: 'android' },
      { userId: 'user-c', token: 'dead-token', platform: 'android' }
    ])
    expect(report).toEqual({ received: 4, valid: 2, duplicates: 1, suppressed: 1 })
    expect((await pushDb.getCampaign(campaign.id))?.audienceCount).toBe(2)

    // Nothing is claimable until the campaign is approved.
    expect(await pushDb.claimDeliveries(10)).toHaveLength(0)

    expect(await pushDb.setStatus(campaign.id, ['draft'], 'pending_approval')).not.toBeNull()

    // Two-man rule: the creator cannot approve their own campaign.
    expect(await pushDb.approveCampaign(campaign.id, CREATOR)).toBeNull()
    expect((await pushDb.getCampaign(campaign.id))?.status).toBe('pending_approval')

    const approved = await pushDb.approveCampaign(campaign.id, APPROVER)
    expect(approved?.status).toBe('scheduled')
    expect(approved?.approvedBy).toBe(APPROVER)

    const claimed = await pushDb.claimDeliveries(10)
    expect(claimed).toHaveLength(2)
    expect(claimed[0].campaignKey).toBe('spring-event')
    expect(claimed[0].ttlSeconds).toBe(86400)
    // Claiming flips the campaign so the UI can tell "waiting" from "going out now".
    expect((await pushDb.getCampaign(campaign.id))?.status).toBe('sending')

    const byUser = Object.fromEntries(claimed.map((d) => [d.userId, d]))
    expect(byUser['user-b'].token).toBe('token-b-newer')

    await pushDb.recordOutcomes([
      { campaignId: campaign.id, userId: 'user-a', state: 'sent', providerMsgId: 'projects/x/messages/1' },
      { campaignId: campaign.id, userId: 'user-b', state: 'failed', errorCode: 'UNREGISTERED' }
    ])

    expect(await pushDb.finishDrainedCampaigns()).toEqual([campaign.id])
    const finished = await pushDb.getCampaign(campaign.id)
    expect(finished?.status).toBe('sent')
    expect(finished?.finishedAt).not.toBeNull()

    const stats = await pushDb.getStats(campaign.id)
    expect(stats).toMatchObject({
      attempted: 2,
      sent: 1,
      failed: 1,
      pending: 0,
      inFlight: 0,
      errors: { UNREGISTERED: 1 }
    })
  })

  // The property the whole queue design rests on. Without SKIP LOCKED two replicas would
  // either block on each other or hand the same token to both, and a user gets the
  // notification twice — which is the one failure mode a push system cannot walk back.
  it('never hands the same delivery to two concurrent claimers', async () => {
    const campaign = await pushDb.createCampaign(newCampaign('concurrency'))
    await pushDb.replaceAudience(
      campaign.id,
      Array.from({ length: 20 }, (_, i): AudienceEntry => ({ userId: `user-${i}`, token: `token-${i}`, platform: 'android' }))
    )
    await pushDb.setStatus(campaign.id, ['draft'], 'pending_approval')
    await pushDb.approveCampaign(campaign.id, APPROVER)

    const [first, second] = await Promise.all([pushDb.claimDeliveries(20), pushDb.claimDeliveries(20)])

    const firstUsers = first.map((d) => d.userId)
    const secondUsers = second.map((d) => d.userId)
    expect(firstUsers.filter((u) => secondUsers.includes(u))).toEqual([])
    expect(new Set([...firstUsers, ...secondUsers]).size).toBe(firstUsers.length + secondUsers.length)
  })

  // A replica that dies between claiming and recording would otherwise strand those
  // deliveries in `sending` forever, and the campaign would never finish.
  it('returns abandoned deliveries to the queue once the lease expires', async () => {
    const campaign = await pushDb.createCampaign(newCampaign('crashed-replica'))
    await pushDb.replaceAudience(campaign.id, [{ userId: 'user-a', token: 'token-a', platform: 'android' }])
    await pushDb.setStatus(campaign.id, ['draft'], 'pending_approval')
    await pushDb.approveCampaign(campaign.id, APPROVER)

    expect(await pushDb.claimDeliveries(10)).toHaveLength(1)
    // Claimed but never resolved: nothing else may pick it up yet.
    expect(await pushDb.claimDeliveries(10)).toHaveLength(0)
    expect((await pushDb.getStats(campaign.id)).inFlight).toBe(1)
    // Not drained while something is still in flight.
    expect(await pushDb.finishDrainedCampaigns()).toEqual([])

    // Lease of 0s makes every in-flight row stale immediately.
    expect(await pushDb.reclaimStaleDeliveries(0, 3)).toBe(1)
    expect(await pushDb.claimDeliveries(10)).toHaveLength(1)

    // The expiry spends an attempt of its own, so a replica that keeps dying before it records
    // anything still runs out of budget. Nothing below sets `attempts` by hand: doing that was
    // what hid the row cycling pending->sending->pending forever, since only a completed send
    // used to count.
    expect(await pushDb.reclaimStaleDeliveries(0, 3)).toBe(1)
    expect(await pushDb.claimDeliveries(10)).toHaveLength(1)
    expect(await pushDb.reclaimStaleDeliveries(0, 3)).toBe(1)

    // Budget spent: written off instead of circulating, and nobody can claim it again.
    expect(await pushDb.claimDeliveries(10)).toHaveLength(0)
    const stats = await pushDb.getStats(campaign.id)
    expect(stats).toMatchObject({ failed: 1, pending: 0, inFlight: 0, errors: { LEASE_EXPIRED: 1 } })
  })

  it('refuses to approve a campaign whose audience has gone entirely dead', async () => {
    // Approval needs a queue: reaching `sending` requires claiming a row, and
    // finishDrainedCampaigns only closes campaigns already `sending`. Approved with nothing
    // queued, a campaign sits in `scheduled` for good — never sent, only cancellable by hand.
    const campaign = await pushDb.createCampaign(newCampaign('all-tokens-dead'))
    await pushDb.replaceAudience(campaign.id, [{ userId: 'user-a', token: 'token-a', platform: 'android' }])
    await pushDb.setStatus(campaign.id, ['draft'], 'pending_approval')

    // The window submit's own check cannot cover: the audience may be replaced while the
    // campaign waits for an approver, and suppression is applied at upload time.
    await pushDb.markTokensDead([{ token: 'token-a', errorCode: 'UNREGISTERED' }])
    const report = await pushDb.replaceAudience(campaign.id, [{ userId: 'user-a', token: 'token-a', platform: 'android' }])
    expect(report).toMatchObject({ valid: 0, suppressed: 1 })

    expect(await pushDb.approveCampaign(campaign.id, APPROVER)).toBeNull()
    expect((await pushDb.getCampaign(campaign.id))?.status).toBe('pending_approval')
  })

  it('cancels what is still queued and leaves what already went out alone', async () => {
    const campaign = await pushDb.createCampaign(newCampaign('cancel-me'))
    await pushDb.replaceAudience(campaign.id, [
      { userId: 'sent-already', token: 'token-1', platform: 'android' },
      { userId: 'still-queued', token: 'token-2', platform: 'android' }
    ])
    await pushDb.setStatus(campaign.id, ['draft'], 'pending_approval')
    await pushDb.approveCampaign(campaign.id, APPROVER)
    await pushDb.claimDeliveries(1)
    await pushDb.recordOutcomes([{ campaignId: campaign.id, userId: 'sent-already', state: 'sent' }])

    const cancelled = await pushDb.cancelCampaign(campaign.id)
    expect(cancelled?.campaign.status).toBe('cancelled')
    expect(cancelled?.cancelledDeliveries).toBe(1)

    const stats = await pushDb.getStats(campaign.id)
    expect(stats).toMatchObject({ sent: 1, cancelled: 1, pending: 0, inFlight: 0 })
    expect(await pushDb.claimDeliveries(10)).toHaveLength(0)
  })

  // The campaign's image reaches the dispatcher through the claim's COALESCE, so reading it
  // before the place would mean any campaign with fallback art never resolves a thumbnail.
  it('prefers the destination thumbnail over the campaign image, and falls back when there is none', async () => {
    placeImage = 'https://peer-ec1.decentraland.org/content/contents/bafyplace'
    const campaign = await pushDb.createCampaign({
      campaignKey: 'd3-comeback',
      title: 'Title',
      body: 'Body',
      deepLink: 'decentraland://places',
      imageUrl: 'https://example.com/campaign-art.png',
      ttlSeconds: 86400,
      scheduledAt: null,
      isRecurring: true,
      triggerKey: 'd3',
      destinationKind: 'scene',
      createdBy: CREATOR
    })
    await pushDb.setStatus(campaign.id, ['draft'], 'pending_approval')
    await pushDb.approveCampaign(campaign.id, APPROVER)
    await pushDb.mergeAudience(campaign.id, [
      {
        userId: 'played',
        triggerKey: 'd3',
        destinationKind: 'scene',
        token: 'token-played',
        platform: 'android',
        deepLink: 'decentraland://open?position=1,1',
        placeId: 'c2f9b1a4-7e55-4f0d-9a3c-1b8e6d204f71',
        sendAt: null
      }
    ])

    await (await makeDispatcher()).tick()
    expect(sent[0].imageUrl).toBe('https://peer-ec1.decentraland.org/content/contents/bafyplace')

    // A place the catalogue has no image for leaves the campaign's art in place.
    placeImage = null
    await pg.query(`UPDATE push_deliveries SET state = 'pending', claimed_at = NULL`)
    sent = []
    await (await makeDispatcher()).tick()
    expect(sent[0].imageUrl).toBe('https://example.com/campaign-art.png')
  })

  async function approvedCampaign(key: string, audience: AudienceEntry[]) {
    const campaign = await pushDb.createCampaign({
      campaignKey: key,
      title: 'Title',
      body: 'Body',
      deepLink: 'decentraland://open?position=0,0',
      imageUrl: null,
      ttlSeconds: 86400,
      scheduledAt: null,
      isRecurring: false,
      triggerKey: null,
      destinationKind: null,
      createdBy: CREATOR
    })
    await pushDb.replaceAudience(campaign.id, audience)
    await pushDb.setStatus(campaign.id, ['draft'], 'pending_approval')
    await pushDb.approveCampaign(campaign.id, APPROVER)
    return campaign
  }

  it('sends an approved campaign and closes it out', async () => {
    const campaign = await approvedCampaign('happy-path', [
      { userId: 'user-a', token: 'token-a', platform: 'android' },
      { userId: 'user-b', token: 'token-b', platform: 'android' }
    ])
    const dispatcher = await makeDispatcher()

    const result = await dispatcher.tick()

    expect(result).toMatchObject({ claimed: 2, sent: 2, failed: 0, retrying: 0, drainedCampaigns: 1 })
    expect((await pushDb.getCampaign(campaign.id))?.status).toBe('sent')

    // Each delivery carries its own push_id, and the deep link is attributed.
    expect(new Set(sent.map((m) => m.pushId)).size).toBe(2)
    expect(sent[0].deepLink).toContain('push_campaign_id=happy-path')
    expect(sent[0].deepLink).toContain(`push_id=${sent[0].pushId}`)
    expect(sent[0].ttlSeconds).toBe(86400)
  })

  it('routes each delivery to the transport its platform needs', async () => {
    const campaign = await approvedCampaign('two-platforms', [
      { userId: 'android-user', token: 'token-android', platform: 'android' },
      { userId: 'ios-user', token: 'a'.repeat(64), platform: 'ios' }
    ])
    const dispatcher = await makeDispatcher()

    const result = await dispatcher.tick()

    expect(result).toMatchObject({ claimed: 2, sent: 2, failed: 0, drainedCampaigns: 1 })
    expect(sent.map((m) => m.token)).toEqual(['token-android'])
    expect(sentIos.map((m) => m.token)).toEqual(['a'.repeat(64)])
    expect((await pushDb.getCampaign(campaign.id))?.status).toBe('sent')
  })

  it('retries a transient failure and gives up on a permanent one', async () => {
    const campaign = await approvedCampaign('mixed-fates', [
      { userId: 'flaky', token: 'token-flaky', platform: 'android' },
      { userId: 'gone', token: 'token-gone', platform: 'android' }
    ])
    const dispatcher = await makeDispatcher()

    respond = (message) =>
      message.token === 'token-gone'
        ? { status: 'error', errorCode: 'UNREGISTERED', retryable: false, tokenIsDead: true }
        : { status: 'error', errorCode: 'UNAVAILABLE', retryable: true, tokenIsDead: false }

    const first = await dispatcher.tick()
    expect(first).toMatchObject({ claimed: 2, sent: 0, failed: 1, retrying: 1 })
    // The campaign is not finished while something is still queued for another attempt.
    expect(first.drainedCampaigns).toBe(0)
    expect((await pushDb.getCampaign(campaign.id))?.status).toBe('sending')

    // The uninstalled device is struck off so the next audience never pays for it again.
    const dead = await pg.query<{ token: string }>('SELECT token FROM push_dead_tokens')
    expect(dead.rows.map((r) => r.token)).toEqual(['token-gone'])

    // Second pass: the retryable one is claimable again, and now it works.
    respond = () => ({ status: 'sent', providerMsgId: 'projects/test/messages/2' })
    const second = await dispatcher.tick()
    expect(second).toMatchObject({ claimed: 1, sent: 1, drainedCampaigns: 1 })
    // Both went out on the first pass, in claim order, which within one campaign is whatever
    // order the heap returns; only the retry on the second pass has a fixed position.
    const tokens = sent.map((m) => m.token)
    expect(tokens.slice(0, 2).sort()).toEqual(['token-flaky', 'token-gone'])
    expect(tokens.slice(2)).toEqual(['token-flaky'])

    const stats = await pushDb.getStats(campaign.id)
    expect(stats).toMatchObject({ sent: 1, failed: 1, pending: 0, inFlight: 0 })
  })

  it('stops retrying a delivery that never lands', async () => {
    const campaign = await approvedCampaign('doomed', [{ userId: 'user-a', token: 'token-a', platform: 'android' }])
    const dispatcher = await makeDispatcher()
    respond = () => ({ status: 'error', errorCode: 'UNAVAILABLE', retryable: true, tokenIsDead: false })

    // MAX_ATTEMPTS is 3: two retries, then it is written off rather than circulating forever.
    await dispatcher.tick()
    await dispatcher.tick()
    const third = await dispatcher.tick()

    expect(sent).toHaveLength(3)
    expect(third).toMatchObject({ failed: 1, retrying: 0, drainedCampaigns: 1 })
    expect(await pushDb.claimDeliveries(10)).toHaveLength(0)
    expect((await pushDb.getStats(campaign.id)).errors).toEqual({ UNAVAILABLE: 1 })
  })

  it('sends nothing for a cancelled campaign', async () => {
    const campaign = await approvedCampaign('cancelled', [{ userId: 'user-a', token: 'token-a', platform: 'android' }])
    await pushDb.cancelCampaign(campaign.id)
    const dispatcher = await makeDispatcher()

    expect(await dispatcher.tick()).toMatchObject({ claimed: 0, sent: 0 })
    expect(sent).toHaveLength(0)
  })

  // The per-campaign stats only ever grow for a recurring campaign, so "what went out this
  // week" needs the send log cut by day.
  describe('sends per day', () => {
    // The expected labels come from the same clock that stamps the rows. Deriving them in Node
    // would fail on a run that crosses UTC midnight between the insert and the assertion.
    async function utcDay(daysAgo: number): Promise<string> {
      const result = await pg.query<{ day: string }>(
        `SELECT to_char((now() AT TIME ZONE 'UTC') - make_interval(days => ${daysAgo}), 'YYYY-MM-DD') AS day`
      )
      return result.rows[0].day
    }

    async function sentCampaign(key: string, userIds: string[]) {
      const campaign = await approvedCampaign(
        key,
        userIds.map((userId) => ({ userId, token: `token-${userId}`, platform: 'android' as const }))
      )
      const claimed = await pushDb.claimDeliveries(10)
      await pushDb.recordOutcomes(claimed.map((d) => ({ ...d, state: 'sent' as const })))
      return campaign
    }

    it('counts sends per campaign per UTC day, and only inside the window asked for', async () => {
      const campaign = await sentCampaign('daily-a', ['user-a', 'user-b', 'user-c'])
      // A write-off has no day of its own and is not a send.
      await pg.query(
        `UPDATE push_deliveries SET state = 'failed', sent_at = NULL WHERE campaign_id = '${campaign.id}' AND user_id = 'user-c'`
      )
      // One send from before the window: it is not this week's news.
      await pg.query(
        `UPDATE push_deliveries SET sent_at = sent_at - interval '10 days' WHERE campaign_id = '${campaign.id}' AND user_id = 'user-b'`
      )

      expect(await pushDb.dailySends(7)).toEqual([{ day: await utcDay(0), campaignKey: 'daily-a', sent: 1 }])
      expect(await pushDb.dailySends(30)).toEqual([
        { day: await utcDay(0), campaignKey: 'daily-a', sent: 1 },
        { day: await utcDay(10), campaignKey: 'daily-a', sent: 1 }
      ])
    })

    // The labels are UTC days, so the window has to start at UTC midnight whatever zone the
    // session runs in. Compared as a naive timestamp it started at the session's midnight: west
    // of UTC that dropped the first hours of the oldest day, east of UTC it added hours of the
    // day before. pg-pool hands back the most recently released connection, so the SET lands on
    // the one the query runs on; if it ever did not, this would still pass, only proving less.
    it.each(['America/New_York', 'Asia/Tokyo'])('starts each day at UTC midnight in a %s session', async (zone) => {
      const campaign = await sentCampaign('daily-tz', ['just-after', 'just-before'])
      await pg.query(
        `UPDATE push_deliveries
         SET sent_at = (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '30 minutes') AT TIME ZONE 'UTC'
         WHERE campaign_id = '${campaign.id}' AND user_id = 'just-after'`
      )
      await pg.query(
        `UPDATE push_deliveries
         SET sent_at = (date_trunc('day', now() AT TIME ZONE 'UTC') - interval '30 minutes') AT TIME ZONE 'UTC'
         WHERE campaign_id = '${campaign.id}' AND user_id = 'just-before'`
      )

      await pg.query(`SET TIME ZONE '${zone}'`)
      try {
        expect(await pushDb.dailySends(1)).toEqual([{ day: await utcDay(0), campaignKey: 'daily-tz', sent: 1 }])
        expect(await pushDb.dailySends(2)).toEqual([
          { day: await utcDay(0), campaignKey: 'daily-tz', sent: 1 },
          { day: await utcDay(1), campaignKey: 'daily-tz', sent: 1 }
        ])
      } finally {
        await pg.query('RESET TIME ZONE')
      }
    })
  })
})
