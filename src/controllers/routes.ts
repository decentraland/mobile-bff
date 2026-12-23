import { Router } from "@well-known-components/http-server"
import type { IHttpServerComponent } from "@well-known-components/interfaces"
import type { IFetchComponent } from "@dcl/core-commons"
import { rejectCanonicalField, rejectIfSigner, wellKnownComponents as signedFetchMiddleware } from '@dcl/crypto-middleware'
import { GlobalContext } from "../types"
import { pingHandler } from "./handlers/ping-handler"
import { requestDeletionHandler } from "./handlers/request-deletion-handler"
import { getDeletionStatusHandler } from "./handlers/get-deletion-status-handler"
import { cancelDeletionHandler } from "./handlers/cancel-deletion-handler"

// Tags handlers (public)
import { getAllTagsHandler } from "./handlers/tags/get-all-tags-handler"

// Bans handlers (public)
import { getBansHandler } from "./handlers/bans/get-bans-handler"

// Bans handlers (backoffice)
import { getBansHandler as getBackofficeBansHandler } from "./handlers/backoffice/bans/get-bans-handler"
import { createBanHandler } from "./handlers/backoffice/bans/create-ban-handler"
import { deleteBanHandler } from "./handlers/backoffice/bans/delete-ban-handler"

// Tags handlers (backoffice)
import { createTagHandler } from "./handlers/backoffice/tags/create-tag-handler"
import { deleteTagHandler } from "./handlers/backoffice/tags/delete-tag-handler"

// Places handlers (public) - new places model
import { getPlacesHandler } from "./handlers/places-v2/get-places-handler"
import { getPlaceGroupsHandler } from "./handlers/places-v2/get-place-groups-handler"

// Destinations handler (public)
import { getDestinationsHandler } from "./handlers/destinations/get-destinations-handler"

// Events handler (public)
import { getEventsHandler } from "./handlers/events/get-events-handler"

// Places handlers (backoffice) - new places model
import { getBackofficePlacesHandler } from "./handlers/backoffice/places/get-places-handler"
import { createPlaceHandler } from "./handlers/backoffice/places/create-place-handler"
import { updatePlaceHandler } from "./handlers/backoffice/places/update-place-handler"
import { deletePlaceHandler } from "./handlers/backoffice/places/delete-place-handler"
import { setPlaceGroupHandler, removePlaceGroupHandler } from "./handlers/backoffice/places/set-place-group-handler"

// Test auth handlers (Apple review testing)
import { testAuthSendCodeHandler } from "./handlers/test-auth/send-code-handler"
import { testAuthVerifyCodeHandler } from "./handlers/test-auth/verify-code-handler"

// Place Groups handlers (backoffice)
import { getBackofficePlaceGroupsHandler } from "./handlers/backoffice/place-groups/get-place-groups-handler"
import { createPlaceGroupHandler } from "./handlers/backoffice/place-groups/create-place-group-handler"
import { updatePlaceGroupHandler } from "./handlers/backoffice/place-groups/update-place-group-handler"
import { deletePlaceGroupHandler } from "./handlers/backoffice/place-groups/delete-place-group-handler"

// App Versions handlers
import { getAppVersionsHandler, getAppVersionsByTrackHandler } from "./handlers/app-versions/get-app-versions-handler"
import { updateAppVersionsHandler } from "./handlers/backoffice/app-versions/update-app-versions-handler"
import { getBackofficeAppVersionsHandler } from "./handlers/backoffice/app-versions/get-app-versions-handler"

// Feature Flags handlers
import { getFeatureFlagsHandler } from "./handlers/feature-flags/get-feature-flags-handler"
import { getBackofficeFeatureFlagsHandler } from "./handlers/backoffice/feature-flags/get-feature-flags-handler"
import { createFeatureFlagHandler } from "./handlers/backoffice/feature-flags/create-feature-flag-handler"
import { updateFeatureFlagHandler } from "./handlers/backoffice/feature-flags/update-feature-flag-handler"
import { deleteFeatureFlagHandler } from "./handlers/backoffice/feature-flags/delete-feature-flag-handler"

// Device Support handlers (per-SoC support decision: exclude / below-minspec / keep)
import { getDeviceSupportHandler } from "./handlers/device-support/get-device-support-handler"
import { getBackofficeDeviceSupportHandler } from "./handlers/backoffice/device-support/get-device-support-handler"
import { upsertDeviceSupportHandler } from "./handlers/backoffice/device-support/upsert-device-support-handler"
import { bulkUpsertDeviceSupportHandler } from "./handlers/backoffice/device-support/bulk-upsert-device-support-handler"
import { deleteDeviceSupportHandler } from "./handlers/backoffice/device-support/delete-device-support-handler"

// Campaign handlers (ad campaign token -> target scene mapping)
import { getCampaignsHandler } from "./handlers/campaigns/get-campaigns-handler"
import { getBackofficeCampaignsHandler } from "./handlers/backoffice/campaigns/get-campaigns-handler"
import { createCampaignHandler } from "./handlers/backoffice/campaigns/create-campaign-handler"
import { updateCampaignHandler } from "./handlers/backoffice/campaigns/update-campaign-handler"
import { deleteCampaignHandler } from "./handlers/backoffice/campaigns/delete-campaign-handler"
import { getPushCampaignsHandler } from "./handlers/backoffice/push/get-push-campaigns-handler"
import { createPushCampaignHandler } from "./handlers/backoffice/push/create-push-campaign-handler"
import { updatePushCampaignHandler } from "./handlers/backoffice/push/update-push-campaign-handler"
import { uploadPushAudienceHandler } from "./handlers/backoffice/push/upload-audience-handler"
import { testSendPushCampaignHandler } from "./handlers/backoffice/push/test-send-handler"
import { submitPushCampaignHandler } from "./handlers/backoffice/push/submit-push-campaign-handler"
import { approvePushCampaignHandler } from "./handlers/backoffice/push/approve-push-campaign-handler"
import { cancelPushCampaignHandler } from "./handlers/backoffice/push/cancel-push-campaign-handler"
import { getPushStatsHandler } from "./handlers/backoffice/push/get-push-stats-handler"
import { syncPushFeedHandler } from "./handlers/backoffice/push/sync-feed-handler"
import { getPushDailySendsHandler } from "./handlers/backoffice/push/get-push-daily-sends-handler"

// Wallets (Thirdweb thin proxy)
// TODO: re-enable sign-message endpoint once the TTL and handshake flow are better defined.
// import { signMessageHandler } from "./handlers/wallets/sign-message-handler"
import { whoamiHandler } from "./handlers/wallets/whoami-handler"

// Attestation (App Attest / Play Integrity)
import { attestIosChallengeHandler } from "./handlers/attest/challenge-handler"
import { attestSessionHandler } from "./handlers/attest/session-handler"

// Tenjin attribution + spend → Segment → warehouse (godot-explorer#3403)
import { tenjinCallbackHandler } from "./handlers/tenjin/tenjin-callback-handler"
import { getTenjinStatusHandler } from "./handlers/backoffice/tenjin/get-tenjin-status-handler"
import { pullTenjinReportsHandler } from "./handlers/backoffice/tenjin/pull-tenjin-reports-handler"

// We return the entire router because it will be easier to test than a whole server
export async function setupRouter(globalContext: GlobalContext): Promise<Router<GlobalContext>> {
  const router = new Router<GlobalContext>()

  const { fetch } = globalContext.components

  // @dcl/crypto-middleware is typed against @dcl/core-commons, which models fetch with Node's
  // global (undici) types, while this repo's well-known-components packages model it with
  // node-fetch's. They are structurally different types for the same runtime objects, so
  // neither the fetch component going in nor the handler coming out is assignable. Both casts
  // are confined here rather than repeated at the 27 router call sites below.
  //
  // TODO: both casts go away once the well-known-components packages move onto global-fetch
  // typings. Until then they keep compiling if either interface changes shape, and the outbound
  // one also erases the `verification` the middleware adds -- handlers declare it themselves and
  // every one answers 401 when it is missing, so an unmounted route fails closed rather than open.
  const rejectSceneSigner = rejectIfSigner('decentraland-kernel-scene')
  const rejectCommsHandshake = rejectCanonicalField('intent', 'dcl:explorer:comms-handshake')
  const signedFetch = signedFetchMiddleware({
    fetcher: fetch as unknown as IFetchComponent,
    optional: true,
    // `canonicalMetadataKeys` is deliberately absent, which keeps the pre-6.0.0 folded payload
    // refused. Both signed-fetch consumers do still sign that payload -- godot-explorer
    // (lib/src/auth/wallet.rs) for /deletion, and mobile-hub (src/utils/fetch.ts) for
    // /backoffice/*. Neither breaks, because neither sends metadata containing uppercase:
    // godot-explorer signs "{}" for a bodyless request and all its calls here are bodyless, and
    // mobile-hub signs { origin: location.origin }, which the URL spec lowercases. With no
    // uppercase the trailing fold is a no-op and the two payloads are byte-identical. Pinned by
    // canonical-signer.spec.ts, which fails if that stops being true.
    //
    // Adding the option back would be the fix if a caller ever signs metadata containing uppercase
    // before it ships the new payload format.

    // Scenes sign with the *player's* identity, so a scene-originated request is genuinely
    // authentic and `verification.auth` is the visiting user. `signer` is the only thing marking it
    // as scene-issued, and nothing here read it. None of these endpoints are for scenes: /deletion
    // acts on the caller's own account, /backoffice/* is moderation gated on ALLOWED_USERS.
    //
    // Inert for real callers -- an absent `signer` passes and neither consumer sends one. Runs
    // before signature verification, so it applies to any payload format.
    // Also refuse the explorer's ambient comms-handshake intent (folding-safe): it is auto-signed on
    // every realm connect, and none of these routes mints a comms credential, so none should accept
    // it. Inert for real callers -- neither consumer sends an `intent`.
    metadataValidator: (metadata) => rejectSceneSigner(metadata) && rejectCommsHandshake(metadata),
    onError: (err: any) => ({
      error: err.message,
      message: 'This endpoint requires a signed fetch request. See ADR-44.'
    })
  }) as unknown as IHttpServerComponent.IRequestHandler<
    IHttpServerComponent.PathAwareContext<GlobalContext, string>
  >

  router.get("/ping", pingHandler)

  // Deletion account endpoints (all require signed fetch)
  router.post("/deletion", signedFetch, requestDeletionHandler)
  router.get("/deletion", signedFetch, getDeletionStatusHandler)
  router.delete("/deletion", signedFetch, cancelDeletionHandler)

  // ============== PUBLIC READ-ONLY ENDPOINTS ==============

  // Places API
  router.get("/places", getPlacesHandler)
  router.get("/place-groups", getPlaceGroupsHandler)

  // Destinations API (proxy with caching)
  router.get("/destinations", getDestinationsHandler)

  // Events API (proxy with caching)
  router.get("/events", getEventsHandler)

  // Tags and Bans
  router.get("/tags", getAllTagsHandler)
  router.get("/bans", getBansHandler)

  // App Versions (mobile clients use this to enforce minimum/recommended app versions).
  // The bare route is pinned to the frozen legacy track; fixed clients ask for a track.
  router.get("/app-versions", getAppVersionsHandler)
  router.get("/app-versions/:track", getAppVersionsByTrackHandler)

  // Feature Flags (runtime toggles consumed by the mobile clients, e.g. pulse / dual-channel)
  router.get("/feature-flags", getFeatureFlagsHandler)

  // Device Support (godot-explorer's device-support-modals): client sends the one SoC it
  // detected, server answers exclude/below-minspec/keep for that device — no list download.
  router.get("/device-support", getDeviceSupportHandler)

  // Campaigns (ad/referrer token -> target scene; resolved by the client on boot)
  router.get("/campaigns", getCampaignsHandler)

  // ============== TEST AUTH ENDPOINTS ==============
  // Used by Apple App Store reviewers to test login with a controlled OTP code.
  // Only active when TEST_AUTH_EMAIL is configured.
  router.post("/test-auth/send-code", testAuthSendCodeHandler)
  router.post("/test-auth/verify-code", testAuthVerifyCodeHandler)

  // ============== WALLETS / ATTESTATION ==============
  // TODO: re-enable sign-message endpoint once the TTL and handshake flow
  // for this flow are better defined.
  // Thirdweb sign-message thin proxy. Gated by an attestation session
  // token obtained from POST /attest/session.
  // router.post("/wallets/sign-message", signMessageHandler)

  // Decode-only: returns the JWT's exp/iat so clients can preflight whether
  // their session is still good. No attestation, no upstream call.
  router.get("/wallets/whoami", whoamiHandler)

  // iOS-only challenge endpoint: returns a stateless HMAC-signed blob the
  // client uses as input to App Attest. Android does not need a server
  // challenge — Play Integrity binds to the request body via requestHash.
  router.post("/attest/ios/challenge", attestIosChallengeHandler)

  // Verify the platform attestation and issue a session token. The token
  // is sent verbatim on subsequent /sign-message calls instead of running
  // attestation per request.
  router.post("/attest/session", attestSessionHandler)

  // ============== TENJIN S2S CALLBACKS ==============
  // Called by Tenjin's servers, one request per install, re-engagement or funnel event. The
  // path segment is a shared secret (TENJIN_CALLBACK_SECRET); without it configured the route
  // answers 404 like an unknown path. No signed fetch and no per-IP rate limit: every callback
  // comes from Tenjin's few servers, which would share a single bucket. Tenjin is given POST
  // (delivering a callback is a write) and fills the values into the query string either way, so
  // GET is accepted too and switching the method needs no deploy.
  router.get("/tenjin/callback/:secret", tenjinCallbackHandler)
  router.post("/tenjin/callback/:secret", tenjinCallbackHandler)

  // ============== BACKOFFICE ENDPOINTS ==============
  // require signed fetch + ALLOWED_USERS

  // Places management
  router.get("/backoffice/places", signedFetch, getBackofficePlacesHandler)
  router.post("/backoffice/places", signedFetch, createPlaceHandler)
  router.put("/backoffice/places/:id", signedFetch, updatePlaceHandler)
  router.delete("/backoffice/places/:id", signedFetch, deletePlaceHandler)
  router.post("/backoffice/places/:id/group", signedFetch, setPlaceGroupHandler)
  router.delete("/backoffice/places/:id/group", signedFetch, removePlaceGroupHandler)

  // Place Groups management
  router.get("/backoffice/place-groups", signedFetch, getBackofficePlaceGroupsHandler)
  router.post("/backoffice/place-groups", signedFetch, createPlaceGroupHandler)
  router.put("/backoffice/place-groups/:id", signedFetch, updatePlaceGroupHandler)
  router.delete("/backoffice/place-groups/:id", signedFetch, deletePlaceGroupHandler)

  // Bans management
  router.get("/backoffice/bans", signedFetch, getBackofficeBansHandler)
  router.post("/backoffice/bans", signedFetch, createBanHandler)
  router.delete("/backoffice/bans/:id", signedFetch, deleteBanHandler)

  // Tags management
  router.post("/backoffice/tags", signedFetch, createTagHandler)
  router.delete("/backoffice/tags/:id", signedFetch, deleteTagHandler)

  // App Versions management
  router.get("/backoffice/app-versions", signedFetch, getBackofficeAppVersionsHandler)
  router.put("/backoffice/app-versions", signedFetch, updateAppVersionsHandler)

  // Feature Flags management
  router.get("/backoffice/feature-flags", signedFetch, getBackofficeFeatureFlagsHandler)
  router.post("/backoffice/feature-flags", signedFetch, createFeatureFlagHandler)
  router.put("/backoffice/feature-flags/:name", signedFetch, updateFeatureFlagHandler)
  router.delete("/backoffice/feature-flags/:name", signedFetch, deleteFeatureFlagHandler)

  // Device Support management (per-SoC exclude/below-minspec decisions)
  router.get("/backoffice/device-support", signedFetch, getBackofficeDeviceSupportHandler)
  router.put("/backoffice/device-support", signedFetch, bulkUpsertDeviceSupportHandler)
  router.put("/backoffice/device-support/:soc", signedFetch, upsertDeviceSupportHandler)
  router.delete("/backoffice/device-support/:soc", signedFetch, deleteDeviceSupportHandler)

  // Campaigns management
  router.get("/backoffice/campaigns", signedFetch, getBackofficeCampaignsHandler)
  router.post("/backoffice/campaigns", signedFetch, createCampaignHandler)
  router.put("/backoffice/campaigns/:token", signedFetch, updateCampaignHandler)
  router.delete("/backoffice/campaigns/:token", signedFetch, deleteCampaignHandler)

  // Push notifications (godot-explorer#2585). Content is editable only while a campaign is a
  // draft, and approval has to come from someone other than the creator, so the ordering of
  // these routes mirrors the state machine: create -> audience -> submit -> approve.
  router.get("/backoffice/push/campaigns", signedFetch, getPushCampaignsHandler)
  router.post("/backoffice/push/campaigns", signedFetch, createPushCampaignHandler)
  router.put("/backoffice/push/campaigns/:id", signedFetch, updatePushCampaignHandler)
  router.post("/backoffice/push/campaigns/:id/audience", signedFetch, uploadPushAudienceHandler)
  // No approval required: asking two people to sign off on a preview means nobody previews.
  router.post("/backoffice/push/campaigns/:id/test", signedFetch, testSendPushCampaignHandler)
  router.post("/backoffice/push/campaigns/:id/submit", signedFetch, submitPushCampaignHandler)
  router.post("/backoffice/push/campaigns/:id/approve", signedFetch, approvePushCampaignHandler)
  // Kill switch: stops whatever is still queued. What already went out cannot be recalled.
  router.post("/backoffice/push/campaigns/:id/cancel", signedFetch, cancelPushCampaignHandler)
  router.get("/backoffice/push/campaigns/:id/stats", signedFetch, getPushStatsHandler)
  router.post("/backoffice/push/feed/sync", signedFetch, syncPushFeedHandler)
  router.get("/backoffice/push/stats/daily", signedFetch, getPushDailySendsHandler)

  // Tenjin pipeline: what is configured and arriving, and re-pulling a range of report days.
  router.get("/backoffice/tenjin/status", signedFetch, getTenjinStatusHandler)
  router.post("/backoffice/tenjin/reports/pull", signedFetch, pullTenjinReportsHandler)

  return router
}
