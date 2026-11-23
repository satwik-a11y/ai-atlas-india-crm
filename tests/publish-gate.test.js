'use strict';
const { runPublishGate } = require('../src/publish-gate');

const today = new Date().toISOString().slice(0, 10);

const validQuestion = {
  title: 'Best CRM for Indian MSME businesses',   // 36 chars — valid
  meta_description: 'A detailed comparison of AI CRM tools for Indian small businesses with WhatsApp and Tally support.',
  expert_consent_at: today,
  jsonld: true,
  body_md: 'No images here.',
  answers: [
    { sources: [{ url: 'https://example.com', check_date: today }] }
  ]
};

test('publish gate passes a fully valid question', () => {
  const result = runPublishGate(validQuestion, 0);
  expect(result.ok).toBe(true);
  expect(result.errors).toHaveLength(0);
});

test('publish gate rejects a title that is too short', () => {
  const q = { ...validQuestion, title: 'Short' };
  const result = runPublishGate(q, 0);
  expect(result.ok).toBe(false);
  expect(result.errors.some(e => e.includes('title'))).toBe(true);
});

test('publish gate rejects missing expert consent', () => {
  const q = { ...validQuestion, expert_consent_at: null };
  const result = runPublishGate(q, 0);
  expect(result.ok).toBe(false);
  expect(result.errors.some(e => e.includes('expert_consent_at'))).toBe(true);
});

test('publish gate rejects when published count would exceed 20', () => {
  const result = runPublishGate(validQuestion, 20);
  expect(result.ok).toBe(false);
  expect(result.errors.some(e => e.includes('max 20'))).toBe(true);
});

test('publish gate rejects a source older than 30 days', () => {
  const staleDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  const q = {
    ...validQuestion,
    answers: [{ sources: [{ url: 'https://old.example.com', check_date: staleDate }] }]
  };
  const result = runPublishGate(q, 0);
  expect(result.ok).toBe(false);
  expect(result.errors.some(e => e.includes('days old'))).toBe(true);
});
