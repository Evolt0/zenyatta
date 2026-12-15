interface DailyTask {
  enabled: boolean;
  time: string;
  lastRun: number;
}

interface DailyJob<Task> {
  zone: string;
  task(): Task;
  heartbeat(): void;
  canSchedule?(task: Task): boolean;
  run(task: Task, signal: AbortSignal): Promise<void>;
}

function clock(zone: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
}

function localTime(format: Intl.DateTimeFormat, at: number) {
  const parts = format.formatToParts(at);
  const get = (type: string) => parts.find((part) => part.type === type)!.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

export function localDay(zone: string, at = Date.now()) {
  return localTime(clock(zone), at).date;
}

// One scheduler per job. The persisted completion timestamp, not the timer or
// an in-memory flag, determines whether today's automatic run has happened.
export class DailyScheduler<Task extends DailyTask> {
  private readonly job: DailyJob<Task>;
  private readonly clock: Intl.DateTimeFormat;
  private readonly timer: NodeJS.Timeout;
  private current?: { abort: AbortController; done: Promise<void> };
  private closed = false;

  constructor(job: DailyJob<Task>) {
    this.job = job;
    this.clock = clock(job.zone);
    this.timer = setInterval(() => this.wake(), 20_000);
  }

  start() {
    this.wake();
  }

  wake() {
    if (this.closed) return;
    this.job.heartbeat();
    if (this.current) return;
    const task = this.job.task();
    if (!task.enabled || this.job.canSchedule?.(task) === false) return;
    const now = localTime(this.clock, Date.now());
    if (now.time < task.time || (task.lastRun && localTime(this.clock, task.lastRun).date === now.date)) return;
    void this.launch(task);
  }

  runNow() {
    if (this.closed || this.current) return;
    this.job.heartbeat();
    void this.launch(this.job.task());
  }

  running() {
    return !!this.current;
  }

  stop() {
    this.current?.abort.abort();
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.stop();
    await this.current?.done;
  }

  private async launch(task: Task) {
    const abort = new AbortController();
    const { promise: done, resolve } = Promise.withResolvers<void>();
    // Reserve the slot before invoking the job, through cancellation and final recording.
    this.current = { abort, done };
    try {
      await this.job.run(task, abort.signal);
    } finally {
      this.current = undefined;
      resolve();
    }
  }
}
