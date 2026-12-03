import { createDotEnvConfigComponent } from '@well-known-components/env-config-provider'
import {
  createServerComponent,
  createStatusCheckComponent,
  instrumentHttpServerWithPromClientRegistry
} from '@well-known-components/http-server'
import { createLogComponent } from '@well-known-components/logger'
import { createMetricsComponent } from '@well-known-components/metrics'
import { createFetchComponent } from '@well-known-components/fetch-component'
import { createPgComponent } from '@well-known-components/pg-component'
import { AppComponents, GlobalContext } from './types'
import { metricDeclarations } from './metrics'
import { createDbComponent } from './adapters/db'
import { createSlackComponent } from './adapters/slack'
import { createSceneGroupsDbComponent } from './adapters/scene-groups-db'
import { createBansDbComponent } from './adapters/bans-db'
import { createTagsDbComponent } from './adapters/tags-db'
import { createPlacesDbComponent } from './adapters/places-db'
import { createPlaceGroupsDbComponent } from './adapters/place-groups-db'
import { createCacheComponent } from './adapters/cache'
import { createPlaceThumbnailsComponent } from './adapters/place-thumbnails'
import { createDestinationsApiComponent } from './adapters/destinations-api'
import { createAppVersionsDbComponent } from './adapters/app-versions-db'
import { createFeatureFlagsDbComponent } from './adapters/feature-flags-db'
import { createDeviceSupportDbComponent } from './adapters/device-support-db'
import { createCampaignsDbComponent } from './adapters/campaigns-db'
import { createPushDbComponent } from './adapters/push-db'
import { createFcmComponent } from './adapters/fcm'
import { createApnsComponent } from './adapters/apns'
import { createPushDispatcherComponent } from './adapters/push-dispatcher'
import { createSnowflakeComponent } from './adapters/snowflake'
import { createPushFeedComponent } from './adapters/push-feed'
import { createAppAttestComponent } from './adapters/app-attest'
import { createPlayIntegrityComponent } from './adapters/play-integrity'
import { createAttestationVerifierComponent } from './adapters/attestation-verifier'
import { createAttestationSessionComponent } from './adapters/attestation-session'
import { createThirdwebProxyComponent } from './adapters/thirdweb-proxy'
import { createRateLimiterComponent } from './adapters/rate-limiter'
import { createMagicComponent } from './adapters/magic'
import { createContentPolicyComponent } from './adapters/content-policy'
import { createTenjinDbComponent } from './adapters/tenjin-db'
import { createSegmentComponent } from './adapters/segment'
import { createTenjinApiComponent } from './adapters/tenjin-api'
import { createTenjinAlertsComponent } from './adapters/tenjin-alerts'
import { createTenjinSyncComponent } from './adapters/tenjin-sync'

// Initialize all the components of the app
export async function initComponents(): Promise<AppComponents> {
  const config = await createDotEnvConfigComponent({ path: ['.env.default', '.env'] })
  const metrics = await createMetricsComponent(metricDeclarations, { config })
  const logs = await createLogComponent({ metrics })
  const fetch = await createFetchComponent()
  const server = await createServerComponent<GlobalContext>({ config, logs }, {
    cors: {
      origin: '*',
      methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['*']
    }
  })
  const statusChecks = await createStatusCheckComponent({ server, config })

  const pg = await createPgComponent({ logs, config, metrics }, {
    migration: {
      databaseUrl: await getDbConnectionString({ config }),
      dir: __dirname + '/migrations',
      migrationsTable: 'pgmigrations',
      ignorePattern: '.*\\.map',
      direction: 'up'
    }
  })

  const db = await createDbComponent({ pg })
  const slack = await createSlackComponent({ config, fetch, logs })
  const sceneGroupsDb = await createSceneGroupsDbComponent({ pg })
  const bansDb = await createBansDbComponent({ pg })
  const tagsDb = await createTagsDbComponent({ pg })
  const placesDb = await createPlacesDbComponent({ pg })
  const placeGroupsDb = await createPlaceGroupsDbComponent({ pg })
  const cache = await createCacheComponent({ config })
  const destinationsApi = await createDestinationsApiComponent({ fetch, config, cache, logs })
  const placeThumbnails = await createPlaceThumbnailsComponent({ fetch, config, cache, logs })
  const appVersionsDb = await createAppVersionsDbComponent({ pg })
  const featureFlagsDb = await createFeatureFlagsDbComponent({ pg })
  const deviceSupportDb = await createDeviceSupportDbComponent({ pg, metrics, cache })
  const campaignsDb = await createCampaignsDbComponent({ pg })
  const pushDb = await createPushDbComponent({ pg })
  const fcm = await createFcmComponent({ config, logs })
  const apns = await createApnsComponent({ config, logs })
  const pushDispatcher = await createPushDispatcherComponent({
    config,
    logs,
    pushDb,
    fcm,
    apns,
    placeThumbnails
  })
  const snowflake = await createSnowflakeComponent({ config, fetch, logs })
  const pushFeed = await createPushFeedComponent({ config, logs, pushDb, snowflake })
  const appAttest = await createAppAttestComponent({ config })
  const playIntegrity = await createPlayIntegrityComponent({ config })
  const attestationVerifier = await createAttestationVerifierComponent({
    appAttest,
    playIntegrity,
    logs,
    metrics
  })
  const attestationSession = await createAttestationSessionComponent({ config })
  const thirdwebProxy = await createThirdwebProxyComponent({ config, fetch, logs, metrics })
  const rateLimiter = await createRateLimiterComponent({ metrics })
  const magic = await createMagicComponent({ config, fetch, logs })
  const contentPolicy = await createContentPolicyComponent({ fetch, config, logs, featureFlagsDb, placesDb })
  const tenjinDb = await createTenjinDbComponent({ pg })
  const tenjinSegment = createSegmentComponent(
    { fetch },
    {
      writeKey: (await config.getString('TENJIN_SEGMENT_WRITE_KEY')) || '',
      url: await config.getString('TENJIN_SEGMENT_URL')
    }
  )
  const tenjinApi = await createTenjinApiComponent({ config, fetch })
  const tenjinAlerts = await createTenjinAlertsComponent({ config, fetch, logs })
  const tenjinSync = await createTenjinSyncComponent({
    config,
    logs,
    metrics,
    tenjinDb,
    tenjinApi,
    tenjinSegment,
    tenjinAlerts
  })

  await instrumentHttpServerWithPromClientRegistry({ metrics, server, config, registry: metrics.registry! })

  return {
    config,
    logs,
    server,
    statusChecks,
    metrics,
    fetch,
    pg,
    db,
    slack,
    sceneGroupsDb,
    bansDb,
    tagsDb,
    placesDb,
    placeGroupsDb,
    cache,
    destinationsApi,
    placeThumbnails,
    appVersionsDb,
    featureFlagsDb,
    deviceSupportDb,
    campaignsDb,
    pushDb,
    fcm,
    apns,
    pushDispatcher,
    snowflake,
    pushFeed,
    appAttest,
    playIntegrity,
    attestationVerifier,
    attestationSession,
    thirdwebProxy,
    rateLimiter,
    magic,
    contentPolicy,
    tenjinDb,
    tenjinSegment,
    tenjinApi,
    tenjinAlerts,
    // After pg: its timer claims job runs, and start order is this object's key order.
    tenjinSync
  }
}

async function getDbConnectionString({ config }: Pick<AppComponents, 'config'>): Promise<string> {
  let databaseUrl: string | undefined = await config.getString('PG_COMPONENT_PSQL_CONNECTION_STRING')
  if (!databaseUrl) {
    const dbUser = await config.requireString('PG_COMPONENT_PSQL_USER')
    const dbDatabaseName = await config.requireString('PG_COMPONENT_PSQL_DATABASE')
    const dbPort = await config.requireString('PG_COMPONENT_PSQL_PORT')
    const dbHost = await config.requireString('PG_COMPONENT_PSQL_HOST')
    const dbPassword = await config.requireString('PG_COMPONENT_PSQL_PASSWORD')
    databaseUrl = `postgres://${dbUser}:${dbPassword}@${dbHost}:${dbPort}/${dbDatabaseName}`
  }
  return databaseUrl
}
