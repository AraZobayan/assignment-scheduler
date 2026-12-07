import { Worker } from 'bullmq'
import { queueName, connection } from './queue.js'

const worker = new Worker(queueName, async job => {
  if (job.name !== 'probe') throw new Error('Unknown development job')
  console.log('Probe processed:', job.id)
}, { connection })
worker.on('error', error => console.error(error.message))
worker.on('ready', () => console.log('Development worker ready'))
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => worker.close())
}
