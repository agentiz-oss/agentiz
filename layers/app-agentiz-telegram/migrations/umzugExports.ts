import type { Migration } from '@nodeknit/app-manager';
import { up as upInit, down as downInit } from './umzug/1791000000000_init_telegram';
import { up as upThreads, down as downThreads } from './umzug/1791000100000_threads_and_media';
import { up as upNumber, down as downNumber } from './umzug/1791000200000_batch_number';

/**
 * The hand-written array is what runs — a file in `umzug/` that is not listed here does nothing.
 */
export const umzugExports: Migration[] = [
  {
    name: 'init_telegram',
    timestamp: 1791000000000,
    up: upInit,
    down: downInit,
  },
  {
    name: 'threads_and_media',
    timestamp: 1791000100000,
    up: upThreads,
    down: downThreads,
  },
  {
    name: 'batch_number',
    timestamp: 1791000200000,
    up: upNumber,
    down: downNumber,
  },
];
