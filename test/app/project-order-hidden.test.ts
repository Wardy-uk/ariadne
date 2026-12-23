// With more than three projects, the main screen draws only the first three lines, and a drop puts the dragged line
// before another drawn line. So a project past the third can only reach the main screen if something on the home
// screen lets it be dragged: otherwise the same three stay on the main screen whatever Nick drags.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { type ModeStorage, reorderNames } from '../../src/app/box.js';
import { OpenProject } from '../../src/app/renderer/OpenProject.js';
import { Projects } from '../../src/app/renderer/Projects.js';
import type { ProjectView } from '../../src/core/project.js';

const empty = (name: string): ProjectView => ({ name, goal: `Goal of ${name}`, file: `${name.toLowerCase()}.json`, keepGoing: false, phases: [] });
const memory = (): ModeStorage => {
  const items = new Map<string, string>();
  return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) };
};

describe('a project past the third on the home screen', () => {
  const four = [empty('ARIADNE'), empty('Tally'), empty('Quest'), empty('Nova')];

  it('no drop between the drawn lines can bring it onto the main screen', () => {
    // Every drop the main screen offers: a drawn line onto another drawn line.
    const shown = ['ARIADNE', 'Tally', 'Quest'];
    for (const from of shown)
      for (const before of shown) expect(reorderNames(['ARIADNE', 'Tally', 'Quest', 'Nova'], from, before).slice(0, 3)).not.toContain('Nova');
  });

  it('can be dragged from somewhere on the home screen, so Nick can put it in the first three', () => {
    const storage = memory();
    const lines = renderToStaticMarkup(
      createElement(Projects, { state: { jobs: [], projects: { projects: four, errors: [] } }, openProject: () => {}, showOpenProject: () => {}, storage: () => storage }),
    );
    const list = renderToStaticMarkup(createElement(OpenProject, { projects: { projects: four, errors: [] }, open: () => {}, storage: () => storage }));
    const html = lines + list;
    // A draggable element whose content names Nova.
    const draggableNova = /<[a-z]+[^>]*draggable="true"[^>]*>(?:(?!<\/li>)[\s\S])*?<strong>Nova<\/strong>/.test(html);
    expect(draggableNova, 'Nova has no draggable element on the home screen').toBe(true);
  });
});
