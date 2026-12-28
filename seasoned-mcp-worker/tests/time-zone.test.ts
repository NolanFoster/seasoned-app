import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server';
import { isoDate, normalizeTimeZone } from '../src/text';
import { callTool, fakeService, makeEnv } from './helpers';

// 8pm on Tuesday Dec 15 in Los Angeles is already Wednesday in UTC.
const US_EVENING = new Date('2026-12-16T04:00:00Z');

describe('isoDate', () => {
  it('returns the calendar date in the given time zone', () => {
    expect(isoDate(0, US_EVENING)).toBe('2026-12-16');
    expect(isoDate(0, US_EVENING, 'UTC')).toBe('2026-12-16');
    expect(isoDate(0, US_EVENING, 'America/Los_Angeles')).toBe('2026-12-15');
    expect(isoDate(0, new Date('2026-12-15T16:30:00Z'), 'Asia/Tokyo')).toBe('2026-12-16');
  });

  it('moves by days across month and year ends', () => {
    expect(isoDate(1, US_EVENING, 'America/Los_Angeles')).toBe('2026-12-16');
    expect(isoDate(17, US_EVENING, 'America/Los_Angeles')).toBe('2027-01-01');
  });
});

describe('normalizeTimeZone', () => {
  it('canonicalizes known zones and rejects the rest', () => {
    expect(normalizeTimeZone('America/Los_Angeles')).toBe('America/Los_Angeles');
    expect(normalizeTimeZone(' america/new_york ')).toBe('America/New_York');
    expect(normalizeTimeZone('UTC')).toBe('UTC');
    expect(normalizeTimeZone('Mars/Olympus_Mons')).toBeNull();
    expect(normalizeTimeZone('')).toBeNull();
    expect(normalizeTimeZone(42)).toBeNull();
    expect(normalizeTimeZone('A'.repeat(65))).toBeNull();
  });
});

async function connectIn(timeZone: string | undefined, now: Date) {
  const user = fakeService({
    'GET /me/meal-plan': () => ({ success: true, data: { mealPlan: {}, upNext: [], revision: 1 } }),
    'GET /me/pantry-items': () => ({ success: true, data: [] }),
  });
  const server = createServer(makeEnv({ USER_MGMT: user.binding }), 'downstream-token', () => now, null, 'user-a', timeZone);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'tz-test', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}

describe('tools use the user\'s time zone for "today"', () => {
  it('starts the default meal plan week on the local date', async () => {
    const client = await connectIn('America/Los_Angeles', US_EVENING);
    const week = await callTool(client, 'meal_plan_get');
    expect(week.summary).toBe('0 meal(s) planned from 2026-12-15 to 2026-12-21.');
    expect(week.data).toMatchObject({ today: '2026-12-15', time_zone: 'America/Los_Angeles' });
    expect(week.data.days[0].date).toBe('2026-12-15');

    const pantry = await callTool(client, 'pantry_list');
    expect(pantry.data.today).toBe('2026-12-15');
  });

  it('falls back to UTC without a setting', async () => {
    const client = await connectIn(undefined, US_EVENING);
    const week = await callTool(client, 'meal_plan_get');
    expect(week.data).toMatchObject({ today: '2026-12-16', time_zone: 'UTC' });
  });
});
