import test from 'node:test';
import assert from 'node:assert/strict';
import { nextCronTime, validateCron } from '../../src/persistent/cron.mjs';

function next(expression, after, expected, timezone = 'UTC') {
  const result = nextCronTime(expression, Date.parse(after), timezone);
  assert.equal(new Date(result).toISOString(), expected);
  assert.equal(result % 60_000, 0);
  assert.ok(result > Date.parse(after));
}

test('strict minute boundaries and numeric lists, ranges and steps', () => {
  next('* * * * *', '2024-01-01T00:00:00Z', '2024-01-01T00:01:00.000Z');
  next('* * * * *', '2024-01-01T00:00:59.999Z', '2024-01-01T00:01:00.000Z');
  next('1,5-10/2 2-4 * * *', '2024-01-01T02:05:00Z', '2024-01-01T02:07:00.000Z');
  next('5/20 * * * *', '2024-01-01T00:05:00Z', '2024-01-01T00:25:00.000Z');
  next('*/15 * * * *', '2024-01-01T23:59:59Z', '2024-01-02T00:00:00.000Z');
});

test('reject malformed syntax, bounds, zones and impossible calendar dates', () => {
  for (const expression of ['', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *',
    '* * * 13 *', '* * * * 8', '5-2 * * * *', '*/0 * * * *', '1,,2 * * * *', 'a * * * *',
    '1.5 * * * *', '-1 * * * *', '0 0 31 4 *', '0 0 30 2 *']) {
    assert.throws(() => validateCron(expression), /cron/i, expression);
  }
  assert.throws(() => validateCron('* * * * *', 'Not/AZone'), /timezone/);
  for (const value of [NaN, Infinity, '2024', 9e15]) assert.throws(() => nextCronTime('* * * * *', value), /epoch/);
});

test('month ends, annual dates and Gregorian century leap rules', () => {
  next('0 0 31 * *', '2024-04-01T00:00:00Z', '2024-05-31T00:00:00.000Z');
  next('0 0 1 1 *', '2024-01-01T00:00:00Z', '2025-01-01T00:00:00.000Z');
  next('0 0 29 2 *', '2096-02-29T00:00:00Z', '2104-02-29T00:00:00.000Z');
});

test('restricted day fields use OR; Sunday accepts 0 and 7', () => {
  next('0 0 31 2 1', '2024-02-01T00:00:00Z', '2024-02-05T00:00:00.000Z');
  for (const sunday of [0, 7]) next(`0 0 * * ${sunday}`, '2024-01-06T00:00:00Z', '2024-01-07T00:00:00.000Z');
  next('0 0 15 * 1', '2024-01-14T00:00:00Z', '2024-01-15T00:00:00.000Z');
});

test('IANA offsets include fractional hours', () => {
  next('0 9 * * *', '2024-01-01T00:00:00Z', '2024-01-01T03:15:00.000Z', 'Asia/Kathmandu');
});

test('spring gaps skip nonexistent minutes and autumn folds fire twice', () => {
  next('30 2 * * *', '2024-03-10T00:00:00Z', '2024-03-11T06:30:00.000Z', 'America/New_York');
  next('30 1 * * *', '2024-11-03T00:00:00Z', '2024-11-03T05:30:00.000Z', 'America/New_York');
  next('30 1 * * *', '2024-11-03T05:30:00Z', '2024-11-03T06:30:00.000Z', 'America/New_York');
  next('30 1 * * *', '2024-11-03T06:30:00Z', '2024-11-04T06:30:00.000Z', 'America/New_York');
  next('45 1 * * *', '2024-04-06T14:45:00Z', '2024-04-06T15:15:00.000Z', 'Australia/Lord_Howe');
});

test('annual searches resolve dates without scanning intervening minutes', () => {
  const original = Intl.DateTimeFormat.prototype.formatToParts;
  let calls = 0;
  Intl.DateTimeFormat.prototype.formatToParts = function (...args) {
    calls++;
    return original.apply(this, args);
  };
  try {
    next('0 0 1 1 *', '2024-01-02T00:00:00Z', '2025-01-01T05:00:00.000Z', 'America/New_York');
    assert.ok(calls < 100, `expected date skipping, observed ${calls} Intl conversions`);
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = original;
  }
});

test('a skipped civil day is not scheduled', () => {
  next('0 12 30 12 *', '2011-12-29T23:00:00Z', '2012-12-29T22:00:00.000Z', 'Pacific/Apia');
});
