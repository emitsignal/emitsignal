import type { Meter } from '@opentelemetry/api';
import type { Queue } from 'bullmq';

import { metrics } from '@opentelemetry/api';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const METER_NAME = 'emitsignal';

const NANOSECONDS_PER_MILLISECOND = 1_000_000;
const MICROSECONDS_PER_SECOND = 1_000_000;

const QUEUE_JOB_STATES = ['waiting', 'active', 'delayed', 'failed', 'paused'] as const;

export type EmailOutcome = 'failed' | 'sent';

export type MessageSource = 'api' | 'webhook';

export type SseStreamKind = 'topics' | 'webhooks';

// The metrics API has no proxy meter: an instrument created before the
// provider is registered stays a no-op forever, so create them on first use.
function lazy<TInstrument>(create: (meter: Meter) => TInstrument): () => TInstrument {
    let instrument: TInstrument | undefined;

    return () => {
        instrument ??= create(metrics.getMeter(METER_NAME));

        return instrument;
    };
}

const messagesPublished = lazy((meter) =>
    meter.createCounter('emitsignal.messages.published', {
        description: 'Messages accepted for delivery',
    }),
);

const sseConnections = lazy((meter) =>
    meter.createUpDownCounter('emitsignal.sse.connections', {
        description: 'Open server-sent event streams',
    }),
);

const pushTokensSent = lazy((meter) =>
    meter.createCounter('emitsignal.push.tokens.sent', {
        description: 'Push tokens included in batches sent to Expo',
    }),
);

const pushTokensRejected = lazy((meter) =>
    meter.createCounter('emitsignal.push.tokens.rejected', {
        description: 'Push tokens Expo rejected, by reason',
    }),
);

const webhooksReceived = lazy((meter) =>
    meter.createCounter('emitsignal.webhooks.received', {
        description: 'Inbound webhook deliveries, by outcome',
    }),
);

const rateLimitRejections = lazy((meter) =>
    meter.createCounter('emitsignal.rate_limit.rejected', {
        description: 'Requests rejected by a rate limiter',
    }),
);

const emails = lazy((meter) =>
    meter.createCounter('emitsignal.emails', {
        description: 'Email jobs, by outcome',
    }),
);

export function observeProcessRuntime(meter: Meter = metrics.getMeter(METER_NAME)): void {
    const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });

    eventLoopDelay.enable();

    meter
        .createObservableGauge('process.memory.usage', {
            description: 'Process memory, by type',
            unit: 'By',
        })
        .addCallback((result) => {
            const usage = process.memoryUsage();

            result.observe(usage.rss, { type: 'rss' });
            result.observe(usage.heapUsed, { type: 'heap_used' });
            result.observe(usage.heapTotal, { type: 'heap_total' });
        });

    meter
        .createObservableCounter('process.cpu.time', {
            description: 'CPU time spent by the process',
            unit: 's',
        })
        .addCallback((result) => {
            const usage = process.cpuUsage();

            result.observe(usage.user / MICROSECONDS_PER_SECOND, { mode: 'user' });
            result.observe(usage.system / MICROSECONDS_PER_SECOND, { mode: 'system' });
        });

    meter
        .createObservableGauge('process.event_loop.delay', {
            description: 'Event loop delay since the previous collection',
            unit: 'ms',
        })
        .addCallback((result) => {
            result.observe(eventLoopDelay.percentile(50) / NANOSECONDS_PER_MILLISECOND, {
                percentile: 'p50',
            });
            result.observe(eventLoopDelay.percentile(99) / NANOSECONDS_PER_MILLISECOND, {
                percentile: 'p99',
            });
            result.observe(eventLoopDelay.max / NANOSECONDS_PER_MILLISECOND, {
                percentile: 'max',
            });

            eventLoopDelay.reset();
        });
}

export function observeQueueDepth(
    queues: Pick<Queue, 'getJobCounts' | 'name'>[],
    meter: Meter = metrics.getMeter(METER_NAME),
): void {
    meter
        .createObservableGauge('emitsignal.queue.jobs', {
            description: 'BullMQ jobs by queue and state',
        })
        .addCallback(async (result) => {
            await Promise.all(
                queues.map(async (queue) => {
                    const counts = await queue.getJobCounts(...QUEUE_JOB_STATES);

                    for (const state of QUEUE_JOB_STATES) {
                        result.observe(counts[state] ?? 0, { queue: queue.name, state });
                    }
                }),
            );
        });
}

export function recordEmail(outcome: EmailOutcome): void {
    emails().add(1, { outcome });
}

export function recordMessagePublished(attributes: {
    priority: number;
    scheduled: boolean;
    source: MessageSource;
}): void {
    messagesPublished().add(1, {
        priority: attributes.priority,
        scheduled: attributes.scheduled,
        source: attributes.source,
    });
}

export function recordPushBatch(sent: number, rejectionReasons: (string | undefined)[]): void {
    pushTokensSent().add(sent);

    for (const reason of rejectionReasons) {
        pushTokensRejected().add(1, { reason: reason ?? 'unknown' });
    }
}

export function recordRateLimitRejection(limiter: string): void {
    rateLimitRejections().add(1, { limiter });
}

export function recordWebhookReceived(status: number): void {
    webhooksReceived().add(1, { outcome: webhookOutcome(status) });
}

export function trackSseConnection(kind: SseStreamKind): () => void {
    sseConnections().add(1, { kind });

    let released = false;

    return () => {
        if (released) {
            return;
        }

        released = true;

        sseConnections().add(-1, { kind });
    };
}

export function webhookOutcome(status: number): string {
    if (status >= 200 && status < 300) {
        return 'accepted';
    }

    const outcomes: Record<number, string> = {
        400: 'invalid_json',
        401: 'invalid_signature',
        403: 'forbidden',
        404: 'not_found',
        413: 'payload_too_large',
        429: 'rate_limited',
        503: 'paused',
    };

    return outcomes[status] ?? 'error';
}
