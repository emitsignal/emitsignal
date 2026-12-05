import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { Elysia } from 'elysia';

import { errorResponsePlugin } from '#/http/plugins/error-response-plugin';
import { loggerPlugin } from '#/http/plugins/logger-plugin';
import { logger } from '#/lib/logger';

const app = new Elysia()
    .use(loggerPlugin)
    .use(errorResponsePlugin)
    .get('/ok', () => 'ok')
    .get('/missing-resource', ({ status }) => status(404, { error: 'not_found' }))
    .get('/broken', ({ status }) => status(503, { error: 'unavailable' }));

async function request(path: string): Promise<void> {
    await app.handle(new Request(`http://localhost${path}`));
    // onAfterResponse fires after handle() resolves.
    await Bun.sleep(10);
}

describe('loggerPlugin access log', () => {
    const spies = {
        error: spyOn(logger, 'error'),
        info: spyOn(logger, 'info'),
        warn: spyOn(logger, 'warn'),
    };

    beforeEach(() => {
        for (const spy of Object.values(spies)) {
            spy.mockClear();
            spy.mockImplementation(() => undefined);
        }
    });

    afterAll(() => {
        for (const spy of Object.values(spies)) {
            spy.mockRestore();
        }
    });

    it('logs successful responses at info', async () => {
        await request('/ok');

        expect(spies.info).toHaveBeenCalledTimes(1);
        expect(String(spies.info.mock.calls[0]?.[0])).toStartWith('GET /ok 200');
    });

    it('does not log requests that match no route', async () => {
        for (const probe of ['/.env', '/.git/HEAD', '/wp-admin/admin-ajax.php']) {
            await request(probe);
        }

        expect(spies.info).not.toHaveBeenCalled();
        expect(spies.warn).not.toHaveBeenCalled();
        expect(spies.error).not.toHaveBeenCalled();
    });

    it('logs a client error from a matched route at warn', async () => {
        await request('/missing-resource');

        expect(spies.error).not.toHaveBeenCalled();
        expect(spies.warn).toHaveBeenCalledTimes(1);
        expect(String(spies.warn.mock.calls[0]?.[0])).toStartWith('GET /missing-resource 404');
    });

    it('logs server errors at error', async () => {
        await request('/broken');

        expect(spies.error).toHaveBeenCalledTimes(1);
        expect(String(spies.error.mock.calls[0]?.[0])).toStartWith('GET /broken 503');
    });
});
