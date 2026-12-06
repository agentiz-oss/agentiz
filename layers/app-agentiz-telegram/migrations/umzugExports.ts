import type { Migration } from '@nodeknit/app-manager';
import { up as upInit, down as downInit } from './umzug/1791000000000_init_telegram';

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
];
