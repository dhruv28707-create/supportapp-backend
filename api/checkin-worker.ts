import { QueueClient } from '@vercel/queue';
import { deliverDailyCheckin } from '../src/routes/dailyCheckin';

const queue = new QueueClient();
export default queue.handleNodeCallback(deliverDailyCheckin);
