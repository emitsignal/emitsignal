import { Email } from '#/lib/email';
import { logger } from '#/lib/logger';
import { observeQueueDepth } from '#/lib/metrics';
import {
    createEmailWorker,
    createPurgeWorker,
    createPushWorker,
    createScheduleWorker,
    emailQueue,
    purgeQueue,
    pushQueue,
    scheduleQueue,
    scheduleRetentionSweep,
} from '#/lib/queue';
import { runWorkers } from '#/lib/run-workers';
import { FileStorageService } from '#/lib/storage';
import { environment } from '#/schema/environment';

Email.init(environment);
FileStorageService.init(environment);

runWorkers([createEmailWorker(), createPushWorker(), createScheduleWorker(), createPurgeWorker()]);

observeQueueDepth([emailQueue, pushQueue, scheduleQueue, purgeQueue]);

await scheduleRetentionSweep();

logger.info('📧 email, 🔔 push, ⏱️ schedule, 🗑️ purge workers started');
