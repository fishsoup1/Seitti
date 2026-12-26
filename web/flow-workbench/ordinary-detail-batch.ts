export type BatchItem<T> = { rowIndex: number; target: string; spec: T };
export type BatchRecord = {
  rowIndex: number; target: string;
  state: 'pending' | 'reading' | 'done' | 'failed' | 'not-read';
  values?: Record<string, string>; error?: string;
};
export type BatchOutcome = { kind: 'done' | 'stopped' | 'failed' | 'stale'; records: BatchRecord[] };

const GENERIC_ERROR = '未能读取该详情';
const MAX_ERROR_LENGTH = 180;

const copyValues = (values: Record<string, string>): Record<string, string> => ({ ...values });

function copyRecord(record: BatchRecord): BatchRecord {
  return record.values === undefined ? { ...record } : { ...record, values: copyValues(record.values) };
}

function snapshot(rows: readonly BatchRecord[]): BatchRecord[] {
  return rows.map(copyRecord);
}

function errorText(error: unknown): string {
  let message: unknown;
  try {
    if (typeof error === 'string') message = error;
    else if (error !== null && (typeof error === 'object' || typeof error === 'function'))
      message = (error as { message?: unknown }).message;
  } catch {
    return GENERIC_ERROR;
  }
  return typeof message === 'string' && message.length > 0 && message.length <= MAX_ERROR_LENGTH
    ? message : GENERIC_ERROR;
}

function markNotRead(rows: BatchRecord[], from: number): void {
  for (let index = from; index < rows.length; index += 1) {
    const { rowIndex, target } = rows[index]!;
    rows[index] = { rowIndex, target, state: 'not-read' };
  }
}

export async function runSelectedDetails<T>(
  items: readonly BatchItem<T>[],
  read: (item: BatchItem<T>) => Promise<Record<string, string>>,
  current: () => boolean, stop: () => boolean,
  publish: (records: BatchRecord[]) => void
): Promise<BatchOutcome> {
  if (!Array.isArray(items) || items.length < 1 || items.length > 8)
    throw new Error('Invalid batch plan');

  const plan: BatchItem<T>[] = [];
  const rowIndexes = new Set<number>();
  const targets = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const raw: unknown = items[index];
    if (raw === null || typeof raw !== 'object') throw new Error('Invalid batch plan');
    const { rowIndex, target, spec } = raw as BatchItem<T>;
    if (!Number.isSafeInteger(rowIndex) || rowIndex < 0) throw new Error('Invalid batch plan');
    if (typeof target !== 'string' || target.length === 0) throw new Error('Invalid batch plan');
    if (rowIndexes.has(rowIndex) || targets.has(target)) throw new Error('Invalid batch plan');
    rowIndexes.add(rowIndex);
    targets.add(target);
    plan.push({ rowIndex, target, spec: structuredClone(spec) });
  }

  const rows: BatchRecord[] = plan.map(({ rowIndex, target }) => ({ rowIndex, target, state: 'pending' }));
  const stale = (): BatchOutcome => ({ kind: 'stale', records: [] });
  const finish = (kind: 'done' | 'stopped' | 'failed'): BatchOutcome => {
    if (!current()) return stale();
    publish(snapshot(rows));
    if (!current()) return stale();
    return { kind, records: snapshot(rows) };
  };

  if (!current()) return stale();
  if (stop()) {
    markNotRead(rows, 0);
    return finish('stopped');
  }
  if (!current()) return stale();
  publish(snapshot(rows));

  for (let index = 0; index < plan.length; index += 1) {
    if (!current()) return stale();
    if (stop()) {
      markNotRead(rows, index);
      return finish('stopped');
    }
    const { rowIndex, target } = rows[index]!;
    rows[index] = { rowIndex, target, state: 'reading' };
    if (!current()) return stale();
    publish(snapshot(rows));
    if (stop()) {
      markNotRead(rows, index);
      return finish('stopped');
    }
    if (!current()) return stale();

    let receipt: Record<string, string>;
    try {
      receipt = await read(plan[index]!);
    } catch (error) {
      if (!current()) return stale();
      rows[index] = { rowIndex, target, state: 'failed', error: errorText(error) };
      markNotRead(rows, index + 1);
      return finish('failed');
    }
    if (!current()) return stale();
    rows[index] = { rowIndex, target, state: 'done', values: copyValues(receipt) };
    if (stop() && index + 1 < plan.length) {
      markNotRead(rows, index + 1);
      return finish('stopped');
    }
  }
  return finish('done');
}
