import type { DataPoint } from '@opentelemetry/sdk-metrics';

import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { describe, expect, it } from 'bun:test';

import { observeProcessRuntime, observeQueueDepth, webhookOutcome } from '#/lib/metrics';

class TestReader extends MetricReader {
    protected async onForceFlush(): Promise<void> {}

    protected async onShutdown(): Promise<void> {}
}

async function collectPoints(reader: TestReader, metricName: string): Promise<DataPoint<number>[]> {
    const { resourceMetrics } = await reader.collect();

    const metric = resourceMetrics.scopeMetrics
        .flatMap((scope) => scope.metrics)
        .find((candidate) => candidate.descriptor.name === metricName);

    return (metric?.dataPoints ?? []) as DataPoint<number>[];
}

function createTestMeter() {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });

    return { meter: provider.getMeter('test'), reader };
}

describe('webhookOutcome', () => {
    it('maps the receiver statuses to outcomes', () => {
        expect(webhookOutcome(200)).toBe('accepted');
        expect(webhookOutcome(401)).toBe('invalid_signature');
        expect(webhookOutcome(404)).toBe('not_found');
        expect(webhookOutcome(429)).toBe('rate_limited');
        expect(webhookOutcome(503)).toBe('paused');
    });

    it('falls back to error for statuses the receiver does not send', () => {
        expect(webhookOutcome(500)).toBe('error');
    });
});

describe('observeQueueDepth', () => {
    it('reports every job state of every queue', async () => {
        const { meter, reader } = createTestMeter();

        observeQueueDepth(
            [
                {
                    getJobCounts: async () => ({
                        active: 1,
                        delayed: 0,
                        failed: 2,
                        paused: 0,
                        waiting: 7,
                    }),
                    name: 'push',
                },
                {
                    getJobCounts: async () => ({
                        active: 0,
                        delayed: 3,
                        failed: 0,
                        paused: 0,
                        waiting: 0,
                    }),
                    name: 'schedule',
                },
            ],
            meter,
        );

        const points = await collectPoints(reader, 'emitsignal.queue.jobs');

        const value = (queue: string, state: string) =>
            points.find(
                (point) => point.attributes.queue === queue && point.attributes.state === state,
            )?.value;

        expect(points).toHaveLength(10);
        expect(value('push', 'waiting')).toBe(7);
        expect(value('push', 'failed')).toBe(2);
        expect(value('schedule', 'delayed')).toBe(3);
    });
});

describe('observeProcessRuntime', () => {
    it('reports memory, CPU time and event loop delay', async () => {
        const { meter, reader } = createTestMeter();

        observeProcessRuntime(meter);

        const memory = await collectPoints(reader, 'process.memory.usage');
        const cpu = await collectPoints(reader, 'process.cpu.time');
        const eventLoop = await collectPoints(reader, 'process.event_loop.delay');

        expect(memory.find((point) => point.attributes.type === 'rss')?.value).toBeGreaterThan(0);
        expect(cpu.map((point) => point.attributes.mode).sort()).toEqual(['system', 'user']);
        expect(eventLoop.map((point) => point.attributes.percentile).sort()).toEqual([
            'max',
            'p50',
            'p99',
        ]);
    });
});
