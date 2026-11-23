'use strict';
const fs   = require('fs');
const path = require('path');

const footerPath = path.resolve(__dirname, '../src/templates/footer.html');
const aboutPath  = path.resolve(__dirname, '../src/templates/about.html');

const DISCLOSURE  = 'AI Atlas India is owned by Vyohm AI Private Limited, which also sells AI products. We cover every provider, Vyohm included, by the same rules.';
const VYOHM_LABEL = 'Owned by Vyohm, the company that runs this site';

test('footer.html contains exact Vyohm ownership disclosure line', () => {
  const content = fs.readFileSync(footerPath, 'utf8');
  expect(content).toContain(DISCLOSURE);
});

test('about.html contains exact Vyohm ownership disclosure line', () => {
  const content = fs.readFileSync(aboutPath, 'utf8');
  expect(content).toContain(DISCLOSURE);
});

test('about.html contains the Vyohm product label string', () => {
  const content = fs.readFileSync(aboutPath, 'utf8');
  expect(content).toContain(VYOHM_LABEL);
});

test('about.html has a spreadsheet section', () => {
  const content = fs.readFileSync(aboutPath, 'utf8');
  expect(content).toContain('spreadsheet');
});
