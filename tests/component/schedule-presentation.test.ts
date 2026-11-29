import assert from 'node:assert/strict';
import test from 'node:test';
import { visibleWidth } from '@earendil-works/pi-tui';
import { createScheduleView, formatScheduleResult, formatScheduleToolResult } from '../../src/ui/schedule-presentation.ts';
import type { ScheduleRecord } from '../../src/persistent/client.ts';
const record: ScheduleRecord = {id:'schedule-id', ownerSession:'owner', cwd:'/tmp', name:'夜間\x1b[31mjob', cron:'* * * * *', timezone:'UTC', paused:true, nextTrigger:0, runIndex:1, failureStreak:1, events:[], runs:[{id:'run',scheduleId:'schedule-id',runIndex:1,claimedAt:0}]};
test('schedule view scrolls, clamps on resize, and closes through configured keys', () => {
 let closed = 0;
 let renders = 0;
 const tui = {terminal:{rows:7},requestRender(){ renders++; }};
 const view = createScheduleView('one\ntwo\nthree\nfour', tui, {fg:(_color,text)=>text}, {matches:(data, action)=>data === action}, ()=>{closed++;});
 const contentLines = () => view.render(80).slice(1,-1).map(line => line.trimEnd());
 assert.deepEqual(contentLines(), ['one','two']);
 view.handleInput('tui.select.up');
 assert.equal(view.render(80)[1]?.trimEnd(), 'one');
 for (let i=0;i<10;i++) view.handleInput('tui.select.down');
 assert.deepEqual(contentLines(), ['three','four']);
 view.handleInput('tui.select.up');
 assert.equal(view.render(80)[1]?.trimEnd(), 'two');
 tui.terminal.rows = 20;
 assert.equal(view.render(80)[1]?.trimEnd(), 'one');
 assert.ok(view.render(1).every(line => visibleWidth(line) <= 1));
 const before = renders;
 view.handleInput('unhandled');
 assert.equal(renders,before);
 view.handleInput('tui.select.cancel');
 view.handleInput('tui.select.confirm');
 assert.equal(closed,2);
});
test('missing details and errors fall back to bounded sanitized text', () => {
 const content = [{type:'image'}, {type:'text',text:'Denied\x1b[31m\x07' + 'x'.repeat(5000)}];
 for (const details of [undefined, null, {}, 42]) {
  const text = formatScheduleToolResult({details,content});
  assert.match(text, /^Denied/);
  assert.doesNotMatch(text, /\x1b|\x07/);
  assert.ok(text.length <= 4096);
 }
 assert.equal(formatScheduleToolResult({details:record,content:[{type:'text',text:'Failed'}]}, false, false, true), 'Failed');
 assert.equal(formatScheduleToolResult({}), 'No schedule details available.');
 assert.equal(formatScheduleToolResult({}, false, false, true), 'Schedule request failed.');
 assert.equal(formatScheduleToolResult({}, false, true), 'Loading schedules…');
});
test('list summaries omit history while detail includes it', () => {
 assert.doesNotMatch(formatScheduleResult({records:[record],diagnostics:[]}, false), /Run #1:|Directory:/);
 assert.match(formatScheduleResult(record), /Run #1:/);
});
test('next trigger uses schedule timezone across DST with explicit zone', () => {
 for (const [date, hour] of [['2026-01-15T12:00:00Z','07:00:00'], ['2026-07-15T12:00:00Z','08:00:00']]) {
  const text = formatScheduleResult({...record,paused:false,timezone:'America/New_York',nextTrigger:Date.parse(date!)});
  assert.ok(text.includes(`${hour} (America/New_York)`));
 }
 assert.match(formatScheduleResult({...record,paused:false,timezone:'invalid'}), /1970-01-01T00:00:00.000Z \(UTC\)/);
});
test('paused schedules hide stale trigger and claims do not imply running', () => {
 const text = formatScheduleResult(record);
 assert.match(text, /Next trigger: none/);
 assert.match(text, /outcome pending/);
 assert.doesNotMatch(text, /running|\x1b/);
 assert.match(text, /夜間job/);
});
test('mixed diagnostics and overlap are readable', () => {
 assert.match(formatScheduleResult({records:[], diagnostics:['broken',{scheduleId:'id',message:'unreadable'}]}), /id: unreadable/);
 assert.equal(formatScheduleResult({skipped:'overlap'}), 'Run skipped: overlap');
 assert.match(formatScheduleResult({...record,deleted:true}), /deleted/);
});
