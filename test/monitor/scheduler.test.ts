import { expect, test, vi } from "vitest";
import { ReadPriority, Scheduler, SchedulerQueueError } from "../../src/backend/scheduler.js";
import { MAX_QUEUED_REQUESTS } from "../../src/core/limits.js";

function scheduler(now = () => 0): Scheduler {
  return new Scheduler({ now, setTimeout: () => () => {} });
}

test("runs two reads and one start through independent lanes", async () => {
  const queue = scheduler();
  const firstRead = Promise.withResolvers<void>();
  const secondRead = Promise.withResolvers<void>();
  const firstStart = Promise.withResolvers<void>();
  const firstReadTask = vi.fn(() => firstRead.promise);
  const secondReadTask = vi.fn(() => secondRead.promise);
  const thirdReadTask = vi.fn(() => 3);
  const firstStartTask = vi.fn(() => firstStart.promise);
  const secondStartTask = vi.fn(() => 2);

  const reads = [
    queue.read(ReadPriority.Relay, firstReadTask),
    queue.read(ReadPriority.Relay, secondReadTask),
    queue.read(ReadPriority.Relay, thirdReadTask),
  ];
  const starts = [queue.start(firstStartTask), queue.start(secondStartTask)];
  expect(firstReadTask).toHaveBeenCalledOnce();
  expect(secondReadTask).toHaveBeenCalledOnce();
  expect(firstStartTask).toHaveBeenCalledOnce();
  expect(thirdReadTask).not.toHaveBeenCalled();
  expect(secondStartTask).not.toHaveBeenCalled();

  firstRead.resolve();
  await expect(reads[2]).resolves.toBe(3);
  expect(secondStartTask).not.toHaveBeenCalled();
  firstStart.resolve();
  await expect(starts[1]).resolves.toBe(2);
  secondRead.resolve();
  await Promise.all([...reads, ...starts]);
});

test("dispatches seven levels in priority order with FIFO and every fourth read from the lowest pending level", async () => {
  const queue = scheduler();
  const occupied = Promise.withResolvers<void>();
  const first = queue.read(ReadPriority.Watched, () => occupied.promise);
  const second = queue.read(ReadPriority.Watched, () => occupied.promise);
  const order: string[] = [];
  const jobs = [
    [ReadPriority.Recent, "recent"],
    [ReadPriority.Relay, "relay first"],
    [ReadPriority.Sweep, "sweep"],
    [ReadPriority.Watched, "watched"],
    [ReadPriority.Links, "links"],
    [ReadPriority.Parents, "parents"],
    [ReadPriority.Harnesses, "harness first"],
    [ReadPriority.Relay, "relay second"],
    [ReadPriority.Harnesses, "harness second"],
  ] as const;
  const reads = jobs.map(([priority, label]) => queue.read(priority, () => { order.push(label); }));

  occupied.resolve();
  await Promise.all([first, second, ...reads]);
  expect(order).toEqual([
    "relay first", "harness first", "relay second", "watched", "recent",
    "harness second", "parents", "links", "sweep",
  ]);
});

test("takes the actual lowest pending level on the fourth dispatch even when level seven is empty", async () => {
  const queue = scheduler();
  const occupied = Promise.withResolvers<void>();
  const blockers = [0, 1].map(() => queue.read(ReadPriority.Watched, () => occupied.promise));
  const order: number[] = [];
  const reads = [ReadPriority.Relay, ReadPriority.Recent, ReadPriority.Sweep].map((priority) =>
    queue.read(priority, () => { order.push(priority); }));

  occupied.resolve();
  await Promise.all([...blockers, ...reads]);
  expect(order).toEqual([ReadPriority.Relay, ReadPriority.Sweep, ReadPriority.Recent]);
});

test("keeps at most 500 pending jobs across the lanes and drops the newest among the lowest priority jobs", async () => {
  const queue = scheduler();
  const occupied = Promise.withResolvers<void>();
  const blockers = [
    queue.read(ReadPriority.Relay, () => occupied.promise),
    queue.read(ReadPriority.Relay, () => occupied.promise),
    queue.start(() => occupied.promise),
  ];
  const queuedStart = queue.start(() => "start");
  const higherReads = Array.from({ length: MAX_QUEUED_REQUESTS - 3 }, (_, index) =>
    queue.read(ReadPriority.Relay, () => index));
  const oldest = queue.read(ReadPriority.Harnesses, () => "oldest");
  const dropped = vi.fn(() => "newer");
  const evicted = queue.read(ReadPriority.Harnesses, dropped);
  const eviction = expect(evicted).rejects.toBeInstanceOf(SchedulerQueueError);

  const newest = queue.read(ReadPriority.Relay, () => "high");
  const rejected = queue.read(ReadPriority.Harnesses, dropped);
  await eviction;
  await expect(rejected).rejects.toBeInstanceOf(SchedulerQueueError);
  expect(dropped).not.toHaveBeenCalled();

  occupied.resolve();
  await expect(queuedStart).resolves.toBe("start");
  await expect(oldest).resolves.toBe("oldest");
  await expect(newest).resolves.toBe("high");
  await Promise.all([...blockers, ...higherReads]);
});

test("records each level's latest request duration and releases slots after rejected and thrown reads", async () => {
  let now = 0;
  const queue = scheduler(() => now);
  const occupied = Promise.withResolvers<void>();
  const first = queue.read(ReadPriority.Recent, () => occupied.promise);
  const error = new Error("test");

  now = 12;
  await expect(queue.read(ReadPriority.Parents, () => { now = 54; throw error; })).rejects.toBe(error);
  now = 87;
  occupied.reject(error);
  await expect(first).rejects.toBe(error);
  expect(queue.snapshotLagMs()).toEqual([0, 0, 87, 42, 0, 0, 0]);

  await queue.read(ReadPriority.Recent, () => { now = 91; });
  expect(queue.snapshotLagMs()).toEqual([0, 0, 4, 42, 0, 0, 0]);
});
