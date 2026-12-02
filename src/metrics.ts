import { IMetricsComponent } from '@well-known-components/interfaces'
import { validateMetricsDeclaration } from '@well-known-components/metrics'
import { getDefaultHttpMetrics } from '@well-known-components/http-server'
import { metricDeclarations as logsMetricsDeclarations } from '@well-known-components/logger'

export const metricDeclarations = {
  ...getDefaultHttpMetrics(),
  ...logsMetricsDeclarations,
  test_ping_counter: {
    help: 'Count calls to ping',
    type: IMetricsComponent.CounterType,
    labelNames: ['pathname']
  },
  // Attestation outcomes — one label tuple per verifier call. `ok` is the
  // happy path ("OK"), every failure carries its granular ATTESTATION_*
  // code so dashboards can spot a single code spiking instead of a flat
  // pass-rate drop.
  attestation_verify_total: {
    help: 'Total attestation verifications by platform and outcome code',
    type: IMetricsComponent.CounterType,
    labelNames: ['platform', 'code']
  },
  // Wall-clock time spent inside verifier.verify(). Includes the upstream
  // Play Integrity round-trip for android, ECDSA + CAS for ios. We bucket
  // aggressively at the low end because OK paths should be sub-100ms in
  // dev and a multi-second tail almost always means a flaky upstream.
  attestation_verify_duration_seconds: {
    help: 'Duration of attestation verification in seconds',
    type: IMetricsComponent.HistogramType,
    labelNames: ['platform', 'code'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
  },
  // Anonymous rate-limit hits. Each 429 produced by the rate-limiter
  // increments this so an unexpected spike (botnet, broken client) is
  // surfaced even without inspecting per-IP logs.
  rate_limit_blocked_total: {
    help: 'Requests rejected by the in-memory rate limiter',
    type: IMetricsComponent.CounterType,
    labelNames: ['rule']
  },
  // Thirdweb upstream outcomes — separated from the attestation gate so we
  // can tell "upstream is degraded" apart from "clients are failing
  // attestation". Status is bucketed to its first digit to keep cardinality
  // bounded (2xx/4xx/5xx).
  thirdweb_proxy_requests_total: {
    help: 'Calls forwarded to the Thirdweb sign-message endpoint',
    type: IMetricsComponent.CounterType,
    labelNames: ['status_class']
  },
  // `found=false` is the only server-side signal that a client sent a SoC identifier this table
  // has no opinion on -- which silently resolves to 'keep' either way, so without this a format
  // mismatch (missing space, unstripped vendor prefix, an unseen chip) is invisible in production.
  device_support_lookup_total: {
    help: 'GET /device-support lookups by whether the queried SoC had a row',
    type: IMetricsComponent.CounterType,
    labelNames: ['found']
  },
  // Tenjin S2S callbacks by kind and what happened to them. `unauthorized` climbing means
  // someone is probing the route or a callback still carries a rotated secret; `invalid` means
  // Tenjin changed the template; `error` means the buffer insert failed and Tenjin is retrying.
  tenjin_callbacks_total: {
    help: 'Tenjin S2S callbacks by kind and result (stored, duplicate, suppressed, invalid, unauthorized, error)',
    type: IMetricsComponent.CounterType,
    labelNames: ['kind', 'result']
  },
  // Buffered callbacks sent to (or refused by) the warehouse's generic events API.
  tenjin_flush_rows_total: {
    help: 'Tenjin callback rows flushed to the warehouse, by result',
    type: IMetricsComponent.CounterType,
    labelNames: ['result']
  },
  // A buffer that only grows, or whose oldest row only ages, is a sink that stopped draining.
  tenjin_buffer_unflushed_rows: {
    help: 'Tenjin callbacks waiting to be flushed to the warehouse',
    type: IMetricsComponent.GaugeType,
    labelNames: []
  },
  tenjin_buffer_oldest_unflushed_seconds: {
    help: 'Age of the oldest Tenjin callback not yet flushed to the warehouse',
    type: IMetricsComponent.GaugeType,
    labelNames: []
  },
  tenjin_report_pulls_total: {
    help: 'Tenjin Reporting API pulls by report and result',
    type: IMetricsComponent.CounterType,
    labelNames: ['report', 'result']
  },
  tenjin_report_rows_total: {
    help: 'Rows read from the Tenjin Reporting API, by report',
    type: IMetricsComponent.CounterType,
    labelNames: ['report']
  }
}

// type assertions
validateMetricsDeclaration(metricDeclarations)
