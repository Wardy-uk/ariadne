// Add a job's pure rules: the next free id in a phase's family, a band's end, where a work item already is, and what a
// saved search offers (done-when checks 1, 6 and 9).

import { describe, expect, it } from 'vitest';
import { bandEndIndex, newMatches, nextPlannedId, ticketHome, ticketHomeLine } from '../../src/core/project.js';
import { NEW_PHASE, idsFor, phaseName, rowHome, searchToKeep, willBe } from '../../src/app/addJob.js';

const plan = (phases: [string, string[]][]) => ({ phases: phases.map(([name, ids]) => ({ name, jobs: ids.map((id) => ({ id })) })) });

describe('the next free id', () => {
  it("takes the phase's family, one past that family's highest anywhere in the project", () => {
    const p = plan([
      ['Old', ['D1', 'D20', 'N4']],
      ['Now', ['D18', 'D19', 'N5']],
    ]);
    expect(nextPlannedId(p, 'Now')).toBe('D21');
  });

  it('steps over an id already taken, and over ids given to the batch', () => {
    const p = plan([['Now', ['D20', 'D19', 'd22']]]);
    // "d22" isn't in the D family, but D22 counts as taken by it (ids are compared case ignored).
    expect(nextPlannedId(p, 'Now')).toBe('D21');
    expect(nextPlannedId(p, 'Now', ['D21'])).toBe('D23');
  });

  it('on a tie takes the family of the last such job in the phase', () => {
    expect(nextPlannedId(plan([['Mixed', ['A1', 'B1', 'A2', 'B2', 'add-ios']]]), 'Mixed')).toBe('B3');
  });

  it('with nothing to go by (a new or empty phase, or no family ids) is J1, then J2', () => {
    expect(nextPlannedId(plan([]), 'First')).toBe('J1');
    expect(nextPlannedId(plan([['Odd', ['add-ios', 'C4b']]]), 'Odd')).toBe('J1');
    expect(nextPlannedId(plan([['Odd', ['J1']], ['New', []]]), 'New')).toBe('J2');
  });

  it("the form says what the id will be, and a batch's ids in order", () => {
    const p = plan([['Now', ['D20']]]);
    expect(willBe(p, { phase: 'Now', newPhase: '' })).toBe('D21');
    expect(idsFor(p, { phase: 'Now', newPhase: '' }, 3)).toEqual(['D21', 'D22', 'D23']);
    expect(willBe(p, { phase: NEW_PHASE, newPhase: '' })).toBe('');
    expect(phaseName({ phase: NEW_PHASE, newPhase: ' Later ' })).toBe('Later');
  });
});

describe("a band's end", () => {
  const list = [{ moscow: 'must' as const }, { moscow: 'must' as const }, {}, { moscow: 'could' as const }, { moscow: 'wont' as const }];
  it('is after the last job of its band or an earlier one, before any later band', () => {
    expect(bandEndIndex(list, 'must')).toBe(2);
    expect(bandEndIndex(list, 'should')).toBe(3);
    expect(bandEndIndex(list, 'could')).toBe(4);
    expect(bandEndIndex(list, 'wont')).toBe(5);
    expect(bandEndIndex([], 'should')).toBe(0);
  });
});

describe('where a work item already is', () => {
  const projects = [
    { name: 'Ariadne', phases: [{ jobs: [{ id: 'D1' }, { id: 'D22', ticket: 'ND-1234' }] }] },
    { name: 'Other', phases: [{ jobs: [{ id: 'B2', ticket: 'ND-7' }] }] },
  ];

  it('finds the project and planned id, case ignored', () => {
    expect(ticketHome(projects, 'nd-7')).toEqual({ project: 'Other', id: 'B2' });
    expect(ticketHomeLine('nd-1234', { project: 'Ariadne', id: 'D22' })).toBe('ND-1234 is already in Ariadne as D22');
    expect(ticketHome(projects, 'ND-8')).toBeNull();
    expect(rowHome({ key: 'ND-1234' }, projects)).toBe('In Ariadne as D22');
    expect(rowHome({ key: 'ND-9' }, projects)).toBeNull();
  });

  it("a saved search offers only matches that aren't in any project", () => {
    expect(newMatches(['ND-1', 'ND-7', 'ND-3'], projects)).toEqual(['ND-1', 'ND-3']);
  });

  it('keeps Feedback for me or a typed JQL with its name, never pasted keys', () => {
    expect(searchToKeep('feedback', '', '')?.name).toBe('Feedback for me');
    expect(searchToKeep('jql', 'project = ND', 'Mine')).toEqual({ name: 'Mine', jql: 'project = ND' });
    expect(searchToKeep('jql', 'project = ND', '')).toEqual({ name: 'Saved search', jql: 'project = ND' });
    expect(searchToKeep('keys', 'ND-1', '')).toBeNull();
  });
});
