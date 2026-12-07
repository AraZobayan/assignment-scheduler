import { Queue } from 'bullmq'
import { queueName, connection } from './queue.js'

const queue = new Queue(queueName, { connection: { ...connection, enableOfflineQueue: false } })
try {
  await queue.waitUntilReady()
  const job = await queue.add('probe', {}, { removeOnComplete: true })
  console.log('Probe queued:', job.id)
} finally {
  await queue.close()
}
