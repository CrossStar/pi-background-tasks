/** Throws for invalid five-field numeric cron syntax, impossible dates or timezones. */
export declare function validateCron(expression: string, timezone?: string): void;
/** Next epoch millisecond minute boundary strictly after the argument. DST folds fire twice; gaps are skipped. */
export declare function nextCronTime(expression: string, afterEpochMs: number, timezone?: string): number;
