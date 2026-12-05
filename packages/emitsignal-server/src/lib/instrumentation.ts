import type { Sampler, SamplingResult } from '@opentelemetry/sdk-trace-node';

import { metrics } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import {
    BatchSpanProcessor,
    NodeTracerProvider,
    ParentBasedSampler,
    SamplingDecision,
    TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace-node';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import * as Sentry from '@sentry/bun';

import { observeProcessRuntime } from '#/lib/metrics';
import { environment } from '#/schema/environment';
import { isUnobservedPath, resolveServiceName } from '#/utils/observability';

import pkg from '../../package.json';

const ratioSampler = new TraceIdRatioBasedSampler(environment.OTEL_TRACES_SAMPLE_RATE);

const unobservedPathSampler: Sampler = {
    shouldSample(context, traceId, _spanName, _spanKind, attributes): SamplingResult {
        const path = attributes['url.path'];

        if (typeof path === 'string' && isUnobservedPath(path)) {
            return { decision: SamplingDecision.NOT_RECORD };
        }

        return ratioSampler.shouldSample(context, traceId);
    },
    toString: () => 'ObservabilitySampler',
};

const NOISY_SENTRY_INTEGRATIONS = new Set(['Postgres', 'PostgresJs', 'Prisma']);

if (environment.SENTRY_ENABLED && environment.SENTRY_DSN) {
    Sentry.init({
        dsn: environment.SENTRY_DSN,
        environment: Bun.env.NODE_ENV ?? 'development',
        integrations: (defaults) =>
            defaults.filter((integration) => !NOISY_SENTRY_INTEGRATIONS.has(integration.name)),
        skipOpenTelemetrySetup: true,
        tracesSampleRate: 1.0,
    });
}

const METRICS_EXPORT_INTERVAL_MS = 30_000;

let tracerProvider: NodeTracerProvider | undefined;

let meterProvider: MeterProvider | undefined;

if (environment.OTEL_ENABLED) {
    const otlpEndpoint = Bun.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4318';

    const resource = resourceFromAttributes({
        [ATTR_SERVICE_NAME]: resolveServiceName(Bun.argv, {
            serviceName: environment.OTEL_SERVICE_NAME,
            workerServiceName: environment.OTEL_WORKER_SERVICE_NAME,
        }),
        [ATTR_SERVICE_VERSION]: pkg.version,
        'deployment.environment': Bun.env.NODE_ENV ?? 'development',
    });

    meterProvider = new MeterProvider({
        readers: [
            new PeriodicExportingMetricReader({
                exporter: new OTLPMetricExporter({ url: `${otlpEndpoint}/v1/metrics` }),
                exportIntervalMillis: METRICS_EXPORT_INTERVAL_MS,
            }),
        ],
        resource,
    });

    metrics.setGlobalMeterProvider(meterProvider);

    observeProcessRuntime();

    tracerProvider = new NodeTracerProvider({
        resource,
        sampler: new ParentBasedSampler({ root: unobservedPathSampler }),
        spanProcessors: [
            new BatchSpanProcessor(
                new OTLPTraceExporter({
                    url: `${otlpEndpoint}/v1/traces`,
                }),
            ),
        ],
    });

    tracerProvider.register();
}

// Without this the batched spans and the last metrics interval die with the
// process on every deploy.
export async function shutdownTelemetry(): Promise<void> {
    await Promise.all([tracerProvider?.shutdown(), meterProvider?.shutdown()]);
}
