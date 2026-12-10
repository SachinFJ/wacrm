async function runManagedQueue(queueOrigin: string) {
  try {
    const origin = new URL(queueOrigin);
    const queueToken = process.env.CRM_QUEUE_TOKEN;
    if (origin.protocol !== 'https:' || origin.origin !== queueOrigin) {
      throw new Error('Set CRM_QUEUE_ORIGIN to the HTTPS origin of the RelayDesk website.');
    }
    if (!queueToken || !/^[a-f0-9]{64}$/.test(queueToken)) {
      throw new Error('Set CRM_QUEUE_TOKEN to a random 64-character hex token.');
    }
    const response = await fetch(new URL('/api/internal/queue', origin), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + queueToken },
      redirect: 'error',
      signal: AbortSignal.timeout(65_000),
    });
    if (!response.ok) throw new Error('RelayDesk returned HTTP ' + response.status + '.');
    const result = await response.json() as { processed: number };
    console.log(`RelayDesk queue processed ${result.processed} jobs.`);
  } catch (error) {
    console.error('RelayDesk queue failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

const queueOrigin = process.env.CRM_QUEUE_ORIGIN;
if (process.argv.includes('--queue-once') && queueOrigin) {
  void runManagedQueue(queueOrigin);
} else {
  void import('./index').catch(error => {
    console.error('RelayDesk failed to start:', error);
    process.exitCode = 1;
  });
}
